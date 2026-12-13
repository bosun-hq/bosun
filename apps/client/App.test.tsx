// UI tests on the fake data source. Headless: `nsh test App.test.tsx`; in a real window:
// `nsh test App.test.tsx --target macos`. The app runs on a manual clock, so the fake agents
// stream only as the test moves time, and every step is deterministic.
import { expect, open, test } from "nsh/test";
import type { App } from "nsh/test";

const start = async (): Promise<App> => {
  const app = await open("./DemoApp.tsx", { platform: "macos", width: 1440, height: 900, clock: {} });
  await app.waitFor("id:timeline");
  await app.waitFor("text:端到端加密");
  return app;
};

const text = (app: App) => app.texts().join("\n");

test("opens on the newest thread with sidebar, details and connection status", async () => {
  const app = await start();
  // The details popover is closed by default; its toggle opens it.
  expect(app.shows("id:details-column")).toBe(false);
  await app.press("id:toggle-details");
  await app.waitFor("id:details-machine");
  const t = text(app);
  // Sidebar: brand row, 新线程, ⌘K dialog trigger, the tree (等你处理, 项目, T3 imports).
  expect(app.shows("label:新线程 ⌘N")).toBe(true);
  expect(app.shows("label:搜索线程、消息和命令 ⌘K")).toBe(true);
  for (const s of ["Bosun", "新线程", "⌘K", "等你处理 · 7", "项目", "pay-gateway", "berth", "pay-core", "platform-web"]) {
    expect(t).toContain(s);
  }
  expect(app.shows("label:机器与设备，2 台在线，共 3 台")).toBe(true);
  // Thread view and details panel.
  expect(t).toContain("支付回调偶发 500");
  expect(t).toContain("线上偶发 500，看下截图和日志，可能是回调签名那块。");
  expect(app.shows("id:composer-project >> text:pay-gateway")).toBe(true);
  expect(t).toContain("Claude Code");
  expect(t).not.toContain("↵ 发送 · ⇧↵ 换行");
  expect(t).toContain("Fix callback signature on raw body");
  expect(t).toContain("localhost:5173");
  expect(t).toContain("会话关系 · 1 个运行中");
  // The details panel folds away.
  await app.press("id:toggle-details");
  expect(app.shows("id:details")).toBe(false);
  await app.press("id:toggle-details");
  expect(app.shows("id:details")).toBe(true);
  expect(app.shows("id:details-column")).toBe(true);
});

test("sidebar tree: waiting items, projects, nested subtasks, offline and imported groups", async () => {
  const app = await start();
  // 等你处理 across machines: the thread's own approval and subtasks waiting for approval or a reply.
  expect(app.shows("id:attention:pay-ap1")).toBe(false);
  expect(app.shows("id:attention:t-pay >> text:批准")).toBe(true);
  expect(app.shows("id:attention:pay-st1 >> text:dev-vm · 批准")).toBe(true);
  expect(app.shows("id:attention:berth-st2 >> text:dev-vm · 回复")).toBe(true);
  // In-flight subtasks nest under their thread, with their machine; finished ones stay in the thread.
  expect(app.shows("id:subtask-row:pay-st1 >> text:dev-vm")).toBe(true);
  expect(app.shows("id:subtask-row:berth-st3 >> text:MacBook Pro")).toBe(true);
  expect(app.shows("id:subtask-row:sync-st1")).toBe(false);
  expect(app.shows("id:subtask-row:sync-st2")).toBe(true);
  // A thread with a new result; an offline machine's group.
  expect(app.shows("id:thread:t-sync >> text:1 条新结果")).toBe(true);
  // The dot of a waiting, running or new-result thread is drawn in a real theme token.
  expect(app.shows("id:status:thread:t-sync")).toBe(true);
  expect(app.shows("id:status:thread:t-pay")).toBe(true);
  // Every group names its project on one line and its machine on another (Main.png), the offline one with 离线;
  // SidebarMachines.test.tsx measures that the machine never takes room from the name.
  expect(app.shows("id:group-machine:platform-web@mbp >> text:MacBook Pro · 离线")).toBe(true);
  expect(app.shows("id:group-name:platform-web@mbp >> text:platform-web")).toBe(true);
  expect(app.shows("id:group-name:platform-web@mbp >> text:MacBook Pro")).toBe(false);
  expect(app.shows("id:group-machine:berth@mac-mini >> text:Mac mini")).toBe(true);
  expect(app.shows("id:group-machine:pay-core@dev-vm >> text:dev-vm")).toBe(true);
  expect(app.shows("id:group-machine:pay-core@dev-vm >> text:离线")).toBe(false);
  expect(app.viewStyle("id:thread:t-pay")?.backgroundColor).toBe("#60200010"); // selected: --fill
  // Groups collapse.
  await app.press("id:group:berth@mac-mini");
  expect(app.shows("id:thread:t-berth")).toBe(false);
  await app.press("id:group:berth@mac-mini");
  expect(app.shows("id:thread:t-berth")).toBe(true);
  // Imported history (T3, Claude Code, Codex) sits in its project's group beside the ordinary
  // threads, marked with its source and original time. There is no section of its own.
  if (app.shows("id:group-more:pay-gateway@mac-mini")) await app.press("id:group-more:pay-gateway@mac-mini");
  for (const id of ["t-pay", "t-long", "t-imp-retry", "t-imp-claude"]) expect(app.shows(`id:thread:${id}`)).toBe(true);
  expect(app.shows("id:thread:t-imp-retry >> text:/T3 · \\d/")).toBe(true);
  expect(app.shows("id:thread:t-imp-claude >> text:/Claude · \\d/")).toBe(true);
  expect(app.shows("id:thread:t-imp-codex >> text:/Codex · \\d/")).toBe(true);
  expect(app.shows("id:group:t3:pay-gateway@mac-mini")).toBe(false);
  expect(text(app)).not.toContain("个可续接");
  expect(app.texts().filter((t) => t.includes("个线程 ·"))).toEqual([]);
  // A waiting subtask opens beside the current main thread.
  await app.press("id:attention:berth-st2");
  await app.waitFor("id:split-tab:berth-st2");
  expect(app.shows("id:topbar >> text:支付回调偶发 500")).toBe(true);
  // Opening a thread clears its new result.
  await app.press("id:thread:t-sync");
  await app.waitFor("text:修复回调签名并补测试");
  expect(app.shows("id:thread:t-sync >> text:1 条新结果")).toBe(false);
  expect(app.shows("id:status:thread:t-sync")).toBe(false);
  expect(app.shows("id:subtask-state:sync-st1 >> text:完成")).toBe(true);
  expect(app.shows("id:open:sync-st1 >> text:6:41")).toBe(true);
  expect(app.shows("id:diff:sync-st1")).toBe(true);
});

test("brand row: machines, usage with a low-limit dot, ⌘N and ⌘K", async () => {
  const app = await start();
  expect(app.shows("id:usage-low")).toBe(true);
  expect(app.shows("label:用量，Claude 会话（5 小时）额度剩余 0%")).toBe(true);
  await app.press("id:nav-usage");
  await app.waitFor("id:usage-view");
  await app.press("id:usage-tab:limits");
  // The limits page lists the machines; the demo source records no limit windows for them (Limits.test.ts
  // and UsageBoard cover the rows).
  await app.waitFor("text:/当前额度不可用/");
  await app.press("id:nav-machines");
  await app.waitFor("id:settings-machine-page");
  await app.press("id:settings-machine:mbp");
  expect(text(app)).toContain("离线 · 最后通信2 小时前");
  await app.keyboard.press("mod+n");
  expect(app.shows("id:new-thread-view")).toBe(false);
  await app.press("id:settings-back");
  await app.keyboard.press("mod+n");
  await app.waitFor("id:new-thread-view");
  // ⌘K opens the centered command palette dialog; it lists threads by title (CommandPalette.test.tsx covers its commands and keys).
  await app.keyboard.press("mod+k");
  await app.waitFor("id:command-palette-dialog");
  await app.waitFor("id:search");
  await app.type("id:search", "berth");
  expect(app.shows("id:palette:thread:t-berth")).toBe(true);
  expect(app.shows("id:palette:thread:t-pay")).toBe(false);
  await app.press("id:search-close");
  await app.waitFor("id:command-palette-dialog", { state: "gone" });
  expect(app.shows("id:search")).toBe(false);
  expect(app.shows("id:thread:t-pay")).toBe(true);
});

test("approving clears 等你处理", async () => {
  const app = await start();
  await app.wait(2000);
  await app.press("id:approve:pay-ap1");
  await app.wait(2000);
  await app.press("id:approve:pay-st1");
  await app.waitFor("text:等你处理 · 5");
  expect(app.shows("id:attention:t-pay")).toBe(false);
  expect(app.shows("id:attention:pay-st1")).toBe(false);
  expect(app.shows("id:attention:berth-st2")).toBe(true);
});

test("replies to a subtask waiting for input", async () => {
  const app = await start();
  await app.press("id:thread:t-berth");
  await app.waitFor("id:reply-input:berth-st2");
  await app.type("id:reply-input:berth-st2", "同意，用 Magpie 路由完成测试");
  await app.press("id:reply:berth-st2");
  await app.waitFor("text:你回复：同意，用 Magpie 路由完成测试");
  expect(app.shows("id:reply-input:berth-st2")).toBe(false);
});

test("expands the work log", async () => {
  const app = await start();
  expect(text(app)).not.toContain("grep SignatureMismatch");
  await app.press("id:worklog:pay-w1");
  expect(text(app)).toContain("grep SignatureMismatch");
});

test("sends a message and streams the reply to the end", async () => {
  const app = await start();
  await app.type("id:composer", "再确认一下退款回调");
  await app.submit("id:composer");
  await app.waitFor("text:再确认一下退款回调");
  await app.waitFor("id:streaming");
  expect(app.value("id:composer")).toBe("");
  // The keys are stated in Settings, not under the composer.
  expect(text(app)).not.toContain("生成中 · ↵ 插话 · ⌘↵ 排队");
  // The board has no label under a streaming reply: the composer's meta row says it.
  expect(text(app)).not.toContain("正在生成");
  expect(app.shows("id:interrupt")).toBe(true);
  await app.waitFor("id:streaming", { state: "gone", timeout: 15_000 });
  expect(text(app)).toContain("测试全部通过，暂时没有发现回归。");
  expect(text(app)).not.toContain("↵ 发送 · ⇧↵ 换行");
  expect(app.shows("id:interrupt")).toBe(false);
});

test("approves the agent's command and a subtask's", async () => {
  const app = await start();
  // With the details popover open the cards' buttons stay reachable (#603): the column is clear of it.
  await app.press("id:toggle-details");
  await app.waitFor("id:details-machine");
  await app.wait(2000);
  await app.press("id:approve:pay-ap1");
  await app.waitFor("id:approval:pay-ap1 >> text:你批准了");
  expect(app.shows("id:approve:pay-ap1")).toBe(false);
  // The agent goes on once approved.
  await app.waitFor("id:streaming", { state: "gone", timeout: 15_000 });
  expect(text(app)).toContain("测试复现了 500");

  await app.wait(2000);
  await app.press("id:approve:pay-st1");
  await app.waitFor("id:subtask:pay-st1 >> text:运行中");
  expect(text(app)).toContain("会话关系 · 1 个运行中");
  await app.waitFor("id:subtask:pay-st1 >> text:/^完成/", { timeout: 10_000 });
  expect(app.shows("id:diff:pay-st1")).toBe(true);
  expect(text(app)).toContain("会话关系");
  expect(text(app)).not.toContain("等你批准");
});

test("declines a subtask's command", async () => {
  const app = await start();
  await app.wait(2000);
  await app.press("id:decline:pay-st1");
  await app.waitFor("id:subtask:pay-st1 >> text:已拒绝");
  expect(text(app)).toContain("你拒绝了 pip install -e . && pytest tests/test_sign.py");
});

test("several queued messages: one quiet line above the first, in order; 取消 removes one", async () => {
  const app = await start();
  await app.type("id:composer", "跑一下回调测试");
  await app.submit("id:composer");
  await app.waitFor("id:streaming");
  await app.wait(300);
  await app.type("id:composer", "第一条排队");
  await app.keyboard.press("mod+enter");
  await app.waitFor("id:queued-text:0");
  await app.type("id:composer", "第二条排队");
  await app.keyboard.press("mod+enter");
  await app.waitFor("id:queued-summary");
  expect(app.shows("text:排队 2 条，这一轮结束后依次发送")).toBe(true);
  const lines = text(app).split("\n");
  expect(lines.indexOf("第一条排队")).toBeLessThan(lines.indexOf("第二条排队"));
  await app.press("id:queued-remove:0");
  await app.waitFor("id:queued-summary", { state: "gone" });
  expect(text(app)).not.toContain("第一条排队");
  expect(text(app)).toContain("第二条排队");
});

test("a long queued message is cut at 12 lines with 展开 only when its text really is cut; a short one has no 展开", async () => {
  const app = await start();
  await app.type("id:composer", "跑一下回调测试");
  await app.submit("id:composer");
  await app.waitFor("id:streaming");
  await app.wait(300);
  await app.type("id:composer", "短的一条");
  await app.keyboard.press("mod+enter");
  await app.waitFor("id:queued-text:0");
  expect(app.shows("id:queued-more:0")).toBe(false);
  const long = Array.from({ length: 15 }, (_, i) => `第 ${i + 1} 行`).join("\n");
  await app.type("id:composer", long);
  await app.keyboard.press("mod+enter");
  await app.waitFor("id:queued-text:1");
  await app.waitFor("id:queued-more:1");
  expect(app.shows("text:展开")).toBe(true);
  await app.press("id:queued-more:1");
  expect(app.shows("text:收起")).toBe(true);
});

test("steers, queues, edits the queue and interrupts while generating", async () => {
  const app = await start();
  await app.type("id:composer", "跑一下回调测试");
  await app.submit("id:composer");
  await app.waitFor("id:streaming");
  await app.wait(300);

  // Enter while generating steers the running turn.
  await app.type("id:composer", "只看中文商品名的用例");
  await app.submit("id:composer");
  await app.waitFor("text:插话");
  await app.waitFor("text:/按你的补充调整/");
  expect(app.shows("id:streaming")).toBe(true);

  // ⌘Enter queues behind it; queued messages can be edited.
  await app.type("id:composer", "然后提交一个 PR");
  await app.keyboard.press("mod+enter");
  await app.waitFor("id:queued-text:0");
  expect(text(app)).toContain("然后提交一个 PR");
  // One queued message: no summary line; 立即发送, 编辑 and 取消 sit under its bubble while a turn runs.
  expect(app.shows("id:queued-summary")).toBe(false);
  expect(app.shows("id:queued-promote:0")).toBe(true);
  await app.press("id:queued-edit:0");
  await app.clear("id:queued-input:0");
  await app.type("id:queued-input:0", "然后开一个草稿 PR");
  await app.press("id:queued-save:0");
  await app.waitFor("id:queued >> text:然后开一个草稿 PR");

  // Interrupt stops the turn and keeps the queue.
  await app.press("id:interrupt");
  await app.waitFor("id:streaming", { state: "gone" });
  expect(text(app)).toContain("已中断");
  expect(text(app)).toContain("然后开一个草稿 PR");
  expect(app.shows("id:interrupt")).toBe(false);
});

test("a queued message goes out when the turn ends", async () => {
  const app = await start();
  await app.type("id:composer", "先看日志");
  await app.submit("id:composer");
  await app.waitFor("id:streaming");
  await app.type("id:composer", "再看截图");
  await app.keyboard.press("mod+enter");
  await app.waitFor("id:queued");
  // The first reply ends, the queued message is sent and answered.
  await app.waitFor("text:/收到：「再看截图」/", { timeout: 15_000 });
  expect(app.shows("id:queued")).toBe(false);
});

test("shows the T3 import report under settings, not in the sidebar", async () => {
  const app = await start();
  await app.press("id:settings");
  await app.press("id:settings-nav:privacy");
  await app.press("id:settings-tab:import");
  await app.waitFor("id:settings-import-page");
  await app.waitFor("text:新增 1 · 更新 0");
  for (const line of [
    "bosun import t3",
    "新增 4 · 更新 0 · 未变更 0",
    "1 个线程",
    "已在 T3 删除",
    "6 条 checkpoint",
    "Git 检查点保存在原仓库的隐藏引用中",
    "2 条 link_request",
    "T3 的机器互链请求无法迁移",
    "1 条 example_item",
    "导入器无法识别此类型",
  ]) expect(text(app)).toContain(line);
  await app.press("id:settings-back");
  await app.press("id:settings");
  await app.press("id:settings-nav:privacy");
  await app.press("id:settings-tab:import");
  await app.waitFor("text:新增 1 · 更新 0");
});

test("window bar: sidebar toggle, back and forward, panel toggles", async () => {
  const app = await start();
  await app.press("id:thread:t-berth");
  await app.waitFor("text:跑 worker 集成测试");
  await app.press("id:nav-back");
  await app.waitFor("text:定位 SignatureMismatch 的根因，给出最小修复 diff，并跑签名相关测试");
  await app.press("id:nav-forward");
  await app.waitFor("text:跑 worker 集成测试");
  await app.press("id:toggle-sidebar");
  expect(app.shows("id:sidebar")).toBe(false);
  // The bar takes the window controls while the sidebar is hidden.
  await app.press("id:toggle-sidebar");
  expect(app.shows("id:sidebar")).toBe(true);
  // A pressed toolbar toggle gets the --fill background.
  expect(app.viewStyle("id:toggle-terminal")?.backgroundColor).toBeUndefined();
  await app.press("id:toggle-terminal");
  expect(app.viewStyle("id:toggle-terminal")?.backgroundColor).toBe("#60200010");
});

test("selects lines, batches diff notes and replies to the originating subtask", async () => {
  const app = await start();
  await app.press("id:thread:t-sync");
  await app.press("id:review:sync-st1");
  await app.waitFor("id:diff-unified-lines");
  expect(app.shows("text:回复子任务 · dev-vm · Codex")).toBe(true);
  await app.press("id:diff-line:new:91");
  await app.type("id:diff-note-input", "保留空请求检查");
  await app.press("id:diff-save-note");

  await app.press("id:diff-split");
  await app.waitFor("id:diff-split-lines");
  expect(text(app)).toContain('log.debug("verified")');
  await app.press("id:diff-line:old:90");
  await app.type("id:diff-note-input", "不要重新编码正文");
  await app.press("id:diff-attach");
  await app.waitFor("id:reply-target >> text:回复子任务 · dev-vm · Codex");
  expect(app.shows("id:composer-chips >> text:sign.py L91")).toBe(true);
  expect(app.shows("id:composer-chips >> text:sign.py 旧 L90")).toBe(true);
  await app.type("id:composer", "就改这里，L94 的日志级别保持原样");
  await app.submit("id:composer");
  await app.waitFor("id:composer-chips", { state: "gone" });
  await app.waitFor("id:subtask:sync-st1 >> text:运行中");
  expect(text(app)).toContain("就改这里，L94 的日志级别保持原样");
  expect(text(app)).toContain("保留空请求检查");
  expect(text(app)).toContain("old L90");
});

test("can send a quoted diff to the main thread instead", async () => {
  const app = await start();
  await app.press("id:thread:t-sync");
  await app.press("id:review:sync-st1");
  await app.press("id:diff-line:new:92");
  await app.press("id:diff-reply-target");
  await app.press("id:diff-target-main");
  await app.press("id:diff-attach");
  expect(app.shows("id:reply-target")).toBe(false);
  await app.press("id:send");
  await app.waitFor("id:streaming");
  expect(app.shows("id:subtask-state:sync-st1 >> text:完成")).toBe(true);
  expect(app.shows("id:open:sync-st1 >> text:6:41")).toBe(true);
});

test("browses project files and searches names and contents", async () => {
  const app = await start();
  await app.press("id:toggle-split");
  await app.press("id:launcher:files");
  await app.waitFor("id:file-node:src");
  await app.press("id:file-node:src");
  await app.press("id:file-node:src/pay_core");
  await app.press("id:file-node:src/pay_core/sign.py");
  await app.waitFor("id:file-preview");
  expect(text(app)).toContain("verify_signature");

  // Search is not in the board's chrome; ⌘⇧F (⌘F is the thread's find) brings it up.
  expect(app.shows("id:file-search")).toBe(false);
  expect(app.shows("id:file-search-names")).toBe(false);
  await app.keyboard.press("mod+shift+f");
  await app.waitFor("id:file-search");
  // Esc closes it again, and the shortcut brings it back.
  await app.keyboard.press("escape");
  await app.waitFor("id:file-search", { state: "gone" });
  expect(app.shows("id:file-search-names")).toBe(false);
  await app.keyboard.press("mod+shift+f");
  await app.waitFor("id:file-search");
  await app.type("id:file-search", "test_sign");
  await app.waitFor("id:file-match:tests/test_sign.py:name");
  expect(app.shows("id:file-match:src/pay_core/sign.py:name")).toBe(false);
  await app.press("id:file-match:tests/test_sign.py:name");
  await app.waitFor("text:/test_signature/");

  expect(app.shows("id:file-search-contents")).toBe(false);
  await app.clear("id:file-search");
  await app.type("id:file-search", "callbacks");
  await app.press("id:file-match:docs/callbacks.md:name");
  await app.waitFor("text:Callback verification");
  await app.waitFor("id:markdown-image-placeholder");
  expect(text(app)).toContain("Callback diagram");
  expect(app.shows("id:preview-image:0")).toBe(false);

  await app.clear("id:file-search");
  await app.press("id:file-search-close");
  expect(app.shows("id:file-search")).toBe(false);
  await app.press("id:file-node:docs");
  await app.press("id:file-node:docs/callback-checklist.pdf");
  await app.waitFor("id:preview-image:0");
  await app.press("id:file-node:assets");
  await app.press("id:file-node:assets/bosun.png");
  await app.waitFor("text:assets/bosun.png");
  await app.press("id:file-node:assets/replay.bin");
  await app.waitFor("id:file-preview-binary");
  expect(text(app)).toContain("此二进制文件不支持内嵌预览");

  // The files tab belongs to the thread it was opened from.
  await app.press("id:thread:t-berth");
  expect(app.shows("id:files-panel")).toBe(false);
  await app.press("id:toggle-split");
  await app.press("id:launcher:files");
  await app.waitFor("id:file-node:README.md");
  expect(app.shows("id:file-node:src")).toBe(false);
  expect(app.shows("id:file-preview")).toBe(false);
});

async function attachAddedLines(app: App) {
  await app.press("id:review:sync-st1");
  for (const line of [90, 91, 92]) await app.press(`id:diff-line:new:${line}`);
  await app.press("id:diff-attach");
}

test("the draft stays with its thread when switching threads", async () => {
  const app = await start();
  await app.type("id:composer", "还没发的话");
  await app.press("id:thread:t-sync");
  await app.waitFor("id:reply:sync-st1");
  expect(app.value("id:composer")).toBe("");
  // A second draft with chips on the other thread.
  await attachAddedLines(app);
  await app.type("id:composer", "给子任务的草稿");
  await app.press("id:thread:t-pay");
  await app.waitFor("id:approve:pay-ap1");
  expect(app.value("id:composer")).toBe("还没发的话");
  expect(app.shows("id:composer-chips")).toBe(false);
  // Sending here sends this thread's draft only.
  await app.submit("id:composer");
  await app.waitFor("text:还没发的话");
  expect(app.texts().join("\n")).not.toContain("给子任务的草稿");
  await app.press("id:thread:t-sync");
  await app.waitFor("id:composer-chips");
  expect(app.value("id:composer")).toBe("给子任务的草稿");
  expect(app.shows("id:reply-target")).toBe(true);
  expect(app.shows("id:composer-chips >> text:sign.py L90–92")).toBe(true);
});

test("⌘Enter keeps the reply target and quotes", async () => {
  const app = await start();
  await app.press("id:thread:t-sync");
  await app.waitFor("id:reply:sync-st1");
  await attachAddedLines(app);
  await app.type("id:composer", "就改这里");
  await app.keyboard.press("mod+enter");
  await app.waitFor("id:composer-chips", { state: "gone" });
  await app.waitFor("id:subtask:sync-st1 >> text:运行中");
  expect(text(app)).toContain("你回复：src/pay_core/sign.py");
  expect(text(app)).toContain("new L92");
  expect(text(app)).toContain("就改这里");
  expect(app.texts().join("\n")).not.toContain("收到：「就改这里」");
});

test("global search works with the sidebar hidden and in-thread find uses a thread scope", async () => {
  const app = await open("./DemoApp.tsx", { platform: "macos", width: 1440, height: 900 });
  await app.waitFor("id:timeline");
  await app.press("id:toggle-sidebar");
  expect(app.shows("id:sidebar")).toBe(false);
  await app.keyboard.press("mod+k");
  await app.waitFor("id:command-palette-dialog");
  // Opening the ⌘K dialog keeps a hidden sidebar hidden instead of forcing it open.
  expect(app.shows("id:sidebar")).toBe(false);
  await app.type("id:search", "同步一下");
  await app.waitFor("id:match:t-sync:sync-u1");
  await app.press("id:match:t-sync:sync-u1");
  await app.waitFor("id:row:sync-u1");
  await app.keyboard.press("mod+f");
  await app.type("id:thread-find", "同步");
  await app.waitFor("id:match:t-sync:sync-u1");
  expect(text(app)).toContain("同步一下 main");
  expect(app.shows("id:match:t-pay:pay-u1")).toBe(false);
  await app.press("id:match:t-sync:sync-u1");
  await app.waitFor("id:row:sync-u1");
});
