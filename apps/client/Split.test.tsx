import { expect, open, test } from "nsh/test";
import { SPLIT_LAYOUTS_KEY } from "./src/data/split";
import { FakeDataSource } from "./testing/fixtures/fake";
import { createStore } from "./src/store";

const start = (width = 1440, storage?: Record<string, string>) =>
  open("./DemoApp.tsx", { platform: "macos", width, height: 900, clock: {}, storage });

test("card, sidebar and details links focus a single tab without changing the main thread", async () => {
  const app = await start();
  await app.waitFor("id:open:pay-st1");
  await app.press("id:open:pay-st1");
  await app.waitFor("id:split-pane >> id:task-brief");
  expect(app.shows("id:topbar >> text:支付回调偶发 500")).toBe(true);
  expect(app.shows("id:linked:subtask-row:pay-st1")).toBe(true);
  expect(app.shows("id:split-breadcrumb >> text:支付回调偶发 500")).toBe(true);
  expect(app.shows("id:split-breadcrumb >> text:dev-vm · ~/src/pay-core · GPT-5")).toBe(true);
  // The board's breadcrumb reads 来自 <parent> › machine · path · model, the brief 任务说明 · … 派发 · time.
  expect(app.shows("id:split-breadcrumb >> text:来自")).toBe(true);
  expect(app.shows("id:task-brief >> text:/^任务说明 · 主线程的 Claude 派发 · [0-9:]+$/")).toBe(true);
  expect(app.shows("label:子任务：等你批准，右栏当前会话")).toBe(true);
  // The card whose child is open on the right says so in its footer instead of 打开子会话.
  expect(app.shows("id:open:pay-st1 >> text:正在右侧显示")).toBe(true);
  expect(app.shows("id:open:pay-st1 >> text:打开子会话")).toBe(false);
  await app.press("id:subtask-row:berth-st1");
  await app.waitFor("id:split-breadcrumb >> text:重构 berth worker 运行时");
  expect(app.shows("label:子任务：等你批准，右栏当前会话")).toBe(false);
  expect(app.shows("id:open:pay-st1 >> text:打开子会话")).toBe(true);
  expect(app.shows("id:open:pay-st1 >> text:正在右侧显示")).toBe(false);
  expect(app.shows("id:topbar >> text:支付回调偶发 500")).toBe(true);
  expect(app.shows("id:details-column")).toBe(false);
  await app.press("id:toggle-details");
  await app.waitFor("id:details-column");
  await app.press("id:open-child:pay-st1");
  await app.waitFor("id:split-breadcrumb >> text:支付回调偶发 500");
  expect(app.count("id:split-tab:pay-st1")).toBe(1);
  expect(app.shows("id:timeline >> id:task-brief")).toBe(false);
});

test("the details panel is closed by default, collapses for split and remembers each thread’s choices", async () => {
  const app = await start();
  await app.waitFor("id:timeline");
  expect(app.shows("id:details-column")).toBe(false);
  await app.press("id:toggle-details");
  await app.waitFor("id:details-column");
  await app.press("id:subtask-row:pay-st1");
  await app.waitFor("id:split-composer");
  expect(app.shows("id:details-column")).toBe(false);
  await app.press("id:split-hide");
  await app.waitFor("id:details-column");
  await app.press("id:toggle-split");
  await app.waitFor("id:split-composer");
  expect(app.shows("id:details-column")).toBe(false);
  await app.press("id:toggle-details");
  await app.waitFor("id:details-column");

  await app.press("id:thread:t-berth");
  await app.waitFor("id:thread-title");
  expect(app.shows("id:details-column")).toBe(false);
  await app.press("id:subtask-row:berth-st1");
  await app.waitFor("id:split-composer");
  expect(app.shows("id:details-column")).toBe(false);
  await app.press("id:thread:t-pay");
  await app.waitFor("id:split-tab:pay-st1");
  expect(app.shows("id:details-column")).toBe(true);
  await app.press("id:thread:t-berth");
  await app.waitFor("id:split-tab:berth-st1");
  await app.press("id:split-hide");
  expect(app.shows("id:details-column")).toBe(false);

  const reopened = await start(1440, { [SPLIT_LAYOUTS_KEY]: app.storage()[SPLIT_LAYOUTS_KEY]! });
  await reopened.waitFor("id:split-tab:pay-st1");
  // With the right panel docked the thread panel has no room beside the card: a saved "open" would overlay the
  // thread's buttons, so a new session starts it closed instead (#603).
  expect(reopened.shows("id:details-column")).toBe(false);
  await reopened.press("id:thread:t-berth");
  expect(reopened.shows("id:details-column")).toBe(false);
});

test("markdown subtask links open a tab; closing and promoting use the active tab", async () => {
  const app = await start();
  await app.waitFor("id:thread:t-berth");
  await app.press("id:thread:t-berth");
  await app.waitFor("text:集成测试子会话");
  await app.press("text:集成测试子会话");
  await app.waitFor("id:split-tab:berth-st1");
  await app.press("id:subtask-row:berth-st2");
  await app.waitFor("id:split-tab:berth-st2");
  await app.keyboard.press("mod+\\");
  await app.waitFor("id:split-pane", { state: "gone" });
  await app.keyboard.press("mod+\\");
  await app.waitFor("id:split-tab:berth-st2");
  await app.keyboard.press("mod+w");
  await app.waitFor("id:split-tab:berth-st2", { state: "gone" });
  // Desktop-Split: a thread tab's header is + ↗ ×, with no ⤢ (that is the launcher's and the files, PR and terminal tabs').
  expect(app.shows("id:split-pane >> id:split-add")).toBe(true);
  expect(app.shows("id:split-pane >> id:split-promote")).toBe(true);
  expect(app.shows("id:split-pane >> id:split-expand")).toBe(false);
  expect(app.shows("id:split-pane >> id:split-hide")).toBe(true);
  await app.press("id:split-promote");
  await app.waitFor("id:topbar >> text:跑 worker 集成测试");
  await app.waitFor("id:timeline >> id:task-brief");
  expect(app.shows("id:split-pane")).toBe(false);
  await app.press("id:nav-back");
  await app.waitFor("id:split-tab:berth-st1");
});

test("the right composer opens the shared runtime settings page", async () => {
  const app = await open("./DemoApp.tsx", { platform: "macos", width: 1440, height: 900, clock: {}, host: { params: { inventory: "1" } } });
  await app.waitFor("id:subtask-row:berth-st1");
  await app.press("id:subtask-row:berth-st1");
  await app.waitFor("id:split-composer >> id:runtime");
  await app.press("id:split-composer >> id:runtime");
  await app.waitFor("id:model-manage");
  await app.press("id:model-manage");
  await app.waitFor("id:settings-runtimes-page");
  expect(app.shows("id:settings-nav:runtimes")).toBe(true);
  app.dispose();
});

test("right composer keeps drafts and routes Enter, command-Enter and Stop to the active subtask", async () => {
  const app = await open("./DemoApp.tsx", { platform: "macos", width: 1440, height: 900, clock: {}, host: { params: { inventory: "1" } } });
  await app.waitFor("id:thread:t-berth");
  await app.type("id:composer-dock >> id:composer", "主线程草稿");
  await app.press("id:subtask-row:berth-st1");
  await app.waitFor("id:split-composer >> id:interrupt");
  expect(app.shows("id:split-composer >> text:回复这个子任务，@ 引用文件，/ 命令")).toBe(true);
  expect(app.shows("id:split-composer >> id:mode >> text:需审批")).toBe(true);
  expect(app.shows("id:split-composer >> id:runtime >> text:GPT-5")).toBe(true);
  expect(app.shows("id:split-composer >> id:attach")).toBe(true);
  expect(app.shows("id:split-composer >> text:worker-split")).toBe(true);
  const right = "id:split-composer >> id:composer";
  await app.type(right, "子会话排队");
  await app.drag("label:调整右栏宽度", { x: -30, y: 0 });
  await app.waitUntil(() => JSON.parse(app.storage()[SPLIT_LAYOUTS_KEY] ?? "{}")["t-pay"]?.width > 440);
  await app.keyboard.press("mod+enter");
  await app.waitFor("id:split-timeline >> id:queued-text:0");
  await app.press("id:split-composer >> id:interrupt");
  await app.waitFor("id:split-composer >> id:interrupt", { state: "gone" });
  await app.type(right, "只发给集成测试");
  await app.submit(right);
  await app.waitFor("id:split-timeline >> text:/只发给集成测试/");
  expect(app.shows("id:timeline >> text:/只发给集成测试/")).toBe(false);
  await app.type(right, "子草稿");
  await app.press("id:subtask-row:berth-st2");
  // A legacy DSH child retains its historical model, but it cannot be
  // offered as a runnable model when it is absent from this machine.
  await app.waitFor("id:split-breadcrumb >> text:dev-vm · ~/src/berth · DeepSeek");
  await app.waitFor("id:split-composer >> id:runtime >> text:启用或登录运行时 →");
  expect(app.value(right)).toBe("");
  await app.press("id:split-tab:berth-st1");
  await app.waitUntil(() => app.value(right) === "子草稿");
  expect(app.value("id:composer-dock >> id:composer")).toBe("主线程草稿");
});

test("the dock resizes, persists by main thread and becomes a drawer below 1100", async () => {
  const app = await start();
  await app.waitFor("id:subtask-row:berth-st1");
  await app.press("id:subtask-row:berth-st1");
  await app.waitFor("id:split-pane");
  await app.drag("label:调整右栏宽度", { x: -65, y: 0 });
  const savedWidth = () => JSON.parse(app.storage()[SPLIT_LAYOUTS_KEY] ?? "{}")["t-pay"]?.width;
  await app.waitUntil(() => savedWidth() > 440);
  const width = savedWidth();
  await app.press("id:thread:t-berth");
  expect(app.shows("id:split-pane")).toBe(false);
  await app.press("id:subtask-row:berth-st2");
  await app.waitFor("id:split-tab:berth-st2");
  await app.press("id:thread:t-pay");
  await app.waitFor("id:split-tab:berth-st1");
  expect(savedWidth()).toBe(width);
  await app.setViewport(1100, 850);
  expect(app.shows("id:split-pane")).toBe(true);
  await app.setViewport(1099, 850);
  expect(app.shows("id:split-drawer")).toBe(true);
  expect(app.shows("id:split-pane")).toBe(false);
  await app.press("id:split-scrim");
  expect(app.shows("id:split-drawer")).toBe(false);
  await app.press("id:toggle-split");
  await app.waitFor("id:split-drawer >> id:split-tab:berth-st1");
  const reopened = await start(1440, { [SPLIT_LAYOUTS_KEY]: app.storage()[SPLIT_LAYOUTS_KEY]! });
  await reopened.waitFor("id:split-pane >> id:split-tab:berth-st1");
  expect(JSON.parse(app.storage()[SPLIT_LAYOUTS_KEY]!)["t-berth"].width).toBe(440);
});

test("a preview shares the horizontally scrolling tab row and can close independently", async () => {
  const app = await start();
  await app.waitFor("id:subtask-row:pay-st1");
  for (const id of ["pay-st1", "berth-st1", "berth-st2", "berth-st3", "sync-st2"]) {
    await app.press(`id:subtask-row:${id}`);
  }
  await app.press("id:toggle-details");
  await app.waitFor("id:open-server:localhost:5173");
  await app.press("id:open-server:localhost:5173");
  await app.waitFor("id:split-preview >> text:支付回调调试");
  expect(app.shows("id:split-composer")).toBe(false);
  await app.scroll("id:split-tabs", -1000);
  await app.waitFor("id:split-tab:pay-st1");
  await app.press("id:split-tab:pay-st1");
  await app.waitFor("id:split-pane >> id:task-brief");
  await app.press("id:split-close:pay-st1");
  expect(app.shows("id:split-tab:pay-st1")).toBe(false);
});

test("PR previews open as a tab of the right panel, from either thread", async () => {
  const app = await start();
  await app.waitFor("id:pr-open:timeline:88");
  await app.press("id:pr-open:timeline:88");
  await app.waitFor("id:split-pane >> id:pr-tab");
  expect(app.shows("id:details-column")).toBe(false);
  expect(app.shows("id:split-pane >> id:pr-back")).toBe(false);
  await app.press("id:split-hide");
  expect(app.shows("id:details-column")).toBe(false);
  await app.press("id:toggle-details");
  await app.waitFor("id:details-column");
  expect(app.shows("id:pr-tab")).toBe(false);
  // The same PR from the details card.
  await app.press("id:pr-open:details:88");
  await app.waitFor("id:split-pane >> id:pr-tab");

  // A PR opened in the split's own thread stays inside that thread tab, with its back button.
  await app.press("id:thread:t-berth");
  await app.press("id:status-running");
  await app.waitFor("id:status-task:pay-ap1");
  await app.press("id:status-task:pay-ap1");
  await app.waitFor("id:split-timeline >> id:pr-open:timeline:88");
  await app.press("id:split-timeline >> id:pr-open:timeline:88");
  await app.waitFor("id:split-pane >> id:pr-tab");
  await app.press("id:split-pane >> id:pr-back");
  await app.waitFor("id:split-timeline");
});

test("file and diff inspectors keep their actions in the owning thread pane", async () => {
  // The scripted turn must still be running after the task popup opens and scrolls.
  const app = await open("./DemoApp.tsx", { platform: "macos", width: 1440, height: 900,
    clock: {}, host: { params: { slowStream: "1" } } });
  await app.waitFor("id:subtask-row:berth-st1");
  await app.press("id:subtask-row:berth-st1");
  await app.waitFor("id:split-timeline");
  await app.press("id:split-add");
  await app.press("id:launcher:files");
  await app.waitFor("id:files-panel >> id:file-node:src");
  expect(app.shows("id:details-column")).toBe(false);
  expect(app.shows("id:split-tab:files")).toBe(true);
  expect(app.shows("id:split-tab:berth-st1")).toBe(true);
  // On the files tab the header is + ⤢ ×; ↗ belongs to thread tabs.
  expect(app.shows("id:split-pane >> id:split-expand")).toBe(true);
  expect(app.shows("id:split-pane >> id:split-promote")).toBe(false);
  await app.press("id:split-tab:berth-st1");
  await app.waitFor("id:split-pane >> id:split-promote");
  expect(app.shows("id:split-pane >> id:split-expand")).toBe(false);
  await app.press("id:split-tab:files");
  await app.waitFor("id:split-pane >> id:files-panel");
  await app.press("id:toggle-details");
  await app.waitFor("id:details-column");

  await app.press("id:thread:t-sync");
  await app.waitFor("id:timeline >> id:review:sync-st1");
  await app.type("id:composer", "再核对一下");
  await app.submit("id:composer");
  await app.waitFor("id:interrupt");
  await app.press("id:thread:t-pay");
  await app.press("id:status-running");
  await app.waitFor("id:status-tasks");
  await app.scroll("id:status-tasks", 1000);
  expect(app.shows("id:status-task:t-sync")).toBe(true);
  await app.press("id:status-task:t-sync");
  await app.waitFor("id:split-timeline >> id:review:sync-st1");
  await app.press("id:split-timeline >> id:review:sync-st1");
  await app.waitFor("id:split-pane >> id:diff-review");
  await app.press("id:split-pane >> id:diff-line:new:92");
  await app.press("id:split-pane >> id:diff-attach");
  await app.waitFor("id:split-composer >> id:composer-chips");
  expect(app.shows("id:composer-dock >> id:composer-chips")).toBe(false);
});

test("links route known subtask IDs only", async () => {
  const store = createStore(new FakeDataSource());
  await store.load();
  store.openSubtaskLink("https://example.com/thread/berth-st1");
  store.openSubtaskLink("bosun://thread/berth-st1");
  store.openSubtaskLink("bosun://thread/berth-st1/ref/bad%2Ftoken");
  store.openSubtaskLink("bosun://thread/not-a-thread/ref/1");
  store.openSubtaskLink("bosun://thread/t-pay/ref/1");
  expect(store.split.activeThread()).toBe(null);
  await store.openSubtaskLink("bosun://thread/berth-st1/ref/ref-token_123");
  expect(store.split.activeThread()).toBe("berth-st1");
  expect(store.selectedId()).toBe("t-pay");
  store.split.hide();
  const opened: string[] = [];
  await store.openSubtaskLink("bosun://thread/berth-st1/ref/ref-token_123", (child) => opened.push(child));
  await store.openSubtaskLink("bosun://thread/not-a-thread/ref/1", (child) => opened.push(child));
  expect(opened).toEqual(["berth-st1"]);
  expect(store.split.layout().open).toBe(false);
});

test("a task card item resolves to its own child thread and a link uses the thread ID", async () => {
  class DistinctIdsSource extends FakeDataSource {
    override async threads() {
      return (await super.threads()).map((thread) => ({
        ...thread, subtasks: thread.subtasks.map((task) => ({ ...task, childThreadId: `thr_${task.id}` })),
      }));
    }

    override async resolveSubtaskThread(parentId: string, itemId: string) {
      const child = await super.resolveSubtaskThread(parentId, itemId);
      return child && `thr_${child}`;
    }
  }
  const store = createStore(new DistinctIdsSource());
  await store.load();
  await store.openSubtaskTab("t-pay", "pay-st1");
  expect(store.split.activeThread()).toBe("thr_pay-st1");
  expect(store.selectedId()).toBe("t-pay");
  await store.openSubtaskLink("bosun://thread/berth-st1/ref/token");
  expect(store.split.activeThread()).toBe("thr_pay-st1");
  await store.openSubtaskLink("bosun://thread/thr_berth-st1/ref/token");
  expect(store.split.activeThread()).toBe("thr_berth-st1");
  expect(store.split.layout().tabs).toEqual([
    { kind: "thread", id: "thr_pay-st1" },
    { kind: "thread", id: "thr_berth-st1" },
  ]);
  await store.openSubtaskTab("t-pay", "berth-st1");
  expect(store.split.layout().tabs).toHaveLength(2);
});

test("a late child verification cannot reopen or switch the pane after newer navigation", async () => {
  let finish!: (child: string) => void;
  const pending = new Promise<string>((resolve) => { finish = resolve; });
  class SlowSource extends FakeDataSource {
    override resolveSubtaskThread() { return pending; }
  }
  const store = createStore(new SlowSource());
  await store.load();
  store.openThreadTab("pay-st1");
  const leftOpen = store.openSubtaskTab("t-berth", "berth-st1");
  const right = createStore(store.source, undefined, store);
  await right.select("pay-st1");
  const rightOpen = right.openSubtaskTab("t-berth", "berth-st1");
  store.split.hide();
  finish("berth-st1");
  await Promise.all([leftOpen, rightOpen]);
  expect(store.split.layout().open).toBe(false);
  expect(store.split.layout().tabs).toEqual([{ kind: "thread", id: "pay-st1" }]);
  right.dispose();
  store.dispose();
});

test("server preview addresses stay in memory and old addresses are purged on restore", async () => {
  const address = "private.example.test:5173";
  const legacy = JSON.stringify({
    "t-pay": {
      tabs: [{ kind: "thread", id: "pay-st1" }, { kind: "preview", threadId: "t-pay", address }],
      active: `preview:t-pay:${address}`, open: true, width: 505,
    },
  });
  const app = await start(1440, { [SPLIT_LAYOUTS_KEY]: legacy });
  await app.waitFor("id:split-tab:pay-st1");
  await app.waitUntil(() => !app.storage()[SPLIT_LAYOUTS_KEY]?.includes(address));
  expect(app.shows("id:split-preview")).toBe(false);
  await app.press("id:toggle-details");
  await app.waitFor("id:open-server:localhost:5173");
  await app.press("id:open-server:localhost:5173");
  await app.waitFor("id:split-preview");
  const saved = app.storage()[SPLIT_LAYOUTS_KEY]!;
  expect(saved).not.toContain("localhost:5173");
  expect(JSON.parse(saved)["t-pay"]).toMatchObject({ active: "pay-st1", width: 505, open: true });
  const reopened = await start(1440, { [SPLIT_LAYOUTS_KEY]: saved });
  await reopened.waitFor("id:split-tab:pay-st1");
  expect(reopened.shows("id:split-preview")).toBe(false);
});

// A native subagent's transcript as a tab (probe/SubagentProbe.tsx: the 并行排查回调失败 thread).
test("a verified Codex worker approval is answered on its parent from the child split", async () => {
  const app = await open("./probe/CodexWorkerApprovalProbe.tsx", { platform: "macos", width: 1440, height: 900 });
  await app.waitFor("id:subagent:codex:child:worker >> id:subagent-approval:worker-approval");
  await app.press("id:open:codex:child:worker");
  await app.waitFor("id:split-timeline >> id:approval:worker-approval");
  expect(app.shows("id:split-timeline >> text:The fixture is ready for verification.")).toBe(true);
  expect(app.shows("id:split-composer")).toBe(false);
  await app.wait(2000);
  await app.press("id:split-timeline >> id:approve:worker-approval");
  await app.waitFor("id:split-timeline >> id:approval:worker-approval >> text:你批准了");
  await app.waitFor("id:subagent-approval:worker-approval >> text:你批准了");
});

const startSubagents = async (width = 1440, platform: "macos" | "ios" = "macos") => {
  const app = await open("./probe/SubagentProbe.tsx", platform === "ios"
    ? { platform, width: 393, height: 852, clock: {} }
    : { platform, width, height: 900, clock: {} });
  await app.waitFor("id:subagent:sa-sign");
  return app;
};

test("a subagent opens as a read-only tab with its breadcrumb, task description and own items", async () => {
  const app = await startSubagents();
  await app.press("id:open:sa-sign");
  await app.waitFor("id:split-pane >> id:subagent-timeline");
  // The tab: series dot and the subagent's title, a close button; no promote, no composer.
  expect(app.count("id:split-tab:subagent:t-subagents:sa-sign")).toBe(1);
  expect(app.shows("id:split-tab:subagent:t-subagents:sa-sign >> text:查签名校验")).toBe(true);
  expect(app.shows("id:split-close:subagent:t-subagents:sa-sign")).toBe(true);
  expect(app.shows("id:split-promote")).toBe(false);
  expect(app.shows("id:split-composer")).toBe(false);
  expect(app.shows("id:split-pane >> id:composer")).toBe(false);
  // 来自 <parent> › machine · path · model, then 任务说明 · 主线程的 Claude 派发 · time with what it was told.
  expect(app.shows("id:split-breadcrumb >> text:来自")).toBe(true);
  expect(app.shows("id:split-breadcrumb >> text:并行排查回调失败")).toBe(true);
  expect(app.shows("id:split-breadcrumb >> text:Mac mini · ~/work/pay-gateway · Opus")).toBe(true);
  expect(app.shows("id:split-pane >> id:task-brief >> text:/^任务说明 · 主线程的 Claude 派发 · [0-9:]+$/")).toBe(true);
  expect(app.shows("id:task-brief >> text:/找出带中文商品名的回调/")).toBe(true);
  // Its own items are drawn as the thread draws them: text, its commands and tool calls as one 工作记录 line, its approval card.
  expect(app.shows("id:split-timeline")).toBe(false);
  expect(app.shows("id:subagent-timeline >> text:/先看/")).toBe(true);
  expect(app.shows("id:subagent-timeline >> text:运行 1 个命令、调用 1 个 MCP 工具")).toBe(true);
  expect(app.shows("id:subagent-timeline >> id:approval:sub-sign-ap1")).toBe(true);
  // The other subagent's items are not here, and the thread's own rows stay in the main column.
  expect(app.shows("id:subagent-timeline >> text:/队列深度 0/")).toBe(false);
  expect(app.shows("id:subagent-timeline >> id:row:sub-u1")).toBe(false);
  // The two subagents one run started are one group row at the first one's place; the card is in it.
  expect(app.shows("id:timeline >> id:row:agents:sa-sign >> id:subagent:sa-sign")).toBe(true);
  expect(app.shows("id:timeline >> id:approval:sub-sign-ap1")).toBe(false);
  // The main thread's selection did not change.
  expect(app.shows("id:topbar >> text:并行排查回调失败")).toBe(true);
  expect(app.shows("id:composer-dock")).toBe(true);
});

test("each subagent has its own tab; closing the last one hides the panel and ⌘W closes the active one", async () => {
  const app = await startSubagents();
  await app.press("id:open:sa-sign");
  await app.press("id:open:sa-retry");
  await app.waitFor("id:split-tab:subagent:t-subagents:sa-retry");
  expect(app.count("id:split-pane >> id:split-tab:subagent:t-subagents:sa-sign")).toBe(1);
  // The second subagent's items replace the first one's in the pane.
  expect(app.shows("id:subagent-timeline >> text:/队列深度 0/")).toBe(true);
  expect(app.shows("id:subagent-timeline >> id:approval:sub-sign-ap1")).toBe(false);
  // Pressing the same card again does not add a tab.
  await app.press("id:open-title:sa-retry");
  expect(app.count("id:split-tab:subagent:t-subagents:sa-retry")).toBe(1);
  await app.press("id:split-tab:subagent:t-subagents:sa-sign");
  await app.waitFor("id:subagent-timeline >> id:approval:sub-sign-ap1");
  expect(app.shows("id:open:sa-sign >> text:正在右侧显示")).toBe(true);
  expect(app.shows("id:open:sa-retry >> text:打开子会话")).toBe(true);
  await app.keyboard.press("mod+w");
  await app.waitFor("id:split-tab:subagent:t-subagents:sa-sign", { state: "gone" });
  await app.waitFor("id:subagent-timeline >> text:/队列深度 0/");
  await app.press("id:split-close:subagent:t-subagents:sa-retry");
  await app.waitFor("id:split-pane", { state: "gone" });
  expect(app.shows("id:topbar >> text:并行排查回调失败")).toBe(true);
  expect(app.shows("id:open:sa-retry >> text:打开子会话")).toBe(true);
});

test("a subagent tab lives only in this session", async () => {
  const app = await startSubagents();
  await app.press("id:open:sa-sign");
  await app.waitFor("id:split-pane >> id:subagent-timeline");
  const saved = JSON.parse(app.storage()[SPLIT_LAYOUTS_KEY] ?? "{}")["t-subagents"];
  expect(saved.tabs).toEqual([]);
  expect(app.storage()[SPLIT_LAYOUTS_KEY]).not.toContain("sa-sign");
  const reopened = await open("./probe/SubagentProbe.tsx", { platform: "macos", width: 1440, height: 900, clock: {},
    storage: { [SPLIT_LAYOUTS_KEY]: app.storage()[SPLIT_LAYOUTS_KEY]! } });
  await reopened.waitFor("id:subagent:sa-sign");
  expect(reopened.shows("id:subagent-timeline")).toBe(false);
  expect(reopened.shows("id:split-tab:subagent:t-subagents:sa-sign")).toBe(false);
});

test("the sub-session decides its approval in place and follows what the subagent says next", async () => {
  const app = await startSubagents();
  await app.press("id:open:sa-sign");
  await app.waitFor("id:subagent-timeline >> id:approval:sub-sign-ap1");
  // The pane's own approval card is the thread's: the same decision, and the card in the thread follows.
  await app.wait(2000);
  await app.press("id:subagent-timeline >> id:approve:sub-sign-ap1");
  await app.waitFor("id:subagent-timeline >> id:approval:sub-sign-ap1 >> text:你批准了");
  await app.waitFor("id:subagent-state:sa-sign >> text:完成");
  // New items of the subagent arrive in the pane while it is open.
  await app.waitFor("id:subagent-timeline >> text:/签名测试 12 项全部通过/");
  expect(app.shows("id:timeline >> id:approval:sub-sign-ap1")).toBe(false);
  expect(app.shows("id:interrupt")).toBe(false);
});

test("the details panel lists each native subagent and a press on its row opens the transcript", async () => {
  const app = await startSubagents();
  await app.waitFor("id:timeline");
  await app.press("id:toggle-details");
  await app.waitFor("id:details-column >> id:child:sa-sign");
  expect(app.shows("id:thread-relationships >> text:会话关系 · 1 个运行中")).toBe(true);
  expect(app.shows("id:child:sa-sign >> text:子智能体 · Mac mini · Claude Code")).toBe(true);
  expect(app.shows("id:child:sa-sign >> text:运行中")).toBe(true);
  expect(app.shows("id:child:sa-retry >> text:完成")).toBe(true);
  // The whole row, not only the chevron.
  await app.press("id:child:sa-retry");
  await app.waitFor("id:split-pane >> id:subagent-timeline");
  expect(app.count("id:split-tab:subagent:t-subagents:sa-retry")).toBe(1);
  expect(app.shows("id:subagent-timeline >> text:/队列深度 0/")).toBe(true);
  // Opening a panel collapses the details by default; the chevron of the other row opens the other tab.
  await app.press("id:toggle-details");
  await app.waitFor("id:details-column >> id:open-child:sa-sign");
  expect(app.shows("label:打开子会话：查签名校验")).toBe(true);
  await app.press("id:open-child:sa-sign");
  await app.waitFor("id:split-tab:subagent:t-subagents:sa-sign");
  expect(app.count("id:split-tab:subagent:t-subagents:sa-retry")).toBe(1);
  expect(app.shows("id:open:sa-sign >> text:正在右侧显示")).toBe(true);
});

test("below 1100 the sub-session is in the drawer", async () => {
  const app = await startSubagents(1000);
  await app.press("id:open:sa-sign");
  await app.waitFor("id:split-drawer >> id:subagent-timeline");
  expect(app.shows("id:split-pane")).toBe(false);
  expect(app.shows("id:split-drawer >> id:task-brief")).toBe(true);
  await app.press("id:split-scrim");
  expect(app.shows("id:split-drawer")).toBe(false);
  await app.press("id:toggle-split");
  await app.waitFor("id:split-drawer >> id:split-tab:subagent:t-subagents:sa-sign");
});
