// Latest rate-limit state per (account, window), fed by the adapters and probes.
//
// Sources (protocol §10 "Usage", #116 "Runtime sources"):
// - Claude adapter: SDK `rate_limit_event` → `AdapterSink.quota` (window = `rateLimitType`).
// - Codex adapter: `account/rateLimits/updated` → `AdapterSink.quota` (window = `<limitId>:primary|secondary`).
// - Codex probe: `account/rateLimits/read` (has `windowDurationMins`), Codex session logs (`token_count`).
// - Fallback: the limit error text, parsed for the reset time only (./reset-text.ts).
import { resetSeconds } from "../adapters/failures.ts";
import { runtimeLimitIsCurrent } from "@bosun/identity";
import type { QuotaSnapshot } from "../adapters/types.ts";
import type { RuntimeId } from "../runtimes.ts";
import { parseResetTime } from "./reset-text.ts";
import type { AccountLimit, LimitWindow, RateLimitState } from "./types.ts";

/** Map a runtime's window label (and length, when known) to the #116 window enum. */
export function mapWindow(runtime: RuntimeId, native: string | null, windowMinutes: number | null = null): LimitWindow {
  if (windowMinutes !== null) {
    if (windowMinutes === 300) return "five_hour";
    if (windowMinutes === 10_080) return "weekly";
  }
  if (!native) return "unknown";
  const label = native.toLowerCase();
  if (runtime === "claude") {
    if (label === "five_hour") return "five_hour";
    if (label.startsWith("seven_day")) return "weekly";
    return "unknown";
  }
  if (runtime === "codex") {
    const part = label.slice(label.lastIndexOf(":") + 1);
    if (part === "primary") return "primary";
    if (part === "secondary") return "secondary";
  }
  return "unknown";
}

export interface RateLimitObservation {
  account: string;
  runtime: RuntimeId;
  native: string | null;
  status: RateLimitState["status"];
  utilization: number | null;
  resetAt: number | null;
  windowMinutes?: number | null;
  source: RateLimitState["source"];
  at: number;
}

function keyOf(account: string, native: string): string {
  return `${account}\0${native}`;
}

const CODEX_ACCOUNT_BLOCK = "account";
const CODEX_SPEND_CONTROL = "spend_control";

/** Native rollouts can write a cached pre-reset window into a later token_count entry. */
export function acceptsRateLimitObservation(previous: RateLimitObservation, next: RateLimitObservation): boolean {
  const olderLogWindow = (log: RateLimitObservation, current: RateLimitObservation) =>
    log.source === "session_log" && log.resetAt !== null && current.resetAt !== null &&
    log.resetAt < current.resetAt && current.resetAt > log.at &&
    (log.windowMinutes == null || current.windowMinutes == null || log.windowMinutes === current.windowMinutes);
  if (next.runtime === "codex" && previous.runtime === "codex" && next.account === previous.account && next.native === previous.native) {
    if (olderLogWindow(next, previous)) return false;
    if (next.status !== "rejected" && olderLogWindow(previous, next)) return true;
  }
  return next.at >= previous.at;
}

function codexWindowExplainsBlock(window: RateLimitObservation, blockAt: number): boolean {
  return window.runtime === "codex" && window.status === "rejected" &&
    /(?:^|:)(?:primary|secondary)$/.test(window.native ?? "") &&
    runtimeLimitIsCurrent({ resetAt: window.resetAt, observedAt: window.at }, Math.max(blockAt, window.at));
}

/**
 * Merge rules:
 * - one entry per (account, native window); a newer observation (`at`) replaces an older one, an older
 *   one is ignored, allowing for cached Codex session snapshots after rollover;
 * - an observation that lacks `resetAt`, `utilization` or `windowMinutes` keeps the previous value for
 *   the same window while that previous reset is still in the future;
 * - error-text resets never override a structured reset that is still ahead.
 */
export class RateLimitBook {
  private readonly entries = new Map<string, RateLimitState>();

  constructor(initial: readonly RateLimitState[] = []) {
    for (const state of initial) this.entries.set(keyOf(state.account, state.native), state);
    for (const state of initial) {
      if (state.runtime === "codex" && state.native === CODEX_ACCOUNT_BLOCK) this.clearExplainedCodexBlock(state.account);
    }
  }

  /** A fresh account probe supersedes old probe windows that it no longer reports. */
  replaceProbeWindows(runtime: RuntimeId, account: string, observations: readonly RateLimitObservation[]): void {
    const reported = new Set(observations.filter(obs => obs.runtime === runtime && obs.account === account)
      .map(obs => obs.native ?? "unknown"));
    for (const [key, state] of this.entries) {
      // Omitted account flags are inconclusive. An explicit observation or normal expiry clears them.
      if (state.source === "probe" && state.runtime === runtime && state.account === account && !reported.has(state.native) &&
          !(runtime === "codex" && (state.native === CODEX_ACCOUNT_BLOCK || state.native === CODEX_SPEND_CONTROL))) {
        this.entries.delete(key);
      }
    }
  }

  /** Feed an observation. Returns true if it changed the book. */
  observe(obs: RateLimitObservation): boolean {
    const native = obs.native ?? "unknown";
    const key = keyOf(obs.account, native);
    const previous = this.entries.get(key);
    if (previous && !acceptsRateLimitObservation(previous, obs)) return false;
    const carry = previous && previous.resetAt !== null && previous.resetAt > obs.at &&
      (obs.resetAt === null || obs.resetAt === previous.resetAt) ? previous : undefined;
    const resetAt = obs.resetAt ?? carry?.resetAt ?? null;
    const windowMinutes = obs.windowMinutes ?? previous?.windowMinutes ?? null;
    // Claude's metadata probe measures usage. Preserve a live rejection for the same window.
    const liveClaudeBlock = obs.runtime === "claude" && obs.source === "probe" &&
      carry?.source === "event" && carry.status === "rejected";
    const status = liveClaudeBlock ? "rejected" : obs.status;
    const next: RateLimitState = {
      account: obs.account,
      runtime: obs.runtime,
      window: mapWindow(obs.runtime, native, windowMinutes),
      native,
      status,
      utilization: obs.utilization ?? carry?.utilization ?? null,
      resetAt,
      windowMinutes,
      limited: status === "rejected" && (resetAt === null || resetAt > obs.at),
      source: liveClaudeBlock ? "event" : obs.source,
      at: obs.at,
    };
    this.entries.set(key, next);
    if (next.runtime === "codex" && next.native !== CODEX_SPEND_CONTROL) this.clearExplainedCodexBlock(next.account);
    return true;
  }

  private clearExplainedCodexBlock(account: string): void {
    const key = keyOf(account, CODEX_ACCOUNT_BLOCK);
    const block = this.entries.get(key);
    if (block?.status !== "rejected") return;
    for (const state of this.entries.values()) {
      if (state.account === account && codexWindowExplainsBlock(state, block.at)) {
        this.entries.delete(key);
        return;
      }
    }
  }

  /** Adapter quota event (`AdapterSink.quota`) for a known account. */
  observeQuota(account: string, snapshot: QuotaSnapshot): boolean {
    return this.observe({
      account,
      runtime: snapshot.runtime,
      native: snapshot.window,
      status: snapshot.status,
      utilization: snapshot.utilization,
      resetAt: snapshot.resetsAt,
      ...(snapshot.windowMinutes !== undefined && { windowMinutes: snapshot.windowMinutes }),
      source: "event",
      at: snapshot.at,
    });
  }

  /**
   * Limit error text without a structured reset (e.g. Claude "You've hit your limit · resets 6pm (Asia/Tokyo)").
   * Marks the window rejected with the parsed reset time. Returns the reset time used, or null.
   */
  observeLimitText(
    account: string,
    runtime: RuntimeId,
    text: string,
    at: number,
    options: { native?: string | null; timeZone?: string } = {},
  ): number | null {
    // A structured, still-pending reset for this account always wins over text.
    for (const state of this.entries.values()) {
      if (state.account !== account || state.source === "error_text") continue;
      if (state.status === "rejected" && state.resetAt !== null && state.resetAt > at) {
        if (!options.native || state.native === options.native) return state.resetAt;
      }
    }
    const resetAt = parseResetTime(text, at, options.timeZone);
    this.observe({
      account,
      runtime,
      native: options.native ?? "unknown",
      status: "rejected",
      utilization: null,
      resetAt,
      source: "error_text",
      at,
    });
    return resetAt;
  }

  /** Re-evaluate both the balance and block at the observation's expiry. */
  list(now: number): RateLimitState[] {
    return [...this.entries.values()]
      .map((state) => {
        const current = runtimeLimitIsCurrent({ resetAt: state.resetAt, observedAt: state.at }, now);
        return current ? state : { ...state, limited: false, utilization: null };
      })
      .sort((a, b) => a.account.localeCompare(b.account) || a.native.localeCompare(b.native));
  }

  /** #116 §6: per account, the limiting window with the latest reset (null when not limited). */
  accountLimits(now: number): AccountLimit[] {
    const byAccount = new Map<string, AccountLimit>();
    for (const state of this.list(now)) {
      const current = byAccount.get(state.account) ?? { account: state.account, runtime: state.runtime, limited: null };
      if (state.limited) {
        const prev = current.limited;
        const later = prev === null || (prev.resetAt !== null && (state.resetAt === null || state.resetAt > prev.resetAt));
        if (later) current.limited = { window: state.window, resetAt: state.resetAt };
      }
      byAccount.set(state.account, current);
    }
    return [...byAccount.values()];
  }

  /** Drop entries older than `maxAgeMs` whose reset has passed. */
  prune(now: number, maxAgeMs: number): void {
    for (const [key, state] of this.entries) {
      if (now - state.at > maxAgeMs && (state.resetAt === null || state.resetAt <= now)) this.entries.delete(key);
    }
  }

  toJSON(): RateLimitState[] {
    return [...this.entries.values()];
  }
}

/** Shape of `account/rateLimits/read` / `token_count.rate_limits` windows (camelCase or snake_case). */
interface CodexWindowLike {
  usedPercent?: unknown;
  used_percent?: unknown;
  windowDurationMins?: unknown;
  window_minutes?: unknown;
  resetsAt?: unknown;
  resets_at?: unknown;
}

const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

/**
 * Observations from a Codex rate-limit object: `account/rateLimits/read` → `rateLimits`, or a session
 * log `token_count.rate_limits`. `resetsAt` is in seconds.
 */
export function codexRateLimitObservations(
  account: string,
  raw: unknown,
  at: number,
  source: RateLimitState["source"],
  bucket?: string,
): RateLimitObservation[] {
  if (raw === null || typeof raw !== "object") return [];
  const limits = raw as Record<string, unknown>;
  const limitId = bucket ?? (typeof limits.limitId === "string" ? limits.limitId : typeof limits.limit_id === "string" ? limits.limit_id : null);
  const out: RateLimitObservation[] = [];
  for (const name of ["primary", "secondary"] as const) {
    const w = limits[name] as CodexWindowLike | null | undefined;
    if (!w || typeof w !== "object") continue;
    const percent = num(w.usedPercent ?? w.used_percent);
    if (percent === null || percent < 0) continue;
    const resetAt = resetSeconds(w.resetsAt ?? w.resets_at) || null;
    const minutes = num(w.windowDurationMins ?? w.window_minutes);
    out.push({
      account,
      runtime: "codex",
      native: limitId ? `${limitId}:${name}` : name,
      status: percent >= 100 ? "rejected" : percent >= 85 ? "allowed_warning" : "allowed",
      utilization: Math.min(1, Math.max(0, percent / 100)),
      resetAt,
      windowMinutes: minutes !== null && Number.isSafeInteger(minutes) && minutes > 0 ? minutes : null,
      source,
      at,
    });
  }
  return out;
}


function codexObject(raw: unknown): Record<string, unknown> | null {
  return raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : null;
}

function codexBuckets(limits: Record<string, unknown>) {
  return Object.entries(codexObject(limits.rateLimitsByLimitId) ?? {})
    .filter((entry): entry is [string, Record<string, unknown>] => codexObject(entry[1]) !== null);
}

export function codexSpendControl(limits: Record<string, unknown>): boolean | null {
  const flags = [limits, codexObject(limits.rateLimits), ...codexBuckets(limits).map(([, bucket]) => bucket)];
  return flags.some(flag => flag?.spendControlReached === true) ? true
    : flags.some(flag => flag?.spendControlReached === false) ? false : null;
}

/** Read responses prefer keyed buckets. Spend restrictions without a window remain account-wide observations. */
export function codexProbeObservations(account: string, limits: Record<string, unknown>, at: number): RateLimitObservation[] {
  const buckets = codexBuckets(limits);
  const legacy = codexObject(limits.rateLimits);
  // Some versions send only per-model buckets in the map. The explicitly
  // account-wide snapshot still applies unless the same key is in the map.
  if (buckets.length && legacy?.limitId === "codex" && !buckets.some(([id]) => id === "codex")) {
    buckets.push(["codex", legacy]);
  }
  const windows = buckets.length
    ? buckets.flatMap(([bucket, raw]) => codexRateLimitObservations(account, raw, at, "probe", bucket))
    : codexRateLimitObservations(account, legacy, at, "probe");

  const snapshots = [limits, legacy, ...buckets.map(([, raw]) => raw)];
  const unscopedBlock = !windows.some(window => codexWindowExplainsBlock(window, at)) &&
    (limits.ordinaryUsageAllowed === false || snapshots.some((s) => typeof s?.rateLimitReachedType === "string"));
  const accountStatus = unscopedBlock ? "rejected" : limits.ordinaryUsageAllowed === true ? "allowed" : null;
  if (accountStatus) windows.push({
    account, runtime: "codex", native: CODEX_ACCOUNT_BLOCK, status: accountStatus,
    utilization: null, resetAt: null, windowMinutes: null, source: "probe", at,
  });
  const spend = codexSpendControl(limits);
  if (spend !== null) windows.push({
    account, runtime: "codex", native: CODEX_SPEND_CONTROL, status: spend ? "rejected" : "allowed",
    utilization: null, resetAt: null, source: "probe", at,
  });
  return windows;
}
