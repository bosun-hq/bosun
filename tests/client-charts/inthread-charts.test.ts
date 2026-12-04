// The chart blocks in a reply on Fish Charts (#674), the pure parts: the Y axis of a line or area (zero baseline, negatives,
// fixed bounds, percentages), tick text, the series' tokens and the 其他 fold, horizontal bars (rankings: columns, spans,
// rows, radii), the exported picture's layout.
import { expect, test } from "bun:test";
import { chartAxis, chartSeries, EXPORT, exportHeight, fitText, legendLayout, tickText } from "../../apps/client/src/ui/charts/axis";
import {
  barRadius,
  HBAR,
  hbarColumns,
  hbarDomain,
  hbarHeight,
  hbarRadii,
  hbarRowAt,
  hbarSpan,
  foldTipRows,
  plotColumnAt,
  TIP_OTHER_KEY,
} from "../../apps/client/src/ui/charts/fish/geometry";
import { guardedDraw } from "../../apps/client/src/ui/charts/fish/guard";
import { OTHER_KEY } from "../../apps/client/src/ui/charts/fish/palette";
import { axisTicks, yTicks } from "../../apps/client/src/ui/charts/fish/scale";
import { foldSeries, MAX_SERIES, parseChart, type Chart, type XYChart } from "../../apps/client/src/ui/charts/spec";

const xy = (values: (number | null)[][], extra: Record<string, unknown> = {}): XYChart => {
  const r = parseChart(JSON.stringify({ type: "line", x: values[0]!.map((_, i) => `x${i}`), series: values.map((v, i) => ({ name: `s${i}`, values: v })), ...extra }));
  if (!r.ok) throw new Error(r.reason);
  return r.value as XYChart;
};

test("axis ticks over a range that may start below zero: about four rounded steps that cover it", () => {
  expect(axisTicks(-4, 0)).toEqual([-4, -3, -2, -1, 0]);
  expect(axisTicks(-3.88, 0)).toEqual([-4, -3, -2, -1, 0]);
  expect(axisTicks(-1, 1)).toEqual([-1, -0.5, 0, 0.5, 1]);
  expect(axisTicks(3200, 3260)).toEqual([3200, 3220, 3240, 3260]);
  expect(axisTicks(0, 130)).toEqual(yTicks(130));
});

test("axis ticks cover the range and never run away", () => {
  for (const [lo, hi] of [[-7.3, 12.9], [1e12, 1e12 + 0.001], [1e-9, 2e-9], [-1e15, 1e15], [-0.004, -0.001]] as const) {
    const t = axisTicks(lo, hi);
    expect(t.length).toBeGreaterThanOrEqual(2);
    expect(t.length).toBeLessThanOrEqual(12);
    expect(t.every(Number.isFinite)).toBe(true);
    expect(t.every((v, i) => i === 0 || v > t[i - 1]!)).toBe(true);
  }
  expect(axisTicks(Number.NaN, 1)).toEqual([0]);
  expect(axisTicks(5, 5)).toEqual([5]);
});

test("a line that crosses zero keeps the zero baseline inside its axis", () => {
  const a = chartAxis(xy([[-0.42, -1.88, -3.88]], { y: { unit: "%" } }));
  expect(a.max).toBe(0);
  expect(a.min).toBeLessThanOrEqual(-3.88);
  const b = chartAxis(xy([[-2, 5, 3]]));
  expect(b.min).toBeLessThanOrEqual(-2);
  expect(b.max).toBeGreaterThanOrEqual(5);
  expect(b.ticks).toContain(0);
});

test("a line far from zero fits its data; zero close by, or an area, starts from zero", () => {
  const far = chartAxis(xy([[3210, 3235, 3220, 3260]]));
  expect(far.min).toBeGreaterThan(3000);
  expect(far.ticks).not.toContain(0);
  const near = chartAxis(xy([[25, 55, 60]]));
  expect(near.min).toBe(0);
  const area = chartAxis(xy([[3210, 3235, 3260]], { type: "area" }));
  expect(area.min).toBe(0);
  const negArea = chartAxis(xy([[-5, -8, -3]], { type: "area" }));
  expect(negArea.max).toBe(0);
});

test("percentages that reach 50 are the fixed 0, 25, 50, 75, 100; small ones are not", () => {
  const share = chartAxis(xy([[62, 27, 11]], { y: { unit: "%" } }));
  expect(share).toEqual({ min: 0, max: 100, ticks: [0, 25, 50, 75, 100] });
  const small = chartAxis(xy([[0.1, 0.4, 0.2]], { y: { unit: "%" } }));
  expect(small.max).toBeLessThan(2);
  // Over 100 (or negative) is not a share.
  expect(chartAxis(xy([[120, 40]], { y: { unit: "%" } })).max).toBeGreaterThanOrEqual(120);
});

test("a fixed range is the axis' range and its ticks stay inside it", () => {
  const a = chartAxis(xy([[1, 2, 3]], { y: { min: 0, max: 10 } }));
  expect([a.min, a.max]).toEqual([0, 10]);
  expect(a.ticks[0]).toBe(0);
  expect(a.ticks.at(-1)!).toBeLessThanOrEqual(10);
  const b = chartAxis(xy([[1, 2, 3]], { y: { min: 1.5, max: 2.5 } }));
  expect([b.min, b.max]).toEqual([1.5, 2.5]);
  expect(b.ticks.every((v) => v >= 1.5 && v <= 2.5)).toBe(true);
  // Only one bound fixed: the other follows the data.
  const c = chartAxis(xy([[1, 2, 30]], { y: { max: 40 } }));
  expect(c.max).toBe(40);
});

test("a flat line or no data still gets an axis with room", () => {
  const flat = chartAxis(xy([[3, 3, 3]]));
  expect(flat.max).toBeGreaterThan(flat.min);
  const none = chartAxis(xy([[null, null]]));
  expect(none.max).toBeGreaterThan(none.min);
});

test("tick text: compact units, a true minus, the unit, a plus when signed", () => {
  const t = tickText({ unit: "%", signed: true });
  expect(t(-2)).toBe("−2%");
  expect(t(0.5)).toBe("+0.5%");
  expect(t(0)).toBe("0%");
  expect(tickText({ unit: "", signed: false })(60000)).toBe("60K");
  expect(tickText({ unit: " 亿", signed: false })(1500)).toBe("1.5K 亿");
  expect(tickText({ unit: "", signed: false })(-1500000)).toBe("−1.5M");
  expect(tickText({ unit: "", signed: false })(0.0004)).toBe("0.0004");
});

test("series: one is the single-series ink, then the palette in order, the folded rest is Other", () => {
  expect(chartSeries(xy([[1, 2]])).map((s) => s.token)).toEqual(["fish-single"]);
  expect(chartSeries(xy([[1, 2], [2, 3], [3, 4]])).map((s) => s.token)).toEqual(["fish-1", "fish-2", "fish-3"]);
  const eleven = xy(Array.from({ length: 11 }, (_, i) => [i, i + 1]));
  const s = chartSeries(eleven);
  expect(eleven.series.length).toBe(MAX_SERIES + 1);
  expect(s.map((x) => x.token)).toEqual(["fish-1", "fish-2", "fish-3", "fish-4", "fish-5", "fish-6", "fish-7", "fish-8", "fish-other"]);
  expect(s.at(-1)!.key).toBe("other");
  expect(s.at(-1)!.label).toBe("其他（3 个序列）");
  expect(s[0]!.key).toBe("s0");
});

test("the ninth series on fold into 其他, summed; eight or fewer are untouched", () => {
  const eight = Array.from({ length: 8 }, (_, i) => ({ name: `s${i}`, values: [1, 2] }));
  expect(foldSeries(eight)).toEqual({ kept: eight, folded: [] });
  const ten = [...eight, { name: "a", values: [5, null] }, { name: "b", values: [6, 7] }];
  const f = foldSeries(ten)!;
  expect(f.kept.length).toBe(9);
  expect(f.kept[8]).toEqual({ name: "其他", values: [11, 7] });
  expect(f.folded).toEqual(["a", "b"]);
});

test("a ranking: the labels get at most 40% of the width, the longest bar ends short of its figure", () => {
  const c = hbarColumns(600, 80, 40, false);
  expect(c.label).toBe(80);
  expect(c.trackX).toBe(80 + HBAR.gap);
  expect(c.trackX + c.trackWidth + HBAR.gap + 40).toBe(600);
  expect(hbarColumns(600, 500, 40, false).label).toBe(240);
  expect(hbarColumns(100, 90, 40, false).label).toBe(HBAR.labelMin);
  // Negative values need room left of zero for their figures.
  expect(hbarColumns(600, 80, 40, true).trackX).toBe(80 + HBAR.gap + 40 + HBAR.gap);
  expect(hbarColumns(10, 80, 40, false).trackWidth).toBe(10);
});

test("ranking bars run from zero: right for a positive value, left for a negative one", () => {
  expect(hbarDomain([62, 27, 11])).toEqual({ min: 0, max: 62 });
  expect(hbarDomain([-5, 10])).toEqual({ min: -5, max: 10 });
  expect(hbarDomain([0, 0])).toEqual({ min: 0, max: 1 });
  expect(hbarDomain([])).toEqual({ min: 0, max: 1 });
  const d = { min: 0, max: 62 };
  expect(hbarSpan(62, d, 400)).toEqual({ x: 0, width: 400, zero: 0 });
  expect(hbarSpan(31, d, 400).width).toBeCloseTo(200, 6);
  const neg = { min: -5, max: 15 };
  const left = hbarSpan(-5, neg, 400);
  expect(left.zero).toBeCloseTo(100, 6);
  expect(left.x).toBeCloseTo(0, 6);
  expect(left.width).toBeCloseTo(100, 6);
  const right = hbarSpan(15, neg, 400);
  expect(right.x).toBeCloseTo(100, 6);
  expect(right.x + right.width).toBeCloseTo(400, 6);
});

test("rows: 30px each, never a chart shorter than its tooltip; the pointer finds its row", () => {
  expect(hbarHeight(3)).toBe(HBAR.minHeight);
  expect(hbarHeight(10)).toBe(300);
  expect(hbarHeight(50)).toBe(1500);
  expect(hbarRowAt(0, 3)).toBe(0);
  expect(hbarRowAt(29.9, 3)).toBe(0);
  expect(hbarRowAt(30, 3)).toBe(1);
  expect(hbarRowAt(89, 3)).toBe(2);
  expect(hbarRowAt(90, 3)).toBeNull();
  expect(hbarRowAt(-1, 3)).toBeNull();
  expect(hbarRowAt(10, 0)).toBeNull();
});

test("a ranking bar rounds only the end away from zero, by the bar rule", () => {
  const r = barRadius(300, 18.6);
  expect(r).toBeCloseTo(3.72, 5);
  expect(hbarRadii(300, 18.6, false)).toEqual([0, r, r, 0]);
  expect(hbarRadii(300, 18.6, true)).toEqual([r, 0, 0, r]);
  // A stub of a bar rounds by its own short side (1.5 at least).
  expect(hbarRadii(2, 18.6, false)[1]).toBe(1.5);
});

test("the picture of a chart: the card's padding, header, plot and legend rows", () => {
  const lines = xy([[1, 2], [2, 3], [3, 4]]);
  const withLegend = exportHeight(lines, 860, ["a", "b", "c"]);
  const alone = exportHeight(xy([[1, 2]]), 860, ["a"]);
  expect(withLegend - alone).toBe(EXPORT.legendGap + EXPORT.legendRow);
  expect(alone).toBe(EXPORT.pad + EXPORT.header + EXPORT.gap + EXPORT.plotTop + EXPORT.plot + EXPORT.labelRow + EXPORT.pad);
  const rank = parseChart(JSON.stringify({ type: "bar", x: ["a", "b", "c", "d"], series: [{ values: [4, 3, 2, 1] }] }));
  if (!rank.ok) throw new Error(rank.reason);
  expect(exportHeight(rank.value as Chart, 860)).toBe(EXPORT.pad + EXPORT.header + EXPORT.gap + 4 * HBAR.row + EXPORT.pad);
});

test("the legend wraps on the 6px gap", () => {
  const one = legendLayout(["a", "b"], 860);
  expect(one.map((x) => x.row)).toEqual([0, 0]);
  expect(one[1]!.x).toBe(one[0]!.x + one[0]!.width + EXPORT.legendItemGap);
  const many = legendLayout(Array.from({ length: 12 }, (_, i) => `a long series name ${i}`), 400);
  expect(many.at(-1)!.row).toBeGreaterThan(0);
  expect(many.every((x) => x.x + x.width <= 400 - EXPORT.pad + 1e-9)).toBe(true);
  expect(many[0]!.x).toBe(EXPORT.pad);
});

test("one fixed bound: the other side still follows the data, from zero for an area, in whole steps", () => {
  // An area with only a top: the bottom is zero (an area starts there), labelled, not the data's 5.
  const area = chartAxis(xy([[5, 40, 80]], { type: "area", y: { max: 100 } }));
  expect(area.min).toBe(0);
  expect(area.max).toBe(100);
  expect(area.ticks[0]).toBe(0);
  expect(area.ticks.at(-1)).toBe(100);
  // A line with only a bottom of zero: the top is widened to a whole step above the data, with its tick.
  const top = chartAxis(xy([[3, 50, 98]], { y: { min: 0 } }));
  expect(top.min).toBe(0);
  expect(top.max).toBeGreaterThanOrEqual(98);
  expect(top.ticks.at(-1)).toBe(top.max);
  expect(top.ticks[0]).toBe(0);
  // A line with only a top far from zero: the bottom fits the data, in whole steps.
  const fit = chartAxis(xy([[3210, 3235, 3260]], { y: { max: 3300 } }));
  expect(fit.max).toBe(3300);
  expect(fit.min).toBeLessThanOrEqual(3210);
  expect(fit.min).toBeGreaterThan(3000);
  expect(fit.ticks[0]).toBe(fit.min);
});

test("a fixed bound beyond all the data never reverses the axis", () => {
  const a = chartAxis(xy([[-5, -2]], { y: { min: 0 } }));
  expect(a.min).toBe(0);
  expect(a.max).toBeGreaterThan(a.min);
  expect(a.ticks.length).toBeGreaterThanOrEqual(2);
  const b = chartAxis(xy([[5, 9]], { y: { max: 0 } }));
  expect(b.max).toBe(0);
  expect(b.min).toBeLessThan(b.max);
  const c = chartAxis(xy([[5, 9]], { type: "area", y: { max: 0 } }));
  expect(c.max).toBeGreaterThan(c.min);
  for (const axis of [a, b, c]) expect(axis.ticks.every((t) => t >= axis.min && t <= axis.max)).toBe(true);
});

test("tooltip rows: the overflow row never repeats a series' key, also when 其他 is among the largest", () => {
  const row = (key: string) => ({ key, label: key, value: "", token: "fish-1" as const });
  const items = [{ v: 90, row: row(OTHER_KEY) }, { v: 80, row: row("s0") }, { v: 5, row: row("s1") }, { v: 4, row: row("s2") }, { v: 3, row: row("s3") }];
  const rows = foldTipRows(items, 3, (sum) => ({ ...row(TIP_OTHER_KEY), value: String(sum) }));
  expect(rows.map((r) => r.key)).toEqual([OTHER_KEY, "s0", TIP_OTHER_KEY]);
  expect(new Set(rows.map((r) => r.key)).size).toBe(rows.length);
  expect(rows.at(-1)!.value).toBe("12");
  expect(TIP_OTHER_KEY).not.toBe(OTHER_KEY);
  // Everything fits: no overflow row.
  expect(foldTipRows(items.slice(0, 2), 3, () => row(TIP_OTHER_KEY)).map((r) => r.key)).toEqual([OTHER_KEY, "s0"]);
});

test("identical bands are one band: bands are keyed by their stretch", () => {
  const c = xy([[1, 2, 3, 4]], { bands: [{ from: "x1", to: "x2", label: "a" }, { from: 1, to: 2, label: "b" }, { from: "x2", to: "x1" }, { from: 3, to: 3, label: "c" }] });
  expect(c.bands).toEqual([{ from: 1, to: 2, label: "a" }, { from: 3, to: 3, label: "c" }]);
});

test("a draw guard tells its owner once and stops; with no owner a failure is thrown, never swallowed", async () => {
  let drawn = 0;
  let told = 0;
  const draw = guardedDraw<number>((n) => {
    drawn++;
    if (n === 2) throw new Error("bad");
  }, () => told++);
  draw(1);
  draw(2);
  draw(3);
  await Promise.resolve();
  expect([drawn, told]).toEqual([2, 1]);
  const bare = guardedDraw<number>(() => {
    throw new Error("bad");
  });
  expect(() => bare(1)).toThrow("bad");
});

test("only the plot's own height takes the pointer, not the label row under it", () => {
  const g = { x0: 40, top: 8, width: 400, height: 200, count: 4 };
  expect(plotColumnAt(40, 8, g)).toBe(0);
  expect(plotColumnAt(139, 100, g)).toBe(0);
  expect(plotColumnAt(141, 100, g)).toBe(1);
  expect(plotColumnAt(440, 208, g)).toBe(3);
  expect(plotColumnAt(200, 209, g)).toBeNull();
  expect(plotColumnAt(200, 7, g)).toBeNull();
  expect(plotColumnAt(10, 100, g)).toBeNull();
  expect(plotColumnAt(200, 215, g)).toBeNull(); // the X labels
});

test("text that does not fit ends in an ellipsis; text that fits is untouched", () => {
  const measure = (s: string) => s.length * 6;
  expect(fitText("short", 100, measure)).toBe("short");
  const long = "x".repeat(80);
  const cut = fitText(long, 120, measure);
  expect(cut.endsWith("…")).toBe(true);
  expect(measure(cut)).toBeLessThanOrEqual(120);
  expect(cut.length).toBe(20);
  expect(fitText(long, 5, measure)).toBe("…");
  expect(fitText(long, 0, measure)).toBe("");
});
