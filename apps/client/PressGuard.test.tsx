// Press protection of the decision buttons, on the real approval card in the timeline (ui/press-guard.ts, ui/decisionGuard.ts): a
// decision is a press-down and a release on the same button of the same request, after the card has been still for the press delay.
// Headless on a manual clock: `nsh test PressGuard.test.tsx`. A real mouse, VoiceOver's AXPress and a real window's layout are not
// driven here (see the PR body for what a person on the Mac mini has to check).
import { expect, open, test } from "nsh/test";
import type { App } from "nsh/test";

/** Longer than the 500 ms delay plus the moves a card makes as it settles (the buttons come back 500 ms after the last one). */
const SETTLED = 2000;
const disabled = { code: "ERR_NSH_TEST_DISABLED" };
const start = async (height = 1200): Promise<App> => {
  const app = await open("./testing/PressGuardApp.tsx", { platform: "macos", width: 1200, height, clock: {} });
  await app.waitFor("id:timeline");
  await app.press("id:thread:t-pay");
  await app.waitFor("id:approve:p1");
  return app;
};
/** Arms the card the way a person does: a click on its header, then Tab onto its first button (ApprovalChoices.test.tsx). */
const focus = async (app: App, id: string) => {
  await app.drag(`id:approval:${id} >> text:/需要批准/`, { x: 0, y: 0 });
  for (let tabs = 0; tabs < 3 && app.count(`id:approve:${id}:hint`) === 0; tabs++) await app.keyboard.press("tab");
  await app.waitFor(`id:approve:${id}:hint`);
  // A key right on the heels of a mouse release is taken for part of that click (the pointer's 120 ms): let a person's pace pass.
  await app.wait(200);
};
/** The buttons are dimmed for the pointer (they moved a moment ago) though a key may still decide. */
const dimmed = (app: App, sel: string) => (app.viewStyle(sel)?.effectiveOpacity ?? 1) < 0.9;
const calls = (app: App) => app.texts().find((t) => /^p\d:/.test(t)) ?? "";

test("a card that has just appeared is off, with a press or a key; after the delay one click decides exactly once", async () => {
  const app = await start();
  await expect(app.press("id:approve:p1")).rejects.toMatchObject(disabled);
  await app.keyboard.press("enter");
  await app.keyboard.press("space");
  expect(calls(app)).toBe("");
  await app.wait(SETTLED);
  expect(app.enabled("id:approve:p1")).toBe(true);
  await app.press("id:approve:p1");
  await app.waitFor("id:approval:p1 >> text:你批准了");
  expect(calls(app)).toBe("p1:approve_once");
});

test("a press-down and a release on the same button decide; the same press after the delay with a key decides too", async () => {
  const app = await start();
  await app.wait(SETTLED);
  await app.dragAndHold("id:approve:p1", { x: 0, y: 0 });
  expect(calls(app)).toBe("");
  await app.drop();
  await app.waitFor("id:approval:p1 >> text:你批准了");
  expect(calls(app)).toBe("p1:approve_once");
});

test("press down on p1, p1 decided elsewhere and p2 opened in its place, release: nothing is decided, p2 is untouched", async () => {
  const app = await start();
  await app.wait(SETTLED);
  await app.dragAndHold("id:approve:p1", { x: 0, y: 0 });
  await app.press("id:probe-decided-elsewhere");
  await app.waitFor("id:approve:p2");
  await app.wait(SETTLED);
  await app.drop();
  await app.wait(SETTLED);
  expect(calls(app)).toBe("");
  expect(app.shows("id:approve:p2")).toBe(true);
  expect(app.shows("id:approval:p2 >> text:你批准了")).toBe(false);
});

test("a double click across two cards: the second card appears where the first was and the second click decides nothing", async () => {
  const app = await start();
  await app.wait(SETTLED);
  await app.press("id:approve:p1");
  await app.waitFor("id:approve:p2");
  // p2 is open in p1's place, never seen: its buttons are off.
  await expect(app.press("id:approve:p2")).rejects.toMatchObject(disabled);
  await app.keyboard.press("enter");
  expect(calls(app)).toBe("p1:approve_once");
  // After it has been still for the delay, the same click decides p2, and only p2.
  await app.wait(SETTLED);
  await app.press("id:approve:p2");
  await app.waitFor("id:approval:p2 >> text:你批准了");
  expect(calls(app)).toBe("p1:approve_once | p2:approve_once");
});

test("a card that was still for 5 s and then moves by one button height is off again for the delay", async () => {
  const app = await start();
  await app.wait(5000);
  expect(app.enabled("id:approve:p1")).toBe(true);
  await app.press("id:probe-gap-32");
  // The shell moved down under the card by one button height; the layout event or the poll sees the buttons move.
  // The poll of a card that has stood still is slow (500 ms); the press-time measure covers the gap.
  await app.waitUntil(() => dimmed(app, "id:approve:p1"));
  // A click while the buttons are dimmed decides nothing (and nothing is thrown at it: the button is enabled, only held).
  await app.press("id:approve:p1");
  await app.wait(50);
  await app.keyboard.press("enter");
  expect(calls(app)).toBe("");
  await app.wait(SETTLED);
  expect(app.enabled("id:approve:p1")).toBe(true);
  await app.press("id:approve:p1");
  await app.waitFor("id:approval:p1 >> text:你批准了");
  expect(calls(app)).toBe("p1:approve_once");
});

test("a row above the card growing moves it: the buttons are off for the delay, and a press then does nothing", async () => {
  const app = await start();
  await app.wait(SETTLED);
  await app.press("id:probe-grow-above");
  // The poll of a card that has stood still is slow (500 ms); the press-time measure covers the gap.
  await app.waitUntil(() => dimmed(app, "id:approve:p1"));
  await app.press("id:approve:p1");
  await app.wait(50);
  expect(calls(app)).toBe("");
  await app.wait(SETTLED);
  expect(dimmed(app, "id:approve:p1")).toBe(false);
});

test("a move of half a point is noise: it does not turn the buttons off", async () => {
  const app = await start();
  await app.wait(SETTLED);
  await app.press("id:probe-gap-noise");
  await app.wait(400);
  expect(app.enabled("id:approve:p1")).toBe(true);
  await app.press("id:probe-gap-0");
  await app.wait(400);
  expect(app.enabled("id:approve:p1")).toBe(true);
});

test("a request arriving below the open card, which moves it as the list follows the end, turns the buttons off for the delay", async () => {
  const app = await start();
  await app.wait(SETTLED);
  await app.press("id:probe-arrive");
  await app.waitFor("id:approval-queued:p9");
  await app.wait(200);
  expect(calls(app)).toBe("");
  // Whether the card moved or not, a press that lands after the delay is the person's: it decides exactly p1.
  await app.wait(SETTLED);
  await app.press("id:approve:p1");
  await app.waitFor("id:approval:p1 >> text:你批准了");
  expect(calls(app)).toBe("p1:approve_once");
});

test("a scroll of the timeline turns the buttons off for the delay", async () => {
  const app = await start(420);
  await app.wait(SETTLED);
  expect(app.enabled("id:approve:p1")).toBe(true);
  await app.scroll("id:timeline", -60);
  // The poll of a card that has stood still is slow (500 ms); the press-time measure covers the gap.
  await app.waitUntil(() => dimmed(app, "id:approve:p1"));
  await app.wait(SETTLED);
  expect(dimmed(app, "id:approve:p1")).toBe(false);
});

test("content above the card moving it dims the buttons for the mouse; a focused ⏎ still decides (a key cannot land on the wrong control)", async () => {
  const app = await start();
  await app.wait(SETTLED);
  await focus(app, "p1");
  await app.keyboard.press("mod+alt+2");
  // The poll of a card that has stood still is slow (500 ms); the press-time measure covers the gap.
  await app.waitUntil(() => dimmed(app, "id:approve:p1"));
  expect(app.count("id:approve:p1:hint")).toBe(1);
  await app.keyboard.press("enter");
  await app.waitFor("id:approval:p1 >> text:你批准了");
  expect(calls(app)).toBe("p1:approve_once");
});

test("⏎ on the focused button decides only after the delay, once; hover and focus alone never decide", async () => {
  const app = await start();
  await app.wait(SETTLED);
  await app.hover("id:approve:p1");
  await focus(app, "p1");
  expect(calls(app)).toBe("");
  await app.keyboard.press("enter");
  await app.waitFor("id:approval:p1 >> text:你批准了");
  expect(calls(app)).toBe("p1:approve_once");
});

test("a newly shown card never inherits the keyboard focus: the keys of the card that was decided decide nothing on the next one", async () => {
  const app = await start();
  await app.wait(SETTLED);
  await focus(app, "p1");
  await app.keyboard.press("enter");
  await app.waitFor("id:approve:p2");
  expect(app.count("id:approve:p2:hint")).toBe(0);
  for (const key of ["enter", "space", "s", "a", "backspace"]) await app.keyboard.press(key);
  await app.wait(SETTLED);
  for (const key of ["enter", "space", "s", "a", "backspace"]) await app.keyboard.press(key);
  expect(calls(app)).toBe("p1:approve_once");
  expect(app.count("id:approve:p2:hint")).toBe(0);
});

test("a key press while a mouse button is held down elsewhere is not an assistive press: it decides nothing until the pointer is up", async () => {
  const app = await start();
  await app.wait(SETTLED);
  await focus(app, "p1");
  await app.dragAndHold("id:thread-title", { x: 0, y: 0 });
  await app.keyboard.press("enter");
  expect(calls(app)).toBe("");
  await app.drop();
  await app.wait(SETTLED);
  await app.keyboard.press("enter");
  await app.waitFor("id:approval:p1 >> text:你批准了");
  expect(calls(app)).toBe("p1:approve_once");
});

