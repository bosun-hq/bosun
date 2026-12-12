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
    expect(app.shows("text:等待")).toBe(true);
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
    expect(app.shows("id:dialog:grabber")).toBe(false);
    expect(app.shows("id:dialog:close")).toBe(sheet);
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

test("device menu uses the danger background only for the destructive row", async () => {
  const app = await open("./testing/MotionControlsApp.tsx", { platform: "macos", clock: {}, host: { params: { menu: "1" } } });
  await app.hover("id:rename");
  expect(app.texts().join(" ")).toContain("bg-fill-weak");
  await app.hover("id:remove");
  expect(app.texts().join(" ")).toContain("bg-danger-bg");
  await app.hover("id:rename");
  expect(app.texts().join(" ")).not.toContain("bg-danger-bg");
  await app.press("id:check");
  expect(app.shows("text:全部选中")).toBe(true);
  await app.press("id:check");
  expect(app.shows("text:未选中")).toBe(true);
  await app.press("id:copy");
  await app.waitFor("text:已复制");
  await app.clock!.fastForward(1200);
  expect(app.shows("text:已复制")).toBe(true);
  await app.clock!.fastForward(200);
  expect(app.shows("text:复制")).toBe(true);
  app.dispose();
});

test("real AddSource sheet keeps Cancel and Save above the safe area while advanced fields scroll", async () => {
  const app = await open("./testing/UsageSourcesTestApp.tsx", {
    platform: "macos", width: 480, height: 540, clock: {}, safeArea: { top: 24, bottom: 34 },
  });
  await app.waitFor("id:usage-source-add");
  await app.press("id:usage-source-add");
  await app.waitFor("id:usage-source-advanced");
  await app.press("id:usage-source-advanced");
  let measurement = 0;
  const measure = async () => {
    measurement++;
    await app.keyboard.press("alt+m");
    await app.waitUntil(() => JSON.parse(app.storage()["source-geometry"] ?? "{}").measurement === measurement);
    const frames = JSON.parse(app.storage()["source-geometry"]!);
    const panel = frames[":usage-source-dialog"];
    const scroll = frames["-scroll:usage-source-dialog"];
    const footer = frames["-footer:usage-source-dialog"];
    expect(panel.width).toBe(480);
    expect(scroll.height).toBeGreaterThan(0);
    expect(scroll.y + scroll.height).toBeLessThanOrEqual(footer.y);
    expect(footer.height).toBeGreaterThanOrEqual(32);
    expect(footer.y + footer.height).toBeLessThanOrEqual(540 - 34);
    return footer;
  };
  const before = await measure();
  await app.scroll("id:usage-source-dialog:scroll", 240);
  expect(await measure()).toEqual(before);
  expect(app.shows("id:usage-source-save")).toBe(true);
  await app.press("id:usage-source-cancel");
  await app.waitFor("id:usage-source-dialog", { state: "gone", timeout: 250 });
  app.dispose();
});
