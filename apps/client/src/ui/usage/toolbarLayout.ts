// Where the usage page's range and view switches go (Usage-Cost / Usage-Limits boards): beside the
// filters in the top bar when the bar has the room, otherwise in a row of their own under it. Plain
// numbers, no UI imports, so the decision has unit tests.

/** The top bar's width the one-row board layout needs with the sidebar open: the breadcrumb with its
 * three filters (about 380, more with a long machine name) and the range, view, refresh and close
 * controls (about 480), with a gap between the two groups. */
export const ROW_MIN_WIDTH = 1000;

/** With the sidebar closed the bar also carries the window navigation (traffic-light inset, sidebar
 * toggle, back and forward) where the open sidebar leaves a 20pt margin. */
export const NAV_EXTRA_WIDTH = 170;

export type ToolbarLayout = "row" | "stacked";

/** `availableWidth` is the width of the main column (the window minus the open sidebar). */
export function toolbarLayout(availableWidth: number, sidebarOpen: boolean): ToolbarLayout {
  return availableWidth >= ROW_MIN_WIDTH + (sidebarOpen ? 0 : NAV_EXTRA_WIDTH) ? "row" : "stacked";
}

/** The main column's width: the window less the sidebar, which only a desktop window shows beside it. */
export function availableWidth(windowWidth: number, sidebarOpen: boolean, desktop: boolean, sidebarWidth: number): number {
  return Math.max(0, windowWidth - (sidebarOpen && desktop ? sidebarWidth : 0));
}
