import { shiftUsageDay, USAGE_CALENDAR_WEEKS } from "@bosun/identity";
import type { LiveUsageHistory } from "./usage-history";
import { grouped, money } from "./usageModel";

export const heatMetrics = ["tokens", "requests", "cost"] as const;
export type HeatMetric = typeof heatMetrics[number];

export type HeatDay = { day: string; level: number; label: string };
export type HeatWeek = { start: string; month: string; days: (HeatDay | null)[] };

/** Columns start on Monday. Use day strings throughout, including across DST and year boundaries. */
export function usageHeatmap(report: LiveUsageHistory, metric: HeatMetric): HeatWeek[] {
  const today = report.buckets.at(-1);
  if (!today) return [];
  const weekday = (new Date(today + "T00:00:00Z").getUTCDay() + 6) % 7;
  const start = shiftUsageDay(today, -(USAGE_CALENDAR_WEEKS - 1) * 7 - weekday);
  const covered = new Set(report.days);
  const sums = new Map<string, { tokens: number; cost: number; requests: number; unpriced: number }>();
  for (const row of report.usage) {
    if (row.day < start || row.day > today) continue;
    const sum = sums.get(row.day) ?? { tokens: 0, cost: 0, requests: 0, unpriced: 0 };
    sum.tokens += row.inputTokens + row.outputTokens;
    sum.requests += row.requests;
    sum.cost += row.costUsd;
    sum.unpriced += row.unpriced;
    sums.set(row.day, sum);
  }
  if (!sums.size) return [];
  // Rank nonzero observations so one exceptional day cannot wash out the rest of the year.
  const sorted = [...sums.values()].map(s => s[metric]).filter(n => n > 0).sort((a, b) => a - b);
  const thresholds = [1, 2, 3].map(q => sorted[Math.floor(sorted.length * q / 4)] ?? Infinity);
  const cell = (day: string): HeatDay | null => {
    const sum = sums.get(day);
    if (!sum) return null;
    const n = sum[metric];
    const partial = !covered.has(day) || (metric === "cost" && sum.unpriced > 0);
    const unpriced = metric === "cost" && sum.unpriced === sum.requests;
    const value = unpriced ? "未定价" : metric === "cost" ? money(n) :
      grouped(n) + (metric === "tokens" ? " token" : " 次请求");
    const label = day + " · " + value + (partial && !unpriced ? " · 部分" : "");
    return { day, label, level: n > 0 ? 1 + thresholds.filter(t => n >= t).length : 0 };
  };
  return Array.from({ length: USAGE_CALENDAR_WEEKS }, (_, i) => {
    const monday = shiftUsageDay(start, i * 7);
    const dates = Array.from({ length: 7 }, (_, j) => shiftUsageDay(monday, j));
    const first = dates.find(day => day.endsWith("-01") && day <= today);
    // Leave two columns for a month label at either edge.
    const month = first ?? (i === 0 && Number(monday.slice(8)) <= 15 ? monday : "");
    return { start: monday, month: month && i < USAGE_CALENDAR_WEEKS - 1 ? Number(month.slice(5, 7)) + "月" : "",
      days: dates.map(cell) };
  });
}
