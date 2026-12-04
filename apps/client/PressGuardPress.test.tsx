// The press path of a decision button on the real card (ui/decisionGuard.ts): what kind of press the guard saw (the trace a verifier
// reads for the native check), mashing a dimmed button, a double click, a narrow pane's focus hints, a measure that cannot see the view,
// and 拒绝 (a button that only narrows) while the card moves. Headless on a manual clock: `nsh test PressGuardPress.test.tsx`.
import { expect, open, test } from "nsh/test";
import type { App } from "nsh/test";

const SETTLED = 2000;
const start = async (width = 1200): Promise<App> => {
  const app = await open("./testing/PressGuardApp.tsx", { platform: "macos", width, height: 1200, clock: {} });
  await app.waitFor("id:timeline");
  await app.press("id:thread:t-pay");
  await app.waitFor("id:approve:p1");
  return app;
};
const calls = (app: App) => app.texts().find((t) => /^p\d:/.test(t)) ?? "";
const presses = (app: App) => (app.texts().find((t) => t.startsWith("presses:")) ?? "presses:").slice(8).split(" ").filter(Boolean);
const dimmed = (app: App, sel: string) => (app.viewStyle(sel)?.effectiveOpacity ?? 1) < 0.9;
const focus = async (app: App, id: string) => {
  await app.drag(`id:approval:${id} >> text:/需要批准/`, { x: 0, y: 0 });
  for (let tabs = 0; tabs < 3 && app.count(`id:approve:${id}:hint`) === 0; tabs++) await app.keyboard.press("tab");
  await app.waitFor(`id:approve:${id}:hint`);
  await app.wait(200);
};

test("a normal click is a pointer press: kind pointer, touch start before the press, and it decides once", async () => {
  const app = await start();
  await app.wait(SETTLED);
  await app.press("id:approve:p1");
  await app.waitFor("id:approval:p1 >> text:你批准了");
  expect(calls(app)).toBe("p1:approve_once");
  const [first, ...rest] = presses(app);
  const [kind, outcome, , touchStart, pressAt] = first!.split("|");
  expect([kind, outcome]).toEqual(["pointer", "run"]);
  expect(Number(touchStart)).toBeGreaterThan(-1);
  expect(Number(touchStart)).toBeLessThanOrEqual(Number(pressAt));
  expect(rest).toEqual([]);
});

test("a press released after the pointer lifted (touch end, then press) is still the press-down's own: it decides, once", async () => {
  const app = await start();
  await app.wait(SETTLED);
  await app.dragAndHold("id:approve:p1", { x: 0, y: 0 });
  await app.wait(1000);
  await app.drop();
  await app.waitFor("id:approval:p1 >> text:你批准了");
  expect(calls(app)).toBe("p1:approve_once");
  expect(presses(app)[0]!.startsWith("pointer|run")).toBe(true);
});

test("clicking every ~300 ms from the moment the buttons dim decides once, and is never refused for good", async () => {
  const app = await start();
  await app.wait(SETTLED);
  // The card moves (no pointer involved) and the buttons dim; clicking starts while they are dimmed.
  await app.keyboard.press("mod+alt+2");
  await app.waitUntil(() => dimmed(app, "id:approve:p1"));
  for (let i = 0; i < 14 && calls(app) === ""; i++) {
    await app.press("id:approve:p1").catch(() => {});
    await app.wait(300);
  }
  // The first click the guard allowed decided; refused clicks before it did not start a window that locked the next one out.
  await app.waitFor("id:approval:p1 >> text:你批准了");
  expect(calls(app)).toBe("p1:approve_once");
  const lines = presses(app);
  expect(lines.filter((l) => l.startsWith("pointer|run")).length).toBe(1);
  expect(lines.some((l) => l.startsWith("refused|"))).toBe(true);
  expect(lines.filter((l) => l.includes("double-click")).length).toBeLessThanOrEqual(1);
});

test("a second press 100 ms after one the guard saw is a double click and is shown refused", async () => {
  const app = await start();
  await app.wait(SETTLED);
  await app.press("id:approve:p1");
  await app.wait(100);
  await app.press("id:approve:p1").catch(() => {});
  await app.waitFor("id:approval:p1 >> text:你批准了");
  expect(calls(app)).toBe("p1:approve_once");
});

test("a narrow pane: the first click on 批准一次 decides, though focusing it brings the ⏎ hint into the row", async () => {
  const app = await start(700);
  await app.wait(SETTLED);
  await app.press("id:approve:p1");
  await app.waitFor("id:approval:p1 >> text:你批准了");
  // (The probe line is clipped at this width: the receipt and the trace are the evidence.)
  expect(presses(app)).toHaveLength(1);
  expect(presses(app)[0]!.startsWith("pointer|run|1|")).toBe(true);
});

test("a measure that cannot see the view: the keyboard decides after the card's delay, however long that goes on", async () => {
  const app = await start();
  await app.wait(SETTLED);
  await app.press("id:probe-measure-null");
  await app.press("id:probe-fill");
  await app.wait(SETTLED);
  // The card was re-created while the thread grew; whatever it measures, ⏎ on its focused button decides.
  for (let i = 0; i < 12 && app.count("id:approve:p1") === 0; i++) await app.scroll("id:timeline", -240);
  await app.wait(SETTLED);
  await focus(app, "p1");
  await app.wait(2500);
  await app.keyboard.press("enter");
  await app.waitFor("id:approval:p1 >> text:你批准了");
  expect(calls(app)).toBe("p1:approve_once");
});

test("拒绝 only narrows: while the card moves, 批准一次 is dimmed for the mouse and refused, and a click on 拒绝 still decides", async () => {
  const app = await start();
  await app.wait(SETTLED);
  await app.keyboard.press("mod+alt+2");
  await app.waitUntil(() => dimmed(app, "id:approve:p1"));
  expect(dimmed(app, "id:decline:p1")).toBe(false);
  await app.press("id:approve:p1");
  await app.wait(100);
  expect(calls(app)).toBe("");
  await app.press("id:decline:p1");
  await app.waitFor("id:approval:p1 >> text:/拒绝了/");
  expect(calls(app)).toBe("p1:decline");
});
