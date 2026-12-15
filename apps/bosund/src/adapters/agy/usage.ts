// `agy usage --json`, the Antigravity CLI's documented noninteractive quota command:
// structured per-model-group quota windows plus
// backward-compatible `nativeUsage` readings.
import { LIMIT_WINDOWS, type RuntimeQuotaGroup, type RuntimeQuotaWindow, type RuntimeSummary } from "@bosun/identity";

type Reading = NonNullable<RuntimeSummary["nativeUsage"]>[number];
type LimitWindow = RuntimeQuotaWindow["window"];

const FIVE_HOUR_MS = 5 * 3_600_000;
const WEEKLY_MS = 7 * 86_400_000;
/** Not-started slack: an untouched window's reset_time slides at observedAt + windowLength (±120s). */
export const AGY_NOT_STARTED_SLACK_MS = 120_000;

/**
 * Exact turn counters inspected by the `usage_turned` zero-turn circuit breaker
 * to guarantee quota queries never consume a model turn.
 */
export const AGY_USAGE_TOKEN_COUNTERS = [
  "input_tokens",
  "output_tokens",
  "thinking_tokens",
  "cache_read_tokens",
  "total_tokens",
] as const;

const object = (value: unknown): Record<string, unknown> => value && typeof value === "object" && !Array.isArray(value)
  ? value as Record<string, unknown> : {};
const amount = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;

/**
 * Zero-turn circuit breaker (`usage_turned`): inspects top-level `num_turns` and
 * `usage.{input_tokens, output_tokens, thinking_tokens, cache_read_tokens, total_tokens}`
 * whenever present in the JSON envelope. Returns the offending counter map if any counter
 * is non-zero or malformed so a prompt-consuming response is never treated as a valid free `/usage` query.
 */
export function agyUsageTurned(raw: unknown): Record<string, unknown> | null {
  const root = object(raw);
  let tripped = false;
  const counters: Record<string, unknown> = {};
  if (Object.hasOwn(root, "num_turns") && root.num_turns !== undefined) {
    counters.num_turns = root.num_turns;
    if (typeof root.num_turns !== "number" || !Number.isFinite(root.num_turns) || root.num_turns !== 0) {
      tripped = true;
    }
  }
  if (Object.hasOwn(root, "usage") && root.usage !== undefined) {
    if (root.usage === null || typeof root.usage !== "object" || Array.isArray(root.usage)) {
      counters.usage = "invalid";
      tripped = true;
    } else {
      const usage = root.usage as Record<string, unknown>;
      for (const field of AGY_USAGE_TOKEN_COUNTERS) {
        if (!Object.hasOwn(usage, field) || usage[field] === undefined) continue;
        counters[field] = usage[field];
        const value = usage[field];
        if (typeof value !== "number" || !Number.isFinite(value) || value !== 0) {
          tripped = true;
        }
      }
    }
  }
  return tripped ? counters : null;
}

function isErrorStatus(root: Record<string, unknown>): boolean {
  return typeof root.status === "string" && root.status.trim().toUpperCase() !== "SUCCESS";
}

function sharedBucketPrefix(buckets: readonly unknown[]): string | null {
  const prefixes: string[] = [];
  for (const entry of buckets) {
    const id = object(entry).id;
    if (typeof id !== "string") continue;
    const dash = id.indexOf("-");
    if (dash <= 0) continue;
    prefixes.push(id.slice(0, dash).toLowerCase());
  }
  if (!prefixes.length) return null;
  const first = prefixes[0]!;
  return prefixes.every(prefix => prefix === first) ? first : null;
}

function normalizeGroupIdentity(
  rawName: unknown,
  buckets: readonly unknown[],
  index: number,
  seenKeys: Set<string>,
): { key: string; label: string } {
  const trimmed = typeof rawName === "string" ? rawName.trim() : "";
  const prefix = sharedBucketPrefix(buckets);
  let key: string;
  let label: string;
  if (/gemini/i.test(trimmed) || (!trimmed && prefix === "gemini") || prefix === "gemini") {
    key = "gemini";
    label = "Gemini 模型";
  } else if (/(?:claude|gpt|3p|third)/i.test(trimmed) || prefix === "3p") {
    key = "3p";
    label = "Claude & GPT 模型";
  } else {
    label = trimmed ? trimmed.slice(0, 48) : `模型组 ${index + 1}`;
    const slug = (trimmed || prefix || "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 48);
    key = slug || `group-${index + 1}`;
  }
  if (seenKeys.has(key)) {
    key = `${key.slice(0, 56)}-${index + 1}`;
  }
  seenKeys.add(key);
  return { key, label };
}

function normalizeBucketWindow(bucket: Record<string, unknown>): { window: LimitWindow; lengthMs: number | null } {
  let token = typeof bucket.window === "string" ? bucket.window.trim().toLowerCase() : "";
  if (!token && typeof bucket.id === "string") {
    const dash = bucket.id.lastIndexOf("-");
    if (dash >= 0) token = bucket.id.slice(dash + 1).trim().toLowerCase();
  }
  switch (token) {
    case "5h":
    case "5_hour":
    case "five_hour":
    case "session":
      return { window: "five_hour", lengthMs: FIVE_HOUR_MS };
    case "weekly":
    case "7d":
    case "seven_day":
    case "week":
      return { window: "weekly", lengthMs: WEEKLY_MS };
    case "primary":
      return { window: "primary", lengthMs: null };
    case "secondary":
      return { window: "secondary", lengthMs: null };
    default:
      return { window: "unknown", lengthMs: null };
  }
}

const windowOrder = (window: LimitWindow): number => {
  const idx = LIMIT_WINDOWS.indexOf(window);
  return idx < 0 ? LIMIT_WINDOWS.length : idx;
};

/**
 * Parse `agy usage --json` output into structured per-model-group quota windows.
 * Enforces the zero-turn circuit breaker and `notStarted` sliding-window detection.
 */
export function agyQuotaGroups(raw: unknown, at: number): RuntimeQuotaGroup[] {
  const root = object(raw);
  if (agyUsageTurned(root) || isErrorStatus(root)) return [];
  const data = object(object(root.command).data);
  if (!Array.isArray(data.groups)) return [];
  const seenKeys = new Set<string>();
  const groups: RuntimeQuotaGroup[] = [];
  for (const [index, value] of data.groups.slice(0, 16).entries()) {
    const group = object(value);
    if (!Array.isArray(group.buckets)) continue;
    const seenWindows = new Set<LimitWindow>();
    const windows: RuntimeQuotaWindow[] = [];
    for (const entry of group.buckets.slice(0, 16)) {
      const bucket = object(entry);
      const fraction = bucket.remaining_fraction;
      if (!amount(fraction) || fraction > 1) continue;
      const { window, lengthMs } = normalizeBucketWindow(bucket);
      if (seenWindows.has(window)) continue;
      seenWindows.add(window);
      const remaining = Math.min(1, Math.max(0, fraction));
      const limited = remaining <= 0;
      const parsedReset = typeof bucket.reset_time === "string" ? Date.parse(bucket.reset_time) : NaN;
      const resetAt = Number.isSafeInteger(parsedReset) && parsedReset > 0 && parsedReset <= 8.64e15 ? parsedReset : null;
      const notStarted = remaining >= 0.9999 && resetAt !== null && lengthMs !== null &&
        Math.abs((resetAt - at) - lengthMs) <= AGY_NOT_STARTED_SLACK_MS;
      windows.push({
        window,
        remaining,
        resetAt,
        observedAt: at,
        limited,
        ...(notStarted && { notStarted: true as const }),
      });
    }
    if (!windows.length) continue;
    windows.sort((a, b) => windowOrder(a.window) - windowOrder(b.window));
    const { key, label } = normalizeGroupIdentity(group.name, group.buckets, index, seenKeys);
    groups.push({ key, label, windows });
  }
  return groups;
}

export function agyUsageReadings(raw: unknown, at: number): Reading[] {
  const root = object(raw);
  if (agyUsageTurned(root) || isErrorStatus(root)) return [];
  const data = object(object(root.command).data);
  if (!Array.isArray(data.groups)) return [];
  return data.groups.slice(0, 8).flatMap((value, index) => {
    const group = object(value);
    if (!Array.isArray(group.buckets)) return [];
    return group.buckets.slice(0, 8).flatMap((entry, bucketIndex) => {
      const bucket = object(entry);
      const fraction = bucket.remaining_fraction;
      if (!amount(fraction) || fraction > 1) return [];
      const resetAt = typeof bucket.reset_time === "string" ? Date.parse(bucket.reset_time) : NaN;
      const name = (v: unknown, fallback: string) => typeof v === "string" && v.trim() ? v.trim().slice(0, 48) : fallback;
      return [{
        label: name(group.name, `模型组 ${index + 1}`) + " · " + name(bucket.window, `窗口 ${bucketIndex + 1}`) + " 剩余",
        value: Math.round(fraction * 100),
        unit: "%" as const,
        at,
        ...(Number.isSafeInteger(resetAt) && resetAt > 0 && { resetAt }),
      }];
    });
  });
}
