// The timeline is one scroll container across the main card: its scrollbar is at the card's right
// edge (12pt margin and a 1pt border inside the window); an open details popover keeps its own margin (#603).
//   nsh test Layout.test.tsx
import { expect, open, test } from "nsh/test";
import type { App } from "nsh/test";
import { DETAILS_RESERVE } from "./src/data/detailsLayout";

const edges = async (app: App) => {
  await app.press("id:probe-measure");
  await app.waitFor("text:/scroll-right=/");
  const out = app.texts().find(t => t.startsWith("scroll-right="))!;
  const [scroll, panel, window] = [...out.matchAll(/(?:scroll|panel)-right=(\d+)|window=(\d+)/g)].map(m => Number(m[1] ?? m[2]));
  return { scroll: scroll!, panel: panel!, window: window! };
};
/** The scroll view ends inside the card's 1pt border (less the margin an open details card floats over), and the
 * card keeps its margin to the window. */
const expectCardEdge = ({ scroll, panel, window }: { scroll: number; panel: number; window: number }, reserved = 0) => {
  expect(scroll).toBe(panel - 1 - reserved);
  expect(panel).toBeLessThan(window);
  expect(window - panel).toBeLessThanOrEqual(16);
};

test("the timeline's scroll view ends at the main card's right edge; an open details card has its own margin", async () => {
  const app = await open("./probe/LayoutProbe.tsx", { platform: "macos", width: 1440, height: 900, clock: {} });
  await app.waitFor("id:timeline");
  // Closed by default: the scroll view spans the card.
  expect(app.shows("id:details-column")).toBe(false);
  expectCardEdge(await edges(app));
  // Open: the scroll view (and its scrollbar) stops left of the floating card, so nothing is under it.
  await app.press("id:toggle-details");
  await app.waitFor("id:details-column");
  expectCardEdge(await edges(app), DETAILS_RESERVE);
  await app.press("id:toggle-details");
  expect(app.shows("id:details-column")).toBe(false);
  expectCardEdge(await edges(app));
  // A narrower window, and the sidebar hidden: still the card's right edge.
  await app.setViewport(1100, 800);
  await app.press("id:toggle-sidebar");
  const narrow = await edges(app);
  expect(narrow.window).toBe(1100);
  expectCardEdge(narrow);
  // The same narrow window with the card open: the column still fits beside it, so the scroll view stops left of it.
  await app.press("id:toggle-details");
  await app.waitFor("id:details-column");
  expectCardEdge(await edges(app), DETAILS_RESERVE);
});

test("the details panel stays pinned while the timeline scrolls; the composer stays docked", async () => {
  const app = await open("./DemoApp.tsx", { platform: "macos", width: 1440, height: 900, clock: {} });
  await app.waitFor("id:timeline");
  await app.press("id:toggle-details");
  await app.waitFor("id:details-machine");
  await app.scroll("id:timeline", -600);
  expect(app.shows("id:details-machine")).toBe(true);
  expect(app.shows("id:composer")).toBe(true);
  await app.type("id:composer", "还在底部");
  expect(app.value("id:composer")).toBe("还在底部");
});
