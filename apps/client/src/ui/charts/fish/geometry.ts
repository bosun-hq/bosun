// Shapes of Fish Charts (#674), pure: bar slots, widths, radii and stacks; monotone line paths; tooltip
// placement; the forecast hatch; how much a bar dims. Nothing here draws or reads the theme.

export const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

export type BarMode = "single" | "grouped" | "stacked";

export const BAR = {
  /** A single (or stacked) bar fills this share of its slot, at most `maxWidth` wide. */
  singleShare: 0.62,
  maxWidth: 40,
  /** Grouped bars together fill up to this share, with `groupGap` between them. */
  groupedShare: 0.72,
  groupGap: 2,
  /** The corner radius: a share of the short side, clamped. */
  radiusShare: 0.2,
  radiusMin: 1.5,
  radiusMax: 10,
  /** Between the segments of a stack, and between the first and the baseline. */
  stackGap: 2,
} as const;

/** Where slot `index` of `count` starts, and how wide each is, in a plot `width` wide. */
export function slotOf(index: number, count: number, width: number): { x: number; width: number; center: number } {
  const w = count <= 0 ? width : width / count;
  return { x: index * w, width: w, center: index * w + w / 2 };
}

/** Which slot an x position falls in (null outside the plot). */
export function slotAt(x: number, count: number, width: number): number | null {
  if (count <= 0 || x < 0 || x > width) return null;
  return Math.min(count - 1, Math.floor((x / width) * count));
}

/**
 * The width of one bar in a slot: a single or stacked bar 62% of the slot (at most 40), grouped
 * bars together up to 72% with 2px between them (each at most 40).
 */
export function barWidth(slot: number, mode: BarMode, groups = 1): number {
  if (mode !== "grouped" || groups <= 1) return Math.max(1, Math.min(BAR.maxWidth, slot * BAR.singleShare));
  const total = slot * BAR.groupedShare - BAR.groupGap * (groups - 1);
  return Math.max(1, Math.min(BAR.maxWidth, total / groups));
}

/** The left edge of bar `group` of `groups` in a slot starting at `slotX` (the bars centred in it). */
export function barLeft(slotX: number, slot: number, width: number, group: number, groups: number): number {
  const total = width * groups + BAR.groupGap * (groups - 1);
  return slotX + (slot - total) / 2 + group * (width + BAR.groupGap);
}

/** The corner radius: 20% of the short side, 1.5 to 10; a stack's segments take half. */
export function barRadius(width: number, height: number, stacked = false): number {
  const r = clamp(Math.min(width, height) * BAR.radiusShare, BAR.radiusMin, BAR.radiusMax);
  return stacked ? r / 2 : r;
}

export type Segment = { index: number; y: number; height: number; value: number };

/**
 * The segments of one stacked bar, bottom up: `values` in stack order, `scale` turning a value into
 * pixels, `baseline` the Y of zero. Each segment is shortened by `gap` at its bottom, so the first sits
 * a gap above the baseline and the others a gap apart. A segment with no value has none.
 */
export function stackSegments(values: number[], scale: (v: number) => number, baseline: number, gap: number = BAR.stackGap): Segment[] {
  const out: Segment[] = [];
  let total = 0;
  values.forEach((value, index) => {
    if (!(value > 0)) return;
    const bottom = baseline - scale(total);
    total += value;
    const top = baseline - scale(total);
    const height = Math.max(1, bottom - top - gap);
    out.push({ index, y: top, height, value });
  });
  return out;
}

export type Point = { x: number; y: number };
export type CubicSegment = { c1: Point; c2: Point; to: Point };

/**
 * A monotone cubic through the points (Fritsch and Carlson): it never overshoots the data, so a flat
 * stretch stays flat. `x` must be increasing. Gives the cubic segments after the first point.
 */
export function monotoneSegments(points: Point[]): CubicSegment[] {
  const n = points.length;
  if (n < 2) return [];
  const dx = points.slice(1).map((p, i) => p.x - points[i]!.x);
  const slope = points.slice(1).map((p, i) => (dx[i]! === 0 ? 0 : (p.y - points[i]!.y) / dx[i]!));
  const t: number[] = Array.from({ length: n }, (_, i) =>
    i === 0 ? slope[0]! : i === n - 1 ? slope[n - 2]! : slope[i - 1]! * slope[i]! <= 0 ? 0 : (slope[i - 1]! + slope[i]!) / 2);
  for (let i = 0; i < n - 1; i++) {
    if (slope[i] === 0) {
      t[i] = 0;
      t[i + 1] = 0;
      continue;
    }
    const a = t[i]! / slope[i]!;
    const b = t[i + 1]! / slope[i]!;
    const s = a * a + b * b;
    if (s > 9) {
      const tau = 3 / Math.sqrt(s);
      t[i] = tau * a * slope[i]!;
      t[i + 1] = tau * b * slope[i]!;
    }
  }
  return points.slice(1).map((p, i) => {
    const from = points[i]!;
    const third = dx[i]! / 3;
    return {
      c1: { x: from.x + third, y: from.y + t[i]! * third },
      c2: { x: p.x - third, y: p.y - t[i + 1]! * third },
      to: p,
    };
  });
}

/** The same curve as SVG path data (`M x y C ...`), for a `Path2D` and for tests. */
export function monotonePath(points: Point[]): string {
  if (points.length === 0) return "";
  const r = (n: number) => Number(n.toFixed(2));
  const head = `M${r(points[0]!.x)} ${r(points[0]!.y)}`;
  return head + monotoneSegments(points).map(s => `C${r(s.c1.x)} ${r(s.c1.y)} ${r(s.c2.x)} ${r(s.c2.y)} ${r(s.to.x)} ${r(s.to.y)}`).join("");
}

/** Runs of consecutive values, a missing value (null) ending a run: a line is drawn run by run. */
export function runsOf(values: (number | null)[]): { start: number; values: number[] }[] {
  const out: { start: number; values: number[] }[] = [];
  values.forEach((v, i) => {
    if (v === null || !Number.isFinite(v)) return;
    const last = out[out.length - 1];
    if (last && last.start + last.values.length === i) last.values.push(v);
    else out.push({ start: i, values: [v] });
  });
  return out;
}

export const TIP = { minWidth: 148, radius: 12, gap: 10, edge: 8, row: 22, pad: 12 } as const;

/**
 * Where a tooltip goes: `gap` right of the hotspot at `anchorX`, flipping to its left when it would not
 * fit, and at least `edge` from every edge of the area it is in. `top` is the preferred top.
 */
export function tooltipPlacement(a: {
  anchorX: number;
  /** The hotspot's left edge, which a flipped tooltip keeps `gap` from (`anchorX` by default). */
  leftX?: number;
  top: number;
  width: number;
  height: number;
  area: { width: number; height: number };
  gap?: number;
  edge?: number;
}): { left: number; top: number; flipped: boolean } {
  const gap = a.gap ?? TIP.gap;
  const edge = a.edge ?? TIP.edge;
  const right = a.anchorX + gap;
  const flipped = right + a.width > a.area.width - edge;
  const left = flipped ? (a.leftX ?? a.anchorX) - gap - a.width : right;
  const maxLeft = Math.max(edge, a.area.width - edge - a.width);
  const maxTop = Math.max(edge, a.area.height - edge - a.height);
  return { left: clamp(left, edge, maxLeft), top: clamp(a.top, edge, maxTop), flipped };
}

/** A rough width of `text` at `size` px: a wide (CJK) character is a full em, a wide Latin glyph (`%`, `@`, `&`, `M`, `W`) 0.9 em, others about 0.58 em. */
export function textWidth(text: string, size: number): number {
  let w = 0;
  for (const ch of text) w += /[⺀-鿿豈-﫿＀-￯]/.test(ch) ? size : /[%‰@&MW]/.test(ch) ? size * 0.9 : size * 0.58;
  return w;
}

/** The width of a tooltip: its widest row (a dot, a label, a gap, a value) and padding, 148 at least. */
export function tooltipWidth(rows: { label: string; value: string }[], title: string, size = 12): number {
  const widest = Math.max(textWidth(title, size), ...rows.map(r => 8 + 8 + textWidth(r.label, size) + 24 + textWidth(r.value, size)));
  return Math.max(TIP.minWidth, Math.ceil(widest + 24 + 2));
}

/** The height of a tooltip: padding, a title row, `rows` rows, and a divider and a total row. */
export function tooltipHeight(rows: number, total: boolean, main = false): number {
  // 10px above and below, the border, a 22px title row, a 26px main value, 22px rows, a 7px divider and a 22px total.
  return 20 + 2 + TIP.row + (main ? 26 : 0) + rows * TIP.row + (total ? 7 + TIP.row : 0);
}

/**
 * How many series rows a tooltip may have in a plot `plotHeight` tall, so it never grows past the plot into the
 * X labels and the legend (the plot area plus 8px each side is what the tooltip is placed in).
 */
export function tooltipRowBudget(plotHeight: number, total: boolean, main = false): number {
  return Math.max(2, Math.floor((plotHeight - tooltipHeight(0, total, main)) / TIP.row));
}

/**
 * Which rows of a tooltip stay when there are more than `budget`: the `budget - 1` largest keep their place in the
 * list, the rest fold into one Other row. `fold` is empty when they all fit.
 */
export function splitRows(values: number[], budget: number): { keep: number[]; fold: number[] } {
  const all = values.map((_, i) => i);
  if (values.length <= budget) return { keep: all, fold: [] };
  const biggest = new Set([...all].sort((a, b) => values[b]! - values[a]! || a - b).slice(0, Math.max(1, budget - 1)));
  return { keep: all.filter((i) => biggest.has(i)), fold: all.filter((i) => !biggest.has(i)) };
}

/** Horizontal bars (rankings): a row is the slot, 30px; the bar is 62% of it like any single bar. */
export const HBAR = { row: 30, gap: 8, labelShare: 0.4, labelMin: 56, minHeight: 96 } as const;

/** Where the labels, the bars and the values go in a ranking `width` wide: the longest bar ends `valueWidth` short of the edge. */
export function hbarColumns(width: number, labelWidth: number, valueWidth: number, negative: boolean): { label: number; trackX: number; trackWidth: number } {
  const label = clamp(labelWidth, HBAR.labelMin, Math.max(HBAR.labelMin, width * HBAR.labelShare));
  // A ranking with negative values keeps room left of the zero line for their figures too.
  const trackX = label + HBAR.gap + (negative ? valueWidth + HBAR.gap : 0);
  return { label, trackX, trackWidth: Math.max(10, width - trackX - HBAR.gap - valueWidth) };
}

/** The domain of a ranking: zero and every value; never empty. */
export function hbarDomain(values: number[]): { min: number; max: number } {
  const min = Math.min(0, ...values);
  const max = Math.max(0, ...values);
  return max > min ? { min, max } : { min: 0, max: 1 };
}

/**
 * One bar of a ranking on a track `width` wide holding the domain: it starts at zero and runs right for a positive
 * value and left for a negative one. `zero` is the zero line's x.
 */
export function hbarSpan(value: number, domain: { min: number; max: number }, width: number): { x: number; width: number; zero: number } {
  const zero = ((0 - domain.min) / (domain.max - domain.min)) * width;
  const w = (Math.abs(value) / (domain.max - domain.min)) * width;
  return { x: value < 0 ? zero - w : zero, width: w, zero };
}

/** The row a y position falls in (null outside the rows). */
export function hbarRowAt(y: number, count: number): number | null {
  if (count <= 0 || y < 0 || y >= count * HBAR.row) return null;
  return Math.floor(y / HBAR.row);
}

/** The height of a ranking of `count` rows: never under what its tooltip needs. */
export const hbarHeight = (count: number) => Math.max(HBAR.minHeight, count * HBAR.row);

/** The corner radii of a horizontal bar (top left, top right, bottom right, bottom left): only the end away from zero is round. */
export function hbarRadii(length: number, thickness: number, negative: boolean): [number, number, number, number] {
  const r = barRadius(length, thickness);
  return negative ? [r, 0, 0, r] : [0, r, r, 0];
}

/** The key of a tooltip's overflow row (the smallest rows folded into one): never a series' own key (a folded series is `other`). */
export const TIP_OTHER_KEY = "tip-other";

/**
 * The rows of a tooltip: with more than `budget` the `budget - 1` largest keep their place and the rest are summed into one
 * row `makeOther` makes (its key is `TIP_OTHER_KEY`, so it never repeats a series' key).
 */
export function foldTipRows<R extends { key: string }>(items: { v: number; row: R }[], budget: number, makeOther: (sum: number) => R): R[] {
  const { keep, fold } = splitRows(items.map((x) => x.v), budget);
  const rows = keep.map((k) => items[k]!.row);
  if (fold.length > 0) rows.push(makeOther(fold.reduce((sum, k) => sum + items[k]!.v, 0)));
  return rows;
}

/** The column under a pointer at (`x`, `y`) in a plot view, or null: only inside the plot's own height counts, not the label row under it. */
export function plotColumnAt(x: number, y: number, g: { x0: number; top: number; width: number; height: number; count: number }): number | null {
  if (y < g.top || y > g.top + g.height) return null;
  return slotAt(x - g.x0, g.count, g.width);
}

export const HATCH = { stroke: 1.2, period: 5 } as const;

export type Line = { x1: number; y1: number; x2: number; y2: number };

/**
 * The 45 degree hatch of a forecast bar over the box 0..w by 0..h: lines rising to the right, `period`
 * apart (measured across the lines), clipped to the box.
 */
export function hatchLines(w: number, h: number, period: number = HATCH.period): Line[] {
  if (w <= 0 || h <= 0) return [];
  const step = period * Math.SQRT2;
  const out: Line[] = [];
  for (let s = step / 2; s < w + h; s += step) {
    const x1 = Math.max(0, s - h);
    const x2 = Math.min(w, s);
    if (x2 - x1 < 0.01) continue;
    out.push({ x1, y1: s - x1, x2, y2: s - x2 });
  }
  return out;
}

export const DIM = { inactive: 0.28, inactiveCombo: 0.55, others: 0.15, hiddenLegend: 0.4 } as const;

/**
 * How opaque one segment of one column is: dimmed when the pointer is on another column (28%, 55% in a
 * combo chart), and to 15% when the legend focuses another series. The dimmer of the two wins.
 */
export function segmentOpacity(o: { column: number; series: number; hover: number | null; focus: number | null; combo?: boolean }): number {
  const byColumn = o.hover !== null && o.hover !== o.column ? (o.combo ? DIM.inactiveCombo : DIM.inactive) : 1;
  const bySeries = o.focus !== null && o.focus !== o.series ? DIM.others : 1;
  return Math.min(byColumn, bySeries);
}

/** Toggles a series in the hidden set (a new set). */
export function toggleHidden(hidden: ReadonlySet<string>, key: string): Set<string> {
  const next = new Set(hidden);
  if (next.has(key)) next.delete(key);
  else next.add(key);
  return next;
}

/** Hiding the last visible series would leave nothing to draw: a toggle that would is ignored. */
export function canHide(keys: string[], hidden: ReadonlySet<string>, key: string): boolean {
  if (hidden.has(key)) return true;
  return keys.some(k => k !== key && !hidden.has(k));
}
