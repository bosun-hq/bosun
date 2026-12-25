// The usage of a year as weeks of days, for the calendar on the usage page.
import { shiftUsageDay, USAGE_CALENDAR_WEEKS } from "@bosun/identity";
import type { UsageCalendarDay } from "../types.ts";
import { formatMoney } from "./format.ts";

export type HeatMetric = "tokens" | "requests" | "costUsd";
export interface HeatDay { day: string; level: 0 | 1 | 2 | 3 | 4; label: string }
export interface HeatWeek { start: string; month: string; days: (HeatDay | null)[] }

/** Weeks start on Monday and end with the one of `today`. Day strings throughout, so summer time and new year don't matter. */
export function usageHeatmap(days: readonly UsageCalendarDay[], today: string, metric: HeatMetric): HeatWeek[] {
  const weekday = (new Date(`${today}T00:00:00Z`).getUTCDay() + 6) % 7;
  const start = shiftUsageDay(today, -(USAGE_CALENDAR_WEEKS - 1) * 7 - weekday);
  const shown = new Map(days.filter(d => d.day >= start && d.day <= today).map(d => [d.day, d]));
  if (!shown.size) return [];
  // By rank, so that one exceptional day does not wash out the rest of the year.
  const sorted = [...shown.values()].map(d => d[metric]).filter(n => n > 0).sort((a, b) => a - b);
  const steps = [1, 2, 3].map(q => sorted[Math.floor(sorted.length * q / 4)] ?? Infinity);
  const cell = (day: string): HeatDay | null => {
    const usage = shown.get(day);
    if (!usage) return null;
    const n = usage[metric];
    const unpriced = metric === "costUsd" && usage.unpriced > 0 && usage.unpriced >= usage.requests;
    const value = unpriced ? "未定价" : metric === "costUsd" ? formatMoney(n)
      : `${Math.round(n).toLocaleString("en-US")}${metric === "tokens" ? " token" : " 次请求"}`;
    const partial = !unpriced && (usage.partial || (metric === "costUsd" && usage.unpriced > 0));
    return {
      day, label: `${day} · ${value}${partial ? " · 部分" : ""}`,
      level: (n > 0 ? 1 + steps.filter(step => n >= step).length : 0) as HeatDay["level"],
    };
  };
  return Array.from({ length: USAGE_CALENDAR_WEEKS }, (_, i) => {
    const monday = shiftUsageDay(start, i * 7);
    const dates = Array.from({ length: 7 }, (_, j) => shiftUsageDay(monday, j));
    // The name of a month needs the width of two columns.
    const first = dates.find(day => day.endsWith("-01") && day <= today) ?? (i === 0 && Number(monday.slice(8)) <= 15 ? monday : undefined);
    return { start: monday, month: first && i < USAGE_CALENDAR_WEEKS - 1 ? `${Number(first.slice(5, 7))}月` : "", days: dates.map(cell) };
  });
}
