// Which columns the usage page's 明细 table keeps at a given width: the group name and brand marks flex,
// number columns stay aligned, and a narrow panel puts them on their own line.
import { expect, test } from "bun:test";
import { detailColumns, GROUP_MIN_WIDTH, groupWidth, tableWidth } from "../../apps/client/src/ui/usage/detailColumns";
import { availableWidth } from "../../apps/client/src/ui/usage/toolbarLayout";

const SIDEBAR = 280;
const dimensions = (window: number, sidebarOpen: boolean) => {
  const main = availableWidth(window, sidebarOpen, true, SIDEBAR);
  return [main, main < 880] as const;
};
const columnsFor = (window: number, sidebarOpen: boolean) => detailColumns(...dimensions(window, sidebarOpen));
const groupFor = (window: number, sidebarOpen: boolean) => groupWidth(...dimensions(window, sidebarOpen));

test("the 960pt minimum window with the sidebar open keeps the table within the panel (the bug: cost was clipped)", () => {
  const columns = columnsFor(960, true);
  expect(columns.wide).toBe(false);
  expect(columns.wrap).toBe(false);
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
    expect(columns.rank).toBeGreaterThan(0);
    expect(columns.share).toBeGreaterThan(0);
    expect(groupFor(1440, sidebar)).toBeGreaterThanOrEqual(GROUP_MIN_WIDTH);
  }
});

test("the decision follows the width left to the table, not the window", () => {
  // The same 1200pt window: wider numeric columns with the sidebar closed.
  expect(columnsFor(1200, false).wide).toBe(true);
  expect(columnsFor(1200, true).wide).toBe(false);
  expect(columnsFor(1200, true).cost).toBeGreaterThan(0);
});

test("figures wrap before the label goes under its minimum, keeping the cost and share", () => {
  for (let width = 0; width <= 2000; width += 8) {
    for (const sidebar of [true, false]) {
      const main = availableWidth(width, sidebar, true, SIDEBAR);
      const c = detailColumns(main, main < 880);
      // The rank is fixed even when the amount moves to the next line.
      expect(c.cost).toBeGreaterThan(0);
      expect(c.token).toBeGreaterThan(0);
      expect(c.share).toBeGreaterThan(0);
      const widthAvailable = tableWidth(main, main < 880);
      expect(c.wrap).toBe(widthAvailable < GROUP_MIN_WIDTH + c.rank + c.token + c.share + c.cost);
      if (widthAvailable >= GROUP_MIN_WIDTH + c.rank) {
        expect(groupWidth(main, main < 880)).toBeGreaterThanOrEqual(GROUP_MIN_WIDTH);
      }
    }
  }
});

test("the table is as wide as the page's column less padding, capped at the page maximum", () => {
  expect(tableWidth(680, false)).toBe(680 - 88);
  expect(tableWidth(600, true)).toBe(600 - 40);
  expect(tableWidth(5000, false)).toBe(980);
  expect(tableWidth(10, true)).toBe(0);
});

test("narrow and phone-sized windows keep the group, token and cost columns", () => {
  for (const width of [320, 390, 640, 759]) {
    const columns = columnsFor(width, false);
    expect(columns.wide).toBe(false);
    expect(columns.wrap).toBe(width < 500);
    expect(columns.cost).toBeGreaterThan(0);
    expect(columns.token).toBeGreaterThan(0);
  }
});

test("占比 is in every width of both tables; the token table has no cost column and fits sooner", () => {
  for (let width = 0; width <= 2000; width += 8) {
    for (const sidebar of [true, false]) {
      const main = availableWidth(width, sidebar, true, SIDEBAR);
      const cost = detailColumns(main, main < 880);
      const tokens = detailColumns(main, main < 880, false);
      expect(cost.share).toBeGreaterThan(0);
      expect(tokens.share).toBeGreaterThan(0);
      expect(tokens.cost).toBe(0);
      expect(!tokens.wrap || cost.wrap).toBe(true);
    }
  }
});
