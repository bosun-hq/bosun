// Project picker on the 新线程 page (BOS-210, Main.dc.html). Headless: `nsh test Picker.test.tsx`.
import { expect, open, test } from "nsh/test";
import type { App } from "nsh/test";

const start = async (): Promise<App> => {
  const app = await open("./testing/NewThreadPaletteApp.tsx", { host: { params: { catalog: "none" } }, platform: "macos", width: 1440, height: 900, clock: {} });
  await app.waitFor("id:timeline");
  await app.keyboard.press("mod+n");
  await app.waitFor("id:new-thread-view");
  return app;
};

const text = (app: App) => app.texts().join("\n");

test("the location pill opens the picker: recent projects, merged repository, offline machine", async () => {
  const app = await start();
  expect(app.shows("label:位置：pay-gateway，Mac mini")).toBe(true);
  expect(app.shows("text:要在 pay-gateway 里做什么？")).toBe(true);
  await app.press("id:location-pill");
  await app.waitFor("id:project-picker");
  const t = text(app);
  for (const s of ["全部", "无项目", "⌥⌘N", "pay-gateway", "berth", "pay-core", "⌘1", "⌘2", "⌘3", "添加项目", "发现的项目", "移动", "Enter", "选择", "Tab", "切换机器", "Esc", "关闭"]) {
    expect(t).toContain(s);
  }
  expect(app.shows("id:project:mbp/prj_platform-web >> text:MacBook Pro · 离线")).toBe(true);
  expect(app.shows("id:project:mac-mini/prj_pay-gateway >> text:Mac mini")).toBe(true);
  expect(t).not.toContain("acme/app");
  for (const removed of ["每个线程使用一个临时目录", "同一仓库，2 台机器", "· Claude Code、DSH"]) expect(t).not.toContain(removed);
  // Escape closes it.
  await app.keyboard.press("escape");
  expect(app.shows("id:project-picker")).toBe(false);
});

test("search and the machine filter narrow the list", async () => {
  const app = await start();
  await app.press("id:location-pill");
  await app.type("id:project-search", "core");
  expect(app.shows("id:project:dev-vm/prj_pay-core")).toBe(true);
  expect(app.shows("id:project:mac-mini/prj_pay-gateway")).toBe(false);
  expect(app.shows("id:project:none")).toBe(false);
  await app.clear("id:project-search");
  await app.type("id:project-search", "zzz");
  await app.waitFor("id:project-empty");
  await app.press("text:清除搜索");
  expect(app.shows("id:project:mac-mini/prj_pay-gateway")).toBe(true);
  await app.press("id:machine-filter:dev-vm");
  expect(app.shows("id:project:dev-vm/prj_pay-core")).toBe(true);
  expect(app.shows("id:project:dev-vm/prj_berth")).toBe(true); // one machine: a plain row
  expect(app.shows("id:project:dev-vm/prj_fish")).toBe(true);
  expect(app.shows("id:project:mac-mini/prj_pay-gateway")).toBe(false);
  await app.press("id:machine-filter:all");
  expect(app.shows("id:project:mac-mini/prj_pay-gateway")).toBe(true);
});

test("⌘2 opens the repository on two machines; choosing a machine sets the location", async () => {
  const app = await start();
  await app.press("id:location-pill");
  await app.keyboard.press("mod+2");
  await app.waitFor("id:member:dev-vm/prj_berth");
  expect(app.shows("id:member:mac-mini/prj_berth >> text:Mac mini")).toBe(true);
  // ↓ moves from the first machine to the second; ↵ chooses it.
  await app.keyboard.press("down");
  await app.keyboard.press("enter");
  expect(app.shows("id:project-picker")).toBe(false);
  expect(app.shows("label:位置：berth，dev-vm")).toBe(true);
  // This demo fixture advertises the runtime for that project, with no per-machine model catalog.
  expect(app.shows("id:runtime-pill >> text:Codex 默认模型")).toBe(true);
  // ⌘1 picks the most recent project directly.
  await app.press("id:location-pill");
  await app.keyboard.press("mod+1");
  expect(app.shows("label:位置：pay-gateway，Mac mini")).toBe(true);
  // An offline machine's project: the task waits for it.
  await app.press("id:location-pill");
  await app.press("id:project:mbp/prj_platform-web");
  expect(app.shows("id:queued-note")).toBe(true);
  expect(text(app)).toContain("MacBook Pro 离线，任务会在它上线后发送");
  // ⌥⌘N: no project, shown as 临时目录 (§5.2.1).
  await app.press("id:location-pill");
  await app.keyboard.press("alt+mod+n");
  expect(app.shows("id:location-pill >> text:临时目录")).toBe(true);
});

test("adds a project by path on a machine", async () => {
  const app = await start();
  await app.press("id:location-pill");
  await app.press("id:add-project-open");
  await app.waitFor("id:add-project");
  await app.press("id:add-machine:dev-vm");
  await app.type("id:add-path", "src/x");
  await app.press("id:add-submit");
  await app.waitFor("id:add-error");
  expect(text(app)).toContain("路径要以 / 或 ~ 开头");
  await app.clear("id:add-path");
  await app.type("id:add-path", "/srv/agents/missing");
  await app.press("id:add-submit");
  await app.waitFor("text:这台机器上没有这个目录");
  await app.press("id:add-machine:mbp");
  await app.press("id:add-submit");
  await app.waitFor("text:机器离线，上线后再添加");
  await app.press("id:add-machine:dev-vm");
  await app.clear("id:add-path");
  await app.type("id:add-path", "/srv/agents/pay-ops");
  await app.keyboard.press("enter");
  await app.waitFor("id:project-picker", { state: "gone" });
  expect(app.shows("label:位置：pay-ops，dev-vm")).toBe(true);
  // It is in the list now, first (just used).
  await app.press("id:location-pill");
  expect(app.shows("id:project:dev-vm/prj_pay-ops >> text:pay-ops")).toBe(true);
  expect(app.shows("id:project:dev-vm/prj_pay-ops >> text:⌘1")).toBe(true);
  // Cancel leaves the form.
  await app.press("id:add-project-open");
  await app.press("id:add-cancel");
  expect(app.shows("id:add-project")).toBe(false);
});
