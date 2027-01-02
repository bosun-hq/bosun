import { expect, it } from "vitest";
import { firstRow, newestWindow, ROWS_AT_FIRST, windowFrom } from "./row-window.ts";

const rows = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => ({ id: `r${from + i}` }));

it("starts with the newest rows, or with all of a short thread", () => {
  expect(firstRow(rows(0, 200), newestWindow(rows(0, 200)))).toBe(200 - ROWS_AT_FIRST);
  expect(firstRow(rows(0, 10), newestWindow(rows(0, 10)))).toBe(0);
  expect(newestWindow([])).toBeUndefined();
  expect(firstRow([], undefined)).toBe(0);
});

it("keeps its first row while others come in before and after it", () => {
  const window = windowFrom(rows(50, 200), 30);
  expect(firstRow(rows(50, 260), window)).toBe(30);
  expect(firstRow(rows(0, 200), window)).toBe(80);
});

it("still shows the newest rows once its first row is gone", () => {
  const window = windowFrom(rows(0, 200), 180);
  expect(firstRow(rows(300, 400), window)).toBe(100 - ROWS_AT_FIRST);
  expect(firstRow(rows(300, 310), window)).toBe(0);
});
