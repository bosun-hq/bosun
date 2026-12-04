// 换 agent on the DESKTOP composer, through the production host: `Desktop` on the macOS platform mounts `AppShell` → `ThreadView` → `Composer` →
// `ModelPicker`, whose runtime segment is driven by the same `threadPicker` and the same store functions (`canSwitchRuntime` / `switchRuntime`)
// as the phone's sheet (MobileComposer.test.tsx). Only the data source is the fake one, given the ports a signed source has
// (testing/ThreadComposerApp.tsx). Headless: `nsh test ComposerRuntimeSwitch.test.tsx`.
import { expect, open, test } from "nsh/test";
import type { App } from "nsh/test";

const desktop = { platform: "macos", width: 1312, height: 800 } as const;
/** The Codex thread on dev-vm: idle, so its runtime can be switched. */
const start = async (params: Record<string, string> = {}, thread = "t-sync"): Promise<App> => {
  const app = await open("./testing/ThreadComposerApp.tsx", { ...desktop, host: { params } });
  await app.waitFor(`id:thread:${thread}`);
  await app.press(`id:thread:${thread}`);
  await app.waitFor("id:composer");
  return app;
};
const text = (app: App) => app.texts().join("\n");
const calls = (app: App, kind: "settings" | "switch") => text(app).split("\n").filter((line) => line.startsWith(`${kind}:`)).map((line) => JSON.parse(line.slice(kind.length + 1)));
const REASON = "这一轮结束后才能换 agent。";

test("the desktop picker offers the other runtime, asks first with the true handoff copy, and switches through the store", async () => {
  const app = await start();
  await app.press("id:runtime");
  await app.waitFor("id:model-picker");
  expect(app.shows("id:model-runtime:Codex")).toBe(true);
  await app.press("id:model-runtime:Claude Code");
  await app.press("id:model-option:Opus");
  await app.waitFor("id:model-switch-confirm");
  const body = text(app);
  expect(body).toContain("切换到 Claude Code?");
  expect(body).toContain("Claude Code 会从下一条消息接手，收到对话文字和工作区状态的摘要（有长度上限），包括改过的文件名、未完成的计划步骤、命令的退出状态和工具名称。思考过程、工具输出和附件不会交过去。");
  // Not "a new session": a runtime with a saved session is resumed.
  expect(app.texts().some((line) => line.includes("新的 Claude Code"))).toBe(false);
  // Nothing is sent before the person confirms; cancel changes nothing.
  expect(calls(app, "switch")).toEqual([]);
  await app.press("id:model-switch-cancel");
  expect(calls(app, "switch")).toEqual([]);
  await app.press("id:runtime");
  await app.press("id:model-runtime:Claude Code");
  await app.press("id:model-option:Opus");
  await app.press("id:model-switch-confirm");
  await app.waitFor("id:model-switch-confirm", { state: "gone" });
  expect(calls(app, "switch")).toEqual([{ thread: "t-sync", epoch: 0, runtime: "claude", settings: { model: "Opus", effort: "medium" } }]);
  expect(calls(app, "settings")).toEqual([]);
  // Accepted but the thread's header does not show it yet: the picker already shows the new runtime, offers no second switch (it would carry
  // the old epoch) and says why; a quick pick of the old runtime does not go through as a plain settings change.
  await app.press("id:runtime");
  await app.waitFor("id:model-picker");
  expect(app.shows("id:model-runtime:Codex")).toBe(false);
  expect(app.texts()).toContain("换 agent 还在生效，稍后再换。");
  expect(app.texts().some((line) => line.startsWith("Opus 5.5"))).toBe(true);
  expect(calls(app, "settings")).toEqual([]);
});

test("the verified target's default model switches only after confirmation", async () => {
  const app = await start({ catalog: "none" });
  await app.press("id:runtime");
  await app.press("id:model-runtime:Claude Code");
  expect(text(app)).toContain("这台机器尚未提供模型目录");
  await app.press("id:model-use-default");
  await app.waitFor("id:model-switch-confirm");
  expect(calls(app, "switch")).toEqual([]);
  await app.press("id:model-switch-confirm");
  await app.waitFor("id:model-switch-confirm", { state: "gone" });
  expect(calls(app, "switch")).toEqual([{ thread: "t-sync", epoch: 0, runtime: "claude", settings: {} }]);
  expect(calls(app, "settings")).toEqual([]);
});

test("a model in the thread's own runtime is still the next turn's settings, no dialog", async () => {
  const app = await start();
  await app.press("id:runtime");
  await app.waitFor("id:model-picker");
  await app.press("id:model-option:astra");
  await app.waitUntil(() => calls(app, "settings").length === 1);
  expect(app.shows("id:model-switch-confirm")).toBe(false);
  expect(calls(app, "switch")).toEqual([]);
});

test("while a turn is running there is no runtime segment, and one line says why", async () => {
  const app = await start({ tokens: "6" });
  await app.type("id:composer", "再跑一遍");
  await app.press("id:send");
  await app.waitFor("id:interrupt");
  await app.press("id:runtime");
  await app.waitFor("id:model-picker");
  expect(app.shows("id:model-runtime:Claude Code")).toBe(false);
  expect(app.shows("id:model-switch-reason")).toBe(true);
  expect(app.texts()).toContain(REASON);
});

test("a thread that waits for the person's approval is not idle either: the same reason", async () => {
  const app = await start({}, "t-pay");
  await app.press("id:runtime");
  await app.waitFor("id:model-picker");
  expect(app.shows("id:model-runtime:Codex")).toBe(false);
  expect(app.texts()).toContain(REASON);
});

test("a thread waiting on a question is not idle either: the same reason", async () => {
  const app = await start({}, "t-release");
  await app.press("id:runtime");
  await app.waitFor("id:model-picker");
  expect(app.shows("id:model-runtime:Codex")).toBe(false);
  expect(app.texts()).toContain(REASON);
});

test("a source without the port shows no segment and no reason", async () => {
  const none = await start({ switch: "0" });
  await none.press("id:runtime");
  await none.waitFor("id:model-picker");
  expect(none.shows("id:model-runtime:Claude Code")).toBe(false);
  expect(none.shows("id:model-switch-reason")).toBe(false);
});

test("an idle thread on a machine with only its own runtime shows no segment and no reason: there is nothing to switch to", async () => {
  const one = await start({ only: "codex" });
  await one.press("id:runtime");
  await one.waitFor("id:model-picker");
  expect(one.shows("id:model-runtime:Claude Code")).toBe(false);
  expect(one.shows("id:model-switch-reason")).toBe(false);
  expect(one.shows("id:model-option:astra")).toBe(true);
});

test("the one gate removes 换 agent from the desktop picker (and, in MobileComposer.test.tsx, from the phone's sheet)", async () => {
  const app = await start({ gate: "off" });
  await app.press("id:runtime");
  await app.waitFor("id:model-picker");
  expect(app.shows("id:model-runtime:Claude Code")).toBe(false);
  expect(app.shows("id:model-switch-reason")).toBe(false);
  // The same-runtime choices are unchanged.
  expect(app.shows("id:model-option:astra")).toBe(true);
});
