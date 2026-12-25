// What a chart block hands the Fish Charts primitives (#674), pure: the Y domain and its ticks, the text of a tick,
// the series with their colour tokens. No drawing and no theme here (ChartBlock.tsx and draw.ts draw).
import { hbarHeight, textWidth } from "./fish/geometry.ts";
import { axisTicks, compactNumber, PERCENT_TICKS } from "./fish/scale.ts";
import { OTHER_KEY, tokenOf, type FishToken } from "./fish/palette.ts";
import type { Chart, Series, ValueFormat, XYChart } from "./spec.ts";

export type ChartAxis = {
  min: number;
  max: number;
  ticks: number[];
};

const isNum = (v: number | null): v is number => v !== null && Number.isFinite(v);

/**
 * The Y axis of a line or area chart. Areas start from zero. A line fits its data, unless zero is near (the data's
 * nearest value is within half of its farthest from zero, on the same side), which keeps the zero baseline. Percentages
 * that reach 50 and stay within 100 (no bound fixed) are the fixed 0 / 25 / 50 / 75 / 100. A bound the chart fixes (`y.min`,
 * `y.max`) is exactly the axis' bound on that side; the other side still follows the data, with the zero rule above, widened to
 * whole steps. A fixed bound beyond all the data leaves the data out of the other side: it takes a tenth of the bound (or 1)
 * from it. Always finite, min below max, at least two ticks, none outside the axis.
 */
export function chartAxis(c: Pick<XYChart, "type" | "series" | "y">): ChartAxis {
  let lo = Infinity;
  let hi = -Infinity;
  for (const s of c.series) for (const v of s.values) if (isNum(v)) [lo, hi] = [Math.min(lo, v), Math.max(hi, v)];
  if (!Number.isFinite(lo) || !Number.isFinite(hi)) [lo, hi] = [0, 1];
  const fixedMin = c.y.min;
  const fixedMax = c.y.max;
  if (fixedMin === undefined && fixedMax === undefined && c.y.unit === "%" && lo >= 0 && hi >= 50 && hi <= 100) {
    return { min: 0, max: 100, ticks: [...PERCENT_TICKS] };
  }
  const near = lo >= 0 ? lo : hi <= 0 ? -hi : 0;
  const far = lo >= 0 ? hi : hi <= 0 ? -lo : 1;
  // Zero is in the range already when the data crosses it; an area, or a line with zero close by, keeps it.
  if (c.type === "area" || near <= far * 0.5) [lo, hi] = [Math.min(lo, 0), Math.max(hi, 0)];
  let from = fixedMin ?? lo;
  let to = fixedMax ?? hi;
  if (!(to > from)) {
    const pad = Math.abs(fixedMin ?? fixedMax ?? from) * 0.1 || 1;
    if (fixedMin !== undefined && fixedMax === undefined) to = fixedMin + pad;
    else if (fixedMax !== undefined && fixedMin === undefined) from = fixedMax - pad;
    else [from, to] = [from - pad, to + pad]; // flat data, nothing fixed
  }
  const steps = axisTicks(from, to);
  const min = fixedMin ?? steps[0]!;
  const max = fixedMax ?? steps[steps.length - 1]!;
  if (!(max > min)) return { min: from, max: to, ticks: [from, to] };
  const inside = steps.filter((t) => t >= min && t <= max);
  return { min, max, ticks: inside.length >= 2 ? inside : [min, max] };
}

/** A tick's text: compact units (K, M, B), a true minus, the chart's unit and its plus when signed. */
export function tickText(f: Pick<ValueFormat, "unit" | "signed">): (v: number) => string {
  return (v) => {
    const t = compactNumber(Math.abs(v));
    if (v === 0 || t === "0") return `0${f.unit}`;
    return `${v < 0 ? "−" : f.signed ? "+" : ""}${t}${f.unit}`;
  };
}

export type ChartSeries = { key: string; label: string; token: FishToken; values: (number | null)[] };

/**
 * The series with their colour tokens: one series is the single-series ink, otherwise the palette in order, and the
 * folded 「其他」 the Other colour. Keys are positions (names may repeat).
 */
export function chartSeries(c: Pick<XYChart, "series" | "folded">): ChartSeries[] {
  const n = c.series.length;
  return c.series.map((s: Series, i) => {
    const other = c.folded.length > 0 && i === n - 1;
    return {
      key: other ? OTHER_KEY : `s${i}`,
      label: other ? `${s.name}（${c.folded.length} 个序列）` : s.name,
      token: other ? tokenOf(99, n) : tokenOf(i, n),
      values: s.values,
    };
  });
}

/** `text` cut to what fits `max` wide, ending in "…" (the whole text when it fits). `measure` is the width of a string. */
export function fitText(text: string, max: number, measure: (s: string) => number): string {
  if (!(max > 0)) return "";
  if (measure(text) <= max) return text;
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (measure(`${text.slice(0, mid)}…`) <= max) lo = mid;
    else hi = mid - 1;
  }
  return lo > 0 ? `${text.slice(0, lo)}…` : "…";
}

/** The picture 复制为图片 makes: a Fish card with the title, the plot (200 high, as in a thread) and the legend. */
export const EXPORT = { pad: 20, header: 20, gap: 12, plotTop: 8, plot: 200, labelRow: 26, legendGap: 16, legendRow: 22, legendItemGap: 6 } as const;

/** Where each legend item goes in a card `width` wide: a row and an x, wrapping on the 6px gap (item: 8px padding, a dot, a label). */
export function legendLayout(labels: string[], width: number): { row: number; x: number; width: number }[] {
  const room = width - EXPORT.pad * 2;
  let row = 0;
  let x = 0;
  return labels.map((label) => {
    const w = 8 + 8 + 6 + textWidth(label, 12) + 8;
    if (x > 0 && x + w > room) {
      row++;
      x = 0;
    }
    const at = { row, x: EXPORT.pad + x, width: w };
    x += w + EXPORT.legendItemGap;
    return at;
  });
}

/** The height of the exported picture of a chart `width` wide. */
export function exportHeight(c: Chart, width: number, labels: string[] = []): number {
  const head = EXPORT.pad + EXPORT.header + EXPORT.gap;
  if (c.type === "bar") return head + hbarHeight(c.bars.length) + EXPORT.pad;
  const legend = labels.length > 1 ? EXPORT.legendGap + (legendLayout(labels, width).at(-1)!.row + 1) * EXPORT.legendRow : 0;
  return head + EXPORT.plotTop + EXPORT.plot + EXPORT.labelRow + legend + EXPORT.pad;
}
