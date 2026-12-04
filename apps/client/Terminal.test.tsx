// The thread's terminals (Desktop-Panels figures 2 and 4, #342) on the scripted demo shell:
//   nsh test Terminal.test.tsx
import { expect, open, test } from "nsh/test";
import { SPLIT_LAYOUTS_KEY } from "./src/data/split";
import { createStore } from "./src/store";
import { terminalFailure } from "./src/ui/TerminalPanel";
import { FakeDataSource } from "./testing/fixtures/fake";

const start = async () => {
  const app = await open("./DemoApp.tsx", { platform: "macos", width: 1440, height: 900, clock: {} });
  await app.waitFor("id:timeline");
  await app.wait(500); // Let the scripted connection finish before opening a PTY.
  return app;
};

test("the bottom panel opens a terminal; + adds a tab and closing the last tab ends the panel", async () => {
  const app = await start();
  expect(app.shows("id:terminal-dock")).toBe(false);
  await app.press("id:toggle-terminal");
  await app.waitFor("id:terminal-dock >> id:terminal-view");
  await app.waitFor("id:terminal-tab:tab_1");
  await app.press("id:terminal-add");
  await app.waitFor("id:terminal-tab:tab_2");
  await app.press("id:terminal-close:tab_2");
  await app.waitFor("id:terminal-tab:tab_2", { state: "gone" });
  expect(app.shows("id:terminal-tab:tab_1")).toBe(true);
  await app.press("id:terminal-close:tab_1");
  await app.waitFor("id:terminal-dock", { state: "gone" });
});

test("a tab survives closing and reopening the panel", async () => {
  const app = await start();
  await app.press("id:toggle-terminal");
  await app.waitFor("id:terminal-tab:tab_1");
  await app.press("id:terminal-hide");
  await app.waitFor("id:terminal-dock", { state: "gone" });
  await app.press("id:toggle-terminal");
  await app.waitFor("id:terminal-tab:tab_1");
  expect(app.count("id:terminal-tab:tab_2")).toBe(0);
});

test("the launcher's 终端 opens the terminal in the right panel and moves it out of the bottom panel", async () => {
  const app = await start();
  await app.press("id:toggle-terminal");
  await app.waitFor("id:terminal-dock");
  await app.press("id:toggle-split");
  await app.waitFor("id:launcher:terminal");
  await app.press("id:launcher:terminal");
  await app.waitFor("id:split-pane >> id:terminal-view");
  expect(app.shows("id:terminal-dock")).toBe(false);
  // The bottom toggle moves it back.
  await app.press("id:toggle-terminal");
  await app.waitFor("id:terminal-dock >> id:terminal-view");
  expect(app.shows("id:split-pane >> id:terminal-view")).toBe(false);
});

test("a machine that does not advertise terminal support has no terminal entry", async () => {
  const app = await start();
  await app.press("id:thread:t-web");
  await app.press("id:toggle-details");
  await app.waitFor("id:details-machine >> text:离线 · 最后在线 2 小时前");
  expect(app.shows("id:toggle-terminal")).toBe(false);
  await app.press("id:toggle-split");
  await app.waitFor("id:launcher");
  expect(app.shows("id:launcher:terminal")).toBe(false);
});

test("the terminal entry opens a waiting tab while a known writer republishes its inventory", async () => {
  class PendingInventorySource extends FakeDataSource {
    override async machines() {
      return (await super.machines()).map(machine => machine.id === "mac-mini"
        ? { ...machine, terminalInstance: undefined, terminalInventoryPending: true as const } : machine);
    }
  }
  const store = createStore(new PendingInventorySource({ connectDelayMs: 0 }));
  try {
    await store.load();
    await store.select("t-pay");
    expect(store.terminalEntry()).toBe(true);
    const terminal = store.terminal();
    expect(terminal?.add().ok).toBe(true);
    expect(terminal?.getSnapshot().tabs[0]?.state).toBe("reconnecting");
  } finally { store.dispose(); }
});

test("registered projects show setup, and local permission opens the terminal", async () => {
  const app = await open("./testing/TerminalAccessApp.tsx", { platform: "macos", width: 1440, height: 900, clock: {} });
  await app.waitFor("id:timeline");
  await app.wait(500);
  await app.press("id:toggle-terminal");
  await app.waitFor("id:terminal-dock >> id:terminal-access-allow");
  expect(app.shows("id:terminal-surface:tab_1")).toBe(false);
  await app.press("id:terminal-access-allow");
  await app.waitFor("id:terminal-dock >> id:terminal-view");
  await app.waitFor("id:terminal-surface:tab_1");
  await app.press("id:terminal-hide");
  await app.waitFor("id:terminal-dock", { state: "gone" });
  await app.press("id:thread:t-web");
  await app.waitFor("text:升级了 14 个依赖，构建通过。vite 的大版本升级留给你决定。");
  await app.waitFor("id:toggle-terminal");
  await app.press("id:toggle-terminal");
  await app.waitFor("id:terminal-access-instruction");
  expect(app.shows("text:在工作机器上运行 bosun terminal allow prj_platform-web --device dev_aaaaaaaaaaaaaaaaaaaaaaaaaa")).toBe(true);
  expect(app.shows("id:terminal-access-allow")).toBe(false);
});

test("launching the app leaves the terminal closed, whatever was saved", async () => {
  const app = await start();
  expect(app.shows("id:terminal-dock")).toBe(false);
  expect(app.shows("id:split-pane")).toBe(false);
  expect(app.viewStyle("id:toggle-terminal")?.backgroundColor).toBeUndefined();
  // An older build could save the right panel as open; the terminal is never part of what is restored.
  const saved = { "t-pay": { tabs: [{ kind: "terminal" }], active: "terminal", open: true, width: 440, detailsOpen: false, splitDetailsOpen: false } };
  const reopened = await open("./DemoApp.tsx", {
    platform: "macos", width: 1440, height: 900, clock: {}, storage: { [SPLIT_LAYOUTS_KEY]: JSON.stringify(saved) },
  });
  await reopened.waitFor("id:timeline");
  await reopened.wait(500);
  expect(reopened.shows("id:terminal-dock")).toBe(false);
  expect(reopened.shows("id:terminal-view")).toBe(false);
  expect(reopened.shows("id:terminal-tab:tab_1")).toBe(false);
});

test("selecting a thread leaves the terminal closed, and leaving a thread closes it for good", async () => {
  const app = await start();
  await app.press("id:toggle-terminal");
  await app.waitFor("id:terminal-dock >> id:terminal-tab:tab_1");
  // Another thread on the same machine, whose terminal is available too, starts closed and starts no terminal.
  await app.press("id:thread:t-berth");
  await app.waitFor("id:thread-title");
  await app.wait(300);
  expect(app.shows("id:terminal-dock")).toBe(false);
  expect(app.shows("id:terminal-tab:tab_1")).toBe(false);
  expect(app.viewStyle("id:toggle-terminal")?.backgroundColor).toBeUndefined();
  // Coming back to the first thread does not reopen it: only the person opens it.
  await app.press("id:thread:t-pay");
  await app.wait(300);
  expect(app.shows("id:terminal-dock")).toBe(false);
  expect(app.shows("id:terminal-tab:tab_1")).toBe(false);
  expect(app.viewStyle("id:toggle-terminal")?.backgroundColor).toBeUndefined();
  // The toggle still opens it, and closing it stays closed.
  await app.press("id:toggle-terminal");
  await app.waitFor("id:terminal-dock >> id:terminal-tab:tab_1");
  await app.press("id:terminal-hide");
  await app.waitFor("id:terminal-dock", { state: "gone" });
  await app.press("id:thread:t-berth");
  await app.press("id:thread:t-pay");
  await app.wait(300);
  expect(app.shows("id:terminal-dock")).toBe(false);
});

test("the new-thread page and back leaves the terminal closed and starts no terminal", async () => {
  const app = await start();
  await app.press("id:toggle-terminal");
  await app.waitFor("id:terminal-dock >> id:terminal-tab:tab_1");
  await app.keyboard.press("mod+n");
  await app.waitFor("id:new-thread-view");
  expect(app.shows("id:terminal-dock")).toBe(false);
  await app.press("id:thread:t-pay");
  await app.waitFor("id:thread-title");
  await app.wait(300);
  expect(app.shows("id:terminal-dock")).toBe(false);
  expect(app.shows("id:terminal-view")).toBe(false);
  expect(app.shows("id:terminal-tab:tab_1")).toBe(false);
  expect(app.viewStyle("id:toggle-terminal")?.backgroundColor).toBeUndefined();
  await app.keyboard.press("mod+j");
  await app.waitFor("id:terminal-dock >> id:terminal-tab:tab_1");
});

test("starting a run leaves the terminal closed", async () => {
  const app = await start();
  await app.type("id:composer", "跑一下回调测试");
  await app.submit("id:composer");
  await app.waitFor("id:streaming");
  await app.wait(300);
  expect(app.shows("id:terminal-dock")).toBe(false);
  expect(app.shows("id:terminal-view")).toBe(false);
});

test("the toggle and ⌘J open and close the bottom terminal", async () => {
  const app = await start();
  await app.keyboard.press("mod+j");
  await app.waitFor("id:terminal-dock >> id:terminal-tab:tab_1");
  expect(app.viewStyle("id:toggle-terminal")?.backgroundColor).toBe("#60200010");
  await app.keyboard.press("mod+j");
  await app.waitFor("id:terminal-dock", { state: "gone" });
  await app.press("id:toggle-terminal");
  await app.waitFor("id:terminal-dock");
  await app.keyboard.press("mod+j");
  await app.waitFor("id:terminal-dock", { state: "gone" });
  // On a thread whose machine has no terminal, ⌘J does nothing.
  await app.press("id:thread:t-web");
  await app.waitFor("id:thread-title");
  await app.keyboard.press("mod+j");
  await app.wait(300);
  expect(app.shows("id:terminal-dock")).toBe(false);
});

test("Command-J directs keyboard input to the terminal without a grid click", async () => {
  const app = await start();
  await app.keyboard.press("mod+j");
  await app.waitFor("id:terminal-surface:tab_1");
  // Wait for the native grid to get its first measured size.
  await app.wait(120);
  for (const key of ["p", "w", "d", "enter"]) await app.keyboard.press(key);
  await app.waitUntil(() => app.texts().includes("/Users/demo/work/pay-gateway"));
});

test("a thread with terminal access stays closed until its toggle is pressed", async () => {
  const app = await open("./testing/TerminalAccessApp.tsx", { platform: "macos", width: 1440, height: 900, clock: {} });
  await app.waitFor("id:timeline");
  await app.wait(500);
  expect(app.shows("id:terminal-dock")).toBe(false);
  await app.press("id:toggle-terminal");
  await app.waitFor("id:terminal-dock >> id:terminal-access-allow");
  await app.press("id:thread:t-web");
  await app.waitFor("id:thread-title");
  await app.wait(300);
  expect(app.shows("id:terminal-dock")).toBe(false);
  expect(app.shows("id:terminal-access-allow")).toBe(false);
});

test("every terminal error code has a neutral message of its own", () => {
  expect(Object.keys(terminalFailure).sort()).toEqual(
    ["busy", "denied", "invalid_cursor", "project_removed", "relay_origin_mismatch", "relay_upgrade_required", "stale", "terminal_denied",
      "terminal_disabled", "terminal_unpinned", "unavailable", "unknown_project"]);
  // Scratch and registered projects both end here: the words must not assume either.
  expect(terminalFailure.unknown_project).toBe("找不到这个项目，无法在此打开终端");
});
