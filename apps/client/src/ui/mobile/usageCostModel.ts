// Mobile-Usage 费用 and token: the figures of the desktop's CostTab (ui/usage/CostTab.tsx) laid out for one column. The
// numbers all come from `data/usageModel.ts` and the words of each view from `data/usageView.ts` (the token view has no
// money in it); this file only chooses what a phone row says.
import type { UsageDay } from "../../data/limits";
import type { Runtime } from "../../data/types";
import type { LiveUsageHistory } from "../../data/usage-history";
import {
  type DayRow, type DetailMode, isHourKey, type Metric, niceTicks, perDay, SERIES, tickLabel, type UsageFilter,
} from "../../data/usageModel";
import { chartSummary, detailLinesFor, runtimeLines, tilesFor } from "../../data/usageView";

export type Summary = { label: string; value: string; note: string };

/** What a row reads as one sentence for assistive technology: its parts, the empty ones left out ("Claude Code，¥12.30，3 次会话"). */
export const readAs = (...parts: string[]): string => parts.filter((part) => part.trim()).join("，");

/** The tile of the chosen metric: 总费用 with its price note, or 处理的 token with the input and output split. */
export function summaryOf(report: LiveUsageHistory, filter: UsageFilter, metric: Metric): Summary {
  const [tile] = tilesFor(metric, report, filter);
  return { label: tile!.label, value: tile!.value, note: tile!.note ?? "" };
}

/** The honest caveats under the figures, in the desktop's words. */
export function reportNotes(report: LiveUsageHistory): string[] {
  return [
    ...(report.stale || report.partial ? ["部分机器的统计缺失或尚未更新。"] : []),
    ...(report.foldedAccounts ? ["部分账号的记录仅计入所有账号的合计。"] : []),
    ...(report.unresolvedLegacyMachines?.length
      ? [`已从多机合计中排除缺少来源校验的旧版记录：${report.unresolvedLegacyMachines.map(m => m.name).join("、")}（可在机器筛选中单独查看）。`]
      : []),
  ];
}

export type RuntimeRow = { runtime: Runtime; share: number; flex: number; amount: string; facts: string };

/** 按运行时: each runtime's value and a line of facts, in the words of the chosen view (`runtimeLines`). */
export function runtimeRows(usage: UsageDay[], filter: UsageFilter, metric: Metric, buckets?: readonly string[]): RuntimeRow[] {
  const lines = runtimeLines(metric, usage, filter, buckets && [...buckets]);
  const total = lines.reduce((sum, r) => sum + r.flex, 0);
  return lines.map((r) => ({
    runtime: r.key as Runtime, share: total ? r.flex / total : 0, flex: r.flex, amount: r.amount, facts: r.facts,
  }));
}

export type Column = { key: string; label: string; title: string; missing: boolean; total: number; segments: { runtime: Runtime; value: number; height: number }[] };
export type Chart = { columns: Column[]; ticks: { value: number; label: string; y: number }[]; hourly: boolean; summary: string };

/** The by-day (or by-hour) stacked columns, scaled to `plotHeight`; the buckets nobody reported are `missing`, not zero. */
export function chartOf(report: LiveUsageHistory, filter: UsageFilter, metric: Metric, plotHeight: number): Chart {
  const covered = new Set(report.days);
  const known = new Set(report.usage.map((row) => row.day));
  const rows: DayRow[] = perDay(report.usage, filter, metric, report.buckets);
  const ticks = niceTicks(Math.max(0, ...rows.map((r) => r.total)));
  const max = ticks[ticks.length - 1] || 1;
  const runtimes = SERIES.map((s) => s.runtime).filter((runtime) => report.usage.some((row) => row.runtime === runtime));
  const hourly = isHourKey(rows[0]?.day ?? "");
  return {
    hourly,
    ticks: ticks.map((value) => ({ value, label: tickLabel(value, metric), y: plotHeight - (value / max) * plotHeight })),
    columns: rows.map((r) => ({
      key: r.day, label: r.label, title: r.title, total: r.total,
      missing: !covered.has(r.day) && !known.has(r.day),
      // Top first: the column grows up from the baseline.
      segments: runtimes.map((runtime) => ({ runtime, value: r.values[runtime], height: Math.max(1, (r.values[runtime] / max) * plotHeight) }))
        .filter((s) => s.value > 0).reverse(),
    })),
    summary: chartSummary(metric, hourly, rows),
  };
}

/** Which columns carry an x label: every one of a short range, else one a week and always the last; hours every sixth. */
export function labelledColumns(chart: Chart): Set<number> {
  const out = new Set<number>();
  const n = chart.columns.length;
  chart.columns.forEach((c, i) => {
    if (chart.hourly) { if (new Date(c.key).getHours() % 6 === 0) out.add(i); return; }
    const step = n <= 10 ? 1 : 7;
    if (i === n - 1 || (i % step === 0 && (step === 1 || n - 1 - i >= 3))) out.add(i);
  });
  return out;
}

export type DetailLine = { key: string; label: string; primary: string; muted: boolean; runtimes: Runtime[]; facts: string };

/** 明细 by machine or by day. Cost: the cost first, then the runtimes, the share of the cost and the tokens. Tokens: the
 * tokens first, then the runtimes and the share of the tokens; nothing priced. */
export function detailLines(usage: UsageDay[], filter: UsageFilter, mode: DetailMode, metric: Metric, machineName: (id: string) => string): DetailLine[] {
  if (metric === "tokens") {
    return detailLinesFor("tokens", usage, filter, mode, machineName).map((r) => ({
      key: r.key, label: r.label, runtimes: r.runtimes, primary: r.tokens, muted: false, facts: `占 token 的 ${r.share}`,
    }));
  }
  return detailLinesFor("cost", usage, filter, mode, machineName).map((r) => ({
    key: r.key, label: r.label, runtimes: r.runtimes, primary: r.cost, muted: r.costMuted,
    // An unpriced row has no share to state.
    facts: r.shareMuted ? `${r.tokens} token` : `占费用的 ${r.share} · ${r.tokens} token`,
  }));
}
