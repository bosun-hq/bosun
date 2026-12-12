import { expect, open, test } from "nsh/test";

for (const reducedMotion of [false, true]) {
  test(`native motion respects reduced motion = ${reducedMotion}`, async () => {
    const app = await open("./testing/MotionApp.tsx", { platform: "macos", reducedMotion });
    await app.press("id:go");
    await app.waitFor(reducedMotion ? "text:immediate" : "text:interrupted");
    await app.wait(220);
    expect(app.shows("text:finished")).toBe(true);
    const sample = Number(app.texts().find(t => t.startsWith("frame:"))?.slice(6));
    if (reducedMotion) expect(sample).toBe(1);
    else {
      expect(sample).toBeGreaterThan(0);
      expect(sample).toBeLessThan(1);
    }
    app.dispose();
  });
}

test("only a revealed tooltip warms adjacent triggers, and warmth expires", async () => {
  const app = await open("./testing/MotionApp.tsx", { platform: "macos", clock: {} });
  await app.press("id:a");
  await app.wait(200);
  await app.press("id:leave");
  await app.press("id:b");
  await app.wait(320);
  expect(app.shows("text:none")).toBe(true);
  await app.wait(80);
  expect(app.shows("text:tip-b")).toBe(true);
  await app.press("id:leave");
  await app.press("id:a");
  expect(app.shows("text:tip-a")).toBe(true);
  await app.press("id:leave");
  await app.wait(330);
  await app.press("id:b");
  expect(app.shows("text:none")).toBe(true);
  app.dispose();
});

test("touch does not open hover tips", async () => {
  const app = await open("./testing/MotionApp.tsx", { platform: "ios", clock: {} });
  await app.press("id:a");
  await app.wait(500);
  expect(app.shows("text:none")).toBe(true);
  app.dispose();
});
