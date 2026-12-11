// The two public lookups of the update checks and their cadence (protocol §§5.16, 3.3-3.4): one shared result per
// artifact, at most one request per artifact every 6 hours, at most 8 an hour, and nothing written after a disable.
import type { Database } from "bun:sqlite";
import { canonicalRuntimeVersion } from "@bosun/identity";
import { publicHttps, type BrokerFetch, type PublicResolver } from "../secrets/public-https.ts";
import type { CachedLatest } from "./status.ts";

export interface ArtifactKey {
  source: "npm" | "homebrew";
  /** The npm package or the cask token. */
  artifact: string;
  channel: "latest" | "stable";
}

export type LookupStatus = "200" | "2xx" | "3xx" | "4xx" | "5xx" | "dns" | "connect" | "timeout" | "tls" | "oversize" | "invalid";

export type LookupResult =
  | { status: "200"; versions: Partial<Record<"latest" | "stable", string>> }
  | { status: Exclude<LookupStatus, "200">; retryAfterMs?: number };

const HOUR = 60 * 60_000;
export const REQUEST_SPACING_MS = 6 * HOUR;
export const REQUEST_JITTER_MS = HOUR;
export const FIRST_REQUEST_MIN_MS = 2 * 60_000;
export const FIRST_REQUEST_MAX_MS = 10 * 60_000;
export const MAX_REQUESTS_PER_HOUR = 8;
export const MAX_BACKOFF_MS = 24 * HOUR;
export const REQUEST_TIMEOUT_MS = 15_000;
export const TICK_MS = 30_000;
const NPM_BODY_BYTES = 64 * 1024;
const HOMEBREW_BODY_BYTES = 256 * 1024;
const MAX_VERSION_BYTES = 64;
const REFUSAL = "Update check destination must resolve to public addresses.";

class DnsFailure extends Error {}

export const lookupUrl = ({ source, artifact }: Pick<ArtifactKey, "source" | "artifact">) => source === "npm"
  ? `https://registry.npmjs.org/-/package/${encodeURIComponent(artifact)}/dist-tags`
  : `https://formulae.brew.sh/api/cask/${artifact}.json`;

/** The pinned public fetcher, with a failed resolution told apart from a failed connection. */
export function updateCheckFetch(
  resolve: PublicResolver = hostname => Bun.dns.lookup(hostname, { backend: "system" }),
  connect: BrokerFetch = fetch,
): BrokerFetch {
  return publicHttps(async (hostname, signal) => {
    try {
      return await resolve(hostname, signal);
    } catch {
      throw new DnsFailure();
    }
  }, connect, REFUSAL);
}

async function abortable<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  // The abort can win; the work's own failure must not go unhandled.
  void work.catch(() => {});
  signal.throwIfAborted();
  const aborted = Promise.withResolvers<never>();
  const abort = () => aborted.reject(signal.reason);
  signal.addEventListener("abort", abort, { once: true });
  try {
    return await Promise.race([work, aborted.promise]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

/** The body, stopped as soon as it passes `maxBytes`. */
async function readCapped(response: Response, maxBytes: number, signal: AbortSignal): Promise<Uint8Array | "oversize"> {
  const reader = response.body?.getReader();
  if (!reader) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const { value, done } = await abortable(reader.read(), signal);
      if (done) break;
      length += value.byteLength;
      if (length > maxBytes) return "oversize";
      chunks.push(value);
    }
  } finally {
    void reader.cancel().catch(() => {});
  }
  const body = new Uint8Array(length);
  let at = 0;
  for (const chunk of chunks) {
    body.set(chunk, at);
    at += chunk.byteLength;
  }
  return body;
}

function version(value: unknown): string | undefined {
  return typeof value === "string" && value.length <= MAX_VERSION_BYTES && canonicalRuntimeVersion(value) !== null
    ? value : undefined;
}

function versions(key: Pick<ArtifactKey, "source" | "artifact">, body: unknown): Partial<Record<"latest" | "stable", string>> {
  if (body === null || typeof body !== "object" || Array.isArray(body)) return {};
  const fields = body as Record<string, unknown>;
  if (key.source === "npm") {
    const latest = Object.hasOwn(fields, "latest") ? version(fields.latest) : undefined;
    const stable = Object.hasOwn(fields, "stable") ? version(fields.stable) : undefined;
    return { ...(latest && { latest }), ...(stable && { stable }) };
  }
  // A cask has one version; its token says which channel that is.
  const current = fields.token === key.artifact ? version(fields.version) : undefined;
  return current ? { latest: current, stable: current } : {};
}

function retryAfter(response: Response, now: number): number | undefined {
  if (response.status !== 429 && response.status !== 503) return;
  const header = response.headers.get("retry-after")?.trim();
  if (!header) return;
  const delay = /^\d+$/.test(header) ? Number(header) * 1_000 : Date.parse(header) - now;
  return Number.isFinite(delay) && delay > 0 ? delay : undefined;
}

/** One GET with one deadline over resolution, connection, headers and body. Only a 200 with the named fields succeeds. */
export async function lookupLatest(
  fetcher: BrokerFetch, key: Pick<ArtifactKey, "source" | "artifact">, cancel: AbortSignal,
  options: { timeoutMs?: number; now?: () => number } = {},
): Promise<LookupResult> {
  const deadline = AbortSignal.timeout(options.timeoutMs ?? REQUEST_TIMEOUT_MS);
  const signal = AbortSignal.any([cancel, deadline]);
  const failed = (error: unknown): LookupResult => {
    if (deadline.aborted) return { status: "timeout" };
    if (error instanceof DnsFailure || error instanceof Error && error.message === REFUSAL) return { status: "dns" };
    const described = `${(error as { code?: unknown })?.code ?? ""} ${error instanceof Error ? error.message : ""}`;
    return { status: /cert|tls|ssl/i.test(described) ? "tls" : "connect" };
  };
  let response: Response;
  try {
    response = await abortable(fetcher(new URL(lookupUrl(key)), {
      method: "GET", signal, headers: { Accept: "application/json", "User-Agent": "bosund" },
    }), signal);
  } catch (error) {
    return failed(error);
  }
  if (response.status !== 200) {
    void response.body?.cancel().catch(() => {});
    const status = response.status < 300 ? "2xx" : response.status < 400 ? "3xx" : response.status < 500 ? "4xx" : "5xx";
    const delay = retryAfter(response, (options.now ?? Date.now)());
    return { status, ...(delay !== undefined && { retryAfterMs: delay }) };
  }
  try {
    const body = await readCapped(response, key.source === "npm" ? NPM_BODY_BYTES : HOMEBREW_BODY_BYTES, signal);
    if (body === "oversize") return { status: "oversize" };
    const found = versions(key, JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body)));
    return Object.keys(found).length ? { status: "200", versions: found } : { status: "invalid" };
  } catch (error) {
    return deadline.aborted || cancel.aborted ? failed(error) : { status: "invalid" };
  }
}

export interface UpdateChecksOptions {
  db: Database;
  account: string;
  machine: string;
  now: () => number;
  random?: () => number;
  fetch?: BrokerFetch;
  timeoutMs?: number;
  /** Runs `tick` after `ms`; returns the cancel. Tests drive `tick` themselves. */
  schedule?: (tick: () => void, ms: number) => () => void;
  /** The setting's generation while checks are effective, else undefined. Read inside the writing transaction. */
  generation: () => number | undefined;
  /** The artifacts some installation is eligible for, as of now. */
  wanted: () => ArtifactKey[];
  changed: () => void;
  log: (line: string) => void;
}

const defaultSchedule = (tick: () => void, ms: number) => {
  const timer = setTimeout(tick, ms);
  timer.unref();
  return () => clearTimeout(timer);
};

export class UpdateChecks {
  /** Per request key, fixed when first seen since the checks started: the first-request time and the spacing floor. */
  private readonly first = new Map<string, { after: number; spaced: number }>();
  private abort = new AbortController();
  private cancelTimer: (() => void) | undefined;
  private running: Promise<void> | undefined;
  private started = false;
  private readonly random: () => number;
  private readonly fetcher: BrokerFetch;

  constructor(private readonly options: UpdateChecksOptions) {
    this.random = options.random ?? Math.random;
    this.fetcher = options.fetch ?? updateCheckFetch();
    const { db } = options;
    db.run(`CREATE TABLE IF NOT EXISTS bosun_runtime_update_latest (
      account TEXT NOT NULL, machine TEXT NOT NULL, source TEXT NOT NULL, artifact TEXT NOT NULL, channel TEXT NOT NULL,
      latest TEXT, okAt INTEGER, failures INTEGER NOT NULL, nextAt INTEGER NOT NULL, generation INTEGER NOT NULL,
      PRIMARY KEY (account, machine, source, artifact, channel)
    ) STRICT`);
    db.run(`CREATE TABLE IF NOT EXISTS bosun_runtime_update_requests (
      account TEXT NOT NULL, machine TEXT NOT NULL, source TEXT NOT NULL, artifact TEXT NOT NULL,
      lastRequestAt INTEGER NOT NULL, PRIMARY KEY (account, machine, source, artifact)
    ) STRICT`);
    db.run(`CREATE TABLE IF NOT EXISTS bosun_runtime_update_budget (
      account TEXT NOT NULL, machine TEXT NOT NULL, at INTEGER NOT NULL
    ) STRICT`);
  }

  cached({ source, artifact, channel }: ArtifactKey): CachedLatest | undefined {
    return this.options.db.query<CachedLatest, [string, string, string, string, string]>(
      `SELECT latest, okAt, failures FROM bosun_runtime_update_latest
       WHERE account = ? AND machine = ? AND source = ? AND artifact = ? AND channel = ?`,
    ).get(this.options.account, this.options.machine, source, artifact, channel) ?? undefined;
  }

  /** Every cached version goes. The request times and the hourly budget hold no version and stay. */
  purge(): void {
    this.options.db.run("DELETE FROM bosun_runtime_update_latest WHERE account = ? AND machine = ?",
      [this.options.account, this.options.machine]);
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    this.abort = new AbortController();
    // Seeing each key now puts its first request 2 to 10 minutes from here.
    void this.tick();
  }

  stop(): void {
    this.started = false;
    this.abort.abort();
    this.cancelTimer?.();
    this.cancelTimer = undefined;
    this.running = undefined;
    this.first.clear();
  }

  /** Send whatever is due. Concurrent calls share one pass. */
  tick(): Promise<void> {
    if (!this.started) return Promise.resolve();
    if (this.running) return this.running;
    this.cancelTimer?.();
    const run: Promise<void> = this.pass(this.abort.signal)
      .catch(() => this.options.log("runtime-update-check pass failed"))
      .finally(() => {
        if (this.running !== run) return;
        this.running = undefined;
        this.cancelTimer = (this.options.schedule ?? defaultSchedule)(() => void this.tick(), TICK_MS);
      });
    this.running = run;
    return run;
  }

  private keys(): Map<string, Pick<ArtifactKey, "source" | "artifact"> & { channels: Set<ArtifactKey["channel"]> }> {
    const keys = new Map<string, Pick<ArtifactKey, "source" | "artifact"> & { channels: Set<ArtifactKey["channel"]> }>();
    for (const { source, artifact, channel } of this.options.wanted()) {
      const id = `${source}\0${artifact}`;
      const key = keys.get(id) ?? { source, artifact, channels: new Set() };
      key.channels.add(channel);
      keys.set(id, key);
    }
    return keys;
  }

  private jitter(min: number, max: number): number {
    return min + Math.floor(this.random() * (max - min));
  }

  private lastRequestAt(source: string, artifact: string): number | undefined {
    return this.options.db.query<{ lastRequestAt: number }, [string, string, string, string]>(
      `SELECT lastRequestAt FROM bosun_runtime_update_requests
       WHERE account = ? AND machine = ? AND source = ? AND artifact = ?`,
    ).get(this.options.account, this.options.machine, source, artifact)?.lastRequestAt;
  }

  private dueAt(id: string, source: string, artifact: string): number {
    const { db, account, machine, now } = this.options;
    const last = this.lastRequestAt(source, artifact);
    let first = this.first.get(id);
    if (!first) {
      first = {
        after: now() + this.jitter(FIRST_REQUEST_MIN_MS, FIRST_REQUEST_MAX_MS),
        spaced: last === undefined ? 0 : last + REQUEST_SPACING_MS + this.jitter(0, REQUEST_JITTER_MS),
      };
      this.first.set(id, first);
    }
    const next = db.query<{ nextAt: number | null }, [string, string, string, string]>(
      `SELECT MAX(nextAt) AS nextAt FROM bosun_runtime_update_latest
       WHERE account = ? AND machine = ? AND source = ? AND artifact = ?`,
    ).get(account, machine, source, artifact)?.nextAt;
    // A cached row carries the schedule, back-off included, only while it reflects the latest claim. Without one, or
    // after an unsettled claim (abort/restart before settle), the per-artifact spacing still holds.
    const scheduled = next !== null && next !== undefined && (last === undefined || next > last)
      ? next : Math.max(first.spaced, last === undefined ? 0 : last + REQUEST_SPACING_MS);
    return Math.max(first.after, scheduled);
  }

  /** Claim the request in one transaction: checks still effective, the key not just asked, the hour not full. */
  private claim(source: string, artifact: string): { generation: number; at: number } | undefined {
    const { db, account, machine } = this.options;
    return db.transaction(() => {
      const generation = this.options.generation();
      if (generation === undefined) return;
      const at = this.options.now();
      db.run("DELETE FROM bosun_runtime_update_budget WHERE at <= ?", [at - HOUR]);
      db.run("DELETE FROM bosun_runtime_update_requests WHERE lastRequestAt < ?", [at - REQUEST_SPACING_MS]);
      const used = db.query<{ used: number }, [string, string]>(
        "SELECT COUNT(*) AS used FROM bosun_runtime_update_budget WHERE account = ? AND machine = ?",
      ).get(account, machine)!.used;
      if (used >= MAX_REQUESTS_PER_HOUR) return;
      db.run("INSERT INTO bosun_runtime_update_budget (account, machine, at) VALUES (?, ?, ?)", [account, machine, at]);
      db.run(`INSERT INTO bosun_runtime_update_requests (account, machine, source, artifact, lastRequestAt)
        VALUES (?, ?, ?, ?, ?) ON CONFLICT (account, machine, source, artifact)
        DO UPDATE SET lastRequestAt = excluded.lastRequestAt`, [account, machine, source, artifact, at]);
      return { generation, at };
    }).immediate();
  }

  /** The generation fence: a response from before a disable or an enable is discarded. */
  private settle(key: Pick<ArtifactKey, "source" | "artifact">, channels: ReadonlySet<ArtifactKey["channel"]>,
    claim: { generation: number; at: number }, result: LookupResult): boolean {
    const { db, account, machine } = this.options;
    return db.transaction(() => {
      if (this.options.generation() !== claim.generation) return false;
      const now = this.options.now();
      for (const channel of channels) {
        const previous = this.cached({ ...key, channel });
        const found = result.status === "200" ? result.versions[channel] : undefined;
        const failures = found ? 0 : (previous?.failures ?? 0) + 1;
        // A request that succeeded is never repeated within the spacing; a failed one backs off, doubling to a day.
        const nextAt = result.status === "200"
          ? claim.at + REQUEST_SPACING_MS + this.jitter(0, REQUEST_JITTER_MS)
          : Math.max(now, claim.at) + Math.min(MAX_BACKOFF_MS, Math.max(2 ** (failures - 1) * HOUR, result.retryAfterMs ?? 0));
        db.run(`INSERT INTO bosun_runtime_update_latest
          (account, machine, source, artifact, channel, latest, okAt, failures, nextAt, generation)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT (account, machine, source, artifact, channel) DO UPDATE SET latest = excluded.latest,
            okAt = excluded.okAt, failures = excluded.failures, nextAt = excluded.nextAt, generation = excluded.generation`,
        [account, machine, key.source, key.artifact, channel, found ?? previous?.latest ?? null,
          found ? now : previous?.okAt ?? null, failures, nextAt, claim.generation]);
      }
      return true;
    }).immediate();
  }

  private async pass(signal: AbortSignal): Promise<void> {
    for (const id of this.keys().keys()) {
      if (signal.aborted || this.options.generation() === undefined) return;
      // Eligibility is established again right before each request: the last one may have taken a while.
      const key = this.keys().get(id);
      if (!key || this.options.now() < this.dueAt(id, key.source, key.artifact)) continue;
      const claim = this.claim(key.source, key.artifact);
      if (!claim) continue;
      const result = await lookupLatest(this.fetcher, key, signal, {
        now: this.options.now, ...(this.options.timeoutMs && { timeoutMs: this.options.timeoutMs }),
      });
      if (signal.aborted) return;
      this.options.log(`runtime-update-check source=${key.source} status=${result.status}`);
      if (this.settle(key, key.channels, claim, result)) this.options.changed();
    }
  }
}
