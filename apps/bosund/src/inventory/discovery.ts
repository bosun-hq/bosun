import { envelopeBytes, MAX_ENVELOPE_BYTES, PERMISSION_MODES, readRuntimeQuota, RUNTIME_QUOTA_FRESHNESS_MS, type DirectLanInventory, type MachineSettings, type PermissionCaps, type PermissionMode, type RuntimeBillingSnapshot, type RuntimeQuotaSnapshot, type TaskPolicySummary, type TerminalPolicySnapshot } from "@bosun/protocol";
import type { McpManagement } from "../mcp/management.ts";
import type { RuntimeUpdatePublication } from "../runtime-updates/service.ts";
import type { NativeImportReport, UsageSummary } from "@bosun/identity";
import type { Database } from "bun:sqlite";
import type { WorkspaceCleanup } from "@bosun/protocol";
import { hmacSha256 } from "@bosun/crypto";
import {
  base32, buildDiscovery, Keyring, openDiscovery, openGrant, readProjectSummaries, readRuntimeModels, runtimeLimitIsCurrent, runtimeQuotaAccountAlias, runtimeVersion, verifyDiscovery, type CommittedKey, type Inventory, type RuntimeSummary,
} from "@bosun/identity";
import type { TaskTarget } from "../subtasks/tools.ts";
import type { AdapterSink } from "../adapters/types.ts";
import { type IdentityProvider, nextDiscoverySeq } from "../identity.ts";
import { can, descriptor, runtimeIds } from "../runtimes/registry.ts";
import { CLAUDE } from "../runtimes/claude.ts";
import { CODEX } from "../runtimes/codex.ts";
import { profilesEnforced } from "../profile-enforcement.ts";
import { readRuntimeProfiles, type ProfileId, type TaskProfilePolicy } from "@bosun/protocol";
import { within } from "../projects/workspace-git.ts";
import { folderProbeRoot } from "../projects/folder-probe.ts";
import { probeTerminalDirectory } from "../terminal/cwd.ts";
import type { ProjectCandidate } from "../projects/discover.ts";
import type { ProjectRetirement } from "../projects/retirement.ts";
import { relative, isAbsolute, sep } from "node:path";
import { supportsUsageImport } from "./usage-import.ts";
import type { InventoryService } from "./index.ts";
import { codexLoginProbeFailed } from "./runtimes-probe.ts";
import { QUOTA_INTERVAL_MS, QUOTA_RUNTIMES, RuntimeQuotaCadence, type QuotaProbeOutcome, type QuotaRuntime } from "./runtime-quota-cadence.ts";
import { fitRuntimeQuota, sealableRuntimeQuota } from "./runtime-quota-state.ts";
import { fitUsageModelBreakdown, summarizeUsage, summarizeWindows, usageForDiscovery, withoutUsagePremiums, type LocalUsageHistory } from "./usage-summary.ts";
import type { RateLimitState, RuntimeInventory } from "./types.ts";

export type DiscoveryInventory = Pick<InventoryService, "refreshRuntimes" | "inventory" | "rateLimits" | "quotaSink" | "accountFor"> &
  Partial<Pick<InventoryService, "refreshUsage" | "importUsage" | "cachedUsage" | "noteClaudeUsageAccount" | "runtimeQuota" | "codexQuotaGeneration" |
    "readCodexResetCreditDetails" | "canProbeRuntimeQuota" | "refreshRuntimeQuota" | "refreshRuntimeQuotaDetailed" | "retryCodexInventory">>;

export interface QuotaRefreshSummary {
  refreshed: boolean;
  attempted: boolean;
  rateLimited: boolean;
  cooldown: boolean;
  inFlight?: boolean;
  nextRetryAt: number | null;
}

export interface CodexQuotaBinding {
  account: string;
  localAccount: string;
  key: string;
  generation: number;
}
export type NativeUsageResult = Map<string, NonNullable<RuntimeSummary["nativeUsage"]>> & {
  quotaGroups?: Map<string, NonNullable<RuntimeSummary["quotaGroups"]>>;
  refreshed?: boolean;
  attempted?: boolean;
  cooldown?: boolean;
  nextRetryAt?: number | null;
};

export type DiscoveryOptions = {
  name: string;
  inventory: DiscoveryInventory;
  publishInitialRuntimes?: boolean;
  /** Only a local-mode daemon accepts explicit history reads from its local client. */
  allowUsageImport?: boolean;
  sshHost?: string;
  homeDirectory?: string;
  developmentPortPreviews?: true;
  permissionModeCap?(runtime: string): PermissionMode | undefined;
  nativeUsage?(rows: RuntimeInventory[], options?: { manual?: boolean }): Promise<NativeUsageResult>;
  contextUsage?(): (NonNullable<RuntimeSummary["contextUsages"]>[number] & {runtime: string})[];
  turnUsage?(): (NonNullable<RuntimeSummary["turnUsage"]>[number] & { runtime: string })[];
  machineSettings?(): MachineSettings & { name?: string };
  scratchThreads?(): boolean;
  scratchDirectoryManagement?(): boolean;
  projectRemoval?(): boolean;
  projectFolders?(): boolean;
  threadDeletion?(): boolean;
  /** This machine applies `task_retry` as a parent writer (§8.8). */
  taskUserRetry?(): boolean;
  threadFork?(): boolean;
};

const CANDIDATE_TTL = 24 * 60 * 60_000;
const RETIREMENT_RETRY_MS = 30_000;
const utf8 = new TextEncoder();

function candidateId(secret: Uint8Array, path: string, generation?: string): string {
  const input = generation === undefined ? "bosun/project-candidate/v0\0" + path
    : "bosun/project-candidate-generation/v0\0" + generation + "\0" + path;
  return "cand_" + base32(hmacSha256(secret, utf8.encode(input))).slice(0, 26);
}

function summarize(runtimes: RuntimeInventory[], observations: RateLimitState[], now: number,
  profiles?: (runtime: RuntimeInventory) => readonly ProfileId[]): RuntimeSummary[] {
  return runtimes.filter(runtime => runtime.installed).map(runtime => {
    const { id, login, accounts } = runtime;
    // #119 reports the current account first. An unknown/unattributed observation cannot be tied to it.
    const active = login === "logged_in" ? accounts[0] : undefined;
    const scoped = active ? observations.filter(limit => limit.runtime === id && limit.account === active.id &&
      runtimeLimitIsCurrent({ resetAt: limit.resetAt, observedAt: limit.at }, now)) : [];
    const limits = summarizeWindows(scoped);
    const models = readRuntimeModels(runtime.models);
    const executable = profiles?.(runtime);
    return {
      id, version: runtimeVersion(runtime.version), login,
      ...(codexLoginProbeFailed(runtime) && { loginProbeFailed: true as const }),
      ...(id === CODEX.id && login === "unknown" && runtime.health.ok && runtime.apiKeyAuth && { apiKeyAuth: true as const }),
      accountCount: login === "logged_out" ? 0 : active ? accounts.length : null, healthy: runtime.health.ok, limits,
      ...(models && { models }),
      ...(descriptor(id)?.privacy && { privacy: descriptor(id)!.privacy }),
      ...(executable?.length && { profiles: [...executable] }),
      ...(descriptor(id)?.buildState && runtime.buildState && { buildState: runtime.buildState }),
      ...(descriptor(id)?.capabilities.elicitation === "form" && runtime.relaysQuestions === true && { relaysQuestions: true as const }),
    };
  });
}

/** §5.16 hints have the lowest priority: they go before anything else is trimmed, from every row at once. */
function dropRuntimeUpdates(body: Inventory): boolean {
  const rows = body.runtimes?.filter(row => row.update !== undefined) ?? [];
  for (const row of rows) delete row.update;
  return rows.length > 0;
}

/** The setting goes after the rows' hints, so that an off switch still shows when it fits. */
function dropRuntimeUpdateChecks(body: Inventory): boolean {
  const present = body.runtimeUpdateChecks !== undefined;
  delete body.runtimeUpdateChecks;
  return present;
}

function attachRuntimeUpdates(body: Inventory, publication: RuntimeUpdatePublication, budget: number): void {
  if (publication.checks) body.runtimeUpdateChecks = publication.checks;
  for (const row of body.runtimes ?? []) {
    const update = publication.updates.get(row.id);
    if (update) row.update = update;
  }
  if (envelopeBytes(body) > budget) dropRuntimeUpdates(body);
  if (envelopeBytes(body) > budget) dropRuntimeUpdateChecks(body);
}

export class InventoryPublisher {
  private readonly keys = new Map<string, CommittedKey>();
  private readonly peers = new Map<string, { inventory: Inventory; key: string; seq: number }>();
  private readonly presence = new Map<string, { online: boolean; at: number | null }>();
  private ready = false;
  private confirmedSettings: { seq: number; key: string } | undefined;
  private readonly pendingSettings = new Map<number, string>();
  private lastSent: { seq: number; summary: string; retired: readonly string[]; at: number } | undefined;
  private readonly pendingRetirements = new Map<number, { key: string; projects: readonly string[] }>();
  private refreshTask: Promise<void> | undefined;
  private nativeUsageTask: Promise<NativeUsageResult | undefined> | undefined;
  private usageTask: Promise<void> | undefined;
  private history: LocalUsageHistory | undefined;
  private usageImport: "idle" | "running" | "complete" | "failed" = "idle";
  private cacheLoaded = false;
  private nativeImport: NativeImportReport | undefined;
  private candidates: ProjectCandidate[] = [];
  private projectScan: Promise<void> | undefined;
  private projectScanReady = false;
  private acknowledgedCandidates: { seq: number; key: string; at: number; entries: { candidate: string; path: string }[] } | undefined;
  private pendingCandidates = new Map<number, { key: string; at: number; entries: { candidate: string; path: string }[] }>();
  private readonly recordQuota: NonNullable<AdapterSink["quota"]>;
  private quotaGeneration = 0;
  private quotaKeyId: string | undefined;
  private quotaAccountGeneration: number | undefined;
  private quotaSupported = false;
  private quotaCadence?: RuntimeQuotaCadence;
  private quotaCadenceRetryAt = 0;
  private readonly quotaProbes = new Map<QuotaRuntime, Promise<QuotaProbeOutcome>>();
  private publishedQuota: { key: string; snapshot?: RuntimeQuotaSnapshot | undefined; at: number } | undefined;
  private quotaAccounts?: Record<QuotaRuntime, string>;

  constructor(
    private readonly options: DiscoveryOptions & { allowLegacyAccountKey: boolean; runtimeProfiles?(runtime: RuntimeInventory): readonly ProfileId[]; taskProfileChildren?(): boolean; taskProfilePolicy?(): TaskProfilePolicy | undefined; projects?(): TaskTarget["projects"]; refreshProjectStates?(): Promise<boolean | void>; candidates?(): Promise<ProjectCandidate[]>; registeredPaths?(): readonly string[]; pickedPaths?(): readonly string[]; candidateGeneration?(path: string): string | undefined; workspaceCleanup?(): WorkspaceCleanup; terminalInstance?(): string | undefined; terminalPolicy?(): TerminalPolicySnapshot | undefined; runtimeBilling?(): RuntimeBillingSnapshot | undefined; mcpServers?(): ReturnType<McpManagement["inventory"]>; directLan?(): DirectLanInventory | undefined; runtimeUpdates?(): RuntimeUpdatePublication | undefined },
    private readonly identity: IdentityProvider,
    private readonly db: Database,
    private readonly send: (envelope: ReturnType<typeof buildDiscovery>) => boolean,
    private readonly now: () => number,
    private readonly policy: () => TaskPolicySummary[] = () => [],
    private readonly retirement?: Pick<ProjectRetirement, "pendingPublications" | "published">,
  ) {
    this.recordQuota = options.inventory.quotaSink();
    if (options.inventory.runtimeQuota) this.ensureQuotaCadence(this.now());
    db.run(`CREATE TABLE IF NOT EXISTS bosun_task_discovery (
      author TEXT PRIMARY KEY, seq INTEGER NOT NULL, envelope TEXT NOT NULL
    ) STRICT`);
    db.run(`CREATE TABLE IF NOT EXISTS bosun_advertised_projects (
      account TEXT NOT NULL, machine TEXT NOT NULL, key TEXT NOT NULL, candidate TEXT NOT NULL,
      path TEXT NOT NULL, advertised INTEGER NOT NULL, PRIMARY KEY(account, machine, key, candidate)
    ) STRICT`);
  }

  private ensureQuotaCadence(at: number): RuntimeQuotaCadence | undefined {
    if (!this.quotaCadence && at >= this.quotaCadenceRetryAt) {
      try { this.quotaCadence = new RuntimeQuotaCadence(this.db, at); }
      catch { this.quotaCadenceRetryAt = at + 60 * 60_000; }
    }
    return this.quotaCadence;
  }

  async refreshQuota(connected: () => boolean, options?: { manual?: boolean }): Promise<QuotaRefreshSummary> {
    const empty: QuotaRefreshSummary = { refreshed: false, attempted: false, rateLimited: false, cooldown: false, nextRetryAt: null };
    const { inventory } = this.options;
    if (!this.ready && options?.manual && this.refreshTask) {
      await this.refreshTask.catch(() => {});
    }
    if (!this.ready || !connected()) return empty;
    const canProbeStructured = !!inventory.canProbeRuntimeQuota && !!(inventory.refreshRuntimeQuota || inventory.refreshRuntimeQuotaDetailed);
    const canRefreshNative = options?.manual === true && typeof this.options.nativeUsage === "function";
    if (!canProbeStructured && !canRefreshNative) return empty;
    const cadence = canProbeStructured ? this.ensureQuotaCadence(this.now()) : undefined;
    if (!cadence && !canRefreshNative) return empty;
    let refreshed = false;
    let attempted = false;
    let rateLimited = false;
    let cooldown = false;
    let inFlight: boolean = false;
    let nativeNextRetryAt: number | null = null;
    const structuredTask = cadence ? Promise.all(QUOTA_RUNTIMES.map(async runtime => {
      if (!inventory.canProbeRuntimeQuota?.(runtime)) return;
      const existing = this.quotaProbes.get(runtime);
      if (existing) {
        if (options?.manual) {
          attempted = true;
          const outcome = await existing;
          if (outcome.ok) refreshed = true;
          if (outcome.rateLimited) rateLimited = true;
        }
        return;
      }
      const at = this.now();
      if (options?.manual) {
        const gate = cadence.canManualRefresh(runtime, at);
        if (!gate.allowed) {
          if (gate.reason === "rate_limited") rateLimited = true;
          else if (gate.reason === "cooldown") cooldown = true;
          else if (gate.reason === "in_flight") inFlight = true;
          return;
        }
      }
      if (!cadence.startProbe(runtime, at, options)) return;
      attempted = true;
      let run!: Promise<QuotaProbeOutcome>;
      run = (async (): Promise<QuotaProbeOutcome> => {
        let outcome: QuotaProbeOutcome = { ok: false };
        try {
          if (inventory.refreshRuntimeQuotaDetailed) {
            outcome = await inventory.refreshRuntimeQuotaDetailed(runtime, connected);
          } else {
            outcome = { ok: await inventory.refreshRuntimeQuota!(runtime, connected) };
          }
        } catch {
          outcome = { ok: false };
        } finally {
          cadence.finishProbe(runtime, this.now(), outcome);
          if (this.quotaProbes.get(runtime) === run) this.quotaProbes.delete(runtime);
        }
        return outcome;
      })();
      this.quotaProbes.set(runtime, run);
      const outcome = await run;
      if (outcome.ok) refreshed = true;
      if (outcome.rateLimited) rateLimited = true;
    })) : Promise.resolve();
    const nativeTask = canRefreshNative ? this.refreshNativeUsage({ manual: true }).then(nativeResult => {
      if (!nativeResult) return;
      if (nativeResult.refreshed) refreshed = true;
      if (nativeResult.attempted) attempted = true;
      if (nativeResult.cooldown) cooldown = true;
      if (nativeResult.nextRetryAt != null) nativeNextRetryAt = nativeResult.nextRetryAt;
    }, () => {
      attempted = true;
    }) : Promise.resolve();
    await Promise.all([structuredTask, nativeTask]);
    const cadenceNext = cadence?.nextDueAt(this.now()) ?? null;
    const nextRetryAt = cadenceNext !== null && nativeNextRetryAt !== null
      ? Math.min(cadenceNext, nativeNextRetryAt)
      : cadenceNext ?? nativeNextRetryAt;
    const summary: QuotaRefreshSummary = { refreshed, attempted, rateLimited, cooldown, nextRetryAt };
    if (inFlight) summary.inFlight = true;
    return summary;
  }

  nextQuotaDueAt(at = this.now()): number | null {
    return this.ensureQuotaCadence(at)?.nextDueAt(at) ?? null;
  }

  nativeImportKey(): CommittedKey | undefined {
    const { list } = this.identity;
    const active = list.accountKeyForPublication(this.options.allowLegacyAccountKey);
    return active ? this.keys.get(active) : undefined;
  }

  recordNativeImport(report: NativeImportReport | undefined): void {
    this.nativeImport = report;
  }

  private refreshQuotaBindingGeneration(): void {
    const key = this.identity.list.accountKeyForPublication(this.options.allowLegacyAccountKey);
    const accountGeneration = this.options.inventory.codexQuotaGeneration?.();
    const supported = this.supportsRuntimeQuota();
    if (key === this.quotaKeyId && accountGeneration === this.quotaAccountGeneration && supported === this.quotaSupported) return;
    this.quotaKeyId = key;
    this.quotaAccountGeneration = accountGeneration;
    this.quotaSupported = supported;
    this.quotaGeneration++;
  }

  supportsRuntimeQuota(): boolean {
    const { inventory } = this.options;
    return typeof inventory.runtimeQuota === "function" && typeof inventory.readCodexResetCreditDetails === "function";
  }

  /** Recheck after a native lookup to fence a changed key, inventory login, or connection. */
  codexQuotaBinding(): CodexQuotaBinding | undefined {
    const { list, machine } = this.identity;
    const { inventory } = this.options;
    this.refreshQuotaBindingGeneration();
    const key = this.quotaKeyId === undefined ? undefined : this.keys.get(this.quotaKeyId);
    if (!this.ready || !this.quotaSupported || list.frozen || !list.isActive(machine.device) || !key ||
        key.commit !== list.accountKeyCommit(key.key)) return undefined;
    const account = this.carriedQuota(key, this.now())?.codex?.account;
    const localAccount = inventory.accountFor(CODEX.id);
    return account ? { account, localAccount, key: key.key, generation: this.quotaGeneration } : undefined;
  }

  readCodexResetCreditDetails(expectedLocalAccount: string): ReturnType<InventoryService["readCodexResetCreditDetails"]> {
    return this.options.inventory.readCodexResetCreditDetails?.(expectedLocalAccount) ?? Promise.resolve(null);
  }

  async nativeImportCandidates(): Promise<readonly { candidate: string; path: string }[] | undefined> {
    if (!this.options.candidates) return [];
    const acknowledged = this.acknowledgedCandidates;
    const key = this.nativeImportKey();
    if (!key || !acknowledged || acknowledged.key !== key.key || acknowledged.at < this.now() - CANDIDATE_TTL) return;
    const valid = await Promise.all(acknowledged.entries.map(async entry => {
      try {
        const { path } = entry;
        const probe = await probeTerminalDirectory(path, undefined, folderProbeRoot(path, this.options.homeDirectory));
        return probe.status === "ready" ? entry : null;
      } catch {
        return null;
      }
    }));
    if (acknowledged !== this.acknowledgedCandidates || key !== this.nativeImportKey() ||
        acknowledged.at < this.now() - CANDIDATE_TTL) return;
    return valid.filter(entry => entry !== null).filter(this.unregisteredCandidates(false))
      .filter(({ candidate, path }) => candidate === this.candidateId(key, path));
  }

  private unregisteredCandidates(excludeAllRegistered = true): (entry: { path: string }) => boolean {
    const registered = new Set(excludeAllRegistered ? this.options.registeredPaths?.() : []);
    const picked = this.options.pickedPaths?.() ?? [];
    // The scan validates directory access. Registration rechecks it when a candidate is picked.
    // Publishing the cached list must never touch a project path.
    return ({ path }) => !registered.has(path) && !picked.some(root => root === path || within(root, path));
  }

  disconnect(): void {
    this.quotaGeneration++;
    for (const key of this.keys.values()) key.secret.fill(0);
    this.keys.clear();
    this.pendingCandidates.clear();
    this.pendingSettings.clear();
    this.pendingRetirements.clear();
    this.confirmedSettings = undefined;
    this.acknowledgedCandidates = undefined;
    this.lastSent = undefined;
    this.lastPublishedQuotaGroups = "[]";
    for (const [device, previous] of this.presence) this.presence.set(device, { ...previous, online: false });
  }

  /** A second local session can publish the pairing bootstrap while the daemon is starting. */
  superseded(raw: unknown): boolean {
    const sent = this.lastSent;
    if (!sent) return false;
    try {
      const envelope = verifyDiscovery(this.identity.list, raw);
      if (envelope.author !== this.identity.machine.device || envelope.seq <= sent.seq) return false;
    } catch { return false; }
    this.lastSent = undefined;
    this.lastPublishedQuotaGroups = "[]";
    return true;
  }

  confirmedInventory(): number | undefined {
    const current = this.identity.list.accountKeyForPublication(this.options.allowLegacyAccountKey);
    if (current && this.confirmedSettings?.key === current) return this.confirmedSettings.seq;
  }

  rejected(seq: unknown): void {
    if (typeof seq === "number") {
      this.pendingCandidates.delete(seq);
      this.pendingSettings.delete(seq);
      this.pendingRetirements.delete(seq);
    }
    if (this.lastSent?.seq === seq) {
      this.lastSent = undefined;
      this.lastPublishedQuotaGroups = "[]";
    }
  }

  stored(seq: unknown): void {
    if (typeof seq !== "number") return;
    const settingsKey = this.pendingSettings.get(seq);
    if (settingsKey) {
      this.pendingSettings.delete(seq);
      if (seq > (this.confirmedSettings?.seq ?? 0)) this.confirmedSettings = { seq, key: settingsKey };
    }
    const publication = this.pendingCandidates.get(seq);
    if (publication) this.storeCandidates(seq, publication);
    const retired = this.pendingRetirements.get(seq);
    if (!retired) return;
    if (retired.key === this.identity.list.accountKeyForPublication(this.options.allowLegacyAccountKey)) {
      this.retirement?.published(retired.projects);
    }
    this.pendingRetirements.delete(seq);
  }

  private storeCandidates(seq: number, publication: { key: string; at: number; entries: { candidate: string; path: string }[] }): void {
    const { account, machine } = this.identity;
    const { key, at, entries } = publication;
    this.db.transaction(() => {
      this.db.run("DELETE FROM bosun_advertised_projects WHERE advertised < ?", [at - CANDIDATE_TTL]);
      for (const { candidate, path } of entries) {
        this.db.run(`INSERT INTO bosun_advertised_projects VALUES (?, ?, ?, ?, ?, ?)
          ON CONFLICT(account, machine, key, candidate) DO UPDATE SET advertised=max(advertised, excluded.advertised)`,
        [account, machine.device, key, candidate, path, at]);
      }
    })();
    if (!this.acknowledgedCandidates || seq > this.acknowledgedCandidates.seq) {
      this.acknowledgedCandidates = { seq, ...publication };
    }
    this.pendingCandidates.delete(seq);
  }

  refresh(onAvailable?: () => void): Promise<void> {
    return this.refreshTask ??= (async () => {
      const { inventory } = this.options;
      const firstScan = !this.ready && this.options.publishInitialRuntimes;
      await inventory.refreshRuntimes(!!inventory.refreshRuntimeQuota, firstScan ? onAvailable : undefined);
      this.ready = true;
      this.updateQuotaAccounts();
      // Also repair a missed supersession or lost publication on the next scheduled probe.
      this.lastSent = undefined;
    })().finally(() => { this.refreshTask = undefined; });
  }

  async retryCodexInventory(connected: () => boolean): Promise<boolean> {
    if (!await this.options.inventory.retryCodexInventory?.(connected)) return false;
    this.updateQuotaAccounts();
    return true;
  }

  private updateQuotaAccounts(): void {
    const { inventory } = this.options;
    const accounts = { claude: inventory.accountFor(CLAUDE.id), codex: inventory.accountFor(CODEX.id) };
    const relayed = this.peers.get(this.identity.machine.device)?.inventory.runtimeQuota;
    for (const runtime of QUOTA_RUNTIMES) {
      if (this.quotaAccounts && this.quotaAccounts[runtime] !== accounts[runtime]) {
        if (this.publishedQuota?.snapshot) delete this.publishedQuota.snapshot[runtime];
        if (relayed) delete relayed[runtime];
      }
    }
    this.quotaAccounts = accounts;
    this.refreshQuotaBindingGeneration();
  }

  private nativeUsage = new Map<string, NonNullable<RuntimeSummary["nativeUsage"]>>();
  private quotaGroups = new Map<string, NonNullable<RuntimeSummary["quotaGroups"]>>();
  private lastPublishedQuotaGroups = "[]";

  /** CLI usage commands can take seconds. They never decide whether setup has the full runtime list. */
  refreshNativeUsage(options?: { manual?: boolean }): Promise<NativeUsageResult | undefined> {
    const { inventory, nativeUsage } = this.options;
    if (!this.ready || !nativeUsage) return Promise.resolve(undefined);
    if (this.nativeUsageTask) return this.nativeUsageTask;
    let task!: Promise<NativeUsageResult | undefined>;
    task = (async () => {
      const result = await nativeUsage(inventory.inventory(), options);
      this.nativeUsage = result;
      if (result.quotaGroups) this.quotaGroups = result.quotaGroups;
      return result;
    })().finally(() => {
      if (this.nativeUsageTask === task) this.nativeUsageTask = undefined;
    });
    this.nativeUsageTask = task;
    return task;
  }

  private contexts: ReturnType<NonNullable<DiscoveryOptions["contextUsage"]>> = [];
  private turnUsage: ReturnType<NonNullable<DiscoveryOptions["turnUsage"]>> = [];

  refreshUsage(): Promise<void> {
    return this.usageTask ??= (async () => {
      this.contexts = this.options.contextUsage?.() ?? [];
      this.turnUsage = this.options.turnUsage?.() ?? [];
      // This runs on startup and on every inventory tick. Never walk external
      // session trees here. Only restore the last completed local import once.
      if (!this.cacheLoaded && this.options.allowUsageImport && this.usageImport === "idle") {
        const cached = await this.options.inventory.cachedUsage?.();
        this.cacheLoaded = true;
        if (cached && this.usageImport === "idle") {
          this.history = cached;
          this.usageImport = "complete";
        }
      }
    })().finally(() => { this.usageTask = undefined; });
  }

  /** The signed command acknowledges scheduling. Completion is a later inventory update. */
  startUsageImport(disabled: readonly string[], publish: () => void): boolean {
    const { inventory, allowUsageImport } = this.options;
    if (!allowUsageImport || !inventory.importUsage || !this.ready) return false;
    if (this.usageImport === "running") return true;
    const enabled = inventory.inventory().filter(rt => rt.installed && supportsUsageImport(rt.id) && !disabled.includes(rt.id)).map(rt => rt.id);
    if (!enabled.length) return false;
    this.usageImport = "running";
    publish();
    void inventory.importUsage(enabled).then(history => {
      if (history) this.history = history;
      this.usageImport = history ? "complete" : "failed";
    }, () => { this.usageImport = "failed"; }).then(publish);
    return true;
  }

  refreshProjects(): Promise<void> {
    return this.projectScan ??= (async () => {
      const [candidates] = await Promise.all([
        this.options.candidates?.() ?? Promise.resolve([]),
        this.options.refreshProjectStates?.().catch(() => {}),
      ]);
      this.candidates = candidates;
      this.projectScanReady = true;
    })().finally(() => { this.projectScan = undefined; });
  }

  resolveProjectCandidate(candidate: string): string | undefined {
    const { list, account, machine } = this.identity;
    const current = list.accountKeyForPublication(this.options.allowLegacyAccountKey);
    const key = current === undefined ? undefined : this.keys.get(current);
    if (!key) return undefined;
    const row = this.db.query<{ path: string }, [string, string, string, string, number]>(`
      SELECT path FROM bosun_advertised_projects
      WHERE account = ? AND machine = ? AND key = ? AND candidate = ? AND advertised >= ?
    `).get(account, machine.device, key.key, candidate, this.now() - CANDIDATE_TTL);
    if (row && candidate === this.candidateId(key, row.path)) return row.path;
  }

  private candidateId(key: CommittedKey, path: string): string {
    return candidateId(key.secret, path, this.options.candidateGeneration?.(path));
  }

  quota(snapshot: Parameters<NonNullable<AdapterSink["quota"]>>[0]): void {
    // Turn events from a previous login or without an account cannot describe the current one.
    if (snapshot.account && snapshot.account === this.options.inventory.accountFor(snapshot.runtime)) this.recordQuota(snapshot);
  }

  claudeUsageAccount(binding: Parameters<NonNullable<AdapterSink["claudeUsageAccount"]>>[0]): void {
    this.options.inventory.noteClaudeUsageAccount?.(binding);
  }

  deviceListChanged(): void {
    this.refreshQuotaBindingGeneration();
    const { list } = this.identity;
    const active = list.accountKeyForPublication(this.options.allowLegacyAccountKey);
    for (const [id, key] of this.keys) {
      if (id === active || id === list.currentAccountKey) continue;
      key.secret.fill(0);
      this.keys.delete(id);
    }
  }

  acceptGrant(raw: unknown): void {
    const { list, machine } = this.identity;
    try {
      const material = openGrant(raw, { list, reader: machine });
      if (material.scope === list.account && (material.key === list.currentAccountKey ||
          material.key === list.accountKeyForPublication(this.options.allowLegacyAccountKey))) {
        this.keys.get(material.key)?.secret.fill(0);
        this.keys.set(material.key, material);
        if (material.key === list.accountKeyForPublication(this.options.allowLegacyAccountKey)) {
          for (const { envelope } of this.db.query<{ envelope: string }, []>("SELECT envelope FROM bosun_task_discovery").all()) {
            try { this.acceptDiscovery(JSON.parse(envelope)); } catch { /* stale or invalid cached discovery */ }
          }
        }
      } else material.secret.fill(0);
    } finally {
      if (list.frozen) this.identity.persist();
    }
  }

  observePresence(device: string, online: boolean, at: number | null): void {
    this.presence.set(device, { online, at: at ?? this.presence.get(device)?.at ?? null });
  }

  acceptDiscovery(raw: unknown): void {
    const { list } = this.identity;
    const active = list.accountKeyForPublication(this.options.allowLegacyAccountKey);
    const key = active === undefined ? undefined : this.keys.get(active);
    if (!key) return;
    const keys = new Keyring(this.identity.account);
    keys.add(key);
    const { envelope, inventory } = openDiscovery(raw, { list, accountKeys: keys });
    list.requireActive(envelope.author, "machine");
    const saved = this.db.query<{ seq: number; envelope: string }, [string]>(
      "SELECT seq, envelope FROM bosun_task_discovery WHERE author = ?",
    ).get(envelope.author);
    if (saved && (saved.seq > envelope.seq || (saved.seq === envelope.seq &&
        JSON.parse(saved.envelope).sig !== envelope.sig))) return;
    if (!saved || saved.seq < envelope.seq) this.db.query(`
      INSERT INTO bosun_task_discovery VALUES (?, ?, ?)
      ON CONFLICT(author) DO UPDATE SET seq = excluded.seq, envelope = excluded.envelope
    `).run(envelope.author, envelope.seq, JSON.stringify(envelope));
    this.peers.set(envelope.author, { inventory, key: envelope.key, seq: envelope.seq });
  }

  taskTargets(): TaskTarget[] {
    const { list, machine } = this.identity;
    if (list.frozen) return [];
    const active = list.accountKeyForPublication(this.options.allowLegacyAccountKey);
    return list.active("machine").flatMap(({ device }) => {
      const local = device === machine.device;
      const accepted = this.peers.get(device);
      const body = local ? this.body(this.now()) : active !== undefined && accepted?.key === active ? accepted.inventory : undefined;
      if (!body) return [];
      const seen = this.presence.get(device);
      const projects = readProjectSummaries(body.projects);
      const defaultModels: Record<string, string> = {};
      const runtimes = Array.isArray(body.runtimes) ? body.runtimes.flatMap(runtime => {
        // Only a runtime that can be a subtask target is a task target.
        if (!runtime || typeof runtime.id !== "string" || (local ? body.runtimePreferences : body.machineSettings?.runtimePreferences)?.disabled.includes(runtime.id) || !can(runtime.id, "subtaskTarget")) return [];
        // Only a structured catalog with exactly one default names one; a legacy list of ids has none.
        const catalog = readRuntimeModels(runtime.models);
        const defaultModel = catalog?.find(model => model.default === true)?.id;
        if (defaultModel !== undefined && !Object.hasOwn(defaultModels, runtime.id)) defaultModels[runtime.id] = defaultModel;
        // Which profiles a target executes decides where a profile subtask may go, once profiles are enforced.
        const profiles = profilesEnforced() ? readRuntimeProfiles(runtime.id, runtime.profiles) : undefined;
        return [{
          id: runtime.id, loggedIn: runtime.login === "logged_in" || runtime.loggedIn === true,
          models: catalog?.map(model => model.id) ??
            (Array.isArray(runtime.models) ? runtime.models.filter((model): model is string => typeof model === "string") : []),
          limited: Array.isArray(runtime.limits) && runtime.limits.some(limit => limit?.limited === true &&
            runtimeLimitIsCurrent(limit, this.now())),
          ...(profiles && { profiles }),
        }];
      }) : [];
      const policy = Array.isArray(body.policy) ? (body.policy.find(entry => entry?.source === machine.device) ??
        body.policy.find(entry => entry?.source === "default"))?.decision : undefined;
      return [{
        device, name: body.name, online: seen?.online ?? false, lastSeen: seen?.at ?? null, projects, runtimes,
        policy: policy === "accept" || policy === "ask" || policy === "reject" ? policy : "unknown",
        ...(body.taskRefCopies === true && { taskRefCopies: true as const }),
        ...(body.taskOrchestrationV1 === true && { taskOrchestrationV1: true as const }),
        ...(profilesEnforced() && body.taskProfileChildren === true && { taskProfileChildren: true as const }),
        ...(profilesEnforced() && body.pauseActions === true && { pauseActions: true as const }),
        ...(body.worktreeWorkspace === true && { worktreeWorkspace: true as const }),
        ...(body.worktreeBaseExact === true && { worktreeBaseExact: true as const }),
        ...(body.workspaceAttach === true && { workspaceAttach: true as const }),
        ...(Object.keys(defaultModels).length && { defaultModels }),
      }];
    });
  }

  private body(at: number): Inventory {
    const { name, inventory, sshHost, homeDirectory } = this.options;
    const machineSettings = this.options.machineSettings?.();
    const { name: label, runtimePreferences, usageSources, usageSourceActions, ...settings } = machineSettings ?? {};
    // A runtime row lists the execution profiles this writer runs now, only once profiles are enforced.
    const rows = inventory.inventory();
    const runtimes = this.ready || (this.options.publishInitialRuntimes && rows.length > 0) ? summarize(rows, inventory.rateLimits(), at,
      profilesEnforced() ? this.options.runtimeProfiles : undefined) : undefined;
    for (const rt of runtimes ?? []) {
      if (machineSettings?.runtimePreferences?.disabled.includes(rt.id)) continue;
      const rows = this.turnUsage.filter(row => row.runtime === rt.id).map(({runtime, ...row}) => row);
      const nativeUsage = this.nativeUsage.get(rt.id);
      if (nativeUsage?.length && rt.login === "logged_in" && rt.healthy) rt.nativeUsage = nativeUsage;
      const quotaGroups = this.quotaGroups.get(rt.id);
      if (quotaGroups?.length && rt.login === "logged_in" && rt.healthy) rt.quotaGroups = quotaGroups;
      const contexts = this.contexts.filter(c => c.runtime === rt.id).map(({runtime, ...context}) => context);
      if (contexts[0]) {
        rt.contextUsage = contexts[0];
        rt.contextUsages = contexts;
      }
      if (rows.length) rt.turnUsage = rows;
    }
    const projects = this.options.projects?.();
    const policy = this.policy();
    const mcpServers = this.options.mcpServers?.();
    const workspaceCleanup = this.options.workspaceCleanup?.();
    const terminalInstance = this.options.terminalInstance?.();
    const terminalPolicy = this.options.terminalPolicy?.();
    const directLan = this.options.directLan?.();
    // Permission caps for each listed runtime that takes Bosun permission modes.
    const permissionCaps: Record<string, PermissionCaps> = {};
    for (const id of runtimeIds(entry => entry.capabilities.permissionModes)) {
      const cap = runtimes?.some(runtime => runtime.id === id) && this.options.permissionModeCap?.(id);
      if (cap) {
        permissionCaps[id] = {
          modes: PERMISSION_MODES.slice(0, PERMISSION_MODES.indexOf(cap) + 1),
          cap,
          scopes: cap === "read_only" ? ["once"] : ["once", "session", "project", "machine"],
          // Codex accepts explicit thread modes and individual approvals, but
          // refuses to launch with managed approval rules.
          rules: id === CLAUDE.id,
        };
      }
    }
    const scratchThreads = this.options.scratchThreads?.() === true;
    // Profile subtasks and the permission each rule grants for them are published only once profiles are enforced.
    const profileChildren = profilesEnforced() && this.options.taskProfileChildren?.() === true;
    const taskProfilePolicy = profileChildren ? this.options.taskProfilePolicy?.() : undefined;
    return { name: label ?? name, at, ...(runtimePreferences && {runtimePreferences}), ...(usageSources && { usageSources }),
      ...(usageSourceActions && { usageSourceActions }), ...(machineSettings && { machineSettings: settings as MachineSettings }),
      taskRefCopies: true, taskOrchestrationV1: true, clientTaskSend: true, prCheckoutRefusalDetails: true, sendNotAfter: true,
      ...(this.options.taskUserRetry?.() === true && { taskUserRetry: true as const }),
      // The actions on paused work are rolled out with profile enforcement.
      ...(profilesEnforced() && { pauseActions: true as const }),
      ...(this.options.threadFork?.() === true && { threadFork: true as const }),
      ...(profileChildren && { taskProfileChildren: true as const }),
      ...(taskProfilePolicy && { taskProfilePolicy }),
      ...(sshHost && { sshHost }), ...(homeDirectory && { homeDirectory }),
      ...(scratchThreads && { scratchThreads: true as const,
        ...(this.options.scratchDirectoryManagement?.() && { scratchDirectoryManagement: true as const }) }),
      ...(this.options.projectFolders?.() && { projectFolders: true as const }),
      ...(this.options.projectRemoval?.() && { projectRemoval: true as const }),
      ...(this.options.threadDeletion?.() === true && { threadDeletion: true as const }),
      ...(this.options.allowUsageImport && this.options.inventory.importUsage && this.ready &&
        runtimes?.some(rt => supportsUsageImport(rt.id) && !runtimePreferences?.disabled.includes(rt.id)) &&
        { usageImport: this.usageImport }),
      ...(this.nativeImport && { nativeImport: this.nativeImport }),
      // A writer that enforces profiles accepts spawn version 3 (§8.4.1). The flag is a writer's pre-check only.
      ...(workspaceCleanup && { worktreeWorkspace: true, workspaceAttach: true, workspaceCleanup, ...(profilesEnforced() && { worktreeBaseExact: true }) }),
      ...(terminalInstance && (!this.options.terminalPolicy || terminalPolicy &&
        (terminalPolicy.localOverride ?? terminalPolicy.mode) === "account") && { terminalInstance }),
      ...(terminalPolicy && { terminalPolicy }),
      ...(directLan && { directLan }),
      ...(this.options.developmentPortPreviews && { developmentPortPreviews: this.options.developmentPortPreviews }),
      ...(Object.keys(permissionCaps).length > 0 && { permissionCaps }),
      ...(mcpServers?.length && { mcpServers }), ...(policy.length && { policy }), ...(projects?.length && { projects }),
      ...(runtimes && {
        // A local workspace can offer each CLI as soon as it is ready. Setup needs the complete list.
        ...(!this.ready && { runtimeScanPending: true as const }),
        runtimes: runtimes.map(({ version, ...runtime }) => ({ ...runtime, ...(version !== null && { version }) })),
      }) };
  }

  private carriedQuota(key: CommittedKey, at: number): RuntimeQuotaSnapshot | undefined {
    const local = this.publishedQuota;
    const relayed = this.peers.get(this.identity.machine.device);
    const prior = local?.key === key.key ? local.snapshot : relayed?.key === key.key ? relayed.inventory.runtimeQuota : undefined;
    const publishedAt = local?.key === key.key ? local.at : relayed?.inventory.at ?? at;
    const fresh = readRuntimeQuota(prior, publishedAt, at);
    if (!fresh) return;
    for (const runtime of QUOTA_RUNTIMES) {
      const account = this.options.inventory.accountFor(runtime);
      if (account === "unknown" || fresh[runtime]?.account !== runtimeQuotaAccountAlias(key.secret, runtime, account)) delete fresh[runtime];
    }
    return fresh.claude || fresh.codex ? fresh : undefined;
  }

  publish(force = false, quotaOnly = false): { seq: number; directLan: DirectLanInventory | undefined } | undefined {
    const { list, machine, account } = this.identity;
    const active = list.accountKeyForPublication(this.options.allowLegacyAccountKey);
    const key = active === undefined ? undefined : this.keys.get(active);
    if (!key || key.commit !== list.accountKeyCommit(key.key)) return;
    list.requireOpen();
    list.requireActive(machine.device, "machine");
    const at = this.now();
    const due = this.retirement?.pendingPublications() ?? [];
    const body = this.body(at);
    const retired = due.filter(id => !body.projects?.some(row => row.id === id));
    const home = this.options.homeDirectory;
    const advertised = this.candidates.filter(this.unregisteredCandidates()).slice(0, 50).map(project => {
      const fromHome = home && relative(home, project.path);
      const underHome = fromHome && !isAbsolute(fromHome) && fromHome !== ".." && !fromHome.startsWith(".." + sep);
      return {
        canonicalPath: project.path,
        body: {
          candidate: this.candidateId(key, project.path), name: project.name,
          path: underHome ? "~/" + fromHome : project.path,
          lastUsedAt: Math.trunc(project.lastUsedAt), runtimes: project.runtimes,
          ...(project.remote && { remote: project.remote }), ...(project.branch && { branch: project.branch }),
        },
      };
    });
    if (this.options.candidates) body.discovered = advertised.map(project => project.body);
    const inventory = this.options.inventory;
    // Reserve the envelope overhead and account for ciphertext's base64url expansion.
    const budget = Math.floor((MAX_ENVELOPE_BYTES - 1024) * 3 / 4);
    if (body.machineSettings?.taskPolicy && envelopeBytes(body) > budget) delete body.machineSettings.taskPolicy;
    // Without it a client offers a profile subtask only as one the target asks about; the target still decides.
    if (body.taskProfilePolicy && envelopeBytes(body) > budget) delete body.taskProfilePolicy;
    const runtimeBilling = this.options.runtimeBilling?.();
    let seq: number | undefined;
    const servers = body.mcpServers;
    delete body.mcpServers;
    if (inventory.refreshUsage) {
      const runtimes = inventory.inventory();
      const rateLimits = inventory.rateLimits();
      const projection = (fold = false) => summarizeUsage(this.history, runtimes, rateLimits, at, key.secret, fold, body.runtimePreferences?.disabled);
      let measured = projection();
      let { modelBreakdown, calendar, ...usage } = withoutUsagePremiums(measured);
      body.usage = usage;
      if (usage.extended && envelopeBytes(body) > budget) {
        measured = projection(true);
        ({ modelBreakdown, calendar, ...usage } = withoutUsagePremiums(measured));
        body.usage = usage;
        if (envelopeBytes(body) > budget) {
          measured = projection();
          ({ modelBreakdown, calendar, ...usage } = withoutUsagePremiums(measured));
          delete usage.extended;
          if (modelBreakdown && usage.history) {
            const { from } = usage.history;
            modelBreakdown = { days: modelBreakdown.days.filter(row => row.day >= from), hours: [] };
          }
          body.usage = usage;
        }
      }
      if (envelopeBytes(body) > budget) delete usage.history;
      if (envelopeBytes(body) > budget) delete body.usage;
      if (usage.history && modelBreakdown) {
        const fitting = fitUsageModelBreakdown(modelBreakdown, budget - envelopeBytes(body));
        if (fitting) body.usage = { ...usage, modelBreakdown: fitting };
      }
      // Keep the original history and model prefix, and admit the premiums together ahead of the catalog.
      const base = body.usage as UsageSummary | undefined;
      const measuredExtension = base?.extended && measured.extended;
      if (base?.history && measured.history &&
          [...measured.history.days, ...(measuredExtension?.days ?? []), ...(measuredExtension?.hours ?? [])]
            .some(row => row.fastExtraUsd !== undefined)) {
        const candidate = { ...body, ...(runtimeBilling && { runtimeBilling }),
          usage: { ...base, history: measured.history, ...(measuredExtension && { extended: measuredExtension }) } };
        if (envelopeBytes(candidate) <= budget) body.usage = candidate.usage;
        else {
          seq = nextDiscoverySeq(this.db);
          const sealed = buildDiscovery({ account, author: machine, seq, accountKey: key, inventory: candidate });
          if (envelopeBytes(sealed) <= MAX_ENVELOPE_BYTES) body.usage = candidate.usage;
        }
      }
      // Older daily totals must never evict recent history, model attribution or premiums.
      if (calendar && base?.extended && body.usage) {
        const candidate = { ...body, ...(runtimeBilling && { runtimeBilling }), usage: { ...body.usage, calendar } };
        if (envelopeBytes(candidate) <= budget) body.usage = candidate.usage;
      }
      if (body.usage) {
        const split = usageForDiscovery(body.usage as UsageSummary);
        if (split.native) {
          body.usage = split;
          // Near the wire limit, drop older days before sacrificing recent usage.
          if (envelopeBytes(body) > budget) {
            delete split.calendar;
            delete split.native.calendar;
            if (envelopeBytes(body) > budget) delete split.native;
          }
        }
      }
    }
    if (runtimeBilling) body.runtimeBilling = runtimeBilling;
    if (Array.isArray(servers) && envelopeBytes(body) + 32 <= budget) {
      let used = envelopeBytes(body) + 32;
      body.mcpServers = servers.filter(server => {
        const size = envelopeBytes(server) + 1;
        if (used + size > budget) return false;
        used += size;
        return true;
      });
    }
    if (this.ready && this.supportsRuntimeQuota() && envelopeBytes({ ...body, runtimeQuotaV1: true }) <= budget) {
      body.runtimeQuotaV1 = true;
    }
    // Attached last: one synchronous reading of the setting and the cache, sealed and sent from this body.
    const updates = this.options.runtimeUpdates?.();
    if (updates) attachRuntimeUpdates(body, updates, budget);
    const summarize = () => JSON.stringify([key.key, body.name, body.machineSettings, body.runtimePreferences, body.usageSources, body.usageSourceActions, body.runtimes, body.runtimeScanPending, body.usageImport, body.projects, body.projectFolders, body.projectRemoval, body.policy, body.sshHost, body.homeDirectory, body.taskRefCopies, body.taskOrchestrationV1, body.taskUserRetry, body.pauseActions, body.threadFork, body.taskProfileChildren, body.taskProfilePolicy, body.sendNotAfter, body.worktreeWorkspace, body.worktreeBaseExact, body.workspaceAttach, body.workspaceCleanup, body.terminalInstance, body.terminalPolicy, body.runtimeBilling, body.directLan, body.developmentPortPreviews, body.scratchThreads, body.scratchDirectoryManagement, body.threadDeletion, body.permissionCaps, body.usage, body.discovered, body.mcpServers, this.projectScanReady, body.nativeImport, body.runtimeQuotaV1, body.runtimeUpdateChecks]);
    const last = this.lastSent;
    const alreadySent = (summary: string) => !force && last?.summary === summary &&
      (retired.length === 0 || (at - last.at < RETIREMENT_RETRY_MS && retired.every(id => last.retired.includes(id))));
    let summary = summarize();
    const currentQuotaGroups = JSON.stringify(
      (body.runtimes ?? [])
        .filter(r => (Array.isArray(r.quotaGroups) && r.quotaGroups.length > 0) ||
          (Array.isArray(r.nativeUsage) && r.nativeUsage.length > 0))
        .map(r => [r.id, r.quotaGroups ?? null, r.nativeUsage ?? null]),
    );
    const quotaGroupsChanged = currentQuotaGroups !== this.lastPublishedQuotaGroups;
    const normal = !quotaOnly && !alreadySent(summary);
    const manualQuota = force && quotaOnly;
    const cadence = this.ready && inventory.runtimeQuota ? this.ensureQuotaCadence(at) : undefined;
    const carried = cadence ? this.carriedQuota(key, at) : undefined;
    const sealed = cadence && inventory.runtimeQuota
      ? sealableRuntimeQuota(inventory.runtimeQuota(at), key.secret, at) : undefined;
    let latest: RuntimeQuotaSnapshot | undefined;
    if (sealed && cadence) {
      const claude = sealed.claude && cadence.canPublish(at, { ...(manualQuota && { manual: true }), runtime: CLAUDE.id, initial: !carried?.claude })
        ? sealed.claude : undefined;
      const codex = sealed.codex && cadence.canPublish(at, { ...(manualQuota && { manual: true }), runtime: CODEX.id, initial: !carried?.codex })
        ? sealed.codex : undefined;
      if (claude || codex) latest = { v: 1, ...(claude && { claude }), ...(codex && { codex }) };
    }
    const quota = latest && QUOTA_RUNTIMES.some(runtime => {
      const next = latest[runtime];
      const previous = carried?.[runtime];
      return next && (!previous || next.observedAt > previous.observedAt &&
        (normal || manualQuota || previous.observedAt + RUNTIME_QUOTA_FRESHNESS_MS <= at + QUOTA_INTERVAL_MS));
    });
    if (!normal && !quota && !(quotaOnly && quotaGroupsChanged)) return;
    seq ??= nextDiscoverySeq(this.db);
    const seal = (inventory = body) => buildDiscovery({ account, author: machine, seq, accountKey: key, inventory });
    // Quota is fitted as if there were no update hints, so that they never take its room.
    const hinted = body.runtimeUpdateChecks !== undefined || !!body.runtimes?.some(row => row.update !== undefined);
    let plain = body;
    if (hinted) {
      plain = { ...body, ...(body.runtimes && { runtimes: body.runtimes.map(({ update: _update, ...row }) =>
        row as NonNullable<Inventory["runtimes"]>[number]) }) };
      delete plain.runtimeUpdateChecks;
    }
    const base = seal(plain);
    const overhead = envelopeBytes(base) - base.ct.length;
    const cipherBytes = Math.floor(base.ct.length * 3 / 4);
    const fitting = fitRuntimeQuota(quota ? { ...carried, ...latest! } : carried, candidate => {
      const added = envelopeBytes({ runtimeQuota: candidate }) - 1; // Replace braces with one separator.
      return overhead + Math.ceil((cipherBytes + added) * 4 / 3) <= MAX_ENVELOPE_BYTES;
    });
    if (fitting) body.runtimeQuota = fitting;
    const refreshedRuntimes = quota ? QUOTA_RUNTIMES.filter(runtime => {
      const next = fitting?.[runtime];
      const previous = carried?.[runtime];
      return next && (!previous || next.observedAt > previous.observedAt);
    }) : [];
    const refreshed = refreshedRuntimes.length > 0;
    if (!normal && !refreshed && !(quotaOnly && quotaGroupsChanged)) return;
    let envelope = fitting || hinted ? seal() : base;
    for (const drop of [dropRuntimeUpdates, dropRuntimeUpdateChecks]) {
      if (envelopeBytes(envelope) <= MAX_ENVELOPE_BYTES || !drop(body)) continue;
      summary = summarize();
      if (alreadySent(summary)) return;
      envelope = seal();
    }
    if ((body.runtimeQuota || body.runtimeQuotaV1) && envelopeBytes(envelope) > MAX_ENVELOPE_BYTES) {
      delete body.runtimeQuota;
      delete body.runtimeQuotaV1;
      summary = summarize();
      if (alreadySent(summary)) return;
      envelope = seal();
    }
    if (body.runtimeBilling && envelopeBytes(envelope) > MAX_ENVELOPE_BYTES) {
      delete body.runtimeBilling;
      summary = summarize();
      if (alreadySent(summary)) return;
      envelope = seal();
    }
    if (refreshed && body.runtimeQuota && cadence) {
      const admitted = this.db.transaction(() => {
        for (const runtime of refreshedRuntimes) {
          if (!cadence.canPublish(at, { ...(manualQuota && { manual: true }), runtime, initial: !carried?.[runtime] })) {
            return false;
          }
        }
        for (const runtime of refreshedRuntimes) {
          if (!cadence.startPublication(at, { ...(manualQuota && { manual: true }), runtime, initial: !carried?.[runtime] })) {
            throw new Error("quota publication race");
          }
        }
        return true;
      })();
      if (!admitted) return;
    }
    if (!this.send(envelope)) return;
    this.publishedQuota = { key: key.key, snapshot: body.runtimeQuota, at };
    if (this.projectScanReady) this.pendingCandidates.set(seq, { key: key.key, at,
      entries: advertised.map(project => ({ candidate: project.body.candidate, path: project.canonicalPath })) });
    if (body.machineSettings) {
      if (this.pendingSettings.size >= 32) this.pendingSettings.delete(this.pendingSettings.keys().next().value!);
      this.pendingSettings.set(seq, key.key);
    }
    if (retired.length) {
      if (this.pendingRetirements.size >= 32) this.pendingRetirements.delete(this.pendingRetirements.keys().next().value!);
      this.pendingRetirements.set(seq, { key: key.key, projects: retired });
    }
    this.lastSent = { seq, summary, retired, at };
    this.lastPublishedQuotaGroups = currentQuotaGroups;
    return { seq, directLan: body.directLan };
  }
}
