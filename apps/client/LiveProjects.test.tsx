import { expect, open, test } from "nsh/test";
import { fixtureProjectRoute } from "./testing/project-route";

test("model-to-project handoff with a held click while the popover closes", async () => {
  const app = await open("./testing/LiveProjectPickerApp.tsx", { platform: "macos", width: 1440, height: 900 });
  await app.waitFor("id:new-thread-view");
  await app.press("id:runtime-pill");
  await app.waitFor("id:model-picker");
  // Hold at the same coordinates so dismissal can lay out between down and up.
  await app.drag("id:location-pill", { x: 0, y: 0 });
  expect(app.shows("id:model-picker")).toBe(false);
  await app.waitFor("id:project-picker");
});

test("a held Send click still submits while the model popover closes", async () => {
  const app = await open("./testing/LiveProjectPickerApp.tsx", { platform: "macos", width: 1440, height: 900 });
  await app.waitFor("id:new-thread-input");
  await app.type("id:new-thread-input", "held send fixture");
  await app.press("id:runtime-pill");
  await app.waitFor("id:model-picker");
  await app.press("id:model-runtime:Codex");
  await app.press("id:model-option:gpt-6.2-sol");
  expect(app.shows("id:model-picker")).toBe(true);
  expect(app.enabled("id:start-project-thread")).toBe(true);
  await app.drag("id:start-project-thread", { x: 0, y: 0 });
  expect(app.shows("id:model-picker")).toBe(false);
  expect(await fixtureProjectRoute(app)).toEqual({ machineId: "mini", projectId: "prj_mini", runtime: "codex", model: "gpt-6.2-sol", effort: "medium", fast: false, text: "held send fixture" });
  expect(app.shows("id:new-thread-view")).toBe(false);
});

test("desktop uses live choices and submits the selected machine's project id and runtime", async () => {
  const app = await open("./testing/LiveProjectPickerApp.tsx", { platform: "macos", width: 1440, height: 900, clock: {} });
  await app.waitFor("id:new-thread-view");
  await app.press("id:location-pill");
  await app.waitFor("id:project:remote:git.example.test/fixture/shared");
  expect(app.shows("id:project:none")).toBe(false);
  // The source cannot register by path, so there is no 添加项目 and no instruction to use a terminal.
  expect(app.shows("id:add-project-open")).toBe(false);
  expect(app.texts().join("\n")).not.toContain("bosun project add");
  await app.keyboard.press("mod+1");
  await app.waitFor("id:member:mini/prj_mini");
  expect(app.shows("label:Shared (mini)，Fixture Mini")).toBe(true);
  expect(app.shows("label:Shared (mini_alt)，Fixture Mini")).toBe(true);
  await app.press("id:member:mini/prj_mini_alt");
  await app.press("id:runtime-pill");
  await app.press("id:model-runtime:Codex");
  await app.press("id:model-option:gpt-6.2-sol");
  await app.type("id:new-thread-input", "desktop task");
  await app.press("id:start-project-thread");
  expect(await fixtureProjectRoute(app)).toEqual({ machineId: "mini", projectId: "prj_mini_alt", runtime: "codex", model: "gpt-6.2-sol", effort: "medium", fast: false, text: "desktop task" });
  // The thread page opens at once with the message; nothing about the send stays on the new-thread page.
  expect(app.shows("id:new-thread-view")).toBe(false);
  expect(app.shows("id:project-task:1")).toBe(false);
  await app.waitFor("text:desktop task");
});

test("mobile sheet filters projects and selects an offline machine without losing the target", async () => {
  const app = await open("./testing/LiveProjectPickerApp.tsx", { platform: "ios", width: 390, height: 844, clock: {} });
  await app.waitFor("id:new-thread-view");
  await app.press("id:location-pill");
  await app.waitFor("id:project-sheet");
  expect(app.shows("text:⌘1")).toBe(false);
  await app.press("id:machine-filter:book");
  await app.waitFor("id:project:book/prj_book");
  expect(app.shows("id:project:dock/prj_dock")).toBe(false);
  await app.press("id:project-sheet-close");
  await app.waitFor("id:project-sheet", { state: "gone" });
  await app.press("id:location-pill");
  await app.waitFor("id:project:book/prj_book");
  await app.press("id:project:book/prj_book");
  await app.waitFor("id:project-sheet", { state: "gone" });
  expect(app.shows("id:queued-note")).toBe(true);
  await app.type("id:new-thread-input", "offline task");
  await app.press("id:start-project-thread");
  expect(await fixtureProjectRoute(app)).toEqual({ machineId: "book", projectId: "prj_book", runtime: "codex", model: "gpt-6.2-sol", effort: "medium", fast: false, text: "offline task" });
  // The offline machine's task is pending on its thread page, with no queue notice left behind.
  await app.waitFor("id:new-thread-view", { state: "gone" });
  await app.waitFor("text:offline task");
  expect(app.shows("text:/正在发送/")).toBe(true);
  expect(app.shows("id:queued-note")).toBe(false);
  expect(app.shows("id:project-task:1")).toBe(false);
});

test("the reasoning effort selected in the new-thread picker is submitted with the first message", async () => {
  const app = await open("./testing/LiveProjectPickerApp.tsx", { platform: "macos", width: 1440, height: 900, clock: {} });
  await app.waitFor("id:new-thread-view");
  await app.press("id:location-pill");
  await app.keyboard.press("mod+1");
  await app.waitFor("id:member:mini/prj_mini");
  await app.press("id:member:mini/prj_mini");
  await app.press("id:runtime-pill");
  await app.press("id:model-runtime:Codex");
  await app.press("id:model-option:gpt-6.2-sol");
  await app.press("id:model-effort:low");
  await app.type("id:new-thread-input", "low effort task");
  await app.press("id:start-project-thread");
  expect(await fixtureProjectRoute(app)).toEqual({ machineId: "mini", projectId: "prj_mini", runtime: "codex", model: "gpt-6.2-sol", effort: "low", fast: false, text: "low effort task" });
});
