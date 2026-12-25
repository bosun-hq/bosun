import { type RuntimeLabel, type UsageMetric, type UsageSnapshot } from "@bosun/client-core";
import { metricSum } from "./scale.ts";

export type DetailMode = "model" | "machine" | "day";
export type SortKey = "label" | "cost" | "tokens";
export interface Sort { by: SortKey; desc: boolean }
export interface DetailRow {
  key: string;
  label: string;
  runtimes: RuntimeLabel[];
  /** Null when nothing of it has a price. */
  cost: number | null;
  tokens: number;
  share: number | null;
  partial: boolean;
}

export const detailLabel = (mode: DetailMode, hourly: boolean) => (mode === "model" ? "模型" : mode === "machine" ? "机器" : hourly ? "小时" : "天");

/** Days come newest first, everything else with the largest number. */
export const defaultSort = (mode: DetailMode, metric: UsageMetric): Sort => ({ by: mode === "day" ? "label" : metric, desc: true });

/** Rows without a price stay last in both directions. Equal rows keep one order, whatever order they came in. */
function sortRows(rows: readonly DetailRow[], { by, desc }: Sort): DetailRow[] {
  const sign = desc ? -1 : 1;
  const compare = (a: DetailRow, b: DetailRow): number => {
    if (by === "tokens") return sign * (a.tokens - b.tokens);
    if (by === "label") return sign * a.label.localeCompare(b.label, "en", { numeric: true });
    if (a.cost === null || b.cost === null) return Number(a.cost === null) - Number(b.cost === null);
    return sign * (a.cost - b.cost);
  };
  return [...rows].sort((a, b) => compare(a, b) || b.tokens - a.tokens || (a.key < b.key ? -1 : 1));
}

export function detailRows(data: UsageSnapshot, mode: DetailMode, metric: UsageMetric, sort: Sort): DetailRow[] {
  const priced = metric === "cost";
  if (mode === "model") {
    return sortRows(data.models.map(row => ({
      key: `${row.runtime}:${row.model}`, label: row.model, runtimes: [row.runtime], cost: row.costUsd, tokens: row.tokens,
      share: priced ? (row.costUsd === null ? null : row.shareCost) : row.shareTokens, partial: false,
    })), sort);
  }
  const total = priced ? data.totalCostUsd : data.totalTokens;
  const share = (cost: number | null, tokens: number) => {
    const value = priced ? cost : tokens;
    return value === null || !(total > 0) ? null : value / total;
  };
  if (mode === "machine") {
    return sortRows((data.machineRows ?? []).map(row => ({
      key: row.machineId, label: row.name, runtimes: row.runtimes, cost: row.costUsd, tokens: row.tokens,
      share: share(row.costUsd, row.tokens), partial: row.partial,
    })), sort);
  }
  const rows = data.buckets.map((bucket): DetailRow => {
    const runtimes = data.activeRuntimes.filter(rt => (bucket.byRuntimeCost[rt] ?? 0) > 0 || (bucket.byRuntimeTokens[rt] ?? 0) > 0);
    const cost = metricSum([bucket], runtimes, "cost");
    const tokens = metricSum([bucket], runtimes, "tokens") ?? 0;
    return {
      key: bucket.key, label: bucket.label, runtimes, cost, tokens, share: share(cost, tokens),
      partial: runtimes.some(rt => (bucket.byRuntimeUnpriced?.[rt] ?? 0) > 0),
    };
  }).filter(row => (row.cost ?? 0) > 0 || row.tokens > 0);
  // The label of a day leaves out the year, so the time comes from the order of the buckets.
  if (sort.by === "label") return sort.desc ? rows.reverse() : rows;
  return sortRows(rows, sort);
}
