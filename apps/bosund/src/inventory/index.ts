// Runtime inventory, usage and rate limits for one machine (BOS-303, BOS-701 bosund part).
//
// Discovery projects a minimized summary from this machine-local service.
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"; // Atomic, mode-0600 cache replacement.
import { dirname, join, resolve } from "node:path";
import { codexStateHome } from "../adapters/codex/launch.ts";
import type { ClaudeUsageAccount, QuotaSnapshot } from "../adapters/types.ts";
import { type Env, userHome } from "../config.ts";
import { inventoryFailureCode } from "../log-fields.ts";
import type { RuntimeId } from "../runtimes.ts";
import { VERSION } from "../version.ts";
import { AccountRegistry } from "./accounts.ts";
import { RateLimitBook } from "./ratelimits.ts";
import { codexLoginProbeFailed, currentAgyRow, type ProbeOptions, type ProbedRuntime, type ProbeResult, probeRuntimeQuota, probeRuntimes, readCodexResetCreditDetails } from "./runtimes-probe.ts";
import { extractRateLimitWait, type QuotaProbeOutcome } from "./runtime-quota-cadence.ts";
import { currentClaudeQuota, freshQuotaTime, type CurrentRuntimeQuota } from "./runtime-quota-state.ts";
import { normalizeClaudeQuotaEvent, type NativeClaudeQuotaWindow, type NativeRuntimeQuota } from "./runtime-quota-native.ts";
import type { LocalUsageHistory } from "./usage-summary.ts";
import { runUsageJob, selectedUsageSources } from "./usage-import.ts";
import { type ScanStats, UsageStore, type UsageSources } from "./usage-store.ts";
import {
  INVENTORY_SNAPSHOT_VERSION,
  type InventorySnapshot,
  type ModelCatalogProblem,
  type RateLimitState,
  type RuntimeInventory,
} from "./types.ts";
import { CLAUDE } from "../runtimes/claude.ts";
import { CODEX } from "../runtimes/codex.ts";
import { OPENCODE } from "../runtimes/opencode.ts";
import type { QuotaRuntime } from "./runtime-quota-cadence.ts";

export * from "./types.ts";
export { accountId } from "./accounts.ts";
export { PRICES, PRICING_AS_OF, normalizeModel, requestCost } from "./pricing.ts";
export { RateLimitBook, mapWindow } from "./ratelimits.ts";
export { parseResetTime } from "./reset-text.ts";
export { probeRuntimes } from "./runtimes-probe.ts";
export { UsageStore } from "./usage-store.ts";
export type { ScanStats, UsageSources } from "./usage-store.ts";

export interface InventoryPaths {
  /** SQLite usage store (offsets and aggregates). */
  usageDb: string;
  /** Latest rate-limit book. */
  rateLimits: string;
  /** Local account labels (0600). */
  accounts: string;
}

export function inventoryPaths(bosunHome: string): InventoryPaths {
  return {
    usageDb: join(bosunHome, "usage.db"),
    rateLimits: join(bosunHome, "ratelimits.json"),
    accounts: join(bosunHome, "accounts.json"),
  };
}

/** Read-only native history roots, including custom profiles and archived Codex sessions. */
export function defaultUsageSources(env: Env = process.env): UsageSources {
  const home = userHome(env);
  const claudeDirs = new Set([join(home, ".claude")]);
  if (env.CLAUDE_CONFIG_DIR) claudeDirs.add(resolve(env.CLAUDE_CONFIG_DIR));
  const codexHome = codexStateHome(env);
  return {
    claudeProjects: [...claudeDirs].map(dir => join(dir, "projects")),
    codexSessions: [join(codexHome, "sessions"), join(codexHome, "archived_sessions")],
    agyConversations: ["antigravity", "antigravity-cli", "antigravity-ide"].map(name => join(home, ".gemini", name, "conversations")),
    opencodeDb: join(env.XDG_DATA_HOME || join(home, ".local", "share"), OPENCODE.id, "opencode.db"),
    grokSessions: join(env.GROK_HOME || join(home, ".grok"), "sessions"),
  };
}

export interface InventoryServiceOptions {
  /** Null keeps everything in memory (tests). */
  paths: InventoryPaths | null;
  env?: Env;
  sources?: UsageSources;
  probe?: ProbeOptions;
  timeZone?: string;
  now?: () => number;
  onPersistenceError?: (code: ReturnType<typeof inventoryFailureCode>) => void;
  onCodexCatalogProblem?: (problem: ModelCatalogProblem, keptLastGood: boolean) => void;
}

const RATE_LIMIT_MAX_AGE_MS = 14 * 86_400_000;
const LIVE_CLAUDE_QUOTA_CAP = 64;

export class InventoryService {
  private runtimes: ProbedRuntime[] = [];
  private readonly firstRows = new Map<RuntimeId, ProbedRuntime>();
  private scanGeneration = 0;
  private codexRetryDue = false;
  private nativeQuota: NativeRuntimeQuota = {};
  private readonly claudeWindows = new Map<string, NativeClaudeQuotaWindow>();
  private codexAccountGeneration = 0;
  private claudeAccountGeneration = 0;
  private readonly book: RateLimitBook;
  private readonly accounts: AccountRegistry;
  private readonly usage: UsageStore;
  private readonly now: () => number;
  private readonly sources: UsageSources;
  private scanning: Promise<ScanStats> | null = null;
  private readonly usageLifetime = new AbortController();
  private importing: { key: string; task: Promise<LocalUsageHistory | undefined> } | undefined;
  private loadingCache: Promise<LocalUsageHistory | undefined> | undefined;
  private imported: LocalUsageHistory | undefined;
  private closed = false;

  constructor(private readonly options: InventoryServiceOptions) {
    this.now = options.now ?? Date.now;
    this.sources = options.sources ?? defaultUsageSources(options.env);
    const paths = options.paths;
    if (paths) mkdirSync(dirname(paths.usageDb), { recursive: true, mode: 0o700 });
    let saved: RateLimitState[] = [];
    if (paths && existsSync(paths.rateLimits)) {
      try {
        saved = JSON.parse(readFileSync(paths.rateLimits, "utf8")) as RateLimitState[];
      } catch {
        saved = [];
      }
    }
    this.book = new RateLimitBook(Array.isArray(saved) ? saved : []);
    this.accounts = new AccountRegistry(paths?.accounts ?? null);
    this.usage = new UsageStore(paths?.usageDb ?? ":memory:", options.timeZone ? { timeZone: options.timeZone } : {});
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.usageLifetime.abort();
    const scanning = this.scanning;
    if (scanning) {
      const close = () => this.usage.close();
      void scanning.then(close, close);
    } else this.usage.close();
  }

  /** Probe Claude Code, Codex, DSH and the Antigravity CLI. Labels go to the local registry only. */
  async refreshRuntimes(skipQuota = false, onAvailable?: () => void): Promise<RuntimeInventory[]> {
    const generation = ++this.scanGeneration;
    this.codexRetryDue = false;
    const result = await probeRuntimes({ ...this.probeOptions(), skipQuota }, onAvailable && (row => {
      if (this.closed || generation !== this.scanGeneration || this.runtimes.length || !row.installed || !row.health.ok) return;
      this.firstRows.set(row.id, row);
      onAvailable();
    }));
    if (this.closed) return [];
    if (generation !== this.scanGeneration) return this.inventory();
    this.codexRetryDue = skipQuota && result.runtimes.some(codexLoginProbeFailed);
    this.applyProbe(result, skipQuota ? "inventory" : "combined");
    return this.inventory();
  }

  /** One fresh account read after publishing the first result. Never infer login from a prior scan. */
  async retryCodexInventory(connected: () => boolean): Promise<boolean> {
    if (!this.codexRetryDue || this.closed || !connected()) return false;
    this.codexRetryDue = false;
    const generation = this.scanGeneration;
    const current = () => !this.closed && generation === this.scanGeneration && connected();
    await Bun.sleep(500);
    if (!current()) return false;
    const result = await probeRuntimes({ ...this.probeOptions(), skipQuota: true }, undefined, CODEX.id);
    if (!current() || !result.runtimes.length) return false;
    this.applyProbe(result, "retry");
    return true;
  }

  private applyProbe(result: ProbeResult, mode: "inventory" | "combined" | "retry"): void {
    const codex = this.accountFor(CODEX.id);
    const claude = this.accountFor(CLAUDE.id);
    const previous = this.runtimes.find(runtime => runtime.id === CODEX.id);
    const current = result.runtimes.find(runtime => runtime.id === CODEX.id);
    const problem = current?.catalogProblem;
    if (current && problem) {
      if (problem !== "empty" && problem !== "account_changed" &&
          current.login === "logged_in" && codex !== "unknown" && current.accounts[0]?.id === codex &&
          previous?.path === current.path && previous.version === current.version && previous.models) {
        current.models = previous.models;
      }
      if (problem !== previous?.catalogProblem || !!current.models !== !!previous.models) {
        this.options.onCodexCatalogProblem?.(problem, !!current.models);
      }
    }
    this.runtimes = mode === "retry" && current
      ? this.runtimes.map(row => row.id === CODEX.id ? current : row)
      : result.runtimes;
    this.firstRows.clear();
    if (this.accountFor(CODEX.id) !== codex) {
      this.codexAccountGeneration++;
      delete this.nativeQuota.codex;
    }
    if (this.accountFor(CLAUDE.id) !== claude) {
      this.claudeAccountGeneration++;
      this.claudeWindows.clear();
      delete this.nativeQuota.claude;
    }
    if (mode === "combined") this.nativeQuota = result.runtimeQuota;
    const at = this.now();
    for (const runtime of result.runtimes) {
      const active = runtime.accounts[0];
      if (active) {
        if (runtime.id === CODEX.id) this.noteAccount(() => this.usage.noteCodexAccount(active.id));
        if (mode === "combined") this.book.replaceProbeWindows(runtime.id, active.id, result.rateLimits);
      }
      for (const account of runtime.accounts) {
        try {
          this.accounts.note(account.id, account.runtime, account.label, account.plan, at);
        } catch (error) {
          this.options.onPersistenceError?.(inventoryFailureCode(error));
        }
      }
    }
    for (const obs of result.rateLimits) this.book.observe(obs);
    this.saveRateLimits();
  }

  /** Incremental scan of the session logs; concurrent calls share one scan. */
  async scanUsage(): Promise<ScanStats> {
    if (this.importing) await this.importing.task;
    this.scanning ??= (async () => {
      try {
        const stats = await this.usage.scan(this.sources);
        for (const obs of stats.rateLimits) this.book.observe(obs);
        this.saveRateLimits();
        return stats;
      } finally {
        this.scanning = null;
      }
    })();
    return this.scanning;
  }

  async refreshUsage(): Promise<LocalUsageHistory | undefined> {
    await this.scanUsage();
    if (this.closed) return undefined;
    return this.usage.history(this.now());
  }

  /** No history scan, directory walk or worker startup on a fresh installation. */
  async cachedUsage(): Promise<LocalUsageHistory | undefined> {
    if (this.closed) return;
    if (this.imported) return this.imported;
    const path = this.options.paths?.usageDb;
    if (!path || !this.usage.hasImport()) return;
    this.loadingCache ??= runUsageJob({ path }, this.usageLifetime.signal)
      .then(cached => this.imported ??= cached?.history, error => {
        // A damaged snapshot must not prevent startup or trigger a fallback scan.
        this.options.onPersistenceError?.(inventoryFailureCode(error));
        return undefined;
      })
      .finally(() => { this.loadingCache = undefined; });
    return this.loadingCache;
  }

  async importUsage(enabled: readonly string[]): Promise<LocalUsageHistory | undefined> {
    if (this.closed) return;
    const selection = selectedUsageSources(enabled, this.sources);
    if (!selection.ids.length) return;
    const key = selection.ids.join(",");
    if (this.importing) {
      if (this.importing.key === key) return this.importing.task;
      throw new Error("A usage import is already running");
    }
    const task = (async () => {
      if (this.scanning) await this.scanning;
      const result = await runUsageJob({
        path: this.options.paths?.usageDb ?? ":memory:", scan: { ...selection, at: this.now() },
        ...(this.options.timeZone && { timeZone: this.options.timeZone }),
      }, this.usageLifetime.signal);
      if (this.closed || !result) return;
      for (const obs of result.rateLimits) this.book.observe(obs);
      this.saveRateLimits();
      this.imported = result.history;
      return this.imported;
    })().finally(() => { this.importing = undefined; });
    this.importing = { key, task };
    return task;
  }

  noteClaudeUsageAccount(binding: ClaudeUsageAccount): void {
    this.noteAccount(() => this.usage.noteClaudeUsageAccount(binding));
  }

  /** Never block the daemon waiting for the worker's WAL write lock. Retry a contended binding after it closes. */
  private noteAccount(write: () => void): void {
    if (this.closed) return;
    try {
      write();
    } catch (error) {
      if (this.importing && (error as { code?: string }).code === "SQLITE_BUSY") {
        const retry = () => this.noteAccount(write);
        void this.importing.task.then(retry, retry);
        return;
      }
      this.options.onPersistenceError?.(inventoryFailureCode(error));
    }
  }

  /** The account a runtime currently uses on this machine, or "unknown" before the first probe. */
  accountFor(runtime: RuntimeId): string {
    return this.runtimes.find((r) => r.id === runtime)?.accounts[0]?.id ?? "unknown";
  }

  private quotaLogin(runtime: QuotaRuntime): ProbedRuntime | undefined {
    const active = this.runtimes.find(row => row.id === runtime);
    const account = active?.accounts[0];
    if (active?.path && active.login === "logged_in" &&
        (runtime === CLAUDE.id ? account?.method === "claude.ai" && account.label : account?.method === "chatgpt")) return active;
  }

  canProbeRuntimeQuota(runtime: QuotaRuntime): boolean {
    return !this.closed && !!this.quotaLogin(runtime);
  }

  async refreshRuntimeQuotaDetailed(runtime: QuotaRuntime, connected: () => boolean): Promise<QuotaProbeOutcome> {
    const active = this.quotaLogin(runtime);
    const expected = active?.accounts[0];
    if (!active?.path || !expected || !connected()) return { ok: false };
    const generation = () => runtime === CODEX.id ? this.codexAccountGeneration : this.claudeAccountGeneration;
    const before = generation();
    let result: Awaited<ReturnType<typeof probeRuntimeQuota>>;
    try {
      result = await probeRuntimeQuota(runtime, active.path, expected, this.probeOptions());
    } catch (error) {
      const limit = extractRateLimitWait(error, this.now());
      return { ok: false, ...(limit.rateLimited && { rateLimited: true }), ...(limit.retryAfterMs !== null && { retryAfterMs: limit.retryAfterMs }) };
    }
    if (this.closed || !connected() || generation() !== before || this.quotaLogin(runtime)?.accounts[0]?.id !== expected.id) {
      return { ok: false };
    }
    // An unsuccessful read is not an authoritative list of empty windows.
    // Keep existing observations at their original expiry and account binding.
    if (!result) return { ok: false };
    const legacy = result.rateLimits;
    this.book.replaceProbeWindows(runtime, expected.id, legacy);
    for (const observation of legacy) this.book.observe(observation);
    this.saveRateLimits();
    this.nativeQuota = { ...this.nativeQuota, ...result.quota };
    return { ok: true };
  }

  async refreshRuntimeQuota(runtime: QuotaRuntime, connected: () => boolean): Promise<boolean> {
    return (await this.refreshRuntimeQuotaDetailed(runtime, connected)).ok;
  }

  /** Non-persistent, account-bound observations for advisory displays. */
  runtimeQuota(now = this.now()): CurrentRuntimeQuota {
    if (this.closed) return {};
    const currentCodex = this.currentCodexQuota(now);
    const account = this.accountFor(CLAUDE.id);
    const currentClaude = account === "unknown" ? undefined : currentClaudeQuota(account, this.nativeQuota.claude, this.claudeWindows.values(), now);
    return { ...(currentCodex && { codex: currentCodex }), ...(currentClaude && { claude: currentClaude }) };
  }

  private currentCodexQuota(now: number) {
    const codex = this.nativeQuota.codex;
    if (!codex || codex.account !== this.accountFor(CODEX.id) || !freshQuotaTime(codex.observedAt, now)) return;
    const liveSpendBlock = this.book.list(now).some(row => row.account === codex.account &&
      row.native === "spend_control" && row.at >= codex.observedAt && row.limited);
    return liveSpendBlock ? { ...codex, spendControlReached: true, access: "blocked" as const } : codex;
  }

  codexQuotaGeneration(): number {
    return this.codexAccountGeneration;
  }

  readCodexResetCreditDetails(expectedLocalAccount: string): ReturnType<typeof readCodexResetCreditDetails> {
    return this.closed ? Promise.resolve(null) : readCodexResetCreditDetails(this.probeOptions(), expectedLocalAccount);
  }

  private probeOptions(): ProbeOptions {
    return { ...(this.options.env && { env: this.options.env }), now: this.now, ...this.options.probe };
  }

  private observeClaudeQuota(snapshot: QuotaSnapshot): void {
    const account = this.accountFor(CLAUDE.id);
    if (account === "unknown" || snapshot.account !== account) return;
    const event = normalizeClaudeQuotaEvent(snapshot);
    const now = this.now();
    if (!event || !freshQuotaTime(event.observedAt, now)) return;
    const previous = this.claudeWindows.get(event.id);
    if (previous && previous.observedAt > event.observedAt) return;
    // Keep only the active account's recent, bounded in-memory events.
    for (const [id, window] of this.claudeWindows) {
      if (!freshQuotaTime(window.observedAt, now) || (window.resetAt !== null && window.resetAt <= now)) {
        this.claudeWindows.delete(id);
      }
    }
    if (!previous && this.claudeWindows.size >= LIVE_CLAUDE_QUOTA_CAP) return;
    this.claudeWindows.set(event.id, event);
  }

  /**
   * `AdapterSink.quota` for every adapter: Claude `rate_limit_event`, Codex `account/rateLimits/updated`.
   * The account is the one the runtime is logged in with.
   */
  quotaSink(): (snapshot: QuotaSnapshot) => void {
    return (snapshot) => {
      if (this.closed) return;
      const account = snapshot.account ?? (snapshot.runtime === CODEX.id ? null : this.accountFor(snapshot.runtime));
      if (snapshot.runtime === CLAUDE.id) this.observeClaudeQuota(snapshot);
      if (account && this.book.observeQuota(account, snapshot)) this.saveRateLimits();
    };
  }

  /**
   * A run failed with a limit message and no structured reset. Only the reset time is parsed from
   * `text`; the text is not stored. Returns the reset time (epoch ms) or null.
   */
  noteLimitText(runtime: RuntimeId, text: string, options: { native?: string; timeZone?: string } = {}): number | null {
    const resetAt = this.book.observeLimitText(this.accountFor(runtime), runtime, text, this.now(), options);
    this.saveRateLimits();
    return resetAt;
  }

  rateLimits(): RateLimitState[] {
    return this.book.list(this.now()).filter(limit =>
      limit.runtime !== CODEX.id || this.usage.hasCodexAccount(limit.account));
  }

  /** Runtimes without local labels. Health reports the binary probe; quotas are separate. */
  inventory(): RuntimeInventory[] {
    const at = this.now();
    const rows = this.runtimes.length ? this.runtimes : [...this.firstRows.values()];
    return rows.map(({ accounts, ...runtime }) => currentAgyRow({
      ...runtime,
      accounts: accounts.map(({ label: _label, ...ref }) => ref),
    }, this.options.probe?.agy, at));
  }

  /** The object to seal into the machine's encrypted inventory (pending the #116 contract). */
  snapshot(options: { usageSinceDay?: string; includeUsage?: boolean } = {}): InventorySnapshot {
    const now = this.now();
    return {
      kind: "inventory",
      v: INVENTORY_SNAPSHOT_VERSION,
      updatedAt: now,
      bosunVersion: VERSION,
      runtimes: this.inventory(),
      rateLimits: this.book.list(now),
      accountLimits: this.book.accountLimits(now),
      usage:
        options.includeUsage === false
          ? null
          : this.usage.snapshot(options.usageSinceDay ? { sinceDay: options.usageSinceDay } : {}),
    };
  }

  private saveRateLimits(): void {
    const file = this.options.paths?.rateLimits;
    this.book.prune(this.now(), RATE_LIMIT_MAX_AGE_MS);
    if (!file || this.closed) return;
    const staging = `${file}.${crypto.randomUUID()}.tmp`;
    try {
      writeFileSync(staging, `${JSON.stringify(this.book.toJSON())}\n`, { flag: "wx", mode: 0o600 });
      renameSync(staging, file);
    } catch (error) {
      try { rmSync(staging, { force: true }); } catch { /* A failed cache write is retried with the next update. */ }
      this.options.onPersistenceError?.(inventoryFailureCode(error));
    }
  }
}
