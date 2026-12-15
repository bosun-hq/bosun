import { type App, expect, open, test } from "nsh/test";
import { finishQueueExit } from "./src/ui/QueuedBubbles";

type Frame = { x: number; y: number; width: number; height: number };
async function frames(app: App, revision: number) {
  const prefix = `frames:${revision}:`;
  await app.keyboard.press("f9");
  await app.waitUntil(() => app.texts().some(t => t.startsWith(prefix)));
  return JSON.parse(app.texts().find(t => t.startsWith(prefix))!.slice(prefix.length)) as Record<string, Frame>;
}

for (const reducedMotion of [false, true]) {
  test(`real thread picker and run controls preserve exact frames, reduced motion = ${reducedMotion}`, async () => {
    const app = await open("./testing/ThreadComposerApp.tsx", {
      platform: "macos", width: 1312, height: 800, reducedMotion, clock: {},
      host: { params: { measure: "1", tokens: "6" } },
    });
    await app.waitFor("id:thread:t-sync");
    await app.press("id:thread:t-sync");
    await app.waitFor("id:runtime");
    await app.type("id:composer", "检查模型选择器");
    const before = await frames(app, 1);
    const input = before["composer-input"]!;
    expect(input.width).toBeGreaterThan(0);
    await app.press("id:runtime");
    await app.waitFor("id:model-picker");
    const during = await frames(app, 2);
    expect(during["composer-input"]).toEqual(input);
    expect(during["model-picker"]!.y).toBeLessThan(input.y);
    await app.keyboard.press("down");
    expect(app.shows("id:model-picker")).toBe(true);
    await app.keyboard.press("enter");
    await app.waitUntil(() => app.texts().some(line => line.startsWith("settings:") && line.includes("astra")));
    await app.keyboard.press("escape");
    await app.waitFor("id:model-picker", { state: "gone" });
    const closed = await frames(app, 3);
    expect(closed["composer-input"]).toEqual(input);
    expect(closed["composer-send"]!.width).toBe(32);
    expect(closed["composer-send"]!.height).toBe(32);
    await app.press("id:send");
    await app.waitFor("id:interrupt");
    const stop = await frames(app, 4);
    await app.type("id:composer", "补充说明");
    await app.waitFor("label:插话发送");
    const steer = await frames(app, 5);
    for (const key of ["composer-send", "composer-attach", "model-trigger"]) {
      expect(stop[key]!.width).toBeGreaterThan(0);
      expect(steer[key]).toEqual(stop[key]);
    }
    await app.keyboard.press("mod+enter");
    await app.waitFor("id:queued-promote:0");
    await app.press("id:queued-remove:0");
    await app.waitFor("id:queued", { state: "gone" });
    expect(app.shows("id:queued-remove:0")).toBe(false);
    app.dispose();
  });
}

test("an interrupted queue exit removes its visual row unless the exit was reversed", async () => {
  const rows = new Set(["leaving", "restored"]);
  const interrupted = Promise.resolve({ finished: false });
  finishQueueExit(interrupted, () => rows.delete("leaving"));
  const reverse = finishQueueExit(interrupted, () => rows.delete("restored"));
  reverse();
  await interrupted;
  expect([...rows]).toEqual(["restored"]);
});

test("external removal discards the queue editor and its error before a row returns", async () => {
  const app = await open("./testing/WorkingApp.tsx", {
    platform: "macos", width: 1312, height: 800, clock: {}, host: { params: { queueMotion: "1" } },
  });
  await app.waitFor("id:composer");
  await app.keyboard.press("f6");
  await app.waitFor("id:queued-summary");
  await app.press("id:queued-edit:0");
  await app.type("id:queued-input:0", "修改未保存");
  await app.press("id:queued-save:0");
  await app.waitFor("id:queued-error:0");
  await app.keyboard.press("f7");
  await app.waitFor("id:queued-input:0", { state: "gone" });
  await app.waitFor("id:queued-row:leaving-msg_app_queue", { state: "gone" });
  expect(app.shows("id:queued-summary")).toBe(false);
  expect(app.shows("id:queued-bubble:0 >> text:另一条")).toBe(true);
  await app.keyboard.press("f6");
  await app.waitFor("id:queued-summary");
  expect(app.shows("id:queued-bubble:0 >> text:队列原文")).toBe(true);
  expect(app.shows("id:queued-input:0")).toBe(false);
  expect(app.shows("id:queued-error:0")).toBe(false);
  app.dispose();
});

test("composing in the real composer protects the picker from arrows and Escape", async () => {
  const app = await open("./testing/ThreadComposerApp.tsx", {
    platform: "macos", width: 1312, height: 800, clock: {},
  });
  await app.waitFor("id:thread:t-sync");
  await app.press("id:thread:t-sync");
  await app.waitFor("id:runtime");
  await app.press("id:runtime");
  await app.waitFor("id:model-effort:high:thumb");
  await app.compose("id:composer", "pin");
  for (const key of ["left", "right", "down", "escape"]) {
    await app.keyboard.press(key);
    expect(app.shows("id:model-effort:high:thumb")).toBe(true);
    expect(app.texts().some(t => t.startsWith("settings:"))).toBe(false);
  }
  await app.compose("id:composer", "");
  await app.keyboard.press("left");
  await app.waitFor("id:model-effort:medium:thumb");
  await app.keyboard.press("escape");
  await app.waitFor("id:model-picker", { state: "gone" });
  app.dispose();
});

test("status tips share hover warmth across the whole strip and yield to the task popup", async () => {
  const app = await open("./testing/DesktopOverflowApp.tsx", { platform: "macos", width: 960, height: 600,
    clock: {}, host: { params: { scene: "status", mode: "bar", conn: "connected" } } });
  await app.waitFor("id:quota:Antigravity");
  await app.hover("id:quota:Antigravity");
  await app.wait(320);
  expect(app.shows("id:status-tip:Antigravity")).toBe(false);
  await app.wait(80);
  expect(app.shows("id:status-tip:Antigravity")).toBe(true);
  await app.setViewport(719, 600);
  expect(app.shows("id:status-tip:Antigravity")).toBe(false);
  await app.waitFor("id:status-quota-more");
  await app.hover("id:status-quota-more");
  expect(app.shows("id:status-tip:more")).toBe(true);
  await app.hover("id:status-running");
  expect(app.shows("id:status-tip:running")).toBe(true);
  await app.press("id:status-running");
  await app.waitFor("id:status-tasks");
  expect(app.shows("id:status-tip:running")).toBe(false);
  expect(app.shows("id:status-task:t-pay >> text:Codex 运行中")).toBe(true);
  expect(app.shows("id:status-task:a1 >> text:等你允许")).toBe(true);
  app.dispose();
});

test("pointer hits inside the status strip open the parent popup, even over a warm tooltip", async () => {
  const app = await open("./testing/DesktopOverflowApp.tsx", { platform: "macos", width: 1100, height: 680,
    colorScheme: "dark", clock: {}, host: { params: { scene: "status", mode: "bar", conn: "connected" } } });
  try {
    await app.waitFor("id:quota:Antigravity");
    await app.hover("id:quota:Antigravity");
    await app.waitFor("id:status-tip:Antigravity");
    // A stationary pointer gesture exercises native hit testing. press() can skip an
    // inner node that consumes press-down without handling the completed click.
    for (const target of ["quota:Antigravity", "quota-logo:Antigravity", "quota-meter:Antigravity", "quota:Codex",
      "status-machines", "status-relay"]) {
      const panel = target === "status-machines" || target === "status-relay" ? "connection-details" : "quota-details";
      await app.drag("id:" + target, { x: 0, y: 0 });
      await app.waitFor("id:" + panel);
      expect(app.shows("id:status-tip:Antigravity")).toBe(false);
      if (panel === "quota-details") expect(app.shows("id:quota-block:Antigravity")).toBe(true);
      await app.keyboard.press("escape");
      await app.waitFor("id:" + panel, { state: "gone" });
    }
  } finally {
    app.dispose();
  }
});
