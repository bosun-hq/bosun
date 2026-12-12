// What the usage page says for one view of its 费用 / token switch (#302), as plain data. The two views are two
// different types: a `TokenView` has no field that could carry money, so "the token view has no currency" holds by
// construction, not by each component remembering to skip a column. Desktop (ui/usage/CostTab.tsx) and phone
// (ui/mobile/usageCostModel.ts) both render from here. No UI imports.
import type { Runtime } from "./types";
import type { LiveUsageHistory } from "./usage-history";
import {
  byRuntime, cacheSavings, cacheShare, compact, type DayRow, type DetailMode, detailRows, fastModeExtra, formatValue, grouped, money, type Metric, percent, totals, tokenTypes, type TokenTypeKey, modelsCoverUsage,
  type UsageFilter,
} from "./usageModel";

export type Tile = {
  id: "total" | "tokens" | "cache-saved" | "fast-extra";
  label: string;
  value: string;
  note?: string;
  /** The note in green: the cache saving's share. */
  noteTone?: "success";
  tooltip?: string;
  /** A figure the synced report does not carry: drawn as — with 暂无数据. */
  empty?: boolean;
};

export type RuntimeLine = { key: string; label: string; amount: string; facts: string; flex: number; fastExtraUsd?: number | null };

export type DetailColumn = "runtime" | "token" | "share" | "cost";

type DetailBase = { key: string; label: string; runtimes: Runtime[]; tokens: string; share: string; shareMuted: boolean };
/** A 明细 row of the token view: tokens and their share, nothing priced. */
export type TokenDetailLine = DetailBase;
/** A 明细 row of the cost view: the cost (or 未定价) and its share of the cost beside the tokens. */
export type CostDetailLine = DetailBase & { cost: string; costMuted: boolean };

/** A row of 按 token 类型 (cost view only): the tokens, the estimated cost, and the bar as a share of the total cost. */
export type TokenTypeLine = { key: TokenTypeKey; label: string; tokens: string; cost: string; costMuted: boolean; partial: boolean; bar: number };

export const TOKEN_TYPE_LABELS: Record<TokenTypeKey, string> = {
  cacheRead: "缓存读取", cacheWrite: "缓存写入", output: "输出", input: "未缓存的输入",
};

export type ChartInfo = { title: string; unit: string; visible: boolean };

export type CostView = {
  mode: "cost";
  tiles: Tile[];
  chart: ChartInfo;
  runtimes: RuntimeLine[];
  /** 按 token 类型 and 按速度: cards of the cost view only. */
  breakdowns: boolean;
  /** 按 token 类型 rows; null when no model breakdown covers the selection (the card says 暂无数据). */
  tokenTypes: TokenTypeLine[] | null;
  /** The model buckets do not cover every selected row: the card's figures leave that usage out. */
  tokenTypesPartial: boolean;
  /** Estimated premium in the selected range. Null means no observed priced speed. */
  fastExtraUsd: number | null;
  detail: { columns: DetailColumn[]; rows: CostDetailLine[] };
};

export type TokenView = {
  mode: "tokens";
  tiles: Tile[];
  chart: ChartInfo;
  runtimes: RuntimeLine[];
  breakdowns: false;
  detail: { columns: DetailColumn[]; rows: TokenDetailLine[] };
};

export type UsageView = CostView | TokenView;

export type ViewInput = {
  report: LiveUsageHistory;
  filter: UsageFilter;
  /** 明细 grouping: 模型, 机器, or 天 (小时 for 24 小时). */
  detail: DetailMode;
  hourly: boolean;
  machineName: (id: string) => string;
};

export const COST_COLUMNS: DetailColumn[] = ["runtime", "token", "share", "cost"];
export const TOKEN_COLUMNS: DetailColumn[] = ["runtime", "token", "share"];

const priceNote = (report: LiveUsageHistory) => (report.unpriced ? "按 API 价格估算，部分请求缺少价格" : "按 API 价格估算");

const FAST_EXTRA_TIP = "同样的请求用标准速度跑可以少花的费用，按 API 价格估算。仅统计已记录速度的已定价请求。";

/** A whole percent, "<1%" below one. */
const shareText = (share: number) => (share > 0 && share < 0.01 ? "<1%" : `${Math.round(share * 100)}%`);

/** The tiles above the chart. The first is the headline of the view. */
export function tilesFor(mode: Metric, report: LiveUsageHistory, filter: UsageFilter): Tile[] {
  const t = totals(report.usage, filter, report.buckets);
  const tokens: Tile = {
    id: "tokens", label: "处理的 token", value: compact(t.tokens), note: `输入 ${compact(t.input)} · 输出 ${compact(t.output)}`,
  };
  if (mode === "tokens") return [tokens];
  // Desktop-Usage-Cost: the cost view's token tile says how much of the input came from the cache, when the model
  // buckets say; otherwise it keeps the input and output split.
  // The buckets leave out whatever no model breakdown covers: when they do not cover every row the note says 部分.
  const cached = cacheShare(report.usage, filter, report.buckets);
  const part = modelsCoverUsage(report.usage, filter, report.buckets) ? "" : " · 部分";
  if (cached !== null) tokens.note = `${shareText(cached)} 来自缓存${part}`;
  const total: Tile = {
    id: "total", label: "总费用", value: report.hasPrice ? money(t.cost) : "未定价",
    note: report.hasPrice ? priceNote(report) : "缺少估算价格",
  };
  const savings = cacheSavings(report.usage, filter, report.buckets);
  const fastExtra = fastModeExtra(report.usage, filter, report.buckets);
  return [
    total, tokens,
    {
      id: "cache-saved", label: "缓存节省",
      value: savings === null ? "—" : savings < 0 ? `−${money(-savings)}` : money(savings),
      // Desktop-Usage-Cost: "相当于不用缓存时的 90%" (savings of what the same usage would cost uncached) in green;
      // a net loss or no price keeps the plain basis note.
      note: savings === null ? "暂无数据"
        : savings > 0 && report.hasPrice && t.cost > 0 ? `相当于不用缓存时的 ${shareText(savings / (t.cost + savings))}${part}`
        : "按标准 API 价格估算",
      ...(savings !== null && savings > 0 && report.hasPrice && t.cost > 0 && { noteTone: "success" as const }),
      empty: savings === null,
      tooltip: "缓存读取折扣减去缓存写入溢价。按短上下文和短期缓存写入价格估算。未定价模型及未按模型报告的用量不计入。",
    },
    // An observed estimate (0 included) is a figure; null is "not measured", drawn as — with 暂无数据.
    fastExtra === null
      ? { id: "fast-extra", label: "快速模式额外花费", value: "—", note: "暂无数据", empty: true, tooltip: FAST_EXTRA_TIP }
      : { id: "fast-extra", label: "快速模式额外花费", value: money(fastExtra), tooltip: FAST_EXTRA_TIP },
  ];
}

/** 按运行时: each runtime's value and a line of facts. Cost: the cost and its share of the cost beside the tokens;
 * tokens: the tokens and their share of the tokens. A runtime none of whose requests were priced says 未定价. */
export function runtimeLines(mode: Metric, usage: LiveUsageHistory["usage"], filter: UsageFilter,
  buckets = [...new Set(usage.map(row => row.day))],
): RuntimeLine[] {
  return byRuntime(usage, filter, mode).map((share) => {
    const rows = usage.filter(row => row.runtime === share.key && (!filter.machineId || row.machineId === filter.machineId) &&
      (!filter.account || row.account === filter.account));
    const priced = rows.some((row) => row.requests > row.unpriced);
    const flex = share.value;
    if (mode === "tokens") {
      return { key: share.key, label: share.label, flex, amount: compact(flex), facts: `占 token 的 ${percent(share.share)}` };
    }
    const tokens = rows.reduce((sum, row) => sum + row.inputTokens + row.outputTokens, 0);
    const fastExtraUsd = fastModeExtra(rows, filter, buckets);
    const facts = priced ? `占费用的 ${percent(share.share)} · ${compact(tokens)} token` : `${compact(tokens)} token`;
    return {
      key: share.key, label: share.label, flex,
      amount: priced ? money(flex) : "未定价",
      // Only this runtime's own observed estimate; no value means nothing extra, not a zero.
      facts: fastExtraUsd === null ? facts : `${facts} · 快速模式额外 ${money(fastExtraUsd)}`,
      fastExtraUsd,
    };
  });
}

/** 按 token 类型: each bar is the type's share of the total cost, as on Usage-Cost (cache read 11,085 of 18,595). The
 * total is the 总费用 headline, never below the types' own estimates so a bar cannot pass the track; with nothing priced
 * the bar is the type's share of the tokens instead. */
export function tokenTypeLines(usage: LiveUsageHistory["usage"], filter: UsageFilter, buckets: readonly string[]): TokenTypeLine[] | null {
  const rows = tokenTypes(usage, filter, buckets);
  if (!rows) return null;
  const priced = rows.some((row) => row.cost !== null);
  const attributed = rows.reduce((sum, row) => sum + (row.cost ?? 0), 0);
  const total = priced ? Math.max(attributed, totals(usage, filter, [...buckets]).cost) : rows.reduce((sum, row) => sum + row.tokens, 0);
  const measure = (row: (typeof rows)[number]) => (priced ? row.cost ?? 0 : row.tokens);
  return rows.map((row) => ({
    key: row.key, label: TOKEN_TYPE_LABELS[row.key], tokens: compact(row.tokens),
    // 部分: some of the tokens belong to a model nobody priced, so the cost leaves them out.
    cost: row.cost === null ? "—" : money(row.cost), costMuted: row.cost === null, partial: row.cost !== null && row.partial,
    bar: total > 0 ? Math.min(1, measure(row) / total) : 0,
  }));
}

/** The 明细 rows of one grouping, sorted by the view's own measure. */
export function detailLinesFor(mode: "cost", usage: LiveUsageHistory["usage"], filter: UsageFilter, group: DetailMode,
  machineName: (id: string) => string): CostDetailLine[];
export function detailLinesFor(mode: "tokens", usage: LiveUsageHistory["usage"], filter: UsageFilter, group: DetailMode,
  machineName: (id: string) => string): TokenDetailLine[];
export function detailLinesFor(mode: Metric, usage: LiveUsageHistory["usage"], filter: UsageFilter, group: DetailMode,
  machineName: (id: string) => string): CostDetailLine[] | TokenDetailLine[];
export function detailLinesFor(mode: Metric, usage: LiveUsageHistory["usage"], filter: UsageFilter, group: DetailMode,
  machineName: (id: string) => string): CostDetailLine[] | TokenDetailLine[] {
  const rows = detailRows(usage, filter, group, mode, machineName);
  const base = (r: (typeof rows)[number]): DetailBase => ({
    key: r.key, label: r.label, runtimes: r.runtimes, tokens: compact(r.tokens),
    share: r.share === null ? "—" : percent(r.share), shareMuted: r.share === null,
  });
  if (mode === "tokens") return rows.map(base);
  return rows.map((r) => ({
    ...base(r),
    cost: r.cost === null ? "未定价" : `${money(r.cost)}${r.unpriced ? " · 部分" : ""}`,
    costMuted: r.cost === null,
  }));
}

/** The chart card's title and unit. The cost chart waits for a price; the token chart never does. */
export function chartHeading(mode: Metric, hasPrice: boolean, hourly: boolean): ChartInfo {
  const title = `${hourly ? "每小时" : "每天"}${mode === "tokens" ? " token" : "费用"}`;
  return mode === "tokens" ? { title, unit: "token", visible: true } : { title, unit: "US$", visible: hasPrice };
}

/** The whole page of one view. Pure: the same inputs always give the same text. */
export function usageViewFor(mode: "cost", input: ViewInput): CostView;
export function usageViewFor(mode: "tokens", input: ViewInput): TokenView;
export function usageViewFor(mode: Metric, input: ViewInput): UsageView;
export function usageViewFor(mode: Metric, input: ViewInput): UsageView {
  const { report, filter, detail, hourly, machineName } = input;
  const chart = chartHeading(mode, report.hasPrice, hourly);
  if (mode === "tokens") {
    return {
      mode, tiles: tilesFor(mode, report, filter),
      chart,
      runtimes: runtimeLines(mode, report.usage, filter),
      breakdowns: false,
      detail: { columns: TOKEN_COLUMNS, rows: detailLinesFor(mode, report.usage, filter, detail, machineName) },
    };
  }
  return {
    mode, tiles: tilesFor(mode, report, filter),
    chart,
    runtimes: runtimeLines(mode, report.usage, filter, report.buckets),
    breakdowns: true,
    tokenTypes: tokenTypeLines(report.usage, filter, report.buckets),
    tokenTypesPartial: !modelsCoverUsage(report.usage, filter, report.buckets),
    fastExtraUsd: fastModeExtra(report.usage, filter, report.buckets),
    detail: { columns: COST_COLUMNS, rows: detailLinesFor(mode, report.usage, filter, detail, machineName) },
  };
}

// The chart's own words, so a token chart's tooltip and summary say tokens only.

/** A figure in full: "US$1,234.56" or "1,234,567". */
export const fullValue = (mode: Metric, v: number) => (mode === "cost" ? money(v) : grouped(v));

/** One tooltip line: the bucket's (or one runtime's) value; in the cost view an unpriced one says 未定价 or 部分. */
export function tipText(mode: Metric, row: DayRow, runtime?: Runtime): string {
  const amount = fullValue(mode, runtime ? row.values[runtime] : row.total);
  if (mode === "tokens") return amount;
  const count = (counts: DayRow["priced"]) => runtime ? counts[runtime] ?? 0 : Object.values(counts).reduce((a, b) => a + b, 0);
  if (!count(row.unpriced)) return amount;
  return count(row.priced) ? `${amount} · 部分` : "未定价";
}

export function chartSummary(mode: Metric, hourly: boolean, rows: readonly DayRow[]): string {
  const top = Math.max(0, ...rows.map((r) => r.total));
  return `${hourly ? "每小时" : "每天"}${mode === "cost" ? "费用" : " token"}，${rows.length} ${hourly ? "小时" : "天"}，最高 ${formatValue(top, mode)}`;
}
