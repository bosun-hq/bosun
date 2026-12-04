// Press protection under layout churn (ui/decisionGuard.ts): the thread grows past the viewport and the list re-creates the card on
// pushes, a move and a press inside one poll interval, and the guard state that has to survive a re-created card. Headless on a manual
// clock: `nsh test PressGuardLayout.test.tsx`. The app prints its clock and the re-arms of p1's guards (testing/PressGuardApp.tsx).
import { expect, open, test } from "nsh/test";
import type { App } from "nsh/test";

const SETTLED = 2000;
const disabled = { code: "ERR_NSH_TEST_DISABLED" };
const start = async (height = 1200): Promise<App> => {
  const app = await open("./testing/PressGuardApp.tsx", { platform: "macos", width: 1200, height, clock: {} });
  await app.waitFor("id:timeline");
  await app.press("id:thread:t-pay");
  await app.waitFor("id:approve:p1");
  return app;
};
const calls = (app: App) => app.texts().find((t) => /^p\d:/.test(t)) ?? "";
const appClock = (app: App) => Number((app.texts().find((t) => t.startsWith("clock:")) ?? "clock:0").slice(6));
const rearms = (app: App) => (app.texts().find((t) => t.startsWith("events:")) ?? "events:").slice(7).split(" ").filter(Boolean).map((e) => {
  const [guard, reason, via, at] = e.split("|");
  return { guard: Number(guard), reason, via, at: Number(at) };
});

test("the thread growing past the viewport: no tick has the buttons enabled within the delay of a re-arm, and a re-created card keeps its state", async () => {
  const app = await start(640);
  await app.wait(SETTLED);
  expect(app.enabled("id:approve:p1")).toBe(true);
  const fillAt = appClock(app);
  await app.press("id:probe-fill");
  const ticks: { t: number; on: boolean }[] = [];
  for (let i = 0; i < 260; i++) {
    await app.wait(16);
    ticks.push({ t: appClock(app), on: app.count("id:approve:p1") > 0 && app.enabled("id:approve:p1") && (app.viewStyle("id:approve:p1")?.effectiveOpacity ?? 1) > 0.9 });
  }
  const events = rearms(app);
  // A card the list re-creates on a push takes over its predecessor's state: none starts a fresh delay once the thread is growing.
  expect(events.filter((e) => e.via === "mount" && e.at > fillAt).map((e) => `${e.guard}@${e.at}`)).toEqual([]);
  // Whatever moved the buttons, they are never enabled within the delay of a re-arm (two ticks of slack for the effect flush).
  const re = events.filter((e) => e.reason === "position" || e.reason === "request" || e.via === "mount");
  // The claim is not empty: the growing thread did move the buttons (a position re-arm after the fill began), and some ticks were enabled.
  expect(re.filter((e) => e.reason === "position" && e.at > fillAt).length).toBeGreaterThan(0);
  expect(ticks.some((tick) => tick.on)).toBe(true);
  const bad = ticks.filter((tick) => tick.on && re.some((e) => e.at <= tick.t - 33 && tick.t - e.at < 500 - 33));
  expect(bad.map((b) => b.t)).toEqual([]);
  await app.wait(SETTLED);
  expect(app.enabled("id:approve:p1")).toBe(true);
});

test("a move and a press inside one poll interval decide nothing; the same press after the delay decides once", async () => {
  const app = await start();
  await app.wait(SETTLED);
  await app.press("id:probe-gap-32");
  // One millisecond after the move nothing has re-armed the guard yet (the poll is 120 ms): the press measures once more and stops.
  await app.press("id:approve:p1").catch(() => {});
  await app.wait(50);
  expect(calls(app)).toBe("");
  await app.wait(SETTLED);
  expect(app.enabled("id:approve:p1")).toBe(true);
  await app.press("id:approve:p1");
  await app.waitFor("id:approval:p1 >> text:你批准了");
  expect(calls(app)).toBe("p1:approve_once");
});

test("a press-down held across a re-written request decides nothing, whatever order the release arrives in", async () => {
  const app = await start();
  await app.wait(SETTLED);
  await app.dragAndHold("id:approve:p1", { x: 0, y: 0 });
  await app.press("id:probe-rewrite-p1");
  await app.wait(2000);
  await app.drop();
  await app.wait(SETTLED);
  expect(calls(app)).toBe("");
  // The new request is decided by a new press once it has settled.
  expect(app.enabled("id:approve:p1")).toBe(true);
  await app.press("id:approve:p1");
  await app.waitFor("id:approval:p1 >> text:你批准了");
  expect(calls(app)).toBe("p1:approve_once");
});

for (const [kind, probe] of [["rejects", "probe-measure-reject"], ["never answers", "probe-measure-never"], ["answers after 450 ms", "probe-measure-slow"]] as const) {
  test(`a press-time measure that ${kind}: a card that stood still still decides (once), via the fallback`, async () => {
    const app = await start();
    await app.wait(SETTLED);
    await app.press(`id:${probe}`);
    await app.press("id:approve:p1");
    await app.press("id:approve:p1").catch(() => {});
    await app.waitFor("id:approval:p1 >> text:你批准了");
    expect(calls(app)).toBe("p1:approve_once");
  });

  test(`a press-time measure that ${kind}: a card that moved meanwhile decides nothing, and the buttons come back for a click once the measure works`, async () => {
    const app = await start();
    await app.wait(SETTLED);
    await app.press(`id:${probe}`);
    await app.press("id:probe-gap-32");
    // The measure cannot see the move, and the looks before it are stale by now: nothing is decided, and the press is shown refused.
    await app.wait(1500);
    await app.press("id:approve:p1");
    await app.wait(1000);
    expect(calls(app)).toBe("");
    await app.press("id:probe-measure-ok");
    await app.wait(SETTLED);
    await app.press("id:approve:p1");
    await app.waitFor("id:approval:p1 >> text:你批准了");
    expect(calls(app)).toBe("p1:approve_once");
  });
}

test("a view that can never be measured does not refuse the mouse for good: the third failed press-time measure in a row decides", async () => {
  const app = await start();
  await app.wait(SETTLED);
  await app.press("id:probe-measure-reject");
  await app.press("id:probe-gap-32");
  await app.wait(1500);
  for (let i = 0; i < 2; i++) {
    await app.press("id:approve:p1");
    await app.wait(600);
    expect(calls(app)).toBe("");
  }
  await app.press("id:approve:p1");
  await app.waitFor("id:approval:p1 >> text:你批准了");
  expect(calls(app)).toBe("p1:approve_once");
});

