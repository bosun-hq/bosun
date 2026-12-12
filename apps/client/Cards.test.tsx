// Interaction cards (Desktop-Interactions, Desktop-Secret-Request, Desktop-MCP) on the fake source.
//   nsh test Cards.test.tsx
import { expect, open, test } from "nsh/test";
import type { App } from "nsh/test";
import { show } from "./testing/approvalQueue";

const start = async (thread: string): Promise<App> => {
  const app = await open("./DemoApp.tsx", { platform: "macos", width: 1440, height: 900, clock: {} });
  await app.waitFor("id:timeline");
  await app.press(`id:thread:${thread}`);
  await app.waitFor("id:thread-title");
  // The details popover is closed until the toggle opens it (#603), so nothing covers the cards' buttons.
  expect(app.shows("id:details-column")).toBe(false);
  // The cards have only just appeared (and settle for a moment): their decision buttons wait out the press delay.
  await app.wait(2000);
  return app;
};
const text = (app: App) => app.texts().join("\n");
// What raw request JSON looks like on screen: an object opening with a quoted key, a quoted value
// after a key, or the fixture's elided "…3 items…" marker.
const looksLikeJson = (app: App) => /\{\s*"|":\s*"|…\d+ items/.test(text(app));

test("question: several questions, recommended option, number keys, other, then answered", async () => {
  const app = await start("t-release");
  await app.waitFor("id:question:rel-q2");
  expect(app.shows("id:question:rel-q2 >> text:1 / 3")).toBe(true);
  expect(app.shows("id:question:rel-q2 >> text:推荐")).toBe(true);
  // Nothing picked yet: 下一题 is disabled.
  await expect(app.press("id:submit:rel-q2")).rejects.toMatchObject({ code: "ERR_NSH_TEST_DISABLED" });
  await app.press("id:option:rel-q2:1");
  // Picking moved the buttons: the answer waits out the press delay.
  await app.wait(2000);
  await app.press("id:submit:rel-q2");
  await app.waitFor("text:升级完成后要不要在群里发通知？");
  // Number keys pick an option while no text field has the focus; ⏎ submits.
  await app.keyboard.press("2");
  await app.keyboard.press("enter");
  await app.waitFor("text:预发布出问题时保留几个旧版本？");
  // The first two tabs are done; a free-text "other" answers the third.
  await app.type("id:other:rel-q2", "保留 5 个");
  // Picking moved the buttons: the answer waits out the press delay.
  await app.wait(2000);
  await app.press("id:submit:rel-q2");
  await app.waitFor("id:question:rel-q2 >> text:已回答");
  const t = text(app);
  expect(t).toContain("发预发布 v0.2.2-rc.1");
  expect(t).toContain("不用发");
  expect(t).toContain("保留 5 个");
  expect(t).toContain("你在这台 Mac 上选的");
});

test("question: answered and skipped states, raw data only on demand", async () => {
  const app = await start("t-release");
  await app.scroll("id:timeline", -2_000); // Earlier answers are above the pinned question.
  await app.waitFor("id:question:rel-q0");
  expect(app.shows("id:question:rel-q0 >> text:已回答")).toBe(true);
  expect(app.shows("id:question:rel-q0 >> text:fix/agent-update")).toBe(true);
  expect(text(app)).not.toContain("AskUserQuestion");
  await app.press("id:raw:rel-q0");
  expect(text(app)).toContain("AskUserQuestion");
  await app.scroll("id:timeline", 420); // The opened raw payload pushes the next card down.
  expect(app.shows("id:question:rel-q1 >> text:已跳过")).toBe(true);
  expect(text(app)).toContain("10 分钟没有回答，Claude 按推荐项「自动回滚到上一版」继续了。");
});

test("question: preview beside the options, multi-select, skip", async () => {
  const app = await start("t-sign");
  await app.waitFor("id:preview:sign-q1");
  // The recommended option's preview shows until something is picked.
  expect(app.shows("id:preview:sign-q1 >> text:/request.get_data/")).toBe(true);
  await app.press("id:option:sign-q1:2");
  expect(app.shows("id:preview:sign-q1 >> text:/ensure_ascii/")).toBe(true);
  // Multi-select: the button counts the picks.
  await app.press("id:option:sign-q2:1");
  await app.press("id:option:sign-q2:2");
  expect(app.shows("id:submit:sign-q2 >> text:确定（2 项）")).toBe(true);
  await app.press("id:option:sign-q2:2");
  expect(app.shows("id:submit:sign-q2 >> text:确定（1 项）")).toBe(true);
  await app.press("id:option:sign-q2:3");
  // Picking moved the buttons: the answer waits out the press delay.
  await app.wait(2000);
  await app.press("id:submit:sign-q2");
  await app.waitFor("id:question:sign-q2 >> text:已回答");
  expect(text(app)).toContain("签名校验改用原始字节、L94 日志级别改回 info");
  // Skipping goes on with the recommended option.
  // Picking moved the buttons: the answer waits out the press delay.
  await app.wait(2000);
  await app.press("id:skip:sign-q1");
  await app.waitFor("id:question:sign-q1 >> text:已跳过");
  expect(text(app)).toContain("你跳过了，Claude Code 按推荐项「读取原始请求体」继续。");
});

test("plan review: start in a mode, never above the thread's cap", async () => {
  const app = await start("t-release");
  await app.waitFor("id:plan-review:rel-pr1");
  expect(app.shows("id:plan:rel-p0 >> text:待办 · 2 / 4")).toBe(true);
  await app.press("id:plan-mode:rel-pr1");
  await app.waitFor("id:plan-start-mode:rel-pr1:自动");
  // The thread runs in 需审批: asking for 自动 starts in 需审批 (permissions only narrow).
  await app.press("id:plan-start-mode:rel-pr1:自动");
  await app.waitFor("id:plan-review:rel-pr1 >> text:/以「需审批」模式开始 ·/");
  expect(app.shows("id:plan-review:rel-pr1 >> text:已开始")).toBe(true);
});

test("a projected plan displays its full body before the desktop start action", async () => {
  const app = await open("./DemoApp.tsx", {
    platform: "macos", width: 1440, height: 900, clock: {}, host: { params: { wirePlan: "1" } },
  });
  await app.waitFor("id:timeline");
  await app.press("id:thread:t-release");
  await app.waitFor("id:plan-body:rel-pr1 >> text:Verified rollout");
  expect(app.shows("id:plan-body:rel-pr1 >> text:Retain the old image through acceptance.")).toBe(true);
  expect(app.shows("id:plan-body:rel-pr1 >> text:Check the final event.")).toBe(true);
  await app.wait(2000);
  await app.press("id:plan-start:rel-pr1");
  await app.waitFor("id:plan-review:rel-pr1 >> text:已开始");
});

test("plan review: feedback sends the plan back", async () => {
  const app = await start("t-release");
  await app.waitFor("id:plan-review:rel-pr1");
  await expect(app.press("id:plan-revise:rel-pr1")).rejects.toMatchObject({ code: "ERR_NSH_TEST_DISABLED" });
  await app.type("id:plan-feedback:rel-pr1", "先只改 pay-core，测试放到下一个 PR");
  await expect(app.press("id:plan-start:rel-pr1")).rejects.toMatchObject({ code: "ERR_NSH_TEST_DISABLED" });
  await app.press("id:plan-revise:rel-pr1");
  await app.waitFor("id:plan-review:rel-pr1 >> text:已退回");
  expect(text(app)).toContain("你的修改意见：先只改 pay-core，测试放到下一个 PR");
  // The feedback reaches the agent as the user's message.
  expect(app.shows("id:timeline >> text:先只改 pay-core，测试放到下一个 PR")).toBe(true);
});

test("approvals: file edit with diff, network, this session", async () => {
  const app = await start("t-deploy");
  await app.waitFor("id:approval:dep-ap1");
  expect(app.shows("id:approval-diff:dep-ap1 >> text:src/pay_core/sign.py")).toBe(true);
  // Four requests wait: the oldest is open, the others are rows until 显示.
  await show(app, "dep-ap2");
  expect(app.shows("id:approval:dep-ap2 >> text:/api\\.github\\.com/")).toBe(true);
  expect(app.shows("id:approval:dep-ap2 >> text:/registry\\.npmjs\\.org/")).toBe(true);
  await show(app, "dep-ap1");
  await app.wait(2000);
  await app.press("id:allow-menu:dep-ap1");
  await app.press("id:scope:dep-ap1:session");
  // A remembered scope asks first: it shows the exact action and waits for 确认.
  expect(text(app)).toContain("将记住这一个精确操作：编辑 src/pay_core/sign.py · 范围：本会话");
  await app.wait(350);
  // The confirmation has only just opened: its button waits out the press delay first.
  await app.wait(2000);
  await app.press("id:remember-confirm:dep-ap1");
  await app.waitFor("id:approval:dep-ap1 >> text:你批准了");
  expect(app.shows("id:approval:dep-ap1 >> text:修改 1 个文件")).toBe(true);
  expect(app.shows("id:approval:dep-ap1 >> text:（本会话）")).toBe(true);
  await show(app, "dep-ap2");
  await app.wait(2000);
  await app.press("id:approve:dep-ap2");
  await app.waitFor("id:approval:dep-ap2 >> text:你批准了");
  expect(app.count("id:receipt-trail:dep-ap2")).toBe(0);
});

test("approvals: MCP tool scopes; no server-wide trust for a tool that writes", async () => {
  const app = await start("t-deploy");
  await app.waitFor("id:approval:dep-ap1");
  await show(app, "dep-ap3");
  expect(app.shows("id:tool-args:dep-ap3 >> text:production")).toBe(true);
  await app.wait(2000);
  await app.press("id:allow-menu:dep-ap3");
  expect(app.shows("id:scope:dep-ap3:session")).toBe(true);
  expect(app.shows("id:scope:dep-ap3:machine")).toBe(true);
  expect(app.shows("id:scope:dep-ap3:server_readonly")).toBe(false);
  // A read-only tool offers all three.
  await show(app, "dep-ap4");
  await app.wait(2000);
  await app.press("id:allow-menu:dep-ap4");
  expect(app.shows("id:scope:dep-ap4:server_readonly >> text:信任 berth 的所有只读工具")).toBe(true);
  await app.press("id:scope:dep-ap4:machine");
  // The exact bound action is shown first; confirming sends the approval with the machine scope.
  expect(text(app)).toContain('将记住这一个精确操作：调用 berth.list_logs {"service":"relay","tail":200} · 范围：这台机器');
  await app.wait(350);
  // The confirmation has only just opened: its button waits out the press delay first.
  await app.wait(2000);
  await app.press("id:remember-confirm:dep-ap4");
  await app.waitFor("id:approval:dep-ap4 >> text:你批准了");
  expect(app.shows("id:approval:dep-ap4 >> text:berth · list_logs")).toBe(true);
  expect(app.shows("id:approval:dep-ap4 >> text:（始终 · 这台机器）")).toBe(true);
  // Raw parameters only on demand.
  await show(app, "dep-ap3");
  expect(text(app)).not.toContain('"strategy":"recreate"');
  await app.press("id:raw:dep-ap3");
  expect(text(app)).toContain('"strategy":"recreate"');
});

test("approvals: decline an MCP tool with feedback", async () => {
  const app = await start("t-deploy");
  await show(app, "dep-ap3");
  await app.waitFor("id:deny-feedback:dep-ap3");
  await app.type("id:deny-feedback:dep-ap3", "先部署到 staging");
  await app.submit("id:deny-feedback:dep-ap3");
  await app.waitFor("id:approval:dep-ap3 >> text:你拒绝了");
  expect(app.shows("id:approval:dep-ap3 >> text:你的回复：先部署到 staging")).toBe(true);
  expect(app.shows("id:timeline >> text:先部署到 staging")).toBe(true);
});

test("tool calls: failed ones open, others open on press", async () => {
  const app = await start("t-release");
  await app.scroll("id:timeline", -2_000);
  await app.waitFor("id:tools:rel-t1");
  expect(app.shows("id:call-output:rel-t1:c3 >> text:curl: (7) Failed to connect to pay.example port 443")).toBe(true);
  expect(app.shows("id:call-output:rel-t1:c1")).toBe(false);
  await app.press("id:call:rel-t1:c1");
  expect(app.shows("id:call-output:rel-t1:c1")).toBe(true);
  await app.press("id:call:rel-t1:c3");
  expect(app.shows("id:call-output:rel-t1:c3")).toBe(false);
});

test("notices: status and error lines; no button without something to do", async () => {
  const app = await start("t-dsh");
  await app.waitFor("id:notice:dsh-n6");
  expect(text(app)).toContain("正在重连中继…");
  await app.scroll("id:timeline", -2_000); // the earlier notices
  const t = text(app);
  for (const s of ["Claude 用量已到上限", "dev-vm 上的 Codex 未登录", "MacBook Pro 离线 · 最后在线 2 小时前", "已中断 · 你在 15:31 停止了这次运行", "上下文已压缩"]) {
    expect(t).toContain(s);
  }
  // Switching account, reassigning, the login steps and the compaction summary have no command
  // behind them yet, so the notices carry no button or link for them; 取消排队 needs a queue.
  for (const s of ["换到账号 2", "改派给 Codex", "查看步骤", "查看摘要", "取消排队"]) {
    expect(t).not.toContain(s);
  }
});

test("notices: 取消排队 appears with queued messages and drops them", async () => {
  const app = await start("t-dsh");
  await app.waitFor("id:notice:dsh-n6");
  await app.type("id:composer", "先看日志");
  await app.submit("id:composer");
  await app.waitFor("id:streaming");
  // The fake's replies are short, so several messages keep the queue non-empty while the timeline
  // scrolls back to the notice (the button only exists while something waits in the queue).
  for (const next of ["再看截图", "再看日志", "再看配置", "再看结论"]) {
    await app.type("id:composer", next);
    await app.keyboard.press("mod+enter");
  }
  await app.waitFor("id:queued");
  await app.scroll("id:timeline", -5_000);
  await app.waitFor("id:notice-action:dsh-n3");
  expect(app.shows("id:notice:dsh-n3 >> text:取消排队")).toBe(true);
  await app.press("id:notice-action:dsh-n3");
  await app.waitFor("id:queued", { state: "gone" });
  expect(app.shows("id:notice-action:dsh-n3")).toBe(false);
});

test("raw JSON stays behind 查看原始数据: question, plan, tool calls", async () => {
  const app = await start("t-release");
  await app.waitFor("id:plan-review:rel-pr1");
  expect(looksLikeJson(app)).toBe(false);
  await app.scroll("id:timeline", -2_000); // Earlier answers are above the pinned question.
  await app.waitFor("id:question:rel-q0");
  await app.waitFor("id:tools:rel-t1");
  expect(looksLikeJson(app)).toBe(false);
  expect(text(app)).toContain("查看原始数据");
  await app.press("id:raw:rel-q0");
  expect(looksLikeJson(app)).toBe(true);
  await app.press("id:raw:rel-q0");
  expect(looksLikeJson(app)).toBe(false);
});

test("raw JSON stays behind 查看原始参数: file edit, network and MCP approvals", async () => {
  const app = await start("t-deploy");
  await app.waitFor("id:approval:dep-ap1");
  await show(app, "dep-ap3");
  expect(looksLikeJson(app)).toBe(false);
  expect(app.shows("id:approval:dep-ap3 >> text:查看原始参数")).toBe(true);
  await app.press("id:raw:dep-ap3");
  expect(looksLikeJson(app)).toBe(true);
});

test("question: several questions have 上一题 and 下一题, 跳过 only on the last", async () => {
  const app = await start("t-release");
  await app.waitFor("id:question:rel-q2");
  expect(app.shows("id:skip:rel-q2")).toBe(false);
  await app.press("id:option:rel-q2:1");
  // Picking moved the buttons: the answer waits out the press delay.
  await app.wait(2000);
  await app.press("id:submit:rel-q2");
  await app.waitFor("id:qprev:rel-q2");
  expect(app.shows("id:skip:rel-q2")).toBe(false);
  await app.keyboard.press("2");
  await app.keyboard.press("enter");
  await app.waitFor("id:skip:rel-q2");
});

test("secret: masked input, saved via the broker, value never shown, delete", async () => {
  const app = await start("t-dsh");
  await app.waitFor("id:secret:dsh-s1");
  expect(app.shows("id:secret:dsh-s1 >> text:等你填写")).toBe(true);
  expect(app.shows("id:secret:dsh-s1 >> text:/由 bosund 代为调用 api.deepseek.com/")).toBe(true);
  await expect(app.press("id:secret-save:dsh-s1")).rejects.toMatchObject({ code: "ERR_NSH_TEST_DISABLED" });
  await app.type("id:secret-input:dsh-s1", "sk-test-0000");
  await app.press("id:secret-save:dsh-s1");
  await app.waitFor("id:secret:dsh-s1 >> text:已保存");
  expect(text(app)).toContain("已加密送达 dev-vm · 由你的 Mac 签名");
  expect(text(app)).toContain("代为调用 · api.deepseek.com");
  expect(text(app)).toContain("24 小时后删除");
  expect(text(app)).not.toContain("sk-test-0000");
  expect(app.shows("id:secret-delete:dsh-s1 >> text:立即删除")).toBe(true);
  // The value left the card with the save: no input, nothing typed shown anywhere.
  expect(app.shows("id:secret-input:dsh-s1")).toBe(false);
  await app.press("id:secret-delete:dsh-s1");
  await app.waitFor("id:secret:dsh-s1 >> text:/已从 dev-vm 的 bosund 内存中删除/");
  // The expired request from earlier in the thread.
  expect(app.shows("id:secret:dsh-s0 >> text:已过期")).toBe(true);
  // Nothing in the protocol re-requests a secret, so the expired card has no button for it.
  expect(app.shows("id:secret:dsh-s0 >> text:重新请求")).toBe(false);
  expect(app.shows("id:secret:dsh-s0 >> role:button")).toBe(false);
});

test("secret: broker or file; the broker is preselected; decline", async () => {
  const app = await start("t-dsh");
  await app.waitFor("id:secret-deliveries:dsh-s1");
  expect(app.count("id:secret-deliveries:dsh-s1 >> role:radio")).toBe(2);
  expect(app.shows("id:secret-delivery:dsh-s1:runtime_login")).toBe(false);
  expect(app.shows("id:secret-chosen:dsh-s1:use")).toBe(true);
  await app.press("id:secret-delivery:dsh-s1:file");
  expect(app.shows("id:secret-chosen:dsh-s1:file")).toBe(true);
  expect(app.shows("id:secret-chosen:dsh-s1:use")).toBe(false);
  expect(app.shows("id:secret:dsh-s1 >> text:/存成本机私密文件.*都能读到/")).toBe(true);
  await app.press("id:secret-delivery:dsh-s1:use");
  expect(app.shows("id:secret:dsh-s1 >> text:/值只在 bosund 内存里/")).toBe(true);
  await app.press("id:secret-decline:dsh-s1");
  await app.waitFor("id:secret:dsh-s1 >> text:已拒绝");
  expect(text(app)).toContain("Codex 收到「用户拒绝提供」");
});

test("secret: a typed value does not survive leaving the thread", async () => {
  const app = await start("t-dsh");
  await app.waitFor("id:secret-input:dsh-s1");
  await app.type("id:secret-input:dsh-s1", "sk-left-behind");
  await app.press("id:thread:t-pay");
  await app.waitFor("id:approve:pay-ap1");
  await app.press("id:thread:t-dsh");
  await app.waitFor("id:secret-input:dsh-s1");
  expect(app.value("id:secret-input:dsh-s1")).toBe("");
});

test("secret: all three offered; a runtime login warns, then leaves no expiry or delete", async () => {
  const app = await start("t-dsh");
  await app.waitFor("id:secret-deliveries:dsh-s2");
  expect(app.count("id:secret-deliveries:dsh-s2 >> role:radio")).toBe(3);
  expect(app.shows("id:secret-chosen:dsh-s2:use")).toBe(true);
  await app.press("id:secret-delivery:dsh-s2:runtime_login");
  expect(app.shows("id:secret:dsh-s2 >> text:/需在 Codex 中退出登录才能清除.*同一用户运行的工具都能读到/")).toBe(true);
  await app.type("id:secret-input:dsh-s2", "sk-login-0000");
  await app.press("id:secret-save:dsh-s2");
  await app.waitFor("id:secret:dsh-s2 >> text:已保存");
  expect(app.shows("id:secret:dsh-s2 >> text:已交给 Codex 保存，需在 Codex 中退出登录才能清除")).toBe(true);
  expect(app.shows("id:secret-delete:dsh-s2")).toBe(false);
  expect(app.shows("id:secret:dsh-s2 >> text:/小时后删除/")).toBe(false);
  expect(text(app)).not.toContain("sk-login-0000");
});

test("secret: a file-only request requires explicit delivery and the saved file can be deleted", async () => {
  const app = await start("t-dsh");
  await app.waitFor("id:secret-input:dsh-s3");
  await app.waitFor("id:secret-delivery:dsh-s3:file");
  expect(app.count("id:secret-deliveries:dsh-s3 >> role:radio")).toBe(1);
  expect(app.shows("id:secret-chosen:dsh-s3:file")).toBe(false);
  await app.type("id:secret-input:dsh-s3", "passphrase-0000");
  await expect(app.press("id:secret-save:dsh-s3")).rejects.toMatchObject({ code: "ERR_NSH_TEST_DISABLED" });
  await app.press("id:secret-delivery:dsh-s3:file");
  expect(app.shows("id:secret:dsh-s3 >> text:/存成本机私密文件.*都能读到/")).toBe(true);
  await app.press("id:secret-save:dsh-s3");
  await app.waitFor("id:secret:dsh-s3 >> text:已保存");
  expect(app.shows("id:secret:dsh-s3 >> text:1 小时后删除")).toBe(true);
  await app.press("id:secret-delete:dsh-s3");
  await app.waitFor("id:secret:dsh-s3 >> text:/已删除 dev-vm 上的文件/");
});

test("secret: a typed value is forgotten when leaving for another page", async () => {
  const app = await start("t-dsh");
  await app.waitFor("id:secret-input:dsh-s1");
  await app.type("id:secret-input:dsh-s1", "sk-left-for-usage");
  await app.press("id:nav-usage");
  await app.waitFor("id:usage-view");
  await app.press("id:thread:t-dsh");
  await app.waitFor("id:secret-input:dsh-s1");
  expect(app.value("id:secret-input:dsh-s1")).toBe("");
});
