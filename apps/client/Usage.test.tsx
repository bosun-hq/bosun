// The usage pages (#53) and the usage-limit UI (#116) in the app, headless, on a manual clock:
//   nsh test Usage.test.tsx
import { expect, open, test } from "nsh/test";
import type { App } from "nsh/test";

const HOUR = 3_600_000;

const start = async (storage?: Record<string, string>): Promise<App> => {
  const app = await open("./DemoApp.tsx", { platform: "macos", width: 1440, height: 900, clock: {}, storage });
  await app.waitFor("id:timeline");
  return app;
};

const text = (app: App) => app.texts().join("\n");

const openThread = async (app: App, id: string, marker: string) => {
  await app.press(`id:thread:${id}`);
  await app.waitFor(marker);
  // The details popover is closed until the toggle opens it (#603), so it does not cover the cards.
  expect(app.shows("id:details-column")).toBe(false);
};

const board = () => open("./testing/UsageBoardApp.tsx", { platform: "macos", width: 1440, height: 980, clock: {} });

test("usage page shows reported totals, runtime bars and detail table", async () => {
  const app = await board();
  await app.waitFor("id:usage-cost");
  for (const id of ["usage-machine", "usage-runtime", "usage-account", "usage-range:30d", "usage-tab:cost", "usage-refresh", "usage-close"]) {
    expect(app.shows(`id:${id}`)).toBe(true);
  }
  for (const label of ["总费用", "处理的 token", "每天费用", "运行时", "明细", "US$"]) expect(text(app)).toContain(label);
  expect(text(app)).toContain("部分请求缺少价格");
  expect(app.shows("id:by-runtime:Claude Code")).toBe(true);
  expect(app.shows("id:by-runtime:Codex")).toBe(true);
  await app.hover("id:usage-col:29");
  await app.waitFor("id:usage-tooltip");
  expect(app.shows("id:usage-tooltip >> text:Claude Code")).toBe(true);
  await app.press("id:usage-detail:day");
  expect(app.shows("id:usage-detail:row:2026-11-25")).toBe(true);
  await app.press("id:usage-range:7d");
  await app.waitFor("id:usage-col:6");
  expect(app.shows("id:usage-col:7")).toBe(false);
  await app.press("id:usage-tab:tokens");
  await app.waitFor("id:usage-tokens");
  expect(text(app)).toContain("每天 token");
  await app.press("id:usage-machine");
  await app.press("id:usage-machine:mbp");
  await app.waitFor("id:usage-machine >> text:MacBook Pro");
  await app.press("id:usage-detail:machine");
  expect(app.shows("id:usage-detail:row:mac-mini")).toBe(false);
  expect(app.shows("id:usage-detail:row:mbp")).toBe(true);
});

test("limits page shows sealed account quotas and their observation time", async () => {
  const app = await board();
  await app.press("id:usage-tab:limits");
  const weekly = "id:quota-account:use_aaaaaaaaaaaaaaaaaaaaaaaaaa:weekly";
  await app.waitFor(weekly);
  expect(app.shows("id:usage-range:30d")).toBe(false);
  expect(app.shows(`${weekly} >> text:/剩余 7%/`)).toBe(true);
  const labels = text(app);
  expect(labels).toContain("剩余 96%");
  expect(labels.indexOf("剩余 7%")).toBeLessThan(labels.indexOf("剩余 96%"));
  // The board has no observation line: it appears only for an old or undated figure.
  expect(app.shows(`${weekly} >> text:/更新于/`)).toBe(false);
  expect(app.shows("text:2 台机器共用 1 个账号")).toBe(true);
  await app.press("id:usage-runtime");
  await app.press("id:usage-runtime:Codex");
  await app.waitFor("id:usage-runtime >> text:Codex");
  expect(app.shows("id:quota-runtime:Claude Code")).toBe(false);
});

test("usage tabs carry the board's names; the limit settings live in Settings → 聊天 and change what the strip does", async () => {
  const app = await start();
  await app.press("id:nav-usage");
  await app.waitFor("id:usage-history-unavailable");
  for (const [id, label] of [["cost", "费用"], ["tokens", "token"], ["limits", "限制"]]) {
    expect(app.shows(`id:usage-tab:${id} >> text:${label}`)).toBe(true);
  }
  for (const label of ["24 小时", "7 天", "30 天", "90 天"]) expect(text(app)).toContain(label);
  expect(app.shows("id:usage-limit-settings")).toBe(false);
  await app.press("id:usage-tab:limits");
  await app.waitFor("id:usage-tab:limits");
  expect(app.shows("id:usage-limit-settings")).toBe(false);
  await app.press("id:usage-close");
  await app.press("id:settings");
  await app.waitFor("id:usage-limit-settings");
  for (const s of ["达到用量上限时", "询问我（显示用量条，不自动做任何事）", "重置后自动继续（12 小时内重置的）", "子任务也照此处理", "用量到 90% 时提醒", "不提供「自动改派」"]) {
    expect(text(app)).toContain(s);
  }
  await app.press("id:limit-setting:remind");
  await app.press("id:limit-setting:auto");
  await app.press("id:chat-settings-close");
  await app.waitFor("id:limit-strip:near");
});

test("A2 → A3: limited thread queues, schedules auto-continue, continues at the reset", async () => {
  const app = await start();
  await openThread(app, "t-lim-sign", "id:limit-strip:limited");
  expect(text(app)).toContain("已达到 Claude 用量上限");
  expect(text(app)).toContain("18:00 重置（1 小时 20 分钟后）");
  expect(app.shows("label:排队发送")).toBe(true);
  expect(text(app)).not.toContain("已达用量上限 · ↵ 排队");
  // The board's strip has no observation line; a pause's own time lives in the timeline notice.
  expect(text(app)).not.toContain("更新于");
  expect(text(app)).not.toContain("更新时间未知");
  // Sends queue: chips on the composer, nothing in the timeline.
  await app.type("id:composer", "顺便把 L94 的日志级别也看下");
  await app.submit("id:composer");
  await app.waitFor("id:limit-queued:0 >> text:排队 1 · 顺便把 L94 的日志级别也看下");
  expect(app.shows("id:streaming")).toBe(false);
  // 重置后自动继续 → A3.
  await app.press("id:strip-auto");
  await app.waitFor("id:limit-strip:scheduled");
  expect(text(app)).toContain("18:00 自动继续");
  expect(text(app)).toContain("先发「继续」，再发排队的 1 条 · 由 Mac mini 执行");
  expect(text(app)).not.toContain("更新于");
  expect(text(app)).toContain("16:19 因 Claude 用量上限暂停 · 已排定 18:00 自动继续");
  // 现在重试 too early; 取消自动继续 goes back to A2.
  await app.press("id:strip-retry");
  await app.waitFor("text:仍未重置，18:00 再试");
  await app.press("id:strip-cancel");
  await app.waitFor("id:limit-strip:limited");
  await app.press("id:strip-auto");
  await app.waitFor("id:limit-strip:scheduled");
  // The reset: the divider, the continue reply, then the queued message.
  await app.clock!.fastForward(1.5 * HOUR);
  await app.waitFor("text:18:00 · 用量已重置，自动继续");
  await app.waitFor("text:/^继续。复现用例已加在/", { timeout: 15_000 });
  await app.waitFor("text:顺便把 L94 的日志级别也看下", { timeout: 15_000 });
  expect(app.shows("id:limit-strip:scheduled")).toBe(false);
  // The thread runs again; only its paused subtask (not scheduled) still counts in the sidebar.
  expect(app.shows("id:limit-mark:t-lim-sign >> text:1 暂停")).toBe(true);
});

test("A4: still limited after the reset, auto-continue postponed", async () => {
  const app = await start();
  await openThread(app, "t-lim-relay", "id:limit-strip:postponed");
  expect(text(app)).toContain("每周上限仍未重置");
  expect(text(app)).toContain("周五 18:00 · 自动继续已顺延");
  expect(text(app)).toContain("16:00 每周上限仍未重置 · 自动继续顺延到 周五 18:00");
  expect(app.shows("id:strip-switch")).toBe(true);
  expect(text(app)).not.toContain("更新于");
  await app.press("id:strip-cancel");
  await app.waitFor("id:limit-strip:limited");
});

test("A1: the 90 % reminder, dismissable", async () => {
  const app = await start({ "bosun.settings.chat.usageLimit": JSON.stringify({ onLimit: "ask", subtasks: true, remind: true }) });
  await app.waitFor("id:limit-strip:near");
  expect(text(app)).toContain("Claude 本周已用 93%");
  expect(text(app)).toContain("周一 09:00 重置");
  expect(app.shows("label:发送")).toBe(true); // not gated
  // A fresh reading draws no age, as on the board.
  expect(app.shows("id:limit-strip:near >> text:/更新/")).toBe(false);
  await app.press("id:strip-dismiss");
  await app.waitFor("id:limit-strip:near", { state: "gone" });
  // 查看用量 goes to the limits tab.
});

test("A1: a reading that has gone stale says how old it is", async () => {
  const app = await start({ "bosun.settings.chat.usageLimit": JSON.stringify({ onLimit: "ask", subtasks: true, remind: true }) });
  await app.waitFor("id:limit-strip:near");
  expect(app.shows("id:limit-strip:near >> text:/更新/")).toBe(false);
  await app.clock!.fastForward(HOUR);
  await app.waitFor("id:limit-strip:near >> text:/更新于 16:35/");
});

test("timeline: the amber notice with details, and a real failure in red", async () => {
  const app = await start();
  await openThread(app, "t-lim-sign", "id:limit-notice:lim-n1");
  expect(app.viewStyle("id:limit-notice:lim-n1")?.backgroundColor).toBe("#fff6e5ff");
  expect(app.viewStyle("id:run-failure:lim-f1")?.backgroundColor).toBe("#fdeeedff");
  expect(text(app)).toContain("15:52 运行失败 · 模型服务返回 500");
  expect(app.shows("id:notice-body:lim-n1")).toBe(false);
  await app.press("id:notice-details:lim-n1");
  await app.waitFor("id:notice-body:lim-n1");
  for (const s of ["Claude · 账号 2 · Pro", "Mac mini", "会话（5 小时） · 18:00 重置", "本线程 1 个子任务 · 其他线程 1 个", "You've hit your limit · resets 6pm"]) {
    expect(app.shows(`id:notice-body:lim-n1 >> text:${s}`)).toBe(true);
  }
});

test("subtasks: C1 paused → C2 scheduled, C3 long reset, C5 group with bulk actions and the waiting footer", async () => {
  const app = await start();
  await openThread(app, "t-lim-sign", "id:subtask:lim-st1");
  expect(app.shows("id:subtask-state:lim-st1 >> text:已暂停")).toBe(true);
  expect(app.shows("id:subtask:lim-st1 >> text:/更新于/")).toBe(false);
  expect(text(app)).toContain("Claude 用量已达上限，18:00 重置。子会话已保存，可以到点接着做。");
  await app.press("id:resume:lim-st1");
  await app.waitFor("id:subtask-state:lim-st1 >> text:18:00 继续");
  expect(text(app)).toContain("到点由 Mac mini 接着原会话继续，你不用在线。");
  await app.press("id:unschedule:lim-st1");
  await app.waitFor("id:subtask-state:lim-st1 >> text:已暂停");

  await openThread(app, "t-lim-multi", "id:limit-group:mac-mini|cl-2|five_hour");
  // C3: a reset more than 12 hours away puts 改派到… first.
  expect(app.shows("id:reassign:m-st8 >> text:改派到…")).toBe(true);
  expect(app.shows("id:resume:m-st8 >> text:周五继续")).toBe(true);
  expect(text(app)).toContain("dev-vm 上的 Claude 达到每周上限，周五 18:00 重置。等这么久不划算，建议改派。");
  expect(app.shows("id:subtask:m-st8 >> text:/更新于/")).toBe(false);
  // C5: one card for the four, the paused counted apart in the footer.
  expect(text(app)).toContain("4 个子任务因 Claude 用量暂停");
  expect(app.shows("id:subtask:m-st4")).toBe(false);
  expect(app.shows("id:group-state:m-st6 >> text:18:00 继续")).toBe(true);
  expect(app.shows("id:waiting-footer >> text:等待 8 个子任务 · 3 个运行中 · 5 个因用量暂停")).toBe(true);
  await app.press("id:group-resume");
  for (const id of ["m-st4", "m-st5", "m-st6", "m-st7"]) await app.waitFor(`id:group-state:${id} >> text:18:00 继续`);
  expect(app.shows("id:group-unschedule")).toBe(true);
  // Sidebar: the paused count, and a paused thread's reset time.
  expect(app.shows("id:limit-mark:t-lim-multi >> text:5 暂停")).toBe(true);
  expect(app.shows("id:limit-mark:t-lim-sign >> text:18:00")).toBe(true);
  expect(app.shows("label:因用量暂停，18:00重置")).toBe(true);
});

test("the waiting footer's 详情 opens the details card as asked for by a press, and it stays in a narrow window", async () => {
  const app = await start();
  await openThread(app, "t-lim-multi", "id:limit-group:mac-mini|cl-2|five_hour");
  expect(app.shows("id:details-column")).toBe(false);
  await app.press("id:waiting-details");
  await app.waitFor("id:details-column");
  expect(app.shows("id:details-scrim")).toBe(false);
  // Asked for this session: with no room beside the column it becomes an overlay instead of being dismissed.
  await app.setViewport(960, 700);
  await app.waitFor("id:details-scrim");
  expect(app.shows("id:details-column")).toBe(true);
});

test("C6: the reassign picker disables limited accounts and reassigns to an open one", async () => {
  const app = await start();
  await openThread(app, "t-lim-multi", "id:subtask:m-st8");
  await app.press("id:reassign:m-st8");
  await app.waitFor("id:reassign-picker");
  expect(app.shows("id:pick:mac-mini|cl-2 >> text:已达上限 · 18:00")).toBe(true);
  expect(app.shows("id:pick:dev-vm|cl-3 >> text:已达上限 · 周五 18:00")).toBe(true);
  // A limited option stays in the list but takes no press.
  expect(app.enabled("id:pick:mac-mini|cl-2")).toBe(false);
  expect(app.enabled("id:pick:dev-vm|cl-3")).toBe(false);
  expect(app.enabled("id:pick:dev-vm|cx-1")).toBe(true);
  await expect(app.press("id:pick:mac-mini|cl-2")).rejects.toThrow("disabled");
  expect(app.shows("id:subtask-state:m-st8 >> text:已暂停")).toBe(true);
  expect(app.shows("label:改派到 dev-vm · Codex，剩 64%")).toBe(true);
  await app.press("id:pick:dev-vm|cx-1");
  await app.waitFor("id:subtask-state:m-st8 >> text:运行中");
  expect(app.shows("id:reassign-picker")).toBe(false);
  expect(text(app)).toContain("子任务 · dev-vm · Codex");
  // The group's 全部改派到… opens the same list for all four.
  await app.press("id:group-reassign");
  await app.waitFor("id:reassign-picker >> text:改派 4 个子任务到");
});

test("windowed usage timeline reveals a searched attempt in its group and pages on raw records", async () => {
  const app = await open("./UsagePagingTestApp.tsx", { platform: "macos", width: 1440, height: 900, clock: {} });
  await app.waitFor("id:timeline");
  await openThread(app, "t-lim-multi", "text:Usage history 239");
  expect(app.shows("id:group-row:m-st5")).toBe(false);
  await app.keyboard.press("mod+f");
  await app.type("id:thread-find", "Review and verify PR #105 SQLite");
  await app.waitFor("id:match:t-lim-multi:m-st5");
  await app.press("id:match:t-lim-multi:m-st5");
  await app.waitFor("id:group-row:m-st5");
  expect(app.viewStyle("id:group-row:m-st5")?.backgroundColor).toBe("#60000008");
  expect(app.shows("id:group-row:m-st7")).toBe(false);
  expect(app.shows("id:waiting-footer >> text:等待 8 个子任务 · 3 个运行中 · 5 个因用量暂停")).toBe(true);

  await app.press("id:load-older");
  await app.waitFor("id:load-older", { state: "gone" });
  await app.press("id:load-newer");
  await app.waitFor("id:group-row:m-st7");
  expect(app.viewStyle("id:group-row:m-st5")?.backgroundColor).toBe("#60000008");
  await app.press("id:jump-latest");
  await app.waitFor("text:Usage history 239");
  expect(app.shows("id:load-newer")).toBe(false);
});
