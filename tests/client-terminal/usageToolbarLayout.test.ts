// Where the usage page's range and view switches sit: in the top bar beside the filters when the main
// column (window minus the open sidebar) has the room, in a row of their own under it otherwise.
import { expect, test } from "bun:test";
import { availableWidth, NAV_EXTRA_WIDTH, ROW_MIN_WIDTH, toolbarLayout } from "../../apps/client/src/ui/usage/toolbarLayout";

const SIDEBAR = 280;
const layoutFor = (window: number, sidebarOpen: boolean, desktop = true) =>
  toolbarLayout(availableWidth(window, sidebarOpen, desktop, SIDEBAR), sidebarOpen);

test("the 960pt minimum window with the sidebar open stacks (the bug: one row overlapped the runtime filter)", () => {
  expect(availableWidth(960, true, true, SIDEBAR)).toBe(680);
  expect(layoutFor(960, true)).toBe("stacked");
});

test("the board width keeps one row, with the sidebar open or closed", () => {
  expect(layoutFor(1440, true)).toBe("row");
  expect(layoutFor(1440, false)).toBe("row");
});

test("the decision follows the width left to the bar, not the window", () => {
  // The same 1100pt window: room with the sidebar closed, none with it open.
  expect(layoutFor(1100, false)).toBe("stacked");
  expect(layoutFor(ROW_MIN_WIDTH + NAV_EXTRA_WIDTH, false)).toBe("row");
  expect(layoutFor(ROW_MIN_WIDTH + SIDEBAR, true)).toBe("row");
  expect(layoutFor(ROW_MIN_WIDTH + SIDEBAR - 1, true)).toBe("stacked");
  expect(layoutFor(ROW_MIN_WIDTH + NAV_EXTRA_WIDTH - 1, false)).toBe("stacked");
});

test("narrow and compact windows stack", () => {
  for (const width of [320, 390, 640, 767, 768, 900]) {
    expect(layoutFor(width, false)).toBe("stacked");
    expect(layoutFor(width, true)).toBe("stacked");
  }
});

test("a window without a side-by-side sidebar keeps its full width", () => {
  expect(availableWidth(1024, true, false, SIDEBAR)).toBe(1024);
  expect(availableWidth(100, true, true, SIDEBAR)).toBe(0);
});
