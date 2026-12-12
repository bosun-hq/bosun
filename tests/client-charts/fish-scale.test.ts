// Fish Charts (#674) axis maths: rounded Y steps, percentages, compact units, full numbers, label counts.
import { expect, test } from "bun:test";
import {
  compactNumber,
  fullNumber,
  isSmallChart,
  labelTarget,
  PERCENT_TICKS,
  smallLabels,
  thinLabels,
  yGutter,
  yTicks,
} from "../../apps/client/src/ui/charts/fish/scale";

test("Y ticks are about four rounded steps from zero that reach the top", () => {
  expect(yTicks(2150)).toEqual([0, 1000, 2000, 3000]);
  expect(yTicks(800)).toEqual([0, 200, 400, 600, 800]);
  expect(yTicks(690)).toEqual([0, 200, 400, 600, 800]);
  expect(yTicks(7)).toEqual([0, 2, 4, 6, 8]);
  expect(yTicks(0.9)).toEqual([0, 0.5, 1]);
  expect(yTicks(100)).toEqual([0, 25, 50, 75, 100]);
  for (const max of [3, 17, 230, 1234, 98765, 4.2e9]) {
    const t = yTicks(max);
    expect(t[0]).toBe(0);
    expect(t[t.length - 1]!).toBeGreaterThanOrEqual(max);
    expect(t.length).toBeGreaterThanOrEqual(3);
    expect(t.length).toBeLessThanOrEqual(6);
  }
});

test("an empty or all-zero chart has the baseline and no other label", () => {
  for (const max of [0, -3, Number.NaN, Number.POSITIVE_INFINITY]) expect(yTicks(max)).toEqual([0]);
});

test("small magnitudes keep distinct, honest labels (no 2.5 step under 1)", () => {
  expect(yTicks(0.1)).toEqual([0, 0.05, 0.1]);
  expect(yTicks(0.1).map(compactNumber)).toEqual(["0", "0.05", "0.1"]);
  const tiny = yTicks(0.0004);
  expect(tiny).toEqual([0, 0.0001, 0.0002, 0.0003, 0.0004]);
  expect(tiny.map(compactNumber)).toEqual(["0", "0.0001", "0.0002", "0.0003", "0.0004"]);
  for (const max of [0.003, 0.02, 0.07, 0.4, 0.9, 1.4, 6e-7]) {
    const labels = yTicks(max).map(compactNumber);
    expect(new Set(labels).size).toBe(labels.length);
  }
  // From 1 up the 2.5 step stays: 2.5, 5, 7.5, 10.
  expect(yTicks(10)).toEqual([0, 2.5, 5, 7.5, 10]);
  expect(yTicks(10).map(compactNumber)).toEqual(["0", "2.5", "5", "7.5", "10"]);
});

test("percentages are fixed at 0, 25, 50, 75, 100", () => {
  expect([...PERCENT_TICKS]).toEqual([0, 25, 50, 75, 100]);
});

test("axes use compact units", () => {
  expect([0, 7, 12, 840, 1000, 1500, 12_000, 2_500_000, 35_000_000_000, 1.2e12].map(compactNumber))
    .toEqual(["0", "7", "12", "840", "1k", "1.5k", "12k", "2.5M", "35B", "1.2T"]);
  expect(compactNumber(72_513)).toBe("72.5k");
  expect(compactNumber(2_980_000_000)).toBe("2.98B");
  expect(compactNumber(0.25)).toBe("0.25");
  expect(compactNumber(0.005)).toBe("0.005");
  expect(compactNumber(-1500)).toBe("-1.5k");
});

test("a figure that rounds up to 1000 takes the next unit", () => {
  expect(compactNumber(999)).toBe("999");
  expect(compactNumber(999.96)).toBe("1k");
  expect(compactNumber(999_999)).toBe("1M");
  expect(compactNumber(999_950)).toBe("1M");
  expect(compactNumber(999_400)).toBe("999k");
  expect(compactNumber(999_999_999)).toBe("1B");
  expect(compactNumber(999_999_999_999)).toBe("1T");
  expect(compactNumber(1e15)).toBe("1e15");
  expect(compactNumber(Number.NaN)).toBe("0");
  expect(compactNumber(1e-12)).toBe("0");
});

test("one rule for axes, tiles and lists: 35.5B, 12.9M, 840k, 1.5B", () => {
  expect([35_500_000_000, 12_900_000, 840_000, 1_500_000_000, 4_350_000_000, 6_490_000_000, 409_000_000].map(compactNumber))
    .toEqual(["35.5B", "12.9M", "840k", "1.5B", "4.35B", "6.49B", "409M"]);
});

test("tooltips use full numbers with thousands separators", () => {
  expect(fullNumber(0)).toBe("0");
  expect(fullNumber(1234567)).toBe("1,234,567");
  expect(fullNumber(1234.5, 2)).toBe("1,234.50");
  expect(fullNumber(-9876543)).toBe("-9,876,543");
  expect(fullNumber(999)).toBe("999");
  expect(fullNumber(-0.4)).toBe("0");
  expect(fullNumber(-0.4, 1)).toBe("-0.4");
  expect(fullNumber(-0.004, 2)).toBe("0.00");
});

test("X labels: lines carry 2 to 6, bars about 7, large bars about 10", () => {
  expect(labelTarget("line", 100)).toBe(2);
  expect(labelTarget("line", 480)).toBe(4);
  expect(labelTarget("line", 2000)).toBe(6);
  expect(labelTarget("bar", 600)).toBe(7);
  expect(labelTarget("bar", 1000)).toBe(10);
  expect(labelTarget("bar", 160)).toBe(3);
});

test("label thinning keeps the first and the last and spreads the rest", () => {
  expect(thinLabels(5, 7)).toEqual([0, 1, 2, 3, 4]);
  expect(thinLabels(30, 7)).toEqual([0, 5, 10, 15, 20, 25, 29]);
  expect(thinLabels(24, 8)).toEqual([0, 4, 8, 12, 16, 20, 23]);
  expect(thinLabels(90, 10)).toEqual([0, 10, 20, 30, 40, 50, 60, 70, 80, 89]);
  expect(thinLabels(10, 1)).toEqual([9]);
  expect(thinLabels(0, 7)).toEqual([]);
  for (const n of [8, 31, 60, 365]) {
    const i = thinLabels(n, 7);
    expect(i[0]).toBe(0);
    expect(i[i.length - 1]).toBe(n - 1);
    expect([...i].sort((a, b) => a - b)).toEqual(i);
  }
});

test("a small chart shows only its first and last label", () => {
  expect(isSmallChart(200, 56)).toBe(true);
  expect(isSmallChart(600, 200)).toBe(false);
  expect(smallLabels(12)).toEqual([0, 11]);
  expect(smallLabels(1)).toEqual([0]);
  expect(smallLabels(0)).toEqual([]);
});

test("the Y gutter follows the widest label", () => {
  expect(yGutter(["0", "500", "1.5k"])).toBeGreaterThan(yGutter(["0", "5"]));
  expect(yGutter([])).toBe(14);
});
