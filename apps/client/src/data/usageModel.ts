// The usage page's numbers (#53), from the account snapshot and the per-day usage records: one
// filter (machine, runtime) scopes every chart, tile and table so they always agree.
import { tierCost } from "@bosun/identity/usage-pricing";
import type { UsageDay } from "./limits";
import type { Runtime } from "./types";
import { compactNumber } from "../ui/charts/fish/scale";
import { RUNTIMES, USAGE_RUNTIMES } from "./runtime-registry";

export type UsageFilter = { machineId: string | null; runtime: string | null; account?: string | null };
export type Metric = "cost" | "tokens";
export type UsageTab = Metric | "limits";

/** Stack order of the charts: visible series runtimes first, hidden/legacy runtimes after in registry order. The colours are the theme's
 * `series-*` tokens (see `seriesColor` in the kit), never values written here. */
export const SERIES: { runtime: Runtime }[] = USAGE_RUNTIMES.map(runtime => ({ runtime }));
const SERIES_ORDER: readonly string[] = SERIES.map((s) => s.runtime);
const ALL_RUNTIME_ORDER: readonly string[] = RUNTIMES.map((runtime) => runtime.label);
const runtimeRank = (order: readonly string[], runtime: string): number => {
  const idx = order.indexOf(runtime);
  return idx < 0 ? Number.MAX_SAFE_INTEGER : idx;
};
const compareRuntimeOrder = (a: string, b: string): number =>
  runtimeRank(SERIES_ORDER, a) - runtimeRank(SERIES_ORDER, b) ||
  runtimeRank(ALL_RUNTIME_ORDER, a) - runtimeRank(ALL_RUNTIME_ORDER, b) ||
  a.localeCompare(b);

/** A zero for every runtime: the shape a bucket or a share starts from. */
const noUsage = () => Object.fromEntries(RUNTIMES.map(runtime => [runtime.label, 0])) as Record<Runtime, number>;

const keep = (f: UsageFilter) => (d: UsageDay) =>
  (!f.machineId || d.machineId === f.machineId) && (!f.runtime || d.runtime === f.runtime) &&
  (!f.account || d.account === f.account);

export const value = (d: UsageDay, m: Metric) => (m === "cost" ? d.costUsd : d.inputTokens + d.outputTokens);

// Range (24 小时 / 7 天 / 30 天 / 90 天): the last days of what the machines reported.

export type UsageRange = "24h" | "7d" | "30d" | "90d";
export const USAGE_RANGES: { id: UsageRange; label: string; days: number }[] = [
  { id: "24h", label: "24 小时", days: 1 },
  { id: "7d", label: "7 天", days: 7 },
  { id: "30d", label: "30 天", days: 30 },
  { id: "90d", label: "90 天", days: 90 },
];

/** The last days of the range out of the days that have records, oldest first. */
export function rangeDays(all: string[], range: UsageRange): string[] {
  const days = USAGE_RANGES.find((r) => r.id === range)!.days;
  return [...all].sort().slice(-days);
}

export const allDays = (usage: UsageDay[]): string[] => [...new Set(usage.map((d) => d.day))].sort();


const pad2 = (n: number) => String(n).padStart(2, "0");
const ymd = (d: Date) => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;

/** The `count` calendar days ending at `end` ("2026-11-25"), oldest first. Calendar days, not
 * instants: nothing here depends on a time zone. */
export function daysEnding(end: string, count: number): string[] {
  const [y, m, d] = end.split("-").map(Number);
  return Array.from({ length: count }, (_, i) => ymd(new Date(y!, m! - 1, d! - (count - 1 - i))));
}

/** The range's day count; 24 小时 is hourly instead (`lastHours`). */
export const rangeLength = (range: UsageRange) => USAGE_RANGES.find((r) => r.id === range)!.days;

/** The user's local calendar day of an instant ("2026-11-26"). */
export const localDay = (t: number) => ymd(new Date(t));

// Keep UTC instant keys so a repeated local clock hour remains a distinct bucket.
const HOUR_MS = 3_600_000;
export const hourKey = (t: number) => new Date(t).toISOString();

export function lastHours(now: number, count = 24): string[] {
  const last = Math.floor(now / HOUR_MS) * HOUR_MS;
  return Array.from({ length: count }, (_, i) => hourKey(last + (i + 1 - count) * HOUR_MS));
}

export const isHourKey = (key: string) => key.length > 10;
const clock = (date: Date) => `${pad2(date.getHours())}:${pad2(date.getMinutes())}`;

/** "10 月 27 日 – 11 月 25 日"; hourly: "11 月 25 日 15:00 – 11 月 26 日 15:00" (local time). */
export function rangeText(days: string[]): string {
  if (days.length === 0) return "";
  const text = (day: string) => {
    const [, m, d] = day.split("-");
    return `${Number(m)} 月 ${Number(d)} 日`;
  };
  if (isHourKey(days[0]!)) {
    const at = (date: Date) => `${date.getMonth() + 1} 月 ${date.getDate()} 日 ${clock(date)}`;
    return `${at(new Date(days[0]!))} – ${at(new Date(Date.parse(days.at(-1)!) + HOUR_MS))}`;
  }
  return days.length === 1 ? text(days[0]!) : `${text(days[0]!)} – ${text(days.at(-1)!)}`;
}

export type DayRow = {
  /** The bucket: a local day ("2026-11-25") or, for 24 小时, a local hour ("2026-11-25T14"). */
  day: string;
  label: string;
  title: string;
  values: Record<Runtime, number>;
  total: number;
  priced: Partial<Record<Runtime, number>>;
  unpriced: Partial<Record<Runtime, number>>;
  /** The source has no figures for this bucket (as opposed to zero usage). */
  missing?: boolean;
};

/** One row per bucket of the range (buckets without usage included), oldest first. */
export function perDay(usage: UsageDay[], f: UsageFilter, m: Metric, days = usageDates(usage)): DayRow[] {
  const rows = new Map<string, DayRow>(
    days.map((day) => [day, { day, label: bucketLabel(day), title: bucketTitle(day), values: noUsage(), total: 0, priced: {}, unpriced: {} }]),
  );
  for (const d of usage.filter(keep(f))) {
    const r = rows.get(d.day);
    if (!r) continue;
    r.values[d.runtime] += value(d, m);
    r.total += value(d, m);
    r.priced[d.runtime] = (r.priced[d.runtime] ?? 0) + d.requests - d.unpriced;
    r.unpriced[d.runtime] = (r.unpriced[d.runtime] ?? 0) + d.unpriced;
  }
  return [...rows.values()];
}

export type Share = { key: string; label: string; value: number; share: number; parts: Record<Runtime, number> };

function shares(usage: UsageDay[], f: UsageFilter, m: Metric, by: (d: UsageDay) => string, label: (k: string) => string): Share[] {
  const out = new Map<string, Share>();
  let total = 0;
  for (const d of usage.filter(keep(f))) {
    const k = by(d);
    const s = out.get(k) ?? { key: k, label: label(k), value: 0, share: 0, parts: noUsage() };
    s.value += value(d, m);
    s.parts[d.runtime] += value(d, m);
    total += value(d, m);
    out.set(k, s);
  }
  return [...out.values()].map((s) => ({ ...s, share: total ? s.value / total : 0 })).sort((a, b) => b.value - a.value);
}

export const byRuntime = (u: UsageDay[], f: UsageFilter, m: Metric) =>
  shares(u, f, m, (d) => d.runtime, (k) => k).sort((a, b) => compareRuntimeOrder(a.key, b.key));

const usageDates = allDays;

export function totals(usage: UsageDay[], f: UsageFilter, dates = usageDates(usage)) {
  const rows = usage.filter(keep(f));
  const days = dates.length || 1;
  const cost = rows.reduce((s, d) => s + d.costUsd, 0);
  const input = rows.reduce((s, d) => s + d.inputTokens, 0);
  const output = rows.reduce((s, d) => s + d.outputTokens, 0);
  const requests = rows.reduce((sum, d) => sum + d.requests, 0);
  return { cost, input, output, tokens: input + output, days, requests };
}

/** API-equivalent premium for priced requests with observed speed in the current selection. */
export function fastModeExtra(usage: UsageDay[], filter: UsageFilter, buckets: readonly string[]): number | null {
  const selected = new Set(buckets);
  let premium: number | null = null;
  for (const row of usage.filter(keep(filter))) {
    const extra = row.fastExtraUsd;
    // Only an observed estimate (a finite number >= 0) counts; anything else is "not measured", never a zero.
    if (selected.has(row.day) && typeof extra === "number" && Number.isFinite(extra) && extra >= 0) premium = (premium ?? 0) + extra;
  }
  return premium;
}

export function cacheSavings(usage: UsageDay[], filter: UsageFilter, buckets: readonly string[]): number | null {
  const selected = new Set(buckets);
  let savings: number | null = null;
  for (const row of usage.filter(keep(filter))) {
    if (!selected.has(row.day)) continue;
    for (const model of row.models ?? []) {
      if (model.cacheSavingsUsd != null) savings = (savings ?? 0) + model.cacheSavingsUsd;
    }
  }
  // Decimal prices can leave a floating-point residual when discounts exactly cover write premiums.
  return savings !== null && Math.abs(savings) < 1e-9 ? 0 : savings;
}

type ModelRow = NonNullable<UsageDay["models"]>[number];
type CacheCounted = ModelRow & { cacheReadTokens: number; cacheWriteTokens: number };

/** A model row that carries both cache counts (every figure below that splits tokens by type uses only these). */
const hasCacheCounts = (m: ModelRow): m is CacheCounted => m.cacheReadTokens !== undefined && m.cacheWriteTokens !== undefined;

/** The share of the selected model usage's input that came from the prompt cache (0..1); null with no model
 * breakdown that carries cache counts, or no input. Usage no model covers is not in either figure. */
export function cacheShare(usage: UsageDay[], filter: UsageFilter, buckets: readonly string[]): number | null {
  const selected = new Set(buckets);
  let read = 0;
  let input = 0;
  for (const row of usage.filter(keep(filter))) {
    if (!selected.has(row.day)) continue;
    for (const m of row.models ?? []) {
      if (!hasCacheCounts(m)) continue;
      read += m.cacheReadTokens;
      input += m.inputTokens;
    }
  }
  return input > 0 ? Math.min(1, read / input) : null;
}

/** Whether the model buckets with cache counts account for every token of the selected rows. False when some
 * row, machine or writer has no such breakdown: the figures built from the buckets then leave usage out. */
export function modelsCoverUsage(usage: UsageDay[], filter: UsageFilter, buckets: readonly string[]): boolean {
  const selected = new Set(buckets);
  let covered = 0;
  let total = 0;
  for (const row of usage.filter(keep(filter))) {
    if (!selected.has(row.day)) continue;
    total += row.inputTokens + row.outputTokens;
    for (const m of row.models ?? []) if (hasCacheCounts(m)) covered += m.inputTokens + m.outputTokens;
  }
  return covered >= total;
}

export type TokenTypeKey = "cacheRead" | "cacheWrite" | "output" | "input";

export type TokenTypeRow = {
  key: TokenTypeKey;
  tokens: number;
  /** API-equivalent cost of the priced models' tokens of this type; null when none of them is priced. */
  cost: number | null;
  /** Some of these tokens belong to a model with no price, so the cost leaves them out. */
  partial: boolean;
};

const TOKEN_TYPES: TokenTypeKey[] = ["cacheRead", "cacheWrite", "output", "input"];

/** 按 token 类型: the selected buckets' model usage split into cache reads, cache writes, output and uncached
 * input, each with its estimated cost at standard short-context rates. Only usage that carries a model breakdown
 * counts (usage no model covers has no types); null when there is none. Sorted by cost, then tokens. */
export function tokenTypes(usage: UsageDay[], filter: UsageFilter, buckets: readonly string[]): TokenTypeRow[] | null {
  const selected = new Set(buckets);
  const sums = new Map<TokenTypeKey, { tokens: number; cost: number | null; partial: boolean }>(
    TOKEN_TYPES.map((key) => [key, { tokens: 0, cost: null, partial: false }]),
  );
  let seen = false;
  for (const row of usage.filter(keep(filter))) {
    if (!selected.has(row.day)) continue;
    for (const m of row.models ?? []) {
      if (!hasCacheCounts(m)) continue;
      const parts: Record<TokenTypeKey, number> = {
        cacheRead: m.cacheReadTokens, cacheWrite: m.cacheWriteTokens, output: m.outputTokens,
        input: Math.max(0, m.inputTokens - m.cacheReadTokens - m.cacheWriteTokens),
      };
      for (const key of TOKEN_TYPES) {
        const tokens = parts[key];
        if (tokens <= 0) continue;
        seen = true;
        const sum = sums.get(key)!;
        sum.tokens += tokens;
        const cost = tierCost(m.model, false, {
          input: key === "input" ? tokens : 0, cacheRead: key === "cacheRead" ? tokens : 0,
          cacheWrite5m: key === "cacheWrite" ? tokens : 0, cacheWrite1h: 0, output: key === "output" ? tokens : 0,
        });
        if (cost === null) sum.partial = true;
        else sum.cost = (sum.cost ?? 0) + cost;
      }
    }
  }
  if (!seen) return null;
  return TOKEN_TYPES.map((key) => ({ key, ...sums.get(key)! })).filter((row) => row.tokens > 0)
    .sort((a, b) => (b.cost ?? -1) - (a.cost ?? -1) || b.tokens - a.tokens);
}

export type DetailMode = "model" | "machine" | "day";

export type DetailRow = {
  key: string;
  label: string;
  runtimes: Runtime[];
  tokens: number;
  cost: number | null;
  /** Estimated API-equivalent token cost. The usage report contains no billing-plan evidence. */
  costBasis: "api-equivalent" | null;
  unpriced: number;
  /** The share of the chosen metric (cost or tokens). Null: a cost share of something that has no price. */
  share: number | null;
};

export function detailRows(usage: UsageDay[], f: UsageFilter, mode: DetailMode, m: Metric,
  machineName: (id: string) => string): DetailRow[] {
  const selected = usage.filter(keep(f));
  const out = new Map<string, DetailRow>();
  if (mode === "model") {
    let total = 0;
    for (const row of selected) {
      total += row.inputTokens + row.outputTokens;
      for (const { model, inputTokens, outputTokens, estimatedCostUsd } of row.models ?? []) {
        const key = `${row.runtime}/${model}`;
        const detail = out.get(key) ?? {
          key, label: model, runtimes: [row.runtime], tokens: 0, cost: null, costBasis: null, unpriced: 0, share: 0,
        };
        detail.tokens += inputTokens + outputTokens;
        if (estimatedCostUsd !== null) {
          detail.cost = (detail.cost ?? 0) + estimatedCostUsd;
          detail.costBasis = "api-equivalent";
        }
        out.set(key, detail);
      }
    }
    const rows = [...out.values()];
    if (m === "cost") {
      // Cost shares are of the selected rows' total cost (the 总费用 headline), so usage no model breakdown covers
      // stays in the denominator, as in the token branch. A model with no price has no share and no numerator.
      // Never below the models' own estimates (rows whose requests were all unpriced carry no cost of their own), so a
      // share cannot pass 100%.
      const attributed = rows.reduce((sum, row) => sum + (row.cost ?? 0), 0);
      const cost = Math.max(attributed, selected.reduce((sum, row) => sum + row.costUsd, 0));
      return rows.map(row => ({ ...row, share: row.cost === null ? null : cost ? row.cost / cost : 0 }))
        .sort((a, b) => (b.cost ?? -1) - (a.cost ?? -1) || b.tokens - a.tokens || a.key.localeCompare(b.key));
    }
    // Token shares: unattributed usage stays in the denominator.
    return rows.map(row => ({ ...row, share: total ? row.tokens / total : 0 }))
      .sort((a, b) => b.tokens - a.tokens || a.key.localeCompare(b.key));
  }
  for (const r of selected) {
    const key = mode === "machine" ? r.machineId : r.day;
    const label = mode === "machine" ? machineName(key) : bucketTitle(key);
    const row: DetailRow = out.get(key) ?? {
      key, label, runtimes: [], tokens: 0, cost: null, costBasis: null, unpriced: 0, share: 0,
    };
    row.tokens += r.inputTokens + r.outputTokens;
    row.unpriced += r.unpriced;
    if (r.requests > r.unpriced) {
      row.cost = (row.cost ?? 0) + r.costUsd;
      row.costBasis = "api-equivalent";
    }
    if (!row.runtimes.includes(r.runtime)) row.runtimes.push(r.runtime);
    out.set(key, row);
  }
  const rows = [...out.values()].map((r) => ({ ...r, runtimes: r.runtimes.sort(compareRuntimeOrder) }));
  const pick = (r: DetailRow) => (m === "cost" ? r.cost : r.tokens);
  const total = rows.reduce((s, r) => s + (pick(r) ?? 0), 0);
  const shared = rows.map((r) => {
    const amount = pick(r);
    return { ...r, share: amount === null ? null : total ? amount / total : 0 };
  });
  return mode === "day"
    ? shared.sort((a, b) => b.key.localeCompare(a.key))
    : shared.sort((a, b) => (pick(b) ?? -1) - (pick(a) ?? -1));
}

const WEEKDAY = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];

/** "11/24" */
export function dayLabel(day: string): string {
  const [, m, d] = day.split("-");
  return `${Number(m)}/${Number(d)}`;
}

/** "14:00" */
export const hourLabel = (key: string) => clock(new Date(key));

export const bucketLabel = (key: string) => (isHourKey(key) ? hourLabel(key) : dayLabel(key));

/** "11 月 26 日 14:00 – 15:00" for an hour, "11 月 20 日" for a day (the user's local time). */
export function bucketTitle(key: string): string {
  if (!isHourKey(key)) return dayTitle(key);
  const at = new Date(key);
  const next = new Date(at.getTime() + HOUR_MS);
  return `${dayTitle(ymd(at))} ${clock(at)} – ${clock(next)}`;
}

/** "11 月 20 日" */
export function dayTitle(day: string): string {
  const [, m, d] = day.split("-").map(Number);
  return `${m} 月 ${d} 日`;
}

/** "11月24日 周二" */
export function dayWeekday(day: string): string {
  const [y, m, d] = day.split("-").map(Number);
  return `${m}月${d}日 ${WEEKDAY[new Date(y!, m! - 1, d).getDay()]}`;
}

/** "US$1,234.56", "US$0.42" */
export function money(n: number): string {
  if (n > 0 && n < 0.01) return "<US$0.01";
  const [int, frac] = n.toFixed(2).split(".");
  return `US$${group(int!)}.${frac}`;
}

/** Thousands grouped by hand (the engine's toLocaleString ignores locales). */
const group = (int: string) => int.replace(/\B(?=(\d{3})+(?!\d))/g, ",");

/** 1388 → "1,388" */
export const grouped = (n: number) => group(String(Math.round(n)));

// The custom source's balance field uses the same dollar display in settings and on both usage surfaces.
// Provider-native credits and price estimates have their own units and formatters.
const balanceAmount = new Intl.NumberFormat("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
export const sourceBalance = (amount: number) => `$${balanceAmount.format(amount)}`;

/** "12.9M", "840k", "512": the charts' axis units, so a figure reads the same in a tile, a list and an axis. */
export const compact = (n: number): string => (Math.abs(n) < 999.5 ? String(Math.round(n)) : compactNumber(n));

export const formatValue = (n: number, m: Metric) => (m === "cost" ? money(n) : compact(n));

/** "37.5%", "<0.1%" */
export const percent = (share: number) => (share > 0 && share < 0.0005 ? "<0.1%" : `${(share * 100).toFixed(1)}%`);

/** Axis ticks: 0 and up to four clean steps (1, 2 or 5 × 10ⁿ) that reach the top value. */
export function niceTicks(max: number): number[] {
  if (max <= 0) return [0, 1];
  if (max < 1e-9) return [0, 1e-9];
  const raw = max / 4;
  const pow = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((k) => k * pow).find((s) => s >= raw)!;
  const out: number[] = [];
  for (let v = 0; v < max + step; v += step) out.push(v);
  return out;
}

/** The unit is in the chart's range line ("· US$"), so cost ticks are plain grouped numbers. */
export const tickLabel = (v: number, m: Metric) => m === "cost"
  ? group(v.toFixed(v > 0 && v < 1 ? Math.min(9, Math.ceil(-Math.log10(v)) + 1) : v % 1 ? 2 : 0)
    .replace(/(\.\d*?[1-9])0+$|\.0+$/, "$1"))
  : compact(v);
