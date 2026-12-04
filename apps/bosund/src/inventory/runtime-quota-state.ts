import { runtimeQuotaAccountAlias, runtimeQuotaWindowId } from "@bosun/identity";
import { canonicalBytes } from "@bosun/crypto";
import {
  compareClaudeQuotaWindows, MAX_CLAUDE_QUOTA_WINDOWS, MAX_RUNTIME_QUOTA_BYTES, readRuntimeQuota, RUNTIME_QUOTA_FRESHNESS_MS,
  type RuntimeQuotaSnapshot,
} from "@bosun/protocol";
import type { NativeClaudeQuota, NativeClaudeQuotaWindow, NativeRuntimeQuota } from "./runtime-quota-native.ts";

type CurrentClaudeQuota = Omit<NativeClaudeQuota, "observedAt"> & { metadataObservedAt: number | null };
export type CurrentRuntimeQuota = Omit<NativeRuntimeQuota, "claude"> & { claude?: CurrentClaudeQuota };

export function freshQuotaTime(observedAt: number, now: number): boolean {
  return Number.isSafeInteger(observedAt) && observedAt > 0 && observedAt <= now &&
    now - observedAt < RUNTIME_QUOTA_FRESHNESS_MS;
}

/** Reuse the normative drop order for both the extension and the complete sealed envelope. */
export function fitRuntimeQuota(
  snapshot: RuntimeQuotaSnapshot | undefined, fits: (candidate: RuntimeQuotaSnapshot) => boolean,
): RuntimeQuotaSnapshot | undefined {
  if (!snapshot) return;
  const candidate = { ...snapshot };
  if (candidate.claude) candidate.claude = { ...candidate.claude, windows: [...candidate.claude.windows] };
  while (candidate.claude || candidate.codex) {
    if (fits(candidate)) return candidate;
    const windows = candidate.claude?.windows;
    // Canonical order puts unresolved windows last, followed by identifiable scoped windows.
    if (windows?.length && windows.at(-1)!.scope.kind !== "account") windows.pop();
    else if (candidate.claude) delete candidate.claude;
    else delete candidate.codex;
  }
}

function freshClaudeWindow(window: NativeClaudeQuotaWindow, now: number): boolean {
  return freshQuotaTime(window.observedAt, now) && (window.resetAt === null || window.resetAt > now);
}

function combineClaudeWindow(first: NativeClaudeQuotaWindow, second: NativeClaudeQuotaWindow): NativeClaudeQuotaWindow {
  const [older, newer] = first.observedAt <= second.observedAt ? [first, second] : [second, first];
  if (newer.resetAt !== null && newer.resetAt !== older.resetAt) return newer;
  // A measurement and a live status can describe the same window at different times.
  const { remaining, resetAt, blocked } = newer;
  const combined = {
    remaining: remaining ?? older.remaining,
    resetAt: resetAt ?? older.resetAt,
    blocked: blocked ?? older.blocked,
  };
  const retainedOlder = remaining !== combined.remaining || resetAt !== combined.resetAt || blocked !== combined.blocked;
  return { ...newer, ...combined, observedAt: retainedOlder ? older.observedAt : newer.observedAt };
}

export function currentClaudeQuota(
  account: string, probe: NativeClaudeQuota | undefined, events: Iterable<NativeClaudeQuotaWindow>, now: number,
): CurrentClaudeQuota | undefined {
  const windows = new Map<string, NativeClaudeQuotaWindow>();
  const boundProbe = probe?.account === account ? probe : undefined;
  const metadata = boundProbe && freshQuotaTime(boundProbe.observedAt, now) ? boundProbe : undefined;
  for (const window of boundProbe?.windows ?? []) {
    if (freshClaudeWindow(window, now)) windows.set(window.id, window);
  }
  for (const event of events) {
    if (!freshClaudeWindow(event, now)) continue;
    const previous = windows.get(event.id);
    windows.set(event.id, previous ? combineClaudeWindow(previous, event) : event);
  }
  const plan = metadata?.plan ?? null;
  const extraUsage = metadata?.extraUsage ?? null;
  if (!windows.size && plan === null && extraUsage === null) return undefined;
  const metadataObservedAt = metadata && (plan !== null || extraUsage !== null) ? metadata.observedAt : null;
  return { account, metadataObservedAt, plan, windows: [...windows.values()], extraUsage };
}

export function sealableRuntimeQuota(native: CurrentRuntimeQuota, secret: Uint8Array, at: number): RuntimeQuotaSnapshot | undefined {
  const root: RuntimeQuotaSnapshot = { v: 1 };
  if (native.codex) {
    root.codex = { ...native.codex, account: runtimeQuotaAccountAlias(secret, "codex", native.codex.account) };
  }
  if (native.claude) {
    const { account: localAccount, windows, metadataObservedAt, ...metadata } = native.claude;
    const account = runtimeQuotaAccountAlias(secret, "claude", localAccount);
    const projected = windows.map(({ id, observedAt, ...window }) => ({
      observedAt, window: { ...window, id: runtimeQuotaWindowId(secret, account, id) },
    })).sort((a, b) => compareClaudeQuotaWindows(a.window, b.window)).slice(0, MAX_CLAUDE_QUOTA_WINDOWS);
    const observedAt = Math.min(metadataObservedAt ?? Infinity, ...projected.map(row => row.observedAt));
    root.claude = { ...metadata, account, observedAt, windows: projected.map(({ window }) => window) };
  }
  const fitting = fitRuntimeQuota(root, candidate => canonicalBytes(candidate).length <= MAX_RUNTIME_QUOTA_BYTES);
  return readRuntimeQuota(fitting, at);
}
