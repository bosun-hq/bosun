// A row the list takes away must never hand its card a missing item: when the thread grows taller than the viewport the list disposes
// the rows that scroll away, and a card that reads `props.item().x` in that moment used to throw ("cannot read property 'id' of
// null", an uncaught exception in an effect of the approval card). The timeline row now keeps reading the last item it had.
// Headless on a manual clock (a thrown exception in the app fails the step): `nsh test NullItemRows.test.tsx`.
import { expect, open, test } from "nsh/test";
import type { App } from "nsh/test";

const SETTLED = 2000;
const errorsOf = (app: App) => app.texts().find((t) => t.startsWith("errors:")) ?? "errors:";
const calls = (app: App) => app.texts().find((t) => /^p\d:/.test(t)) ?? "";

test("desktop: the thread growing past the viewport under an open approval card throws nothing, and the card still decides once", async () => {
  const app = await open("./testing/NullItemRowsApp.tsx", { platform: "macos", width: 1200, height: 420, clock: {} });
  await app.waitFor("id:thread:t-pay");
  await app.press("id:thread:t-pay");
  await app.waitFor("id:approve:p1");
  await app.wait(SETTLED);
  await app.press("id:probe-fill");
  await app.wait(4000);
  // Nothing was logged as an error while rows were taken away (the unfixed code threw in the card's effect), and the card's own
  // state is right afterwards: it is on screen, enabled after its delay, and a press decides it exactly once.
  expect(errorsOf(app)).toBe("errors:0:");
  // The card scrolled away with the growth: bring it back, wait out the delay a card has after it moves, and decide it.
  for (let i = 0; i < 12 && app.count("id:approve:p1") === 0; i++) await app.scroll("id:timeline", -240);
  expect(app.count("id:approve:p1")).toBe(1);
  await app.wait(SETTLED);
  expect(app.enabled("id:approve:p1")).toBe(true);
  await app.press("id:approve:p1");
  await app.waitFor("id:approval:p1 >> text:你批准了");
  expect(calls(app)).toBe("p1:approve_once");
});

test("phone: the same on the iPhone thread screen", async () => {
  const app = await open("./testing/NullItemRowsApp.tsx", {
    platform: "ios", width: 390, height: 844, safeArea: { top: 47, right: 0, bottom: 34, left: 0 }, clock: {}, host: { params: { phone: "1", rows: "20" } },
  });
  await app.waitFor("id:thread:t-pay");
  await app.press("id:thread:t-pay");
  await app.waitFor("id:approve:p1");
  await app.wait(SETTLED);
  await app.press("id:probe-fill");
  await app.wait(5000);
  expect(errorsOf(app)).toBe("errors:0:");
  expect(app.count("id:approve:p1")).toBe(1);
  expect(app.enabled("id:approve:p1")).toBe(true);
  await app.press("id:approve:p1");
  await app.waitFor("id:approval:p1 >> text:/已批准/");
  expect(calls(app)).toBe("p1:approve_once");
});
