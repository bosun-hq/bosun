// Desktop-Model-Picker states 1-4 in the whole window. Headless: `nsh test NewThreadPalette.test.tsx`.
import { expect, open, test } from "nsh/test";
import type { App } from "nsh/test";

const start = async (params: Record<string, string> = {}): Promise<App> => {
  const app = await open("./testing/NewThreadPaletteApp.tsx", { platform: "macos", width: 1440, height: 900, clock: {}, host: { params } });
  await app.waitFor("id:new-thread");
  return app;
};
const text = (app: App) => app.texts().join("\n");

test("the sidebar's new-thread icon opens the palette on the new-thread page", async () => {
  const app = await start();
  await app.press("id:new-thread");
  await app.waitFor("id:project-picker");
  expect(app.shows("id:new-thread-view")).toBe(true);
  expect(app.shows("label:搜索项目")).toBe(true);
  const t = text(app);
  for (const s of ["全部机器", "Mac mini", "项目", "无项目", "⌥⌘N", "pay-gateway", "⌘1", "⌘2", "⌘3", "发现的项目", "fish", "honk",
    "移动", "Enter", "选择", "Tab", "切换机器", "Esc", "关闭"]) expect(t).toContain(s);
  expect(app.shows("label:上下箭头")).toBe(true); // the ↑↓ key cap is two drawn arrows, not text
  expect(app.shows("id:add-found:found:mac-mini:~/Desktop/project/fish")).toBe(true);
  expect(app.shows("id:project:mbp/prj_platform-web >> text:MacBook Pro · 离线")).toBe(true);
  await app.keyboard.press("escape");
  expect(app.shows("id:project-picker")).toBe(false);
});

test("choosing a project lands on the new thread with it in the breadcrumb", async () => {
  const app = await start();
  await app.press("id:new-thread");
  await app.waitFor("id:project-picker");
  await app.press("id:project:dev-vm/prj_pay-core");
  expect(app.shows("id:project-picker")).toBe(false);
  expect(app.shows("text:要在 pay-core 里做什么？")).toBe(true);
  expect(text(app)).toContain("pay-core\n/\n新线程");
  // The project pill opens the same palette.
  await app.press("id:location-pill");
  await app.waitFor("id:project-picker");
  await app.keyboard.press("mod+1");
  expect(text(app)).toContain("pay-gateway\n/\n新线程");
});

test("Escape closes the project palette from the full-page location button with search focused", async () => {
  const app = await start();
  await app.keyboard.press("mod+n");
  await app.press("id:location-pill");
  await app.type("id:project-search", "pay");
  expect(app.value("id:project-search")).toBe("pay");
  await app.keyboard.press("escape");
  await app.waitFor("id:project-picker", { state: "gone" });
  expect(app.shows("id:new-thread-view")).toBe(true);
});

test("the model picked for one machine's project is kept on another machine that has it", async () => {
  const app = await start();
  await app.press("id:new-thread");
  await app.waitFor("id:project-picker");
  await app.keyboard.press("mod+1");
  await app.press("id:runtime-pill");
  await app.keyboard.press("alt+2");
  await app.keyboard.press("escape");
  expect(app.shows("id:runtime-pill >> text:Sonnet 5.5 中")).toBe(true);
  // platform-web is on another machine with the same Claude Code models.
  await app.press("id:location-pill");
  await app.press("id:project:mbp/prj_platform-web");
  expect(app.shows("id:runtime-pill >> text:Sonnet 5.5 中")).toBe(true);
  // pay-core runs Codex only: the Claude Code pick cannot follow, so it falls back to that runtime's default.
  await app.press("id:location-pill");
  await app.press("id:project:dev-vm/prj_pay-core");
  expect(app.shows("id:runtime-pill >> text:Sonnet 5.5 中")).toBe(false);
  expect(app.shows("id:runtime-pill >> text:gpt-6.2-sol 中")).toBe(true);
});

test("an effort the user picked travels with the model; one that was only a default does not", async () => {
  const app = await start();
  await app.press("id:new-thread");
  await app.waitFor("id:project-picker");
  await app.keyboard.press("mod+1");
  await app.press("id:runtime-pill");
  await app.keyboard.press("alt+2");
  await app.keyboard.press("right");
  await app.keyboard.press("escape");
  expect(app.shows("id:runtime-pill >> text:Sonnet 5.5 高")).toBe(true);
  await app.press("id:location-pill");
  await app.press("id:project:mbp/prj_platform-web");
  expect(app.shows("id:runtime-pill >> text:Sonnet 5.5 高")).toBe(true);
});

test("pressing a discovered project's name in search registers it and chooses it", async () => {
  const app = await start();
  await app.press("id:new-thread");
  await app.waitFor("id:project-picker");
  await app.type("id:project-search", "fish");
  expect(app.shows("id:project-empty")).toBe(false);
  await app.press("id:found:found:mac-mini:~/Desktop/project/fish >> text:fish");
  await app.waitFor("text:要在 fish 里做什么？");
  expect(text(app)).toContain("fish\n/\n新线程");
  await app.press("id:location-pill");
  expect(app.shows("id:add-found:found:mac-mini:~/Desktop/project/fish")).toBe(false);
  expect(app.shows("id:add-found:found:mac-mini:~/Desktop/project/honk")).toBe(true);
});

test("verified machine catalogs supply the listed models, reasoning effort and fast mode", async () => {
  const app = await start();
  await app.press("id:new-thread");
  await app.waitFor("id:project-picker");
  await app.keyboard.press("mod+1");
  await app.press("id:runtime-pill");
  await app.waitFor("id:model-picker");
  for (const id of ["claude-opus-5-5", "claude-sonnet-5-5", "claude-fable-5-2", "claude-haiku-5-5"]) expect(app.shows(`id:model-option:${id}`)).toBe(true);
  expect(app.shows("id:model-use-default")).toBe(false);
  expect(app.shows("id:model-effort:low")).toBe(true);
  await app.keyboard.press("alt+2");
  await app.keyboard.press("right");
  expect(app.shows("id:runtime-pill >> text:Sonnet 5.5 高")).toBe(true);
  await app.keyboard.press("escape");
  // pay-core runs Codex only.
  await app.press("id:location-pill");
  await app.press("id:project:dev-vm/prj_pay-core");
  await app.press("id:runtime-pill");
  expect(app.shows("id:model-runtimes")).toBe(false);
  expect(app.shows("id:model-runtime-title >> text:Codex")).toBe(true);
  for (const id of ["gpt-6.2-sol", "gpt-6.2-astra", "gpt-6-luna"]) expect(app.shows(`id:model-option:${id}`)).toBe(true);
  expect(app.shows("id:model-fast")).toBe(true);
});

test("a machine without a model catalog offers just the runtime default", async () => {
  const app = await start({ catalog: "none" });
  await app.press("id:new-thread");
  await app.waitFor("id:project-picker");
  await app.keyboard.press("mod+1");
  await app.press("id:runtime-pill");
  await app.waitFor("id:model-use-default");
  const visible = app.texts();
  expect(visible).toContain("使用默认模型");
  expect(app.shows("id:model-option:claude-opus-5-5")).toBe(false);
  expect(app.shows("id:model-effort:low")).toBe(false);
  await app.press("id:model-use-default");
  expect(app.shows("id:runtime-pill >> text:Claude Code 默认模型")).toBe(true);
});
