import { compactNumber, formatMoney, type RuntimeLabel, type UsageBucket, type UsageMetric } from "@bosun/client-core";

export function metricValue(amount: number | null, metric: UsageMetric): string {
  if (amount === null) return "—";
  return metric === "cost" ? formatMoney(amount) : compactNumber(amount);
}

/** The sum over buckets and runtimes, or null when they hold usage but no price for any of it. */
export function metricSum(buckets: readonly UsageBucket[], runtimes: readonly RuntimeLabel[], metric: UsageMetric): number | null {
  let sum = 0;
  let priced = false;
  let used = false;
  for (const b of buckets) {
    for (const rt of runtimes) {
      const value = (metric === "cost" ? b.byRuntimeCost : b.byRuntimeTokens)[rt];
      sum += value ?? 0;
      priced ||= value !== undefined;
      used ||= (b.byRuntimeTokens[rt] ?? 0) > 0;
    }
  }
  return priced || !used ? sum : null;
}

/** The full figure of a bucket for a tooltip, and whether part of it has no price. */
export function exactValue(bucket: UsageBucket, runtimes: readonly RuntimeLabel[], metric: UsageMetric): string {
  if (bucket.missing) return "暂无数据";
  const amount = metricSum([bucket], runtimes, metric);
  if (amount === null) return "未定价";
  if (metric === "tokens") return `${Math.round(amount).toLocaleString("en-US")} token`;
  const partial = runtimes.some(rt => (bucket.byRuntimeUnpriced?.[rt] ?? 0) > 0);
  return formatMoney(amount) + (partial ? " · 部分" : "");
}

/** Zero and up to four clean steps that reach the largest value. */
export function axisTicks(max: number): number[] {
  if (!(max > 0)) return [0, 1];
  const power = 10 ** Math.floor(Math.log10(max / 4));
  const step = [1, 2, 2.5, 5, 10].map(k => k * power).find(s => s >= max / 4)!;
  return Array.from({ length: Math.ceil(max / step - 1e-9) + 1 }, (_, i) => i * step);
}

export function axisLabel(value: number): string {
  if (value >= 1000) return compactNumber(value);
  return String(Number(value.toPrecision(3)));
}

/** Evenly spread positions of at most `count` labels, with the first and the last. */
export function labelSlots(length: number, count: number): number[] {
  if (length <= count) return Array.from({ length }, (_, i) => i);
  return Array.from({ length: count }, (_, i) => Math.round((i * (length - 1)) / (count - 1)));
}
