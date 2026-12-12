import { expect, open, test, type App } from "nsh/test";

async function read(app: App, id: string, prefix: string) {
  await app.press("id:" + id);
  await app.wait(40);
  const line = app.texts().find(text => text.startsWith(prefix))!;
  return JSON.parse(line.slice(prefix.length));
}

for (const reducedMotion of [false, true]) {
  test(`segmented controls align with unequal options and loading preserves width, reduced motion = ${reducedMotion}`, async () => {
    const app = await open("./testing/MotionControlsApp.tsx", { platform: "macos", width: 600, height: 720, clock: {}, reducedMotion });
    const sample = () => read(app, "sample", "sample:");
    const initial = await sample();
    expect(initial).toMatchObject({ choice: "a", visible: 1, scale: 1, aligned: true, height: 30 });
    await app.press("id:b");
    await app.press("id:usage:a");
    await app.press("id:settings:b");
    await app.press("id:toggle");
    await app.wait(220);
    expect(await sample()).toMatchObject({ choice: "b", aligned: true, scale: 1, checked: true });
    await app.press("id:touch:0");
    await app.press("id:switch");
    await app.press("id:busy");
    expect(app.enabled("id:busy")).toBe(false);
    expect(app.enabled("id:icon")).toBe(false);
    await app.wait(220);
    expect(await sample()).toMatchObject({ choice: "a", aligned: true, busy: true, checked: false, width: initial.width });
    app.dispose();
  });
}

for (const [platform, width, sheet] of [["macos", 560, false], ["macos", 559, true], ["ios", 744, true]] as const) {
  test(`settings at ${width}pt on ${platform} keep the footer visible and guard edits`, async () => {
    const height = 650;
    const app = await open("./testing/MotionControlsApp.tsx", {
      platform, width, height, clock: {}, reducedMotion: platform === "ios", safeArea: { top: 40, bottom: 34 },
    });
    await app.press("id:open");
    await app.wait(280);
    expect(app.shows("id:dialog:grabber")).toBe(sheet);
    const { panel, footer, scroll } = await read(app, "measure", "panel:");
    expect(panel.width).toBe(sheet ? width : 420);
    expect(panel.x).toBe((width - panel.width) / 2);
    expect(panel.y).toBe(sheet ? height - panel.height : (height - panel.height) / 2);
    expect(footer.y + footer.height).toBeLessThanOrEqual(height - (sheet ? 34 : 20));
    expect(scroll.y + scroll.height).toBeLessThanOrEqual(footer.y);
    await app.press("id:edit");
    await app.press("id:cancel");
    await app.waitFor("id:discard-keep");
    await app.press("id:discard-keep");
    await app.press("id:cancel");
    await app.press("id:discard-discard");
    await app.waitFor("id:dialog", { state: "gone", timeout: 250 });
    expect(app.shows("text:closes:1")).toBe(true);
    app.dispose();
  });
}

test("repeated Escape while a clean dialog is leaving commits the close once", async () => {
  const app = await open("./testing/MotionControlsApp.tsx", { platform: "macos", width: 620, height: 650 });
  await app.press("id:open");
  await app.waitFor("id:cancel");
  await app.keyboard.press("escape");
  await app.keyboard.press("escape");
  await app.waitFor("id:dialog", { state: "gone", timeout: 250 });
  expect(app.shows("text:closes:1")).toBe(true);
  app.dispose();
});
