// First run (#297, #302): runtimes in the composer before any project, discovered projects added
// from the palette without a terminal, and the first send opening the thread page.
import { expect, open, test } from "nsh/test";
import type { App } from "nsh/test";
import { fixtureProjectRoute } from "./testing/project-route";

const start = async (): Promise<App> => {
  const app = await open("./testing/NewThreadFirstRunApp.tsx", { platform: "macos", width: 1440, height: 900, clock: {} });
  await app.waitFor("id:new-thread-view");
  return app;
};
const text = (app: App) => app.texts().join("\n");

test("the machine's runtimes are in the composer before a project is chosen", async () => {
  const app = await start();
  expect(app.shows("id:runtime-pill >> text:Opus 5.5 中")).toBe(true);
  expect(text(app)).toContain("Mac mini\n/\n选择项目");
  await app.press("id:runtime-pill");
  await app.waitFor("id:model-picker");
  expect(app.shows("id:model-runtime:Claude Code")).toBe(true);
  expect(app.shows("id:model-runtime:Codex")).toBe(true);
  await app.press("id:model-runtime:Codex");
  expect(app.shows("id:model-option:gpt-6.2-sol")).toBe(true);
  await app.keyboard.press("escape");
  // Nothing to run in yet: the send button stays off even with text.
  await app.type("id:new-thread-input", "first task");
  await expect(app.press("id:start-project-thread")).rejects.toThrow("disabled");
  expect(app.shows("id:project:none")).toBe(false);
});

test("a discovered project is added from the palette and the first send opens its thread page", async () => {
  const app = await start();
  await app.press("id:location-pill");
  await app.waitFor("id:project-picker");
  const t = text(app);
  for (const s of ["发现的项目", "fish", "honk", "添加"]) expect(t).toContain(s);
  expect(t).not.toContain("bosun project add");
  expect(t).not.toContain("终端");
  expect(app.shows("id:add-project-open")).toBe(false);
  // One machine has nothing to filter by.
  expect(app.shows("id:machine-filter:all")).toBe(false);
  expect(t).not.toContain("切换机器");
  expect(app.shows("id:project-none-yet")).toBe(false);
  await app.press("id:add-found:found:mini:~/Desktop/project/fish");
  await app.waitFor("text:要在 fish 里做什么？");
  expect(app.shows("id:project-picker")).toBe(false);
  await app.type("id:new-thread-input", "first task");
  await app.press("id:start-project-thread");
  await app.waitFor("id:new-thread-view", { state: "gone" });
  await app.waitFor("text:first task");
  expect(app.shows("id:queued-note")).toBe(false);
  expect(await fixtureProjectRoute(app)).toEqual({ machineId: "mini", projectId: "prj_fish", runtime: "claude", model: "claude-opus-5-5", effort: "medium", text: "first task" });
});

test("the empty palette says nothing until the inventory is read, and a failed read is not 'no projects'", async () => {
  const app = await start();
  // Inventory has not arrived: neutral.
  await app.keyboard.press("alt+i");
  await app.press("id:location-pill");
  await app.waitFor("id:project-picker");
  expect(app.shows("id:project-none-yet")).toBe(false);
  expect(app.shows("id:project-load-failed")).toBe(false);
  // Read, and truly empty.
  await app.keyboard.press("alt+r");
  await app.keyboard.press("alt+e");
  await app.waitFor("id:project-none-yet");
  expect(app.shows("text:还没有项目")).toBe(true);
  // The read fails: it says so, not that there are no projects.
  await app.keyboard.press("alt+f");
  await app.waitFor("id:project-load-failed");
  expect(app.shows("id:project-none-yet")).toBe(false);
  await app.keyboard.press("alt+r");
  await app.waitFor("id:project-load-failed", { state: "gone" });
  expect(app.shows("text:发现的项目")).toBe(true);
});

/** Nothing here can start a thread: the pill links to settings and sending stays off. */
const expectNoRuntime = async (app: App) => {
  expect(app.shows("id:runtime-pill >> text:启用或登录运行时 →")).toBe(true);
  expect(text(app)).not.toContain("默认模型");
  expect(app.enabled("id:runtime-pill")).toBe(true);
  await expect(app.press("id:start-project-thread")).rejects.toThrow("disabled");
};

const expectOfflineCatalog = async (app: App) => {
  expect(app.enabled("id:start-project-thread")).toBe(false);
  await app.press("id:runtime-pill");
  await app.waitFor("id:model-recheck-codex");
  expect(app.shows("id:model-use-default")).toBe(false);
  expect(app.shows("id:model-option:gpt-6.2-sol")).toBe(false);
  await app.keyboard.press("escape");
  await app.waitFor("id:model-picker", { state: "gone" });
};

test("no runtime opens settings, a failed probe offers retry without permission to start a thread", async () => {
  const app = await open("./testing/NewThreadNoRuntimeApp.tsx", { platform: "macos", width: 1440, height: 900, clock: {} });
  await app.waitFor("id:new-thread-view");
  await app.type("id:new-thread-input", "first task");
  // Neither machine can start anything, so none is previewed.
  await expectNoRuntime(app);
  // The palette's machine filter picks the machine: one with no runtime, then one failing its probe.
  for (const [machine, name] of [["out", "Bare"], ["bad", "Failing"]] as const) {
    await app.press("id:location-pill");
    await app.waitFor("id:project-picker");
    await app.press(`id:machine-filter:${machine}`);
    await app.keyboard.press("escape");
    expect(text(app)).toContain(`${name}\n/\n选择项目`);
    if (machine === "bad") await expectOfflineCatalog(app);
    else await expectNoRuntime(app);
  }
  // A project there is chosen: the one with no runtime listed, and the one listing only a failing Codex.
  for (const project of ["out/prj_quiet", "bad/prj_broken"]) {
    await app.press("id:location-pill");
    await app.waitFor("id:project-picker");
    await app.press("id:machine-filter:all");
    await app.press(`id:project:${project}`);
    if (project === "bad/prj_broken") await expectOfflineCatalog(app);
    else await expectNoRuntime(app);
  }
});

test("a signed-out runtime stays hidden and the empty pill opens runtime settings", async () => {
  const app = await open("./testing/NewThreadSignedOutApp.tsx", { platform: "macos", width: 1440, height: 900, clock: {} });
  await app.waitFor("id:new-thread-view");
  await expectNoRuntime(app);
  expect(text(app)).not.toContain("Claude");
  await app.press("id:runtime-pill");
  await app.waitFor("id:settings-runtimes-page");
  expect(app.shows("id:model-picker")).toBe(false);
});

test("the model metadata links directly to runtime settings", async () => {
  const app = await start();
  await app.press("id:runtime-pill");
  await app.press("id:model-manage");
  await app.waitFor("id:settings-runtimes-page");
  expect(app.shows("id:model-picker")).toBe(false);
});

test("an empty machine filter says so, and a machine whose inventory has not arrived says nothing", async () => {
  const app = await open("./testing/NewThreadPartialApp.tsx", { platform: "macos", width: 1440, height: 900, clock: {} });
  await app.waitFor("id:new-thread-view");
  await app.keyboard.press("alt+e");
  await app.press("id:location-pill");
  await app.waitFor("id:project-none-yet");
  await app.press("id:machine-filter:dock");
  await app.waitFor("id:project-none-here");
  await app.keyboard.press("escape");
  await app.waitFor("id:runtime-pill >> text:正在检测运行时…");
  await app.press("id:location-pill");
  expect(app.shows("text:这台机器上没有项目")).toBe(true);
  expect(app.shows("id:project-none-yet")).toBe(false);
  // Only the first machine's inventory has arrived.
  await app.keyboard.press("alt+p");
  await app.press("id:machine-filter:all");
  expect(app.shows("id:project-none-yet")).toBe(false);
  await app.press("id:machine-filter:dock");
  expect(app.shows("id:project-none-here")).toBe(false);
  await app.press("id:machine-filter:mini");
  await app.waitFor("id:project-none-here");
  // Everything arrived, with candidates.
  await app.keyboard.press("alt+r");
  await app.waitFor("text:发现的项目");
});

test("a project registered from the palette stays chosen and shows that its machine has not listed it yet", async () => {
  const app = await start();
  await app.keyboard.press("alt+h");
  await app.press("id:location-pill");
  await app.waitFor("id:project-picker");
  await app.press("id:add-found:found:mini:~/Desktop/project/fish");
  await app.waitFor("text:要在 fish 里做什么？");
  await app.waitFor("id:project-pending");
  expect(app.shows("text:等待 Mac mini 确认登记")).toBe(true);
  // The inventory lists it: the note goes and the choice stays.
  await app.keyboard.press("alt+r");
  await app.waitFor("id:project-pending", { state: "gone" });
  expect(app.shows("text:要在 fish 里做什么？")).toBe(true);
});

test("local presence selects this Mac before inventory and respects an explicit machine filter", async () => {
  const app = await open("./testing/NewThreadFirstRunApp.tsx", {
    platform: "macos", width: 1440, height: 900, clock: {}, host: { params: { local: "remote-first" } },
  });
  await app.waitFor("id:location-pill >> text:Mac mini");
  await app.keyboard.press("alt+l");
  await app.waitFor("id:location-pill >> text:这台 Mac");
  expect(app.shows("id:runtime-pill >> text:正在检测运行时…")).toBe(true);
  await app.keyboard.press("alt+y");
  await app.waitFor("id:runtime-pill >> text:Opus 5.5 中");
  await app.wait(20_100);
  expect(app.shows("id:local-startup-retry")).toBe(false);
  await app.keyboard.press("alt+z");
  await app.waitFor("id:runtime-pill >> text:启用或登录运行时 →");
  expect(app.shows("id:location-pill >> text:这台 Mac")).toBe(true);
  await app.press("id:location-pill");
  await app.press("id:machine-filter:mini");
  await app.keyboard.press("escape");
  await app.keyboard.press("alt+y");
  expect(app.shows("id:location-pill >> text:Mac mini")).toBe(true);
});

test("a ready helper whose device never appears times out and retry recovers the composer", async () => {
  const app = await open("./testing/NewThreadFirstRunApp.tsx", {
    platform: "macos", width: 1440, height: 900, clock: {}, host: { params: { local: "missing" } },
  });
  await app.waitFor("id:runtime-pill >> text:正在检测运行时…");
  await app.type("id:new-thread-input", "keep my draft");
  await app.wait(19_000);
  expect(app.shows("id:local-startup-retry")).toBe(false);
  await app.wait(1_100);
  await app.waitFor("id:local-startup-status >> text:未收到本机运行时信息");
  expect(app.shows("text:正在检测运行时…")).toBe(false);
  await app.press("id:local-startup-retry");
  await app.waitFor("id:location-pill >> text:这台 Mac");
  await app.waitFor("id:runtime-pill >> text:Opus 5.5 中");
  expect(app.shows("id:local-startup-retry")).toBe(false);
});
