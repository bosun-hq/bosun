// The floating details popover never covers the thread's controls (#603, Desktop-Thread / Desktop-Panels):
// closed by default; open, the thread column is centred in the space left of the card; where the column cannot
// fit beside it (960 minimum, docked right panel) it overlays above the composer with a dimmed, pressable scrim, only
// when asked for this session, and a saved "open" that does not fit is not drawn and not rewritten.
// The pure decisions are in tests/client-details/. `nsh test DetailsPopover.test.tsx`
import { expect, open, test } from "nsh/test";
import type { App } from "nsh/test";
import { DETAILS_GAP, DETAILS_RESERVE } from "./src/data/detailsLayout";
import { SPLIT_LAYOUTS_KEY } from "./src/data/split";

type Frame = { x: number; width: number; y: number; height: number };
const frames = (out: string) =>
  Object.fromEntries([...out.matchAll(/([\w-]+)=(-?\d+),(\d+),(-?\d+),(\d+)/g)]
    .map(m => [m[1], { x: +m[2]!, width: +m[3]!, y: +m[4]!, height: +m[5]! }])) as Record<string, Frame>;

async function measure(app: App) {
  await app.press("id:probe-measure");
  await app.waitFor("text:/workspace-panel=/");
  return frames(app.texts().find(t => t.startsWith("workspace-panel="))!);
}

const layouts = (details: Record<string, boolean>) => JSON.stringify(Object.fromEntries(
  Object.entries(details).map(([id, detailsOpen]) =>
    [id, { tabs: [], active: null, open: false, width: 440, detailsOpen, splitDetailsOpen: false }])));
const savedDetails = (app: App, id: string) => JSON.parse(app.storage()[SPLIT_LAYOUTS_KEY] ?? "{}")[id]?.detailsOpen;

const layoutApp = (width: number, height = 900, storage?: Record<string, string>) =>
  open("./testing/ThreadLayoutApp.tsx", { platform: "macos", width, height, clock: {}, storage });

for (const width of [1440, 1280]) {
  test(`at ${width} the open popover leaves every card clear: the column ends left of it`, async () => {
    const app = await layoutApp(width);
    await app.waitFor("id:composer");
    // Closed by default, and the column spans the panel.
    expect(app.shows("id:details-column")).toBe(false);
    await app.press("id:toggle-details");
    await app.waitFor("id:details-column");
    expect(app.shows("id:details-scrim")).toBe(false);
    const f = await measure(app);
    const card = f["details-column"]!;
    const column = f["timeline-column"]!;
    const panel = f["workspace-panel"]!;
    // Every card of the timeline (and its right-aligned buttons) lies inside this column, clear of the popover.
    expect(column.x + column.width).toBeLessThanOrEqual(card.x - DETAILS_GAP + 1);
    expect(f["composer-card"]!.x + f["composer-card"]!.width).toBeLessThanOrEqual(card.x - DETAILS_GAP + 1);
    expect(panel.x + panel.width - (card.x + card.width)).toBeGreaterThanOrEqual(10);
    expect(column.x).toBeGreaterThanOrEqual(panel.x);
    expect(panel.width - DETAILS_RESERVE).toBeGreaterThanOrEqual(column.width);
  });

  test(`at ${width} the subtask and approval buttons are hit-testable with the popover open`, async () => {
    const app = await open("./DemoApp.tsx", { platform: "macos", width, height: 900, clock: {} });
    await app.waitFor("id:timeline");
    await app.press("id:toggle-details");
    await app.waitFor("id:details-machine");
    await app.wait(2000);
    // `press` throws ERR_NSH_TEST_COVERED when something sits over the button. The right-aligned ones first: the
    // pull request card's 合并 (cancelled in its dialog), then the approval and subtask buttons.
    await app.waitFor("id:approve:pay-ap1");
    app.onDialog(() => "取消");
    await app.press("id:pr-merge:timeline:88");
    await app.press("id:decline:pay-st1");
    await app.waitFor("id:subtask:pay-st1 >> text:已拒绝");
    expect(app.shows("id:details-column")).toBe(true);
  });
}

test("at the 960 minimum the column cannot fit: an overlay above the composer, dimmed, closed by a press outside", async () => {
  const app = await layoutApp(960, 700);
  await app.waitFor("id:composer");
  expect(app.shows("id:details-column")).toBe(false);
  const before = await measure(app);
  await app.press("id:toggle-details");
  await app.waitFor("id:details-column");
  await app.waitFor("id:details-scrim");
  const during = await measure(app);
  // The column is not shifted, and the card stops above the composer dock: the composer's controls are never covered.
  expect(during["timeline-column"]).toEqual(before["timeline-column"]);
  const card = during["details-column"]!;
  expect(card.y + card.height).toBeLessThanOrEqual(during["composer-dock"]!.y + 1);
  await app.type("id:composer", "还能输入");
  expect(app.value("id:composer")).toBe("还能输入");
  expect(app.shows("id:details-column")).toBe(true);
  // A press outside the card (the scrim beside it) closes it.
  await app.press("id:details-scrim");
  await app.waitFor("id:details-column", { state: "gone" });
  expect(app.shows("id:details-scrim")).toBe(false);
  // Esc and the toggle close it too.
  await app.press("id:toggle-details");
  await app.waitFor("id:details-column");
  await app.keyboard.press("escape");
  await app.waitFor("id:details-column", { state: "gone" });
  await app.press("id:toggle-details");
  await app.waitFor("id:details-column");
  await app.press("id:toggle-details");
  await app.waitFor("id:details-column", { state: "gone" });
});

test("a saved open preference opens beside the column at 1440; at 960 it is not drawn and stays saved", async () => {
  const wide = await layoutApp(1440, 900, { [SPLIT_LAYOUTS_KEY]: layouts({ "t-pay": true }) });
  await wide.waitFor("id:details-column");
  const f = await measure(wide);
  expect(f["timeline-column"]!.x + f["timeline-column"]!.width).toBeLessThanOrEqual(f["details-column"]!.x - DETAILS_GAP + 1);
  const narrow = await layoutApp(960, 700, { [SPLIT_LAYOUTS_KEY]: layouts({ "t-pay": true }) });
  await narrow.waitFor("id:composer");
  await narrow.wait(100);
  expect(narrow.shows("id:details-column")).toBe(false);
  expect(narrow.shows("id:details-scrim")).toBe(false);
  // Not rewritten: with room again (a wider window) the saved open comes back by itself.
  expect(savedDetails(narrow, "t-pay") ?? true).toBe(true);
  await narrow.setViewport(1440, 900);
  await narrow.waitFor("id:details-column");
  // The first press at a narrow width opens it (it is not flipped shut).
  await narrow.setViewport(960, 700);
  await narrow.waitFor("id:details-column", { state: "gone" });
  await narrow.press("id:toggle-details");
  await narrow.waitFor("id:details-scrim");
  expect(narrow.shows("id:details-column")).toBe(true);
});

test("narrowing the window or docking the right panel does not turn the saved preference off", async () => {
  const app = await layoutApp(1440, 900, { [SPLIT_LAYOUTS_KEY]: layouts({ "t-pay": true }) });
  await app.waitFor("id:details-column");
  await app.setViewport(960, 700);
  await app.waitFor("id:details-column", { state: "gone" });
  await app.setViewport(1440, 900);
  await app.waitFor("id:details-column");
  // Docking the right panel takes the room away (the split keeps its own preference, closed by default).
  await app.press("id:toggle-split");
  await app.waitFor("id:split-pane");
  await app.press("id:toggle-split");
  await app.waitFor("id:split-pane", { state: "gone" });
  await app.waitFor("id:details-column");
});

test("asking for one thread's card at an overlay width does not open another thread's saved open", async () => {
  const app = await open("./DemoApp.tsx", {
    platform: "macos", width: 960, height: 700, clock: {}, storage: { [SPLIT_LAYOUTS_KEY]: layouts({ "t-berth": true }) },
  });
  await app.waitFor("id:timeline");
  await app.press("id:toggle-details");
  await app.waitFor("id:details-scrim");
  await app.press("id:thread:t-berth");
  await app.waitFor("id:thread-title");
  await app.wait(100);
  expect(app.shows("id:details-column")).toBe(false);
  // Room again: berth's saved open shows, beside the column.
  await app.setViewport(1440, 900);
  await app.waitFor("id:details-column");
  expect(app.shows("id:details-scrim")).toBe(false);
});

test("narrowing the window turns a card opened this session into an overlay Esc closes", async () => {
  const app = await layoutApp(1440, 900);
  await app.waitFor("id:composer");
  await app.press("id:toggle-details");
  await app.waitFor("id:details-column");
  await app.setViewport(960, 700);
  await app.waitFor("id:details-scrim");
  expect(app.shows("id:details-column")).toBe(true);
  await app.keyboard.press("escape");
  await app.waitFor("id:details-column", { state: "gone" });
});

test("leaving the diff review with the toggle opens the card, also at an overlay width", async () => {
  const app = await open("./DemoApp.tsx", { platform: "macos", width: 960, height: 700, clock: {} });
  await app.waitFor("id:timeline");
  await app.press("id:thread:t-sync");
  await app.press("id:review:sync-st1");
  await app.waitFor("id:diff-unified-lines");
  await app.press("id:toggle-details");
  await app.waitFor("id:details-column");
  await app.wait(100);
  // It stays: asked for by this press, so it is not dismissed at once.
  expect(app.shows("id:details-column")).toBe(true);
});
