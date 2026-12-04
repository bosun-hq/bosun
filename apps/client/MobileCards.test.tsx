// The iPhone conversation cards (Mobile-Thread's subtask card, Mobile-Secret-Request, and the phone versions of Desktop-Interactions and
// Desktop-Subtask-States) on the fake source at 390x844. Headless: `nsh test MobileCards.test.tsx`.
import { expect, open, test } from "nsh/test";
import type { App } from "nsh/test";
import { touchTargets, undersized } from "./testing/touch";
import { subtaskBoardStates } from "./testing/task-card-fixtures";

const phone = { platform: "ios", width: 390, height: 844, safeArea: { top: 47, right: 0, bottom: 34, left: 0 } } as const;
const start = async (params: Record<string, string>, scheme: "light" | "dark" = "light"): Promise<App> => {
  const app = await open("./testing/MobileCardsApp.tsx", { ...phone, host: { params } });
  if (scheme === "dark") await app.setColorScheme("dark");
  await app.waitFor("id:cards");
  return app;
};
const text = (app: App) => app.texts().join("\n");
const disabled = { code: "ERR_NSH_TEST_DISABLED" };

test("the subtask card of Mobile-Thread: header, command, reason, 批准一次 / 拒绝 pills, foot row", async () => {
  const app = await start({ only: "pay-st1" });
  await app.waitFor("id:subtask:pay-st1");
  expect(app.shows("id:subtask:pay-st1 >> text:子任务 · dev-vm · Codex")).toBe(true);
  expect(app.shows("id:subtask-state:pay-st1 >> text:等你批准")).toBe(true);
  expect(app.shows("id:subtask:pay-st1 >> text:想在 ~/src/pay-core 执行：")).toBe(true);
  expect(app.shows("id:subtask:pay-st1 >> text:pip install -e . && pytest tests/test_sign.py")).toBe(true);
  expect(app.shows("id:subtask:pay-st1 >> text:原因：需要先安装当前包才能跑测试")).toBe(true);
  expect(app.shows("id:approve:pay-st1 >> text:批准一次")).toBe(true);
  expect(app.shows("id:decline:pay-st1 >> text:拒绝")).toBe(true);
  expect(app.shows("id:open:pay-st1 >> text:打开子会话")).toBe(true);
  expect(app.shows("id:open:pay-st1 >> text:运行 2:14")).toBe(true);
  // Two pills side by side, one foot row, nothing else takes a press.
  expect(app.count("id:subtask:pay-st1 >> role:button")).toBe(2);
});

test("批准一次 on the subtask card approves through the store, and the card goes on running", async () => {
  const app = await start({ only: "pay-st1" });
  await app.wait(2000);
  await app.press("id:approve:pay-st1");
  await app.waitFor("id:subtask-state:pay-st1 >> text:运行中");
  expect(app.shows("id:approve:pay-st1")).toBe(false);
  expect(app.shows("id:decline:pay-st1")).toBe(false);
});

test("拒绝 on the subtask card declines it", async () => {
  const app = await start({ only: "pay-st1" });
  await app.wait(2000);
  await app.press("id:decline:pay-st1");
  await app.waitFor("id:subtask-state:pay-st1 >> text:已拒绝");
  expect(app.shows("id:subtask:pay-st1 >> text:/你拒绝了/")).toBe(true);
});

test("打开子会话 hands the child thread to the thread page", async () => {
  const app = await start({ only: "pay-st1" });
  await app.press("id:open:pay-st1");
  await app.waitFor("text:/^opened:/");
});

test("every state of Desktop-Subtask-States draws its badge and only controls with a handler", async () => {
  const app = await start({ states: "1", only: subtaskBoardStates.map(({ id }) => `s_${id}`).join(",") });
  for (const { id, badge, buttons } of subtaskBoardStates) {
    await app.waitFor(`id:subtask:s_${id}`);
    expect(app.shows(`id:subtask-state:s_${id} >> text:${badge}`)).toBe(true);
    expect(app.count(`id:subtask:s_${id} >> role:button`)).toBe(buttons);
  }
  // A control a client has no command for is never drawn.
  for (const label of ["改派", "取消", "停止", "重试", "继续等待", "查看登录步骤", "查看错误详情"]) {
    expect(app.shows(`text:${label}`)).toBe(false);
  }
});

test("a subtask waiting for input is answered on the card with a device-signed reply", async () => {
  const app = await start({ states: "1", only: "s_waiting_input" });
  await app.waitFor("id:reply-input:s_waiting_input");
  await expect(app.press("id:reply:s_waiting_input")).rejects.toMatchObject(disabled);
  await app.type("id:reply-input:s_waiting_input", "同意，用 Magpie 路由完成测试");
  await app.press("id:reply:s_waiting_input");
  await app.waitFor("id:subtask:s_waiting_input >> text:/你回复：同意，用 Magpie 路由完成测试/");
  expect(text(app)).toContain("由你的设备签名发出");
});

test("the approval card: command, reason, 批准一次 and 拒绝 decide through the store with the device's signature", async () => {
  const app = await start({ only: "pay-ap1" });
  await app.waitFor("id:approval:pay-ap1");
  expect(app.shows("id:approval:pay-ap1 >> text:需要批准 · Claude Code")).toBe(true);
  expect(app.shows("id:approval:pay-ap1 >> text:等你批准")).toBe(true);
  expect(app.shows("id:approval:pay-ap1 >> text:bun test test/callback.test.ts")).toBe(true);
  expect(app.shows("id:approval:pay-ap1 >> text:原因：在本机复现带中文商品名的回调请求")).toBe(true);
  await app.wait(2000);
  await app.press("id:approve:pay-ap1");
  await app.waitFor("id:approval:pay-ap1 >> text:/已批准 · 运行 bun test/");
  // Decided, it is one quiet line: no pill is left to press.
  expect(app.shows("id:approve:pay-ap1")).toBe(false);
  expect(app.shows("id:decline:pay-ap1")).toBe(false);
});

test("the approval card: file edit with its diff, network endpoints, and 拒绝", async () => {
  const app = await start({ thread: "t-deploy", only: "dep-ap1,dep-ap2,dep-ap3,dep-ap4" });
  await app.waitFor("id:approval:dep-ap1");
  expect(app.shows("id:approval-diff:dep-ap1 >> text:src/pay_core/sign.py")).toBe(true);
  expect(app.shows("id:approval:dep-ap2 >> text:/api.github.com/")).toBe(true);
  expect(app.shows("id:approval:dep-ap2 >> text:/registry.npmjs.org/")).toBe(true);
  expect(app.shows("id:approval:dep-ap3 >> text:berth · deploy")).toBe(true);
  await app.wait(2000);
  await app.press("id:decline:dep-ap2");
  await app.waitFor("id:approval:dep-ap2 >> text:/已拒绝/");
  expect(app.shows("id:approve:dep-ap2")).toBe(false);
});

test("a remembered scope shows the exact bound action first and sends only on 确认", async () => {
  const app = await start({ thread: "t-deploy", only: "dep-ap1,dep-ap3" });
  await app.waitFor("id:allow-session:dep-ap1");
  await app.wait(2000);
  await app.press("id:allow-session:dep-ap1");
  expect(text(app)).toContain("将记住这一个精确操作：编辑 src/pay_core/sign.py · 范围：本会话");
  // Asking sent nothing.
  expect(app.shows("id:approve:dep-ap1")).toBe(true);
  await app.press("id:remember-cancel:dep-ap1");
  expect(app.shows("id:remember:dep-ap1")).toBe(false);
  await app.wait(2000);
  await app.press("id:allow-session:dep-ap1");
  await app.wait(350);
  // The confirmation has only just opened: its button waits out the press delay first.
  await app.wait(2000);
  await app.press("id:remember-confirm:dep-ap1");
  await app.waitFor("id:approval:dep-ap1 >> text:/已批准 · 修改 1 个文件 · 本会话/");
});

test("an MCP tool is declined with feedback, and its raw parameters stay behind a row", async () => {
  const app = await start({ thread: "t-deploy", only: "dep-ap3" });
  await app.waitFor("id:deny-feedback:dep-ap3");
  expect(text(app)).not.toContain('"strategy":"recreate"');
  await app.press("id:raw:dep-ap3");
  expect(text(app)).toContain('"strategy":"recreate"');
  await app.type("id:deny-feedback:dep-ap3", "先部署到 staging");
  await app.wait(2000);
  await app.submit("id:deny-feedback:dep-ap3");
  await app.waitFor("id:approval:dep-ap3 >> text:/已拒绝并回复/");
  expect(app.shows("id:approval:dep-ap3 >> text:你的回复：先部署到 staging")).toBe(true);
});

test("the secret card of Mobile-Secret-Request: copy, secure field, 安全保存 / 拒绝, and no 面容 ID it cannot check", async () => {
  const app = await start({ thread: "t-dsh", only: "dsh-s1" });
  await app.waitFor("id:secret:dsh-s1");
  expect(app.shows("id:secret:dsh-s1 >> text:需要密钥 · Codex")).toBe(true);
  expect(app.shows("id:secret:dsh-s1 >> text:等你填写")).toBe(true);
  expect(app.shows("id:secret:dsh-s1 >> text:DeepSeek API key")).toBe(true);
  expect(app.shows("id:secret-url:dsh-s1 >> text:打开 platform.deepseek.com ↗")).toBe(true);
  expect(app.shows("id:secret-note:dsh-s1")).toBe(true);
  expect(text(app)).toContain("只加密发给 dev-vm，24 小时后删除；不进入对话记录，也不发给模型。");
  // The platform has no biometric prompt reachable from nsh: the requirement is neither drawn nor pretended.
  expect(text(app)).not.toContain("面容 ID");
  expect(app.count("id:secret:dsh-s1 >> role:button")).toBe(3);
});

test("安全保存 needs a value, hands it to the store once, and the value is never on screen afterwards", async () => {
  const app = await start({ thread: "t-dsh", only: "dsh-s1" });
  await app.waitFor("id:secret-input:dsh-s1");
  await expect(app.press("id:secret-save:dsh-s1")).rejects.toMatchObject(disabled);
  await app.type("id:secret-input:dsh-s1", "sk-test-0000");
  // Typed into a secure field: the value is masked, never drawn as text.
  expect(text(app)).not.toContain("sk-test-0000");
  // The card has only just appeared or moved: its decision buttons wait out the press delay.
  await app.wait(2000);
  await app.press("id:secret-save:dsh-s1");
  await app.waitFor("id:secret:dsh-s1 >> text:已保存");
  expect(text(app)).toContain("已加密送达 dev-vm · 由你的 Mac 签名");
  expect(text(app)).not.toContain("sk-test-0000");
  expect(app.shows("id:secret-input:dsh-s1")).toBe(false);
  expect(app.shows("id:secret-delete:dsh-s1 >> text:立即删除")).toBe(true);
  await app.press("id:secret-delete:dsh-s1");
  await app.waitFor("id:secret:dsh-s1 >> text:/已从 dev-vm 的 bosund 内存中删除/");
});

test("拒绝 on the secret card sends nothing typed and tells the agent it was refused", async () => {
  const app = await start({ thread: "t-dsh", only: "dsh-s1" });
  await app.type("id:secret-input:dsh-s1", "sk-never-sent");
  // The card has only just appeared or moved: its decision buttons wait out the press delay.
  await app.wait(2000);
  await app.press("id:secret-decline:dsh-s1");
  await app.waitFor("id:secret:dsh-s1 >> text:已拒绝");
  expect(text(app)).toContain("用户拒绝提供");
  expect(text(app)).not.toContain("sk-never-sent");
});

test("a phone's file-only request keeps save disabled until the file delivery is chosen", async () => {
  const app = await start({ thread: "t-dsh", only: "dsh-s3" });
  await app.waitFor("id:secret-input:dsh-s3");
  await app.type("id:secret-input:dsh-s3", "synthetic-value");
  await app.wait(2000);
  expect(app.enabled("id:secret-save:dsh-s3")).toBe(false);
  expect(app.enabled("id:secret-decline:dsh-s3")).toBe(true);
  await app.press("id:secret-delivery:dsh-s3:file");
  expect(text(app)).toContain("同一用户运行的工具都能读到这个文件");
  await app.wait(2000);
  await app.press("id:secret-save:dsh-s3");
  await app.waitFor("id:secret:dsh-s3 >> text:已保存");
  expect(app.shows("id:secret-input:dsh-s3")).toBe(false);
  expect(text(app)).not.toContain("synthetic-value");
});

test("a request that offers a runtime login shows the choice and the weaker isolation honestly", async () => {
  const app = await start({ thread: "t-dsh", only: "dsh-s2" });
  await app.waitFor("id:secret-deliveries:dsh-s2");
  expect(app.count("id:secret-deliveries:dsh-s2 >> role:radio")).toBe(3);
  await app.press("id:secret-delivery:dsh-s2:runtime_login");
  expect(app.shows("id:secret:dsh-s2 >> text:/需在 Codex 中退出登录才能清除/")).toBe(true);
  await app.type("id:secret-input:dsh-s2", "sk-login-0000");
  // The card has only just appeared or moved: its decision buttons wait out the press delay.
  await app.wait(2000);
  await app.press("id:secret-save:dsh-s2");
  await app.waitFor("id:secret:dsh-s2 >> text:已保存");
  expect(app.shows("id:secret-delete:dsh-s2")).toBe(false);
  expect(text(app)).not.toContain("sk-login-0000");
});

test("the question card: several questions, 下一题, a free answer, then answered", async () => {
  const app = await start({ thread: "t-release", only: "rel-q2" });
  await app.waitFor("id:question:rel-q2");
  expect(app.shows("id:question:rel-q2 >> text:1 / 3")).toBe(true);
  expect(app.shows("id:question:rel-q2 >> text:推荐")).toBe(true);
  await expect(app.press("id:submit:rel-q2")).rejects.toMatchObject(disabled);
  await app.press("id:option:rel-q2:1");
  // The card has only just appeared or moved: its decision buttons wait out the press delay.
  await app.wait(2000);
  await app.press("id:submit:rel-q2");
  await app.waitFor("text:升级完成后要不要在群里发通知？");
  await app.press("id:option:rel-q2:2");
  // The card has only just appeared or moved: its decision buttons wait out the press delay.
  await app.wait(2000);
  await app.press("id:submit:rel-q2");
  await app.waitFor("text:预发布出问题时保留几个旧版本？");
  await app.type("id:other:rel-q2", "保留 5 个");
  // The card has only just appeared or moved: its decision buttons wait out the press delay.
  await app.wait(2000);
  await app.press("id:submit:rel-q2");
  await app.waitFor("id:question:rel-q2 >> text:已回答");
  expect(text(app)).toContain("保留 5 个");
});

test("the question card: preview under the options, multi-select count, 跳过", async () => {
  const app = await start({ thread: "t-sign", only: "sign-q1,sign-q2" });
  await app.waitFor("id:preview:sign-q1");
  expect(app.shows("id:preview:sign-q1 >> text:/request.get_data/")).toBe(true);
  await app.press("id:option:sign-q1:2");
  expect(app.shows("id:preview:sign-q1 >> text:/ensure_ascii/")).toBe(true);
  await app.press("id:option:sign-q2:1");
  await app.press("id:option:sign-q2:2");
  expect(app.shows("id:submit:sign-q2 >> text:确定（2 项）")).toBe(true);
  // The card has only just appeared or moved: its decision buttons wait out the press delay.
  await app.wait(2000);
  await app.press("id:submit:sign-q2");
  await app.waitFor("id:question:sign-q2 >> text:已回答");
  // The card has only just appeared or moved: its decision buttons wait out the press delay.
  await app.wait(2000);
  await app.press("id:skip:sign-q1");
  await app.waitFor("id:question:sign-q1 >> text:已跳过");
});

test("the plan card: 开始执行 in a mode, never above the thread's cap; feedback sends the plan back", async () => {
  const app = await start({ thread: "t-release", only: "rel-pr1" });
  await app.waitFor("id:plan-review:rel-pr1");
  expect(app.shows("id:plan-review:rel-pr1 >> text:修复支付回调签名")).toBe(true);
  expect(app.shows("id:plan-review:rel-pr1 >> text:等你确认")).toBe(true);
  await expect(app.press("id:plan-revise:rel-pr1")).rejects.toMatchObject(disabled);
  await app.press("id:plan-mode:rel-pr1");
  await app.waitFor("id:plan-start-mode:rel-pr1:自动");
  // The card has only just appeared or moved: its decision buttons wait out the press delay.
  await app.wait(2000);
  await app.press("id:plan-start-mode:rel-pr1:自动");
  await app.waitFor("id:plan-review:rel-pr1 >> text:/以「需审批」模式开始 ·/");
  expect(app.shows("id:plan-review:rel-pr1 >> text:已开始")).toBe(true);
});

test("a projected plan can be read and sent back for revision on the phone", async () => {
  const app = await start({ thread: "t-release", only: "rel-pr1", wirePlan: "1" });
  await app.waitFor("id:plan-body:rel-pr1 >> text:Verified rollout");
  expect(app.shows("id:plan-body:rel-pr1 >> text:Check the final event.")).toBe(true);
  await app.type("id:plan-feedback:rel-pr1", "Verify the previous image first.");
  await app.wait(2000);
  await expect(app.press("id:plan-start:rel-pr1")).rejects.toMatchObject(disabled);
  await app.press("id:plan-revise:rel-pr1");
  await app.waitFor("id:plan-review:rel-pr1 >> text:已退回");
  expect(text(app)).toContain("你的修改意见：Verify the previous image first.");
});

test("the plan card: typing feedback makes the choice 继续修改", async () => {
  const app = await start({ thread: "t-release", only: "rel-pr1" });
  await app.waitFor("id:plan-review:rel-pr1");
  await app.type("id:plan-feedback:rel-pr1", "先只改 pay-core，测试放到下一个 PR");
  await expect(app.press("id:plan-start:rel-pr1")).rejects.toMatchObject(disabled);
  // The card has only just appeared or moved: its decision buttons wait out the press delay.
  await app.wait(2000);
  await app.press("id:plan-revise:rel-pr1");
  await app.waitFor("id:plan-review:rel-pr1 >> text:已退回");
  expect(text(app)).toContain("你的修改意见：先只改 pay-core，测试放到下一个 PR");
});

test("the subagent card answers its own approval in place", async () => {
  const app = await start({ subagents: "1" });
  await app.waitFor("text:/子智能体/");
  await app.waitFor("id:subagent-approve:sub-sign-ap1");
  expect(app.shows("id:subagent:sa-sign >> text:等你批准")).toBe(true);
  await app.wait(2000);
  await app.press("id:subagent-approve:sub-sign-ap1");
  await app.waitFor("id:subagent-approval:sub-sign-ap1 >> text:/已由这台 Mac 批准一次/");
  expect(app.shows("id:subagent-approve:sub-sign-ap1")).toBe(false);
});

test("the subagent row shows a failure and the unlock, and the iPhone approval shows its notice too", async () => {
  const app = await start({ subagents: "1", fail: "1" });
  await app.waitFor("id:subagent-approve:sub-sign-ap1");
  await app.wait(2000);
  await app.press("id:subagent-approve:sub-sign-ap1");
  await app.waitFor("id:subagent-approval-notice:sub-sign-ap1");
  expect(app.texts()).toContain("没能发送：boom");
  // Unlocked, still waiting: nothing was approved, and the same press works again.
  expect(app.enabled("id:subagent-approve:sub-sign-ap1")).toBe(true);
  expect(app.shows("id:subagent:sa-sign >> text:等你批准")).toBe(true);
});

test("the iPhone approval card holds its buttons right after it appears, without saying it is sending", async () => {
  const app = await start({ only: "pay-ap1" });
  await app.waitFor("id:approve:pay-ap1");
  await expect(app.press("id:approve:pay-ap1")).rejects.toMatchObject({ code: "ERR_NSH_TEST_DISABLED" });
  await expect(app.press("id:decline:pay-ap1")).rejects.toMatchObject({ code: "ERR_NSH_TEST_DISABLED" });
  // Held is not sending: the buttons are dimmed and disabled, and no line says 正在发送….
  expect(app.count("id:approval-sending:pay-ap1")).toBe(0);
  await app.wait(2000);
  await app.press("id:approve:pay-ap1");
  await app.waitFor("id:approval:pay-ap1 >> text:/已批准/");
});

test("the iPhone subagent row holds its buttons right after it appears", async () => {
  const app = await start({ subagents: "1" });
  await app.waitFor("id:subagent-approve:sub-sign-ap1");
  await expect(app.press("id:subagent-approve:sub-sign-ap1")).rejects.toMatchObject({ code: "ERR_NSH_TEST_DISABLED" });
  await expect(app.press("id:subagent-decline:sub-sign-ap1")).rejects.toMatchObject({ code: "ERR_NSH_TEST_DISABLED" });
  expect(app.shows("id:subagent:sa-sign >> text:等你批准")).toBe(true);
  await app.wait(2000);
  await app.press("id:subagent-approve:sub-sign-ap1");
  await app.waitFor("id:subagent-approval:sub-sign-ap1 >> text:/已由这台 Mac 批准一次/");
});

test("the iPhone decline with words, sent from the field the moment the card appears, declines nothing", async () => {
  const app = await start({ thread: "t-deploy", only: "dep-ap3" });
  await app.waitFor("id:deny-feedback:dep-ap3");
  await app.type("id:deny-feedback:dep-ap3", "先部署到 staging");
  await app.submit("id:deny-feedback:dep-ap3");
  expect(app.count("id:deny-feedback:dep-ap3")).toBe(1);
  expect(app.texts().some((t) => /已拒绝/.test(t))).toBe(false);
  await app.wait(2000);
  await app.submit("id:deny-feedback:dep-ap3");
  await app.waitFor("id:approval:dep-ap3 >> text:/已拒绝并回复/");
});

test("a subagent that joins the run after the first render is drawn as its card on the phone", async () => {
  const app = await start({ subagents: "1", sibling: "1" });
  await app.waitFor("id:subagent:sa-retry");
  expect(app.shows("id:subagent:sa-extra")).toBe(false);
  // The group's id stays the first sibling's: the row has to read its members as they change.
  await app.press("id:deliver-sibling");
  await app.waitFor("id:subagent:sa-extra");
  expect(app.shows("id:subagent:sa-extra >> text:查幂等键")).toBe(true);
  expect(app.shows("id:subagent:sa-sign")).toBe(true);
  expect(app.shows("id:subagent:sa-retry")).toBe(true);
});

test("Claude subagents on the phone: both cards with recorded run durations, each with the approval of its spawn call", async () => {
  const app = await start({ subagents: "1", spawns: "1" });
  const first = "itm_demo_child_first";
  const second = "itm_demo_child_second";
  await app.waitFor(`id:subagent:${second}`);
  expect(app.shows(`id:open:${first}`)).toBe(false); // the phone's foot row opens a child thread, which a Claude subagent has none of
  expect(app.shows(`id:subagent:${first} >> id:subagent-approval:itm_demo_approval_first`)).toBe(true);
  expect(app.shows(`id:subagent:${second} >> id:subagent-approval:itm_demo_approval_second`)).toBe(true);
  expect(app.shows("id:approval:itm_demo_approval_first")).toBe(false);
});

test("the iPhone approval card decides on a press-down and a release on the same button, once, and only after it has settled", async () => {
  const app = await start({ only: "pay-ap1" });
  await app.waitFor("id:approve:pay-ap1");
  await expect(app.press("id:approve:pay-ap1")).rejects.toMatchObject(disabled);
  await app.wait(2000);
  await app.dragAndHold("id:approve:pay-ap1", { x: 0, y: 0 });
  expect(app.shows("id:approval:pay-ap1 >> text:/已批准/")).toBe(false);
  await app.drop();
  await app.waitFor("id:approval:pay-ap1 >> text:/已批准/");
  expect(app.count("id:approve:pay-ap1")).toBe(0);
});

test("the iPhone plan, secret and question cards: off right after they appear; after the delay a press-down and a release answer once", async () => {
  const plan = await start({ thread: "t-release", only: "rel-pr1" });
  await plan.waitFor("id:plan-start:rel-pr1");
  await expect(plan.press("id:plan-start:rel-pr1")).rejects.toMatchObject(disabled);
  await plan.wait(2000);
  await plan.dragAndHold("id:plan-start:rel-pr1", { x: 0, y: 0 });
  expect(plan.shows("id:plan-review:rel-pr1 >> text:已开始")).toBe(false);
  await plan.drop();
  await plan.waitFor("id:plan-review:rel-pr1 >> text:已开始");
  const secret = await start({ thread: "t-dsh", only: "dsh-s1" });
  await secret.waitFor("id:secret-decline:dsh-s1");
  await expect(secret.press("id:secret-decline:dsh-s1")).rejects.toMatchObject(disabled);
  await secret.wait(2000);
  await secret.press("id:secret-decline:dsh-s1");
  await secret.waitFor("id:secret:dsh-s1 >> text:已拒绝");
  const question = await start({ thread: "t-sign", only: "sign-q1" });
  await question.waitFor("id:skip:sign-q1");
  await expect(question.press("id:skip:sign-q1")).rejects.toMatchObject(disabled);
  await question.wait(2000);
  await question.press("id:skip:sign-q1");
  await question.waitFor("id:question:sign-q1 >> text:已跳过");
});

test("the approval batch: 全部批准 confirms the list, then signs each request on its own", async () => {
  const app = await start({ batch: "1", only: "itm_g1,itm_g2" });
  const all = "id:approval-batch-all:command_git_status";
  await app.waitFor(all);
  expect(app.shows("id:approve:itm_g1")).toBe(true);
  await app.wait(2000);
  await app.press(all);
  await app.waitFor("id:approval-batch-confirm");
  expect(text(app)).toContain("逐项批准一次，共 2 项");
  // Asking signed nothing.
  expect(app.shows("id:approve:itm_g1")).toBe(true);
  await app.press("id:approval-batch-cancel");
  expect(app.shows("id:approval-batch-confirm")).toBe(false);
  await app.wait(2000);
  await app.press(all);
  await app.wait(2000);
  await app.press("id:approval-batch-confirm-all");
  await app.waitFor("id:approval:itm_g2 >> text:/已批准/");
  expect(app.shows("id:approval:itm_g1 >> text:/已批准/")).toBe(true);
  expect(app.shows("id:approval-batch")).toBe(false);
});

const surfaces: [string, Record<string, string>][] = [
  ["approval batch", { batch: "1", only: "itm_g1,itm_g2" }],
  ["subtask and approval", { only: "pay-st1,pay-ap1" }],
  ["approvals", { thread: "t-deploy", only: "dep-ap1,dep-ap2,dep-ap3,dep-ap4" }],
  ["secrets", { thread: "t-dsh", only: "dsh-s0,dsh-s1,dsh-s2,dsh-s3" }],
  ["questions and plan", { thread: "t-release", only: "rel-q2,rel-q0,rel-q1,rel-pr1" }],
  ["subtask states", { states: "1", only: subtaskBoardStates.map(({ id }) => `s_${id}`).join(",") }],
  ["subtask results", { thread: "t-sync", only: "sync-st1,sync-st2,sync-st3" }],
];

test("every control of the cards is at least 44pt", async () => {
  for (const [name, params] of surfaces) {
    const app = await start(params);
    await app.waitFor("id:cards >> role:button");
    expect(undersized(await touchTargets(app))).toEqual([]);
  }
});

test("light and dark both draw every card without throwing", async () => {
  for (const scheme of ["light", "dark"] as const) {
    for (const [name, params] of surfaces) {
      const app = await start(params, scheme);
      await app.waitFor("id:cards >> role:button");
      expect(app.texts().length).toBeGreaterThan(0);
    }
  }
});
