// The thread window's panels (Desktop-Panels, #342): the details card beside the thread, and the
// right panel that opens on its launcher. `nsh test Panels.test.tsx`.
import { expect, open, test } from "nsh/test";
import { launcherEntries, launcherForKey } from "./src/data/rightPanel";
import { SPLIT_LAYOUTS_KEY } from "./src/data/split";
import { FakeDataSource } from "./testing/fixtures/fake";
import { projectRelativePath } from "./src/editorTargets";
import { createStore } from "./src/store";

/** The details popover is closed by default (#603): `details` opens it with its toggle. */
const start = async (details = false) => {
  const app = await open("./DemoApp.tsx", { platform: "macos", width: 1440, height: 900, clock: {} });
  await app.waitFor("id:timeline");
  expect(app.shows("id:details-column")).toBe(false);
  if (details) {
    await app.press("id:toggle-details");
    await app.waitFor("id:details-machine");
  }
  return app;
};

test("the launcher lists board entries in order, only those that are real, with their keys", () => {
  expect(launcherEntries({}).length).toBe(0);
  const all = launcherEntries({ browser: true, terminal: true, files: true, diff: true, pr: true, linked: true, devices: true, chat: true });
  expect(all.map((entry) => `${entry.label} ${entry.key.toUpperCase()}`)).toEqual([
    "浏览器 B", "终端 T", "文件 F", "差异 D", "PR P", "已关联项 L", "设备 M", "侧聊 S",
  ]);
  const some = launcherEntries({ files: true, pr: true, terminal: false, chat: undefined });
  expect(some.map((entry) => entry.id)).toEqual(["files", "pr"]);
  expect(launcherForKey(some, "f")?.id).toBe("files");
  expect(launcherForKey(some, "P")?.id).toBe("pr");
  expect(launcherForKey(some, "t")).toBeUndefined();
  expect(launcherForKey(some, "ff")).toBeUndefined();
});

test("with no tab, the panel toggle opens the launcher; closing and reopening keeps working", async () => {
  const store = createStore(new FakeDataSource());
  await store.load();
  expect(store.split.layout().open).toBe(false);
  store.split.toggle();
  expect(store.split.layout().open).toBe(true);
  expect(store.split.launcher()).toBe(true);
  store.split.toggle();
  expect(store.split.layout().open).toBe(false);
  expect(store.split.launcher()).toBe(false);
});

test("an empty launcher explains the scratch directory without offering unavailable views", async () => {
  const app = await open("./testing/NewThreadScratchLoadedApp.tsx", { platform: "macos", width: 1440, height: 900, clock: {} });
  await app.waitFor("id:thread:thr_scratch");
  await app.press("id:thread:thr_scratch");
  await app.waitFor("id:workspace-chip >> text:临时目录");
  await app.press("id:toggle-split");
  await app.waitFor("id:launcher");
  for (const id of ["files", "terminal", "browser", "diff", "pr"]) expect(app.count(`id:launcher:${id}`)).toBe(0);
  expect(app.shows("id:launcher-empty >> text:此线程暂无可用面板")).toBe(true);
  expect(app.shows("id:launcher-empty >> text:/临时目录未关联项目/")).toBe(true);
  await app.keyboard.press("f");
  expect(app.shows("id:launcher-empty")).toBe(true);
  await app.press("id:launcher-empty-close");
  await app.waitFor("id:split-pane", { state: "gone" });
  expect(app.shows("id:workspace-chip >> text:临时目录")).toBe(true);
});

test("an empty launcher in cached project history does not claim a scratch directory", async () => {
  const app = await open("./testing/HonestEmptyApp.tsx", { platform: "macos", width: 1000, height: 820, clock: {} });
  await app.waitFor("id:toggle-split");
  await app.press("id:toggle-split");
  await app.waitFor("id:split-drawer >> id:launcher");
  expect(app.shows("id:launcher-empty >> text:此线程暂无可用面板")).toBe(true);
  expect(app.shows("id:launcher >> text:/临时目录/")).toBe(false);
  await app.press("id:launcher-empty-close");
  await app.waitFor("id:split-drawer", { state: "gone" });
});

test("the third toggle opens a launcher with real entries only, and a key opens the view", async () => {
  const app = await start();
  expect(app.shows("id:launcher")).toBe(false);
  await app.press("id:toggle-split");
  await app.waitFor("id:launcher");
  expect(app.shows("id:launcher-empty")).toBe(false);
  expect(app.shows("id:launcher >> text:打开面板")).toBe(true);
  expect(app.shows("id:launcher:files")).toBe(true);
  // The demo thread has a PR and a GitHub source, so 差异 (the PR panel's 代码 view) is listed beside PR. Views that have no
  // data yet are not listed, so no row is a dead button.
  expect(app.shows("id:launcher:diff")).toBe(true);
  expect(app.shows("id:launcher:pr")).toBe(true);
  for (const id of ["linked", "devices", "chat"]) expect(app.shows(`id:launcher:${id}`)).toBe(false);
  // The header is the board's: + beside the tabs, ⤢ and × at the right (a thread tab's ↗ is not on the launcher).
  expect(app.shows("id:split-pane >> id:split-add")).toBe(true);
  expect(app.shows("id:split-pane >> id:split-expand")).toBe(true);
  expect(app.shows("id:split-pane >> id:split-hide")).toBe(true);
  expect(app.shows("id:split-pane >> id:split-promote")).toBe(false);
  expect(app.shows("id:details-column")).toBe(false);
  await app.keyboard.press("f");
  await app.waitFor("id:files-panel");
  await app.press("id:toggle-split");
  expect(app.shows("id:launcher")).toBe(false);
});

test("⤢ fills the main area with the panel and brings the thread back; closing the panel ends it", async () => {
  const app = await start();
  await app.press("id:toggle-split");
  await app.waitFor("id:launcher");
  expect(app.shows("id:composer")).toBe(true);
  await app.press("id:split-expand");
  await app.waitFor("id:composer", { state: "gone" });
  expect(app.shows("id:launcher")).toBe(true);
  // The same control is the way back.
  await app.press("id:split-expand");
  await app.waitFor("id:composer");
  expect(app.shows("id:launcher")).toBe(true);
  await app.press("id:split-expand");
  await app.waitFor("id:composer", { state: "gone" });
  await app.press("id:split-hide");
  await app.waitFor("id:composer");
  expect(app.shows("id:split-pane")).toBe(false);
  // Reopened, the panel sits beside the thread again.
  await app.press("id:toggle-split");
  await app.waitFor("id:launcher");
  expect(app.shows("id:composer")).toBe(true);
});

test("expanding is session state of the owning thread: the store keeps it only while the panel is open", async () => {
  const store = createStore(new FakeDataSource());
  await store.load();
  await store.select("t-pay");
  // A closed panel cannot be expanded.
  store.split.toggleExpanded();
  expect(store.split.expanded()).toBe(false);
  store.split.toggle();
  store.split.toggleExpanded();
  expect(store.split.expanded()).toBe(true);
  // Another thread has its own panel, which is not expanded.
  await store.select("t-berth");
  expect(store.split.expanded()).toBe(false);
  await store.select("t-pay");
  expect(store.split.expanded()).toBe(true);
  store.split.toggle();
  expect(store.split.expanded()).toBe(false);
  store.split.toggle();
  expect(store.split.expanded()).toBe(false);
  // The last tab closing closes the panel, and with it the expansion.
  store.openFiles();
  store.split.toggleExpanded();
  expect(store.split.expanded()).toBe(true);
  store.closeFiles();
  expect(store.split.layout().open).toBe(false);
  expect(store.split.expanded()).toBe(false);
});

test("restoring the thread column only touches the thread that owns the expansion", async () => {
  const store = createStore(new FakeDataSource());
  await store.load();
  await store.select("t-pay");
  store.split.toggle();
  store.split.toggleExpanded();
  expect(store.split.expanded()).toBe(true);
  // ⌘F / ⌘J / the top-bar toggles in another thread leave t-pay's expansion alone.
  await store.select("t-berth");
  store.split.restoreMain();
  await store.select("t-pay");
  expect(store.split.expanded()).toBe(true);
  // In the owning thread the same call brings the column back.
  store.split.restoreMain();
  expect(store.split.expanded()).toBe(false);
  expect(store.split.layout().open).toBe(true);
});

test("while the panel fills the main area, ⌘↵ never sends the hidden thread's draft and the draft survives ⤢ and back", async () => {
  const app = await start();
  const draft = "不要发送这条草稿";
  await app.type("id:composer", draft);
  await app.press("id:toggle-split");
  await app.waitFor("id:launcher");
  await app.press("id:split-expand");
  await app.waitFor("id:composer", { state: "gone" });
  await app.keyboard.press("mod+enter");
  await app.keyboard.press("mod+shift+enter");
  await app.press("id:split-expand");
  await app.waitFor("id:composer");
  // Nothing was sent: the draft is still in the box, and it is not in the timeline.
  expect(app.value("id:composer")).toBe(draft);
  expect(app.shows(`id:timeline >> text:${draft}`)).toBe(false);
  // Beside the thread again, ⌘↵ is the composer's.
  await app.keyboard.press("mod+enter");
  await app.waitUntil(() => app.value("id:composer") === "");
});

test("⌘F, ⌘J and the top bar's toggles bring the thread column back before they act", async () => {
  const app = await start();
  const expand = async () => {
    if (!app.shows("id:split-pane")) await app.press("id:toggle-split");
    await app.waitFor("id:launcher");
    if (app.shows("id:composer")) await app.press("id:split-expand");
    await app.waitFor("id:composer", { state: "gone" });
  };
  await expand();
  await app.keyboard.press("mod+f");
  await app.waitFor("id:composer");
  await app.waitFor("id:thread-find");
  expect(app.shows("id:launcher")).toBe(true);
  await app.keyboard.press("mod+f");
  await expand();
  await app.keyboard.press("mod+j");
  await app.waitFor("id:composer");
  await app.waitFor("id:terminal-dock");
  await app.keyboard.press("mod+j");
  await expand();
  await app.press("id:toggle-details");
  await app.waitFor("id:composer");
  await app.waitFor("id:details-column");
  await expand();
  await app.press("id:toggle-terminal");
  await app.waitFor("id:composer");
  await app.waitFor("id:terminal-dock");
});

test("expanding and coming back never saves the full width as the dock's width", async () => {
  const app = await start();
  await app.press("id:toggle-split");
  await app.waitFor("id:launcher");
  await app.drag("label:调整右栏宽度", { x: -65, y: 0 });
  const saved = () => JSON.parse(app.storage()[SPLIT_LAYOUTS_KEY] ?? "{}")["t-pay"]?.width;
  await app.waitUntil(() => saved() > 440);
  const width = saved();
  await app.press("id:split-expand");
  await app.waitFor("id:composer", { state: "gone" });
  await app.press("id:split-expand");
  await app.waitFor("id:composer");
  await app.wait(300);
  expect(saved()).toBe(width);
  // A drag after coming back still resizes.
  await app.drag("label:调整右栏宽度", { x: 30, y: 0 });
  await app.waitUntil(() => saved() < width);
});

test("a requested PR view applies once: not again when the tab is focused or the panel shows again", async () => {
  const store = createStore(new FakeDataSource());
  await store.load();
  await store.select("t-pay");
  const ref = store.details()!.pullRequests[0]!;
  const key = `pr:${ref.repo}#${ref.number}`;
  store.openPr(ref, "code");
  expect(store.split.prViewFor(key)).toBe("code");
  store.split.takePrView(key);
  expect(store.split.prViewFor(key)).toBeUndefined();
  // Focusing the tab (what clicking it after + does) asks for nothing.
  store.split.showLauncher();
  store.split.focus(key);
  expect(store.split.prViewFor(key)).toBeUndefined();
  // Opened again without a view, an untaken request is dropped; with one, it is asked again.
  store.openPr(ref, "code");
  store.openPr(ref);
  expect(store.split.prViewFor(key)).toBeUndefined();
  store.openPr(ref, "summary");
  expect(store.split.prViewFor(key)).toBe("summary");
  // Closing the tab drops what it never took.
  store.split.close(key);
  expect(store.split.prViewFor(key)).toBeUndefined();
});

const pr = async (scene = "demo") => {
  const app = await open("./testing/PrPanelApp.tsx", {
    platform: "macos", width: 1440, height: 900, clock: {}, storage: { scene },
  });
  await app.waitFor("id:timeline");
  await app.waitFor("text:端到端加密");
  await app.press("id:toggle-split");
  await app.waitFor("id:launcher");
  return app;
};

test("差异 D opens the PR's 代码 view and PR P its 摘要, in the one tab of that PR", async () => {
  const app = await pr();
  expect(app.shows("id:launcher:diff")).toBe(true);
  expect(app.shows("id:launcher:pr")).toBe(true);
  // Keys of the entries that exist, as the board draws them; 已关联项, 设备 and 侧聊 have no data, so no key.
  expect(app.shows("label:差异 D")).toBe(true);
  expect(app.shows("label:PR P")).toBe(true);
  await app.keyboard.press("d");
  await app.waitFor("id:split-pane >> id:pr-code");
  expect(app.shows("id:split-pane >> id:pr-summary")).toBe(false);
  expect(app.count("id:split-tab:pr:example/pay-gateway#88")).toBe(1);
  // + shows the launcher again; PR P returns the same tab to its 摘要 instead of adding a second tab.
  await app.press("id:split-add");
  await app.waitFor("id:launcher");
  await app.keyboard.press("p");
  await app.waitFor("id:split-pane >> id:pr-summary");
  expect(app.shows("id:split-pane >> id:pr-code")).toBe(false);
  expect(app.count("id:split-tab:pr:example/pay-gateway#88")).toBe(1);
  // 差异 again, then the person's own choice of 摘要 stands until the tab is asked for 差异 again.
  await app.press("id:split-add");
  await app.waitFor("id:launcher");
  await app.press("id:launcher:diff");
  await app.waitFor("id:split-pane >> id:pr-code");
  await app.press("id:pr-tab:summary");
  await app.waitFor("id:split-pane >> id:pr-summary");
  await app.press("id:split-tab:pr:example/pay-gateway#88");
  expect(app.shows("id:split-pane >> id:pr-summary")).toBe(true);
  // The request was taken once: + and a click on the PR tab bring the panel back on the view the person chose, not on 代码.
  await app.press("id:split-add");
  await app.waitFor("id:launcher");
  await app.press("id:split-tab:pr:example/pay-gateway#88");
  await app.waitFor("id:split-pane >> id:pr-summary");
  expect(app.shows("id:split-pane >> id:pr-code")).toBe(false);
});

test("a window without a GitHub source lists PR but not 差异", async () => {
  const app = await pr("no_source");
  expect(app.shows("id:launcher:pr")).toBe(true);
  expect(app.shows("id:launcher:diff")).toBe(false);
  expect(app.shows("label:差异 D")).toBe(false);
  await app.keyboard.press("d");
  expect(app.shows("id:split-tab:pr:example/pay-gateway#88")).toBe(false);
});

test("the details card is a floating popover, closed by default; its toggle shows and hides it", async () => {
  const app = await start();
  expect(app.shows("id:details-machine")).toBe(false);
  await app.press("id:toggle-details");
  await app.waitFor("id:details-column");
  expect(app.shows("id:details-column >> id:details-machine")).toBe(true);
  // The board's rows: machine, linked PRs with 合并, servers (dead add-script placeholder removed).
  expect(app.shows("id:details-column >> id:add-script")).toBe(false);
  expect(app.shows("id:details-column >> text:添加项目脚本")).toBe(false);
  expect(app.shows("id:details-column >> id:pr-merge:details:88")).toBe(true);
  expect(app.shows("id:details-column >> id:details-servers")).toBe(true);
  expect(app.shows("id:details-column >> id:thread-relationships")).toBe(true);
  // The server row reads on one line beside its single 打开; the earlier agents are one row with their count.
  expect(app.shows("id:details-column >> id:server:localhost:5173 >> text:bun run dev · 经加密隧道")).toBe(true);
  expect(app.shows("id:details-column >> id:open-server:localhost:5173")).toBe(true);
  expect(app.shows("id:details-column >> id:previous-agents")).toBe(true);
  // No files or find buttons on the card: files live in the right panel, find on ⌘F.
  expect(app.shows("id:toggle-files")).toBe(false);
  expect(app.shows("id:toggle-thread-find")).toBe(false);
  await app.press("id:toggle-details");
  expect(app.shows("id:details-column")).toBe(false);
  await app.press("id:toggle-details");
  await app.waitFor("id:details-column");
});

test("⌘F opens the in-thread find", async () => {
  const app = await start();
  await app.keyboard.press("mod+f");
  await app.waitFor("id:thread-find");
});

test("the terminal toggle needs a machine that advertises terminal access", async () => {
  const app = await start();
  expect(app.shows("id:topbar >> id:toggle-terminal")).toBe(true);
  const store = createStore(new FakeDataSource());
  await store.load();
  await store.select("t-web");
  // t-web runs on a machine without the capability in the demo data.
  expect(store.terminalAvailable()).toBe(false);
});

test("a message path becomes a project-relative path for the files tab", () => {
  expect(projectRelativePath("./src/callback.ts", "~/work/pay-gateway")).toBe("src/callback.ts");
  expect(projectRelativePath("/Users/demo/work/pay-gateway/src/callback.ts", "/Users/demo/work/pay-gateway/")).toBe("src/callback.ts");
  expect(projectRelativePath("src/a.ts", "/x")).toBe("src/a.ts");
  expect(projectRelativePath("/etc/hosts", "/x")).toBe("/etc/hosts");
});

test("files and PRs are tabs of the right panel; opening one again focuses it", async () => {
  const store = createStore(new FakeDataSource());
  await store.load();
  await store.select("t-pay");
  expect(store.filesOpen()).toBe(false);
  store.openFiles("src/pay_core/sign.py", 93);
  expect(store.filesOpen()).toBe(true);
  expect(store.split.layout().tabs.map((tab) => tab.kind)).toEqual(["files"]);
  expect(store.split.active()).toEqual({ kind: "files", path: "src/pay_core/sign.py", line: 93 });
  // Another path replaces the tab's file; it does not add a second files tab.
  store.openFiles("README.md");
  expect(store.split.layout().tabs.length).toBe(1);
  expect(store.split.active()).toEqual({ kind: "files", path: "README.md" });
  const pr = store.details()?.pullRequests[0];
  expect(pr).toBeDefined();
  store.openPr(pr!);
  expect(store.split.layout().tabs.map((tab) => tab.kind)).toEqual(["files", "pr"]);
  expect(store.activePr()?.number).toBe(pr!.number);
  expect(store.filesOpen()).toBe(false);
  store.closePr();
  expect(store.split.layout().tabs.map((tab) => tab.kind)).toEqual(["files"]);
  store.closeFiles();
  expect(store.split.layout().open).toBe(false);
});

test("a PR row in the details card opens the PR as a right-panel tab, and a message path opens the files tab", async () => {
  const app = await start(true);
  await app.press("id:pr-open:details:88");
  await app.waitFor("id:split-pane >> id:pr-tab");
  expect(app.shows("id:split-pane >> text:PR #88")).toBe(true);
  await app.press("id:split-hide");
  await app.waitFor("id:details-column");
  await app.press("text:POST /v2/callback");
  await app.waitFor("id:split-pane >> id:files-panel");
  expect(app.shows("id:split-pane >> text:文件")).toBe(true);
});

test("Esc closes the details popover; beside the column it has no scrim (the column is clear of it)", async () => {
  const app = await start(true);
  expect(app.shows("id:details-scrim")).toBe(false);
  await app.keyboard.press("escape");
  await app.waitFor("id:details-column", { state: "gone" });
  await app.press("id:toggle-details");
  await app.waitFor("id:details-column");
  expect(app.shows("id:details-scrim")).toBe(false);
});
