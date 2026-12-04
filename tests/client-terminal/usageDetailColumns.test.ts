// Which columns the usage page's 明细 table keeps at a given width: the group column (machine name) is
// the flexible one, the cost and number columns are fixed and never cut, and what does not fit is dropped.
import { expect, test } from "bun:test";
import { detailColumns, GROUP_MIN_WIDTH, groupWidth, tableWidth } from "../../apps/client/src/ui/usage/detailColumns";
import { availableWidth } from "../../apps/client/src/ui/usage/toolbarLayout";

const SIDEBAR = 280;
const columnsFor = (window: number, sidebarOpen: boolean) =>
  detailColumns(availableWidth(window, sidebarOpen, true, SIDEBAR), window < 760);
const groupFor = (window: number, sidebarOpen: boolean) =>
  groupWidth(availableWidth(window, sidebarOpen, true, SIDEBAR), window < 760);

test("the 960pt minimum window with the sidebar open drops the columns that do not fit (the bug: cost was clipped)", () => {
  const columns = columnsFor(960, true);
  expect(columns.wide).toBe(false);
  expect(columns.runtime).toBe(0);
  // 占比 stays: the runtime column is what goes.
  expect(columns.share).toBeGreaterThan(0);
  expect(columns.cost).toBeGreaterThan(0);
  expect(columns.token).toBeGreaterThan(0);
  // The group column keeps a readable width beside the fixed columns, and they all fit the table.
  expect(groupFor(960, true)).toBeGreaterThanOrEqual(GROUP_MIN_WIDTH);
});

test("the board width shows every column, with the sidebar open or closed", () => {
  for (const sidebar of [true, false]) {
    const columns = columnsFor(1440, sidebar);
    expect(columns.wide).toBe(true);
    expect(columns.runtime).toBeGreaterThan(0);
    expect(columns.share).toBeGreaterThan(0);
    expect(groupFor(1440, sidebar)).toBeGreaterThanOrEqual(GROUP_MIN_WIDTH);
  }
});

test("the decision follows the width left to the table, not the window", () => {
  // The same 1200pt window: every column with the sidebar closed, fewer with it open.
  expect(columnsFor(1200, false).wide).toBe(true);
  expect(columnsFor(1200, true).wide).toBe(false);
  expect(columnsFor(1200, true).cost).toBeGreaterThan(0);
});

test("columns are dropped before the group column goes under its minimum, the runtime first, 占比 never", () => {
  for (let width = 0; width <= 2000; width += 8) {
    for (const sidebar of [true, false]) {
      const main = availableWidth(width, sidebar, true, SIDEBAR);
      const c = detailColumns(main, width < 760);
      // The cost and token columns always stay; below the compact set's own need nothing is left to drop.
      expect(c.cost).toBeGreaterThan(0);
      expect(c.token).toBeGreaterThan(0);
      expect(c.share).toBeGreaterThan(0);
      if (tableWidth(main, width < 760) >= GROUP_MIN_WIDTH + c.token + c.share + c.cost) {
        expect(groupWidth(main, width < 760)).toBeGreaterThanOrEqual(GROUP_MIN_WIDTH);
      }
    }
  }
});

test("the table is as wide as the page's column less padding, capped at the page maximum", () => {
  expect(tableWidth(680, false)).toBe(680 - 48 - 32);
  expect(tableWidth(600, true)).toBe(600 - 32 - 32);
  expect(tableWidth(5000, false)).toBe(1120 - 32);
  expect(tableWidth(10, true)).toBe(0);
});

test("narrow and phone-sized windows keep the group, token and cost columns", () => {
  for (const width of [320, 390, 640, 759]) {
    const columns = columnsFor(width, false);
    expect(columns.wide).toBe(false);
    expect(columns.cost).toBeGreaterThan(0);
    expect(columns.token).toBeGreaterThan(0);
  }
});

test("占比 is in every width of both tables; the token table has no cost column and fits sooner", () => {
  for (let width = 0; width <= 2000; width += 8) {
    for (const sidebar of [true, false]) {
      const main = availableWidth(width, sidebar, true, SIDEBAR);
      const cost = detailColumns(main, width < 760);
      const tokens = detailColumns(main, width < 760, false);
      expect(cost.share).toBeGreaterThan(0);
      expect(tokens.share).toBeGreaterThan(0);
      expect(tokens.cost).toBe(0);
      expect(tokens.runtime >= cost.runtime).toBe(true);
    }
  }
});
