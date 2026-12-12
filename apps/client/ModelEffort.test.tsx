import { expect, open, test } from "nsh/test";
import type { App } from "nsh/test";

const efforts = ["low", "medium", "high", "max"];
/** A single visible thumb supplies the surface fill for the selected segment. */
const selected = (app: App) => efforts.filter(id => {
  const thumb = app.viewStyle(`id:model-effort:${id}:thumb`);
  if (!thumb || thumb.opacity !== 1) return false;
  const fill = thumb.backgroundColor;
  return !!fill && fill !== "transparent" && !/^#[0-9a-f]{6}00$/i.test(fill);
});

const start = async () => {
  const app = await open("./testing/ModelPickerApp.tsx", { platform: "macos", width: 640, height: 614 });
  await app.waitFor("text:要在 pay-gateway 里做什么？");
  return app;
};

test("new thread: 中 is selected by default, a click and the arrow keys switch it", async () => {
  const app = await start();
  await app.keyboard.press("mod+.");
  await app.waitFor("id:model-effort:medium");
  expect(selected(app)).toEqual(["medium"]);
  await app.press("id:model-effort:high");
  expect(selected(app)).toEqual(["high"]);
  expect(app.shows("id:runtime-pill >> text:Opus 5.5 高")).toBe(true);
  await app.keyboard.press("left");
  await app.keyboard.press("left");
  expect(selected(app)).toEqual(["low"]);
  await app.keyboard.press("right");
  expect(selected(app)).toEqual(["medium"]);
  // A model without effort levels shows no control.
  await app.press("id:model-option:haiku");
  expect(app.shows("id:model-effort:medium")).toBe(false);
});

test("in a thread whose settings were never acknowledged, 中 is still selected and switchable", async () => {
  const app = await start();
  await app.keyboard.press("alt+t");
  await app.keyboard.press("alt+e");
  await app.keyboard.press("mod+.");
  await app.waitFor("id:model-effort:medium");
  expect(selected(app)).toEqual(["medium"]);
  expect(app.shows("id:model-picker-trigger >> text:Opus 5.5 中")).toBe(true);
  await app.keyboard.press("right");
  expect(selected(app)).toEqual(["high"]);
  expect(app.shows("label:fixture:1:opus")).toBe(true);
  expect(app.shows("id:model-picker-trigger >> text:Opus 5.5 高")).toBe(true);
});

test("the live composer uses the writer's run boundary across delayed acknowledgements", async () => {
  const app = await open("./testing/LiveModelEffortApp.tsx", { platform: "macos", width: 640, height: 614 });
  await app.waitFor("id:runtime >> text:Haiku 5.5 低");
  await app.keyboard.press("alt+r");
  await app.keyboard.press("mod+.");
  await app.press("id:model-effort:high");
  await app.keyboard.press("alt+a");
  expect(app.shows("id:runtime >> text:Haiku 5.5 低")).toBe(true);

  await app.press("id:model-effort:medium");
  await app.keyboard.press("alt+h");
  await app.waitFor("id:runtime >> text:下一轮 Haiku 5.5 高");
  await app.keyboard.press("alt+b");
  await app.keyboard.press("alt+a");
  await app.keyboard.press("escape");
  await app.waitFor("id:runtime >> text:Haiku 5.5 高");
  expect(app.shows("id:runtime >> text:下一轮 Haiku 5.5 高")).toBe(false);

  await app.keyboard.press("alt+w");
  await app.waitFor("id:runtime >> text:下一轮 Haiku 5.5 中");
  await app.keyboard.press("alt+e");
  await app.waitFor("id:runtime >> text:Haiku 5.5 中");
  await app.keyboard.press("alt+o");
  // The other thread has no verified runtime inventory. Its historical model stays hidden.
  await app.waitFor("id:runtime >> text:启用或登录运行时 →");
  expect(app.shows("id:runtime >> text:GPT-5")).toBe(false);
  await app.keyboard.press("alt+p");
  await app.waitFor("id:runtime >> text:Haiku 5.5 中");
});

test("the live composer hides an absent runtime and restores the signed effort when it returns", async () => {
  const app = await open("./testing/LiveModelEffortApp.tsx", { platform: "macos", width: 640, height: 614 });
  await app.waitFor("id:runtime >> text:Haiku 5.5 低");
  await app.keyboard.press("alt+i");
  await app.waitFor("id:runtime >> text:启用或登录运行时 →");
  expect(app.shows("id:runtime >> text:haiku 低")).toBe(false);
  await app.keyboard.press("alt+u");
  await app.waitFor("id:runtime >> text:Haiku 5.5 低");
  await app.keyboard.press("mod+.");
  expect(app.shows("id:model-effort:low")).toBe(false);
});

test("Fast Output submits only its setting while the signed effort is absent from inventory", async () => {
  const app = await open("./testing/LiveModelEffortApp.tsx", { platform: "macos", width: 640, height: 614 });
  await app.waitFor("id:runtime >> text:Haiku 5.5 低");
  await app.keyboard.press("alt+u");
  await app.keyboard.press("mod+.");
  await app.press("id:model-fast");
  await app.waitFor('text:/fast/');
  expect(app.texts()).toContain('{"fast":true}');
  await app.keyboard.press("alt+a");
});
