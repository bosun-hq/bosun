// The thread page's layout (Desktop-Thread, Desktop-Window-Chrome): one content panel, the composer
// centred in it at the timeline column's width (808pt column, the box 760 inside the gutters), and a
// breadcrumb that names the project and the thread, also while the thread is still being created.
// Headless: `nsh test ThreadLayout.test.tsx`.
import { expect, open, test } from "nsh/test";
import { DETAILS_GAP, DETAILS_RESERVE } from "./src/data/detailsLayout";

type Frame = { x: number; width: number };
const frames = (out: string) =>
  Object.fromEntries([...out.matchAll(/([\w-]+)=(-?\d+),(\d+)/g)].map(m => [m[1], { x: +m[2]!, width: +m[3]! }])) as Record<string, Frame>;

async function measure(app: Awaited<ReturnType<typeof open>>) {
  await app.press("id:probe-measure");
  await app.waitFor("text:/workspace-panel=/");
  return frames(app.texts().find(t => t.startsWith("workspace-panel="))!);
}

/** The composer's column and box are centred in the panel minus the details column, at most 808 / 760 wide. */
const checkCentred = (f: Record<string, Frame>, reserved: number) => {
  const panel = f["workspace-panel"]!;
  const centre = panel.x + (panel.width - reserved) / 2;
  const column = f["composer-column"]!;
  const card = f["composer-card"]!;
  expect(column.width).toBeLessThanOrEqual(808);
  expect(card.width).toBeLessThanOrEqual(760);
  expect(Math.abs(column.x + column.width / 2 - centre)).toBeLessThan(1.5);
  expect(Math.abs(card.x + card.width / 2 - centre)).toBeLessThan(1.5);
  return column;
};

for (const scheme of ["light", "dark"] as const) {
  test(`a normal thread: the composer lines up with the timeline column (${scheme})`, async () => {
    const app = await open("./testing/ThreadLayoutApp.tsx", { platform: "macos", width: 1440, height: 900, clock: {} });
    await app.setColorScheme(scheme);
    await app.waitFor("id:composer");
    // Closed by default (#603): the column is centred in the whole panel, 808 wide.
    expect(app.shows("id:details-machine")).toBe(false);
    const closed = await measure(app);
    expect(checkCentred(closed, 0).width).toBe(808);
    await app.press("id:toggle-details");
    await app.waitFor("id:details-machine");
    const withDetails = await measure(app);
    // The 340pt popover floats at the right; the column is centred in the space left of it (Desktop-Thread), so
    // its right edge is clear of the card.
    const column = checkCentred(withDetails, DETAILS_RESERVE);
    // (inside the panel's 1pt borders)
    expect(column.width).toBe(Math.min(808, withDetails["workspace-panel"]!.width - 2 - DETAILS_RESERVE));
    expect(column.x + column.width).toBeLessThanOrEqual(withDetails["details-column"]!.x - DETAILS_GAP + 1);
    expect(withDetails["details-column"]!.width).toBe(340);
    // The card floats inside the panel: 12pt clear of its right edge (Desktop-Thread), never on the border.
    const card = withDetails["details-column"]!;
    const panelFrame = withDetails["workspace-panel"]!;
    expect(panelFrame.x + panelFrame.width - (card.x + card.width)).toBeGreaterThanOrEqual(10);
    // With the right panel docked the card stays on the thread panel: it never overhangs the dock.
    await app.press("id:toggle-split");
    await app.waitFor("id:split-pane");
    // The right panel keeps its own details state: open the card again if the split hid it.
    if (!app.shows("id:details-column")) await app.press("id:toggle-details");
    await app.waitFor("id:details-column");
    const docked = await measure(app);
    const dockedCard = docked["details-column"]!;
    const dockedPanel = docked["workspace-panel"]!;
    expect(dockedPanel.x + dockedPanel.width - (dockedCard.x + dockedCard.width)).toBeGreaterThanOrEqual(10);
    expect(dockedCard.x).toBeGreaterThanOrEqual(dockedPanel.x);
    await app.press("id:toggle-split");
    await app.waitFor("id:split-pane", { state: "gone" });
    if (!app.shows("id:details-column")) await app.press("id:toggle-details");
    // The timeline column is 808 wide with 24 of padding, so its cards (and the user's bubbles) end where the
    // composer card does (Desktop-Thread: both span 760).
    expect(withDetails["timeline-column"]!.width).toBe(column.width);
    expect(Math.abs(withDetails["timeline-column"]!.x + 24 - withDetails["composer-card"]!.x)).toBeLessThan(1.5);
    await app.press("id:toggle-details");
    expect(app.shows("id:details-machine")).toBe(false);
    const alone = await measure(app);
    checkCentred(alone, 0);
    expect(alone["workspace-panel"]!.width).toBe(withDetails["workspace-panel"]!.width);
  });

  test(`a pending thread: breadcrumb with project and first line, composer centred (${scheme})`, async () => {
    const app = await open("./testing/ThreadLayoutApp.tsx", { platform: "macos", width: 1440, height: 900, clock: {} });
    await app.setColorScheme(scheme);
    await app.waitFor("id:composer");
    await app.press("id:probe-start");
    await app.waitFor("text:/第二行不进标题/");
    expect(app.shows("id:topbar >> text:pay-gateway")).toBe(true);
    expect(app.shows("id:topbar >> text:修复支付回调偶发 500")).toBe(true);
    expect(app.shows("id:topbar >> text:无项目")).toBe(false);
    expect(app.shows("id:topbar >> text:/第二行/")).toBe(false);
    expect(app.shows("id:composer")).toBe(true);
    checkCentred(await measure(app), 0);
    await app.press("id:toggle-details");
    await app.waitFor("id:details-column");
    checkCentred(await measure(app), DETAILS_RESERVE);
  });
}

test("a narrow window keeps the composer centred below 808pt", async () => {
  const app = await open("./testing/ThreadLayoutApp.tsx", { platform: "macos", width: 1000, height: 700, clock: {} });
  await app.waitFor("id:composer");
  await app.press("id:probe-start");
  await app.waitFor("text:/第二行不进标题/");
  expect(app.shows("id:details-column")).toBe(false);
  const f = await measure(app);
  checkCentred(f, 0);
  expect(f["composer-column"]!.width).toBeLessThanOrEqual(f["workspace-panel"]!.width);
});

test("the composer has no Aa control or skills button", async () => {
  const app = await open("./testing/ThreadLayoutApp.tsx", { platform: "macos", width: 1440, height: 900, clock: {} });
  await app.waitFor("id:composer");
  expect(app.texts()).not.toContain("Aa");
  expect(app.texts()).not.toContain("技能");
  expect(app.shows("id:composer-format")).toBe(false);
});

// The prompt rail (Desktop-Navigation) lives in the left gutter beside the 808pt timeline column,
// never over the text; a window with no room for a gutter hides it instead of overlapping.
const sendSecondPrompt = async (app: Awaited<ReturnType<typeof open>>) => {
  await app.waitFor("id:composer");
  await app.type("id:composer", "再确认一下退款回调");
  await app.submit("id:composer");
};

test("the prompt rail sits in the left gutter, clear of the timeline column", async () => {
  const app = await open("./testing/ThreadLayoutApp.tsx", { platform: "macos", width: 1440, height: 900, clock: {} });
  await sendSecondPrompt(app);
  await app.waitFor("id:prompt-nav");
  const f = await measure(app);
  const rail = f["prompt-nav"]!;
  const column = f["timeline-column"]!;
  const panel = f["workspace-panel"]!;
  expect(column.width).toBe(808);
  expect(rail.x + rail.width).toBeLessThanOrEqual(column.x);
  expect(rail.x).toBeGreaterThanOrEqual(panel.x);
  expect(app.count("id:prompt-nav >> role:button")).toBe(2);
});

// Deliberate trade-off (#603): with the details card open the thread column is centred in the panel minus the card.
// Where that leaves no gutter beside the 808pt column (1440 with the sidebar: 770pt), the rail is hidden by the same
// rule as in a narrow window, rather than drawn over the text; with the sidebar collapsed there is room and it stays.
test("the prompt rail with the details card open: hidden where the column fills the space, kept where a gutter remains", async () => {
  const app = await open("./testing/ThreadLayoutApp.tsx", { platform: "macos", width: 1440, height: 900, clock: {} });
  await sendSecondPrompt(app);
  await app.waitFor("id:prompt-nav");
  await app.press("id:toggle-details");
  await app.waitFor("id:details-column");
  expect(app.shows("id:prompt-nav")).toBe(false);
  await app.keyboard.press("mod+b");
  await app.waitFor("id:prompt-nav");
  const f = await measure(app);
  expect(f["prompt-nav"]!.x + f["prompt-nav"]!.width).toBeLessThanOrEqual(f["timeline-column"]!.x);
  expect(f["timeline-column"]!.x + f["timeline-column"]!.width).toBeLessThanOrEqual(f["details-column"]!.x - DETAILS_GAP + 1);
});

test("the prompt rail is hidden when the window leaves no gutter for it", async () => {
  const app = await open("./testing/ThreadLayoutApp.tsx", { platform: "macos", width: 1000, height: 700, clock: {} });
  await sendSecondPrompt(app);
  await app.waitFor("text:/再确认一下退款回调/");
  const f = await measure(app);
  expect(f["timeline-column"]!.width).toBeLessThan(808 + 80);
  expect(app.shows("id:prompt-nav")).toBe(false);
  expect(f["prompt-nav"]).toBeUndefined();
});
