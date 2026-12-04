// Pure helpers for the live quota view, kept free of the nsh view code so the mobile limits model
// and its tests can import them without loading a component.
import type { RuntimeLimitSummary } from "@bosun/identity";

export const notices = {
  reported: "",
  offline: "机器离线，当前额度不可用",
  presence_unknown: "在线状态未知，当前额度不可用",
  inventory_unknown: "尚未收到运行时清单",
  no_runtime: "清单中没有符合筛选条件的运行时",
};

const WINDOW_MINUTES: Record<string, number> = { five_hour: 300, weekly: 10080 };

/** Where an even pace would be now (what would be left if the window were used evenly), from the
 * reported reset and the window's known length; null when either is missing. */
export function pace(limit: RuntimeLimitSummary, now: number): number | null {
  const minutes = WINDOW_MINUTES[limit.window];
  if (!minutes || limit.resetAt === null || limit.remaining === null) return null;
  return Math.min(1, Math.max(0, (limit.resetAt - now) / (minutes * 60_000)));
}
