import { expect, open, test } from "nsh/test";
import type { App } from "nsh/test";

const start = async () => {
  const app = await open("./testing/ModelPickerApp.tsx", { platform: "macos", width: 640, height: 614 });
  await app.waitFor("text:要在 pay-gateway 里做什么？");
  return app;
};
const shot = async (app: App, name: string) => {
  await app.wait(250);
  const png = await app.screenshot().catch(() => new Uint8Array());
  if (png.length) await app.screenshot(`screenshots/model-picker-${name}.png`);
};

test("a failed Codex login probe keeps a retry tab without exposing cached choices", async () => {
  const app = await open("./testing/ModelPickerApp.tsx", { platform: "macos", width: 960, height: 780, host: { params: { probe: "1" } } });
  await app.waitFor("text:要在 pay-gateway 里做什么？");
  await app.press("id:runtime-pill");
  await app.press("id:model-runtime:Codex");
  await app.waitFor("id:model-recheck-codex");
  expect(app.shows("id:model-option:sol")).toBe(false);
  expect(app.shows("id:model-use-default")).toBe(false);
  await app.press("id:model-recheck-codex");
  await app.waitFor("id:model-option:sol");
  expect(app.shows("id:model-recheck-codex")).toBe(false);
  await app.press("id:model-option:sol");
});

test("a draft using the implicit Codex default cannot silently move to a different provider", async () => {
  const app = await start();
  await app.keyboard.press("alt+g");
  await app.type("id:new-thread-input", "keep this on the original runtime");
  await app.keyboard.press("alt+p");
  await app.waitFor("id:runtime-pill >> text:Codex");
  expect(app.enabled("id:start-project-thread")).toBe(false);
  await app.press("id:runtime-pill");
  await app.waitFor("id:model-recheck-codex");
  expect(app.shows("id:model-option:sol")).toBe(false);
});

type Frame = { x: number; y: number; width: number; height: number };

async function measure(app: App, attempt: number) {
  const prefix = `frames:${attempt}:`;
  await app.keyboard.press("f9");
  await app.waitUntil(() => app.texts().some(line => line.startsWith(prefix)));
  return JSON.parse(app.texts().find(line => line.startsWith(prefix))!.slice(prefix.length)) as Record<string, Frame>;
}

for (const [width, height, theme] of [[1440, 900, "light"], [960, 600, "dark"], [390, 780, "dark"]] as const) {
  test(`model picker leaves the input fixed at ${width}×${height} in ${theme}`, async () => {
    const app = await start();
    await app.setColorScheme(theme);
    await app.setViewport(width, height);
    const before = (await measure(app, 1))["newthread-input"]!;
    expect(before.width).toBeGreaterThan(0);
    await app.press("id:runtime-pill");
    await app.waitFor("id:model-picker");
    const during = await measure(app, 2);
    expect(during["newthread-input"]).toEqual(before);
    if (width === 1440) {
      expect(during["model-picker"]!.width).toBeGreaterThanOrEqual(384);
      expect(during["model-picker"]!.width).toBeLessThanOrEqual(388);
      expect(during["model-picker"]!.y).toBeGreaterThan(before.y + before.height);
    }
    await app.press("id:model-runtime:Codex");
    await app.press("id:model-option:sol");
    await app.keyboard.press("escape");
    await app.waitFor("id:model-picker", { state: "gone" });
    expect((await measure(app, 3))["newthread-input"]).toEqual(before);
  });
}

function runtimeRows(frames: Record<string, Frame>, count: number) {
  const picker = frames["model-picker"]!;
  const tabs = Object.entries(frames).filter(([key]) => key.startsWith("model-runtime:")).map(([, frame]) => frame);
  expect(tabs.length).toBe(count);
  for (const tab of tabs) {
    expect(tab.width).toBeGreaterThan(44);
    expect(tab.height).toBeGreaterThanOrEqual(28);
    expect(tab.x).toBeGreaterThanOrEqual(picker.x + 12);
    expect(tab.x + tab.width).toBeLessThanOrEqual(picker.x + picker.width - 12);
    expect(tab.y + tab.height).toBeLessThanOrEqual(picker.y + picker.height);
  }
  return new Set(tabs.map(tab => tab.y)).size;
}

test("four runtime tabs fit one row, keep the quota logos and remain reachable after resizing", async () => {
  const app = await start();
  await app.keyboard.press("alt+t");
  await app.keyboard.press("alt+g");
  await app.keyboard.press("mod+.");
  await app.waitFor("id:model-runtimes");
  expect(runtimeRows(await measure(app, 1), 4)).toBe(1);
  for (const runtime of ["Codex", "Antigravity", "OpenCode", "Grok"]) {
    expect(app.shows(`id:model-runtime:${runtime} >> id:model-logo:${runtime}`)).toBe(true);
  }
  await app.setViewport(320, 560);
  await app.waitFor("id:model-runtimes");
  const narrow = await measure(app, 2);
  expect(runtimeRows(narrow, 4)).toBe(2);
  expect(narrow["model-runtime:Codex"]!.y).toBe(narrow["model-runtime:Antigravity"]!.y);
  expect(narrow["model-runtime:OpenCode"]!.y).toBe(narrow["model-runtime:Grok"]!.y);
  for (const runtime of ["Antigravity", "OpenCode", "Grok"]) {
    await app.press(`id:model-runtime:${runtime}`);
    await app.waitFor(`id:model-option:${runtime}`);
  }
  await app.keyboard.press("alt+1");
  await app.waitFor("id:model-switch-confirm");
  await app.press("id:model-switch-cancel");
  expect(app.shows("label:fixture:0:sol")).toBe(true);
});

test("six runtime labels wrap within the picker and preserve keyboard selection", async () => {
  const app = await start();
  await app.keyboard.press("alt+t");
  await app.keyboard.press("alt+w");
  await app.keyboard.press("mod+.");
  await app.waitFor("id:model-runtimes");
  const frames = await measure(app, 1);
  expect(runtimeRows(frames, 6)).toBe(2);
  expect(frames["model-runtime:Antigravity"]!.width).toBeGreaterThan(88);
  for (const label of ["Claude", "Codex", "Antigravity", "Cursor", "OpenCode", "DSH"]) {
    expect(app.shows(`id:model-runtimes >> text:${label}`)).toBe(true);
  }
  await app.press("id:model-runtime:DSH");
  await app.waitFor("id:model-use-default");
  await app.press("id:model-runtime:Claude Code");
  await app.keyboard.press("alt+2");
  await app.keyboard.press("right");
  expect(app.shows("id:model-picker-trigger >> text:Sonnet 5.5 高")).toBe(true);
});

test("six board states and keyboard model/effort/fast controls", async () => {
  const app = await start();
  expect(app.shows("text:或不选项目开始")).toBe(false);
  await shot(app, "1-new-thread");
  await app.keyboard.press("mod+p");
  await app.waitFor("id:project-picker");
  await shot(app, "2-project-palette");
  await app.keyboard.press("tab");
  expect(app.shows("id:project:dev-vm/prj_pay-core")).toBe(false);
  await app.keyboard.press("escape");
  await app.setViewport(640, 546);
  await app.keyboard.press("mod+.");
  await app.waitFor("id:model-picker");
  expect(app.shows("text:最强，适合复杂任务")).toBe(true);
  await shot(app, "3-claude-model");
  await app.keyboard.press("alt+2");
  await app.keyboard.press("right");
  expect(app.shows("id:runtime-pill >> text:Sonnet 5.5 高")).toBe(true);
  await app.press("id:model-runtime:Codex");
  await app.keyboard.press("alt+1");
  await app.waitFor("id:model-fast");
  await shot(app, "4-codex-effort-fast");
  await app.press("id:model-fast");
  await app.keyboard.press("escape");
  // Going to another machine and back retains this machine's last model.
  await app.keyboard.press("mod+p");
  await app.press("id:machine-filter:all");
  await app.press("id:project:dev-vm/prj_pay-core");
  await app.keyboard.press("mod+p");
  await app.press("id:project:mac-mini/prj_pay-gateway");
  expect(app.shows("id:runtime-pill >> text:gpt-6.2-sol 中")).toBe(true);
  await app.setViewport(640, 411);
  await app.keyboard.press("alt+t");
  await app.keyboard.press("alt+r");
  await app.keyboard.press("mod+.");
  await app.keyboard.press("alt+2");
  await app.keyboard.press("right");
  await app.keyboard.press("escape");
  await app.waitFor("text:已切换到 Sonnet 5.5 · 高，从下一条消息开始");
  expect(app.shows("id:model-picker-trigger >> text:下一轮 Sonnet 5.5 高")).toBe(true);
  expect(app.shows("label:fixture:2:opus")).toBe(true);
  await shot(app, "5-next-turn");
  await app.keyboard.press("mod+.");
  await app.press("id:model-runtime:Codex");
  await app.press("id:model-option:sol");
  await app.waitFor("id:model-switch-confirm");
  await shot(app, "6-runtime-confirm");
  await app.press("id:model-switch-cancel");
  expect(app.shows("id:model-switch-confirm")).toBe(false);
});

test("runtime confirmation rejects a vanished catalog and a changed machine", async () => {
  for (const key of ["alt+c", "alt+m", "alt+x"]) {
    const app = await start();
    await app.keyboard.press("alt+t");
    await app.keyboard.press("mod+.");
    await app.press("id:model-runtime:Codex");
    await app.press("id:model-option:sol");
    await app.keyboard.press(key);
    await expect(app.press("id:model-switch-confirm")).rejects.toThrow("disabled");
    expect(app.shows("id:model-switch-confirm")).toBe(true);
    expect(app.shows("label:fixture:0:opus")).toBe(true);
    await app.press("id:model-switch-cancel");
  }
});

test("disabled capability blocks pointer and keyboard; rejected command retains current settings", async () => {
  const app = await start();
  await app.keyboard.press("alt+t");
  await app.keyboard.press("alt+d");
  await app.keyboard.press("mod+.");
  await app.keyboard.press("alt+2");
  await expect(app.press("id:model-option:sonnet")).rejects.toThrow("disabled");
  await expect(app.press("id:model-effort:high")).rejects.toThrow("disabled");
  expect(app.shows("label:fixture:0:opus")).toBe(true);
  expect(app.shows("id:model-picker-trigger >> text:Opus 5.5 中")).toBe(true);
  const failed = await start();
  await failed.keyboard.press("alt+t");
  await failed.keyboard.press("alt+f");
  await failed.keyboard.press("mod+.");
  await failed.keyboard.press("alt+2");
  await failed.waitFor("text:无法切换模型，请重试。当前设置未改变。");
  expect(failed.shows("id:model-picker-trigger >> text:Opus 5.5 中")).toBe(true);
});

for (const theme of ["light", "dark"] as const) {
  for (const width of [1440, 1280, 1024, 769, 768, 767, 390, 360]) {
    test(`layout ${theme} ${width}`, async () => {
      const app = await start();
      await app.setColorScheme(theme);
      await app.setViewport(width, width < 768 ? 600 : 900);
      const capture = width === 1440 || width === 390;
      const suffix = `${theme}-${width}`;
      if (capture) await shot(app, `validation-${suffix}-new`);
      await app.press("id:location-pill");
      await app.waitFor("id:project-picker");
      if (capture) await shot(app, `validation-${suffix}-projects`);
      await app.keyboard.press("escape");
      await app.waitFor("id:project-picker", { state: "gone" });
      await app.keyboard.press("mod+.");
      await app.waitFor("id:model-picker");
      expect(app.shows("id:model-option:opus")).toBe(true);
      if (capture) await shot(app, `validation-${suffix}-models`);
      await app.keyboard.press("escape");
      await app.keyboard.press("alt+t");
      await app.keyboard.press("mod+.");
      await app.press("id:model-runtime:Codex");
      await app.press("id:model-option:sol");
      await app.waitFor("id:model-switch-confirm");
      if (capture) await shot(app, `validation-${suffix}-confirm`);
      await app.press("id:model-switch-cancel");
    });
  }
}

test("confirmed runtime change applies once with no optimistic switch before confirmation", async () => {
  const app = await start();
  await app.keyboard.press("alt+t");
  await app.keyboard.press("mod+.");
  await app.press("id:model-runtime:Codex");
  await app.press("id:model-option:sol");
  expect(app.shows("label:fixture:0:opus")).toBe(true);
  await app.press("id:model-switch-confirm");
  await app.waitFor("id:model-switch-confirm", { state: "gone" });
  expect(app.shows("label:fixture:1:sol")).toBe(true);
  // A runtime switch inside a thread takes 中 (the user rule), not the target's own default (Codex advertises 高).
  expect(app.shows("id:model-picker-trigger >> text:gpt-6.2-sol 中")).toBe(true);
});

test("new-thread models prefer Medium and a chosen effort stays selected on reselect", async () => {
  const app = await start();
  await app.keyboard.press("mod+.");
  await app.press("id:model-runtime:Codex");
  await app.press("id:model-option:sol");
  expect(app.shows("id:runtime-pill >> text:gpt-6.2-sol 中")).toBe(true);
  await app.press("id:model-effort:low");
  await app.press("id:model-option:sol");
  expect(app.shows("id:runtime-pill >> text:gpt-6.2-sol 低")).toBe(true);
  await app.keyboard.press("alt+2");
  expect(app.shows("id:runtime-pill >> text:gpt-6.2-astra 中")).toBe(true);
});

test("runtime confirmation omits the handoff row without a summary and stays enabled", async () => {
  const app = await start();
  await app.keyboard.press("alt+t");
  await app.keyboard.press("alt+s");
  await app.keyboard.press("mod+.");
  await app.press("id:model-runtime:Codex");
  await app.press("id:model-option:sol");
  await app.waitFor("id:model-switch-confirm");
  expect(app.shows("text:交接内容")).toBe(false);
  expect(app.shows("text:交接摘要尚未提供")).toBe(false);
  await app.press("id:model-switch-confirm");
  await app.waitFor("id:model-switch-confirm", { state: "gone" });
  expect(app.shows("label:fixture:1:sol")).toBe(true);
});

test("same-runtime model change in a thread applies without a dialog and hides the runtime segment", async () => {
  const app = await start();
  await app.keyboard.press("alt+t");
  await app.keyboard.press("alt+u");
  await app.keyboard.press("mod+.");
  await app.waitFor("id:model-picker");
  expect(app.shows("id:model-runtime:Codex")).toBe(false);
  await app.press("id:model-option:sonnet");
  expect(app.shows("id:model-switch-confirm")).toBe(false);
  expect(app.shows("label:fixture:1:sonnet")).toBe(true);
  expect(app.shows("id:model-picker-trigger >> text:Sonnet 5.5 中")).toBe(true);
});

test("a thread whose source cannot change settings shows the model as plain text", async () => {
  const app = await start();
  await app.keyboard.press("alt+t");
  await app.keyboard.press("alt+o");
  await app.waitFor("id:model-picker-trigger");
  expect(app.shows("id:model-picker-trigger >> text:Opus 5.5 中")).toBe(true);
  await app.keyboard.press("mod+.");
  expect(app.shows("id:model-picker")).toBe(false);
});

test("a 25-model catalog scrolls inside the picker and keeps the effort row reachable", async () => {
  const app = await start();
  await app.keyboard.press("alt+t");
  await app.keyboard.press("alt+l");
  await app.setViewport(1440, 900);
  await app.keyboard.press("mod+.");
  await app.waitFor("id:model-picker");
  // The effort row and hints are on screen before anything is scrolled.
  expect(app.shows("id:model-effort:low")).toBe(true);
  expect(app.shows("text:思考强度")).toBe(true);
  await shot(app, "7-long-catalog");
  // Reach the last model inside the list, not by scrolling the page.
  await app.scroll("id:model-list", 3_000);
  await app.press("id:model-option:long-25");
  expect(app.shows("id:model-picker-trigger >> text:Claude 25 中")).toBe(true);
  expect(app.shows("id:model-effort:low")).toBe(true);
  await app.press("id:model-effort:low");
  expect(app.shows("id:model-picker-trigger >> text:Claude 25 低")).toBe(true);
  await app.keyboard.press("right");
  expect(app.shows("id:model-picker-trigger >> text:Claude 25 中")).toBe(true);
});
