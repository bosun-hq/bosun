// `agy usage --json`, the Antigravity CLI's documented noninteractive quota command: model-group windows as remaining percentages.
import type { RuntimeSummary } from "@bosun/identity";

type Reading = NonNullable<RuntimeSummary["nativeUsage"]>[number];
const object = (value: unknown): Record<string, unknown> => value && typeof value === "object" && !Array.isArray(value)
  ? value as Record<string, unknown> : {};
const amount = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;

export function agyUsageReadings(raw: unknown, at: number): Reading[] {
  const data = object(object(object(raw).command).data);
  if (!Array.isArray(data.groups)) return [];
  return data.groups.slice(0, 8).flatMap((value, index) => {
    const group = object(value);
    if (!Array.isArray(group.buckets)) return [];
    return group.buckets.slice(0, 8).flatMap((entry, bucketIndex) => {
      const bucket = object(entry);
      const fraction = bucket.remaining_fraction;
      if (!amount(fraction) || fraction > 1) return [];
      const resetAt = typeof bucket.reset_time === "string" ? Date.parse(bucket.reset_time) : NaN;
      const name = (value: unknown, fallback: string) => typeof value === "string" && value.trim() ? value.trim().slice(0, 48) : fallback;
      return [{label: name(group.name, `模型组 ${index + 1}`) + " · " + name(bucket.window, `窗口 ${bucketIndex + 1}`) + " 剩余", value: Math.round(fraction * 100),
        unit: "%" as const, at, ...(Number.isFinite(resetAt) && {resetAt})}];
    });
  });
}
