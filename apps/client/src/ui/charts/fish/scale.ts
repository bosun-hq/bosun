// Axis maths of Fish Charts (#674), pure: rounded Y steps, compact units, full numbers, label thinning.

/** The steps a rounded Y axis counts in (times a power of ten); 2.5 only from 1 up, where it has one decimal at most. */
const STEPS = [1, 2, 2.5, 5, 10];
const STEPS_SMALL = [1, 2, 5, 10];

/**
 * Y ticks from zero: about four rounded steps (1, 2, 2.5, 5 x 10^n) that reach `max`. With nothing to draw (no
 * data, all zero) there is only the baseline: `[0]`, and no label but 0.
 */
export function yTicks(max: number, target = 4): number[] {
  if (!Number.isFinite(max) || max <= 0) return [0];
  const raw = max / target;
  const pow = 10 ** Math.floor(Math.log10(raw));
  const step = (pow < 1 ? STEPS_SMALL : STEPS).map(k => k * pow).find(s => s >= raw - 1e-12)!;
  const out: number[] = [];
  for (let i = 0; i < 1000; i++) {
    const v = Number((i * step).toPrecision(12));
    out.push(v);
    if (v >= max - 1e-12) break;
  }
  return out;
}

/**
 * Y ticks over `min`..`max` that may start below zero or above it: about four rounded steps (the same ones as
 * `yTicks`) that cover the range, so the first tick is at or below `min` and the last at or above `max`. From zero
 * it is `yTicks`. An empty or reversed range has only `[min]`; a range too fine for the number it sits on (1e15 + 1)
 * gives the two bounds. Never more than a dozen.
 */
export function axisTicks(min: number, max: number, target = 4): number[] {
  if (!Number.isFinite(min) || !Number.isFinite(max)) return [0];
  if (min === 0) return yTicks(max, target);
  if (!(max > min)) return [min];
  const raw = (max - min) / target;
  const pow = 10 ** Math.floor(Math.log10(raw));
  const step = (pow < 1 ? STEPS_SMALL : STEPS).map(k => k * pow).find(s => s >= raw - 1e-12)!;
  const first = Math.floor(min / step + 1e-9);
  const last = Math.ceil(max / step - 1e-9);
  const out: number[] = [];
  for (let i = first; i <= last && out.length < 12; i++) {
    const v = Number((i * step).toPrecision(12)) || 0;
    if (out.length === 0 || v > out[out.length - 1]!) out.push(v);
  }
  return out.length >= 2 ? out : [min, max];
}

/** Percentages are always 0 / 25 / 50 / 75 / 100. */
export const PERCENT_TICKS = [0, 25, 50, 75, 100] as const;

const trim = (n: number, digits: number) => n.toFixed(digits).replace(/\.0+$|(\.\d*?[1-9])0+$/, "$1");
const UNITS = ["", "K", "M", "B", "T"];
/** Decimals of a figure in a unit: none from 100, one from 10, else two (840K, 35.5B, 1.5B). */
const decimals = (v: number) => (v >= 100 ? 0 : v >= 10 ? 1 : 2);

/**
 * Compact units for axes, tiles and lists: 840, 1.5K, 12M, 35.5B. A figure that rounds up to 1000 takes the next
 * unit (999999 is 1M, not 1000K). Under 1 it keeps enough decimals to tell the steps apart (0.0004, 0.05).
 */
export function compactNumber(n: number): string {
  if (!Number.isFinite(n)) return "0";
  const abs = Math.abs(n);
  const sign = n < 0 ? "-" : "";
  if (abs === 0) return "0";
  if (abs < 1) {
    const places = Math.min(10, Math.max(2, 1 - Math.floor(Math.log10(abs))));
    const text = trim(abs, places);
    return text === "0" ? "0" : `${sign}${text}`;
  }
  if (abs >= 1e15) return `${sign}${abs.toExponential(1).replace(".0e", "e").replace("e+", "e")}`;
  let idx = 0;
  let v = abs;
  while (v >= 1000 && idx < UNITS.length - 1) {
    v /= 1000;
    idx++;
  }
  const places = (x: number) => (idx === 0 ? (x >= 10 ? 0 : 1) : decimals(x));
  if (Number(v.toFixed(places(v))) >= 1000 && idx < UNITS.length - 1) {
    v /= 1000;
    idx++;
  }
  return `${sign}${trim(v, places(v))}${UNITS[idx]}`;
}

/** Full numbers with thousands separators, for tooltips: 12,345,678 and 1,234.56 (never "-0"). */
export function fullNumber(n: number, decimals = 0): string {
  const [int, frac] = Math.abs(n).toFixed(decimals).split(".");
  const grouped = int!.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const zero = Number(Math.abs(n).toFixed(decimals)) === 0;
  return `${n < 0 && !zero ? "-" : ""}${grouped}${frac ? `.${frac}` : ""}`;
}

/** Percent axis labels: 0%, 25%, ... */
export const percentLabel = (n: number) => `${n}%`;

export type LabelKind = "line" | "bar";

/** How many X labels a chart `plotWidth` wide carries: lines 2 to 6, bars about 7 (about 10 when large). */
export function labelTarget(kind: LabelKind, plotWidth: number): number {
  if (kind === "line") return Math.max(2, Math.min(6, Math.floor(plotWidth / 120)));
  const wanted = plotWidth >= 720 ? 10 : 7;
  return Math.max(2, Math.min(wanted, Math.floor(plotWidth / 52)));
}

/**
 * The indices of the X labels: `target` of `count`, evenly spread, the first and the last always among them
 * (the one before the last is dropped when it would crowd it).
 */
export function thinLabels(count: number, target: number): number[] {
  if (count <= 0) return [];
  if (count <= target) return Array.from({ length: count }, (_, i) => i);
  if (target <= 1) return [count - 1];
  const step = Math.ceil((count - 1) / (target - 1));
  const out: number[] = [];
  for (let i = 0; i < count - 1; i += step) out.push(i);
  if (out.length > 1 && count - 1 - out[out.length - 1]! < step / 2) out.pop();
  out.push(count - 1);
  return out;
}

/** A small chart (a sparkline) shows only its first and last label and no Y labels. */
export const isSmallChart = (width: number, height: number) => width < 240 || height < 96;

/** The indices of the labels of a small chart: first and last. */
export const smallLabels = (count: number) => (count <= 1 ? [0] : [0, count - 1]).filter(i => i < count);

/** Room the Y labels need left of the plot: the widest label at 11px, plus a gap. */
export function yGutter(labels: string[], charWidth = 6.8, gap = 14): number {
  return Math.ceil(Math.max(0, ...labels.map(l => l.length)) * charWidth + gap);
}
