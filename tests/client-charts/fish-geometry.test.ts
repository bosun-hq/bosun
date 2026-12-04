// Fish Charts (#674) shapes: bar slots, widths and radii, stacks, monotone lines, tooltip placement, the hatch,
// dimming, and the legend's toggles.
import { expect, test } from "bun:test";
import {
  barLeft,
  barRadius,
  barWidth,
  canHide,
  DIM,
  hatchLines,
  monotonePath,
  monotoneSegments,
  runsOf,
  segmentOpacity,
  slotAt,
  splitRows,
  slotOf,
  stackSegments,
  textWidth,
  toggleHidden,
  tooltipHeight,
  tooltipPlacement,
  tooltipRowBudget,
  tooltipWidth,
} from "../../apps/client/src/ui/charts/fish/geometry";

test("slots divide the plot evenly and find the column under a point", () => {
  expect(slotOf(2, 10, 500)).toEqual({ x: 100, width: 50, center: 125 });
  expect(slotAt(0, 10, 500)).toBe(0);
  expect(slotAt(499, 10, 500)).toBe(9);
  expect(slotAt(500, 10, 500)).toBe(9);
  expect(slotAt(-1, 10, 500)).toBeNull();
  expect(slotAt(501, 10, 500)).toBeNull();
  expect(slotAt(5, 0, 500)).toBeNull();
});

test("a single bar is 62% of its slot, at most 40px", () => {
  expect(barWidth(50, "single")).toBeCloseTo(31, 5);
  expect(barWidth(100, "single")).toBe(40);
  expect(barWidth(100, "stacked")).toBe(40);
  expect(barWidth(2, "single")).toBeCloseTo(1.24, 5);
  expect(barWidth(0.5, "single")).toBe(1);
});

test("grouped bars share up to 72% of the slot with a 2px gap", () => {
  const slot = 80;
  const w = barWidth(slot, "grouped", 2);
  expect(w * 2 + 2).toBeCloseTo(slot * 0.72, 5);
  const three = barWidth(slot, "grouped", 3);
  expect(three * 3 + 4).toBeCloseTo(slot * 0.72, 5);
  expect(barWidth(400, "grouped", 2)).toBe(40);
  expect(barWidth(50, "grouped", 1)).toBeCloseTo(31, 5);
  // The group is centred in the slot, its bars 2px apart.
  const left0 = barLeft(0, slot, w, 0, 2);
  const left1 = barLeft(0, slot, w, 1, 2);
  expect(left1 - left0).toBeCloseTo(w + 2, 5);
  expect(left0 + (w * 2 + 2) / 2).toBeCloseTo(slot / 2, 5);
});

test("corner radius is 20% of the short side, clamped to 1.5..10, half in a stack", () => {
  expect(barRadius(30, 100)).toBe(6);
  expect(barRadius(40, 400)).toBe(8);
  expect(barRadius(200, 400)).toBe(10);
  expect(barRadius(4, 100)).toBe(1.5);
  expect(barRadius(30, 2)).toBe(1.5);
  expect(barRadius(30, 100, true)).toBe(3);
  expect(barRadius(200, 400, true)).toBe(5);
});

test("a stack's segments sit 2px apart and 2px above the baseline", () => {
  const scale = (v: number) => v; // one pixel a unit
  const segs = stackSegments([50, 30, 20], scale, 200);
  expect(segs.map((s) => s.index)).toEqual([0, 1, 2]);
  // The first segment: from 150 to 200 less the gap at its bottom.
  expect(segs[0]).toMatchObject({ y: 150, height: 48 });
  expect(segs[0]!.y + segs[0]!.height).toBe(198);
  // The second starts where the first one's value ends; its bottom is 2px above that.
  expect(segs[1]).toMatchObject({ y: 120, height: 28 });
  expect(segs[1]!.y + segs[1]!.height).toBe(148);
  expect(segs[2]).toMatchObject({ y: 100, height: 18 });
  // The gaps between segments are all 2px.
  expect(segs[1]!.y + segs[1]!.height + 2).toBe(segs[0]!.y);
  expect(segs[2]!.y + segs[2]!.height + 2).toBe(segs[1]!.y);
});

test("a stack skips segments without a value and never draws under a pixel", () => {
  const segs = stackSegments([10, 0, 0.5, 40], (v) => v, 100);
  expect(segs.map((s) => s.index)).toEqual([0, 2, 3]);
  expect(segs[1]!.height).toBe(1);
});

test("the monotone curve never overshoots the data and keeps flat stretches flat", () => {
  const pts = [{ x: 0, y: 10 }, { x: 10, y: 10 }, { x: 20, y: 50 }, { x: 30, y: 50 }, { x: 40, y: 20 }];
  const segs = monotoneSegments(pts);
  expect(segs.length).toBe(4);
  // Flat stretches: both control points on the line.
  expect(segs[0]!.c1.y).toBe(10);
  expect(segs[0]!.c2.y).toBe(10);
  expect(segs[2]!.c1.y).toBe(50);
  expect(segs[2]!.c2.y).toBe(50);
  // Between two points every control point stays within their y range (no overshoot).
  segs.forEach((s, i) => {
    const lo = Math.min(pts[i]!.y, pts[i + 1]!.y);
    const hi = Math.max(pts[i]!.y, pts[i + 1]!.y);
    for (const c of [s.c1, s.c2]) {
      expect(c.y).toBeGreaterThanOrEqual(lo - 1e-9);
      expect(c.y).toBeLessThanOrEqual(hi + 1e-9);
      expect(c.x).toBeGreaterThanOrEqual(pts[i]!.x);
      expect(c.x).toBeLessThanOrEqual(pts[i + 1]!.x);
    }
  });
});

test("monotone path data starts with a move and joins the points with cubics", () => {
  expect(monotonePath([])).toBe("");
  expect(monotonePath([{ x: 1, y: 2 }])).toBe("M1 2");
  expect(monotonePath([{ x: 0, y: 0 }, { x: 30, y: 30 }])).toBe("M0 0C10 10 20 20 30 30");
  const d = monotonePath([{ x: 0, y: 5 }, { x: 10, y: 0 }, { x: 20, y: 5 }]);
  expect(d.startsWith("M0 5C")).toBe(true);
  expect((d.match(/C/g) ?? []).length).toBe(2);
  // A turning point is a flat tangent: the curve passes the peak horizontally.
  expect(monotoneSegments([{ x: 0, y: 5 }, { x: 10, y: 0 }, { x: 20, y: 5 }])[0]!.c2.y).toBe(0);
});

test("a line is drawn run by run, a missing value ending a run", () => {
  expect(runsOf([1, 2, null, 3, 4, 5, null])).toEqual([{ start: 0, values: [1, 2] }, { start: 3, values: [3, 4, 5] }]);
  expect(runsOf([null, null])).toEqual([]);
  expect(runsOf([Number.NaN, 2])).toEqual([{ start: 1, values: [2] }]);
});

test("the tooltip goes 10px right of the hotspot and flips left when there is no room", () => {
  const area = { width: 600, height: 300 };
  const right = tooltipPlacement({ anchorX: 100, top: 12, width: 160, height: 100, area });
  expect(right).toEqual({ left: 110, top: 12, flipped: false });
  const flipped = tooltipPlacement({ anchorX: 500, leftX: 460, top: 12, width: 160, height: 100, area });
  expect(flipped).toEqual({ left: 290, top: 12, flipped: true });
  // It just fits: right edge 8px from the edge of the area.
  expect(tooltipPlacement({ anchorX: 422, top: 0, width: 160, height: 50, area }).flipped).toBe(false);
  expect(tooltipPlacement({ anchorX: 423, top: 0, width: 160, height: 50, area }).flipped).toBe(true);
});

test("the tooltip stays at least 8px from every edge", () => {
  const area = { width: 300, height: 200 };
  // Flipped past the left edge: clamped to 8.
  expect(tooltipPlacement({ anchorX: 100, leftX: 60, top: 0, width: 260, height: 50, area }).left).toBe(8);
  expect(tooltipPlacement({ anchorX: 10, top: -30, width: 100, height: 50, area }).top).toBe(8);
  expect(tooltipPlacement({ anchorX: 10, top: 190, width: 100, height: 50, area }).top).toBe(142);
  // Wider than the area: pinned to the left edge.
  expect(tooltipPlacement({ anchorX: 10, top: 0, width: 400, height: 50, area }).left).toBe(8);
});

test("a tooltip is at least 148px wide and tall enough for its rows", () => {
  expect(tooltipWidth([{ label: "A", value: "1" }], "1")).toBe(148);
  expect(tooltipWidth([{ label: "Claude Code", value: "US$11,187.01 · 部分" }], "11 月 20 日")).toBeGreaterThan(148);
  expect(textWidth("ab", 12)).toBeCloseTo(13.92, 5);
  expect(textWidth("费用", 12)).toBe(24);
  expect(tooltipHeight(3, true)).toBeGreaterThan(tooltipHeight(3, false));
  expect(tooltipHeight(4, false)).toBe(tooltipHeight(3, false) + 22);
  expect(tooltipHeight(0, false, true)).toBeGreaterThan(tooltipHeight(0, false));
});

test("the forecast hatch is 45 degree lines 5px apart, clipped to the bar", () => {
  const lines = hatchLines(30, 40);
  expect(lines.length).toBeGreaterThan(5);
  for (const l of lines) {
    // Rising to the right at 45 degrees: x grows as y falls by the same amount.
    expect(l.x2 - l.x1).toBeCloseTo(l.y1 - l.y2, 9);
    for (const [x, y] of [[l.x1, l.y1], [l.x2, l.y2]] as const) {
      expect(x).toBeGreaterThanOrEqual(-1e-9);
      expect(x).toBeLessThanOrEqual(30 + 1e-9);
      expect(y).toBeGreaterThanOrEqual(-1e-9);
      expect(y).toBeLessThanOrEqual(40 + 1e-9);
    }
  }
  // Across the lines they are 5px apart: along x they are 5 * sqrt 2.
  // (each line is x + y = s: the s of neighbours differ by 5 * sqrt 2, which is 5px between the lines).
  for (let i = 1; i < lines.length; i++) {
    const s = (l: (typeof lines)[number]) => l.x1 + l.y1;
    expect(s(lines[i]!) - s(lines[i - 1]!)).toBeCloseTo(5 * Math.SQRT2, 9);
  }
  expect(hatchLines(0, 10)).toEqual([]);
  expect(hatchLines(10, 10, 2).length).toBeGreaterThan(hatchLines(10, 10, 5).length);
});

test("inactive columns dim to 28% (55% in a combo) and a focused legend item dims the others to 15%", () => {
  const base = { column: 3, series: 0, hover: null, focus: null };
  expect(segmentOpacity(base)).toBe(1);
  expect(segmentOpacity({ ...base, hover: 3 })).toBe(1);
  expect(segmentOpacity({ ...base, hover: 4 })).toBe(DIM.inactive);
  expect(DIM.inactive).toBe(0.28);
  expect(segmentOpacity({ ...base, hover: 4, combo: true })).toBe(0.55);
  expect(segmentOpacity({ ...base, focus: 1 })).toBe(0.15);
  expect(segmentOpacity({ ...base, focus: 0 })).toBe(1);
  // Both: the dimmer wins.
  expect(segmentOpacity({ ...base, hover: 4, focus: 1 })).toBe(0.15);
  expect(DIM.hiddenLegend).toBe(0.4);
});

test("the legend toggles series and refuses to hide the last one", () => {
  const none: ReadonlySet<string> = new Set();
  const a = toggleHidden(none, "a");
  expect([...a]).toEqual(["a"]);
  expect([...toggleHidden(a, "a")]).toEqual([]);
  expect([...none]).toEqual([]);
  expect(canHide(["a", "b"], none, "a")).toBe(true);
  expect(canHide(["a", "b"], new Set(["a"]), "b")).toBe(false);
  expect(canHide(["a", "b"], new Set(["a"]), "a")).toBe(true);
  expect(canHide(["a"], none, "a")).toBe(false);
});

test("a tooltip never grows past the plot: the smallest rows fold into Other", () => {
  // A 200px plot has room for 5 rows with a total, and a tooltip of that many fits in it.
  const budget = tooltipRowBudget(200, true);
  expect(budget).toBe(5);
  expect(tooltipHeight(budget, true)).toBeLessThanOrEqual(200);
  expect(tooltipHeight(budget + 1, true)).toBeGreaterThan(200);
  expect(tooltipRowBudget(140, true)).toBe(3);
  expect(tooltipRowBudget(20, true)).toBe(2);
  expect(splitRows([5, 1, 9], 5)).toEqual({ keep: [0, 1, 2], fold: [] });
  // Nine series, room for five: the four largest stay in place, the other five fold.
  const values = [10, 80, 5, 70, 60, 3, 50, 2, 1];
  const split = splitRows(values, 5);
  expect(split.keep).toEqual([1, 3, 4, 6]);
  expect(split.fold).toEqual([0, 2, 5, 7, 8]);
  expect(split.keep.length + 1).toBe(5);
  expect(splitRows([1, 2, 3], 1).keep).toEqual([2]);
});
