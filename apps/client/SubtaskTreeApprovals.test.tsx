// A subtask's approval, decided where the person is (#302): the child session shows it as the normal approval card although the
// rest of the child is read-only, the sidebar and the status bar count it once, and a decision in any one place clears it from
// all of them because they all read the same verified record. Headless, no native module: `nsh test SubtaskTreeApprovals.test.tsx`.
import { expect, open, test } from "nsh/test";
import type { App } from "nsh/test";
import { FakeDataSource } from "./testing/fixtures/fake";

const start = (params: Record<string, string> = {}): Promise<App> =>
  open("./testing/SubtaskTreeApprovalsApp.tsx", {
    platform: "macos", width: 1440, height: 900, clock: { time: new Date(2026, 10, 25, 16, 25) }, host: { params },
  });
const WARNING = "#ff8e1dff";
const waitingCount = () => new FakeDataSource().status().waiting.length;
const blockCount = (app: App) => Number(app.texts().find((t) => /^等你处理 · \d+$/.test(t))?.split(" · ")[1]);
const delivery = (app: App) => app.texts().find((t) => /^pay-st1 /.test(t)) ?? "";
const openChild = async (app: App) => {
  await app.waitFor("id:open:pay-st1");
  await app.press("id:open:pay-st1");
  await app.waitFor("id:split-timeline >> id:approval:pay-st1-approval");
};

test("the child session shows its pending approval as the normal card, and the rest of the child stays read-only", async () => {
  const app = await start();
  await openChild(app);
  expect(app.shows("id:split-timeline >> id:approve:pay-st1-approval")).toBe(true);
  expect(app.shows("id:split-timeline >> id:decline:pay-st1-approval")).toBe(true);
  expect(app.shows("id:split-timeline >> text:等你批准")).toBe(true);
  expect(app.shows("id:split-timeline >> text:历史审批")).toBe(false);
  expect(app.shows("id:split-subtask-read-only")).toBe(true);
  expect(app.count("id:split-composer")).toBe(0);
  // The parent's card shows the same request and is not changed by opening the child.
  expect(app.shows("id:subtask-state:pay-st1 >> text:等你批准")).toBe(true);
});

test("a delegated child's native subagent exposes its plan decision inside the child", async () => {
  const app = await start({ child: "t-pay", open: "t-pay", plan: "1" });
  await app.waitFor("id:subagent:sa_plan >> id:plan-body:rel-pr1 >> text:Verified rollout");
  expect(app.shows("id:subagent-state:sa_plan >> text:等你确认")).toBe(true);
  expect(app.shows("id:subagent:sa_plan >> id:plan-start:rel-pr1")).toBe(true);
  expect(app.shows("id:subagent:sa_plan >> id:plan-revise:rel-pr1")).toBe(true);
  expect(app.shows("id:composer")).toBe(false);
});

test("a delegated child exposes a waiting question even when its subagent is outside the page", async () => {
  const app = await start({ child: "t-pay", open: "t-pay", pending: "1" });
  await app.waitFor("id:question:itm_child_question >> text:Which database?");
  expect(app.shows("id:composer")).toBe(false);
  await app.press("id:reveal-pending");
  await app.waitFor("text:highlight:itm_child_question");
  await app.press("id:option:itm_child_question:1");
  await app.wait(2000);
  await app.press("id:submit:itm_child_question");
  await app.waitFor("text:answer t-pay itm_child_question Local fixture");
  await app.waitFor("text:question-record:answered");
  await app.waitFor("id:question:itm_child_question", { state: "gone" });
});

test("a delegated child's waiting secret says why it has no decision controls", async () => {
  const app = await start({ child: "t-pay", open: "t-pay", pending: "1" });
  await app.waitFor("id:secret:itm_child_secret >> text:此子会话无法填写或拒绝密钥请求。");
  expect(app.shows("id:secret-save:itm_child_secret")).toBe(false);
  expect(app.shows("id:secret-decline:itm_child_secret")).toBe(false);
});

test("the desktop child card sends its reviewed secret and waits for the writer's record", async () => {
  const app = await start({ child: "pay-st1", childSecret: "1" });
  await app.waitFor("id:open:pay-st1");
  await app.press("id:open:pay-st1");
  const card = "id:split-timeline >> id:secret:itm_child_secret";
  await app.waitFor(card);
  expect(app.shows("id:split-composer")).toBe(false);
  await app.type(`${card} >> id:secret-input:itm_child_secret`, "fixture-value");
  await app.press(`${card} >> id:secret-delivery:itm_child_secret:file`);
  await app.wait(2000);
  await app.press(`${card} >> id:secret-save:itm_child_secret`);
  await app.waitFor("text:secret pay-st1 itm_child_secret sec_fixture file");
  expect(app.shows(`${card} >> text:等你填写`)).toBe(true);
  expect(app.shows(`${card} >> text:已保存`)).toBe(false);
  expect(app.shows(`${card} >> id:secret-delete:itm_child_secret`)).toBe(false);
});

test("the phone can decline the delegated child's waiting request from its own page", async () => {
  const app = await open("./testing/SubtaskTreeApprovalsApp.tsx", {
    platform: "ios", width: 390, height: 844, host: { params: { phone: "1", child: "pay-st1", childSecret: "1" } },
  });
  await app.waitFor("id:thread:t-pay");
  await app.press("id:thread:t-pay");
  await app.waitFor("id:open:pay-st1");
  await app.press("id:open:pay-st1");
  const card = "id:secret:itm_child_secret";
  await app.waitFor(card);
  await app.wait(2000);
  await app.press(`${card} >> id:secret-decline:itm_child_secret`);
  await app.waitFor("text:secret pay-st1 itm_child_secret sec_fixture decline");
  await app.waitFor(`${card} >> text:已拒绝`);
  expect(app.shows(`${card} >> id:secret-input:itm_child_secret`)).toBe(false);
});

test("reloading a replaced child request never carries over the secret or delivery choice", async () => {
  const app = await start({ child: "t-pay", open: "t-pay", childSecret: "1", replaceSecret: "1" });
  const input = "id:secret-input:itm_child_secret";
  const save = "id:secret-save:itm_child_secret";
  await app.waitFor(input);
  await app.type(input, "fixture-for-first-request");
  await app.press("id:secret-delivery:itm_child_secret:file");
  await app.wait(2000);
  expect(app.enabled(save)).toBe(true);
  await app.press("id:replace-secret");
  await app.waitFor("id:secret:itm_child_secret >> text:Replacement key");
  await app.wait(2000);
  expect(app.value(input)).toBe("");
  expect(app.enabled(save)).toBe(false);
  await app.type(input, "fixture-for-replacement");
  expect(app.enabled(save)).toBe(false); // the file delivery still needs an explicit choice
});

test("a child whose source cannot decide it keeps the approval a historical card with no decision controls", async () => {
  const app = await start({ capability: "off" });
  await openChild(app);
  expect(app.count("id:split-timeline >> id:approve:pay-st1-approval")).toBe(0);
  expect(app.count("id:split-timeline >> id:decline:pay-st1-approval")).toBe(0);
  expect(app.shows("id:split-timeline >> text:历史审批")).toBe(true);
});

test("approving in the child clears the card in the parent, the sidebar row and the counts, from the one record", async () => {
  const app = await start();
  const before = waitingCount();
  await app.waitFor(`id:status-waiting >> text:${before} 等你`);
  const block = blockCount(app);
  expect(app.shows("id:attention:pay-st1")).toBe(true);
  expect(app.shows("id:subtask-row:pay-st1")).toBe(true);
  await openChild(app);
  await app.wait(2000);
  await app.press("id:split-timeline >> id:approve:pay-st1-approval");
  // The signed decision names the child thread, the exact request and the once scope.
  await app.waitFor(`id:status-waiting >> text:${before - 1} 等你`);
  expect(delivery(app)).toBe("pay-st1 pay-st1-approval approve_once once");
  expect(app.shows("id:attention:pay-st1")).toBe(false);
  expect(app.shows("id:subtask-state:pay-st1 >> text:等你批准")).toBe(false);
  expect(app.count("id:split-timeline >> id:approve:pay-st1-approval")).toBe(0);
  expect(blockCount(app)).toBe(block - 1);
});

test("opening the child hands off the parent card's approval to the right pane; closing restores it and deciding clears everywhere", async () => {
  const app = await start();
  const before = waitingCount();
  await openChild(app);
  expect(app.shows("id:split-timeline >> id:approve:pay-st1-approval")).toBe(true);
  expect(app.shows("id:subtask-approvals-in-split:pay-st1 >> text:1 条等你批准 → 在右侧处理")).toBe(true);
  expect(app.count("id:approve:pay-st1")).toBe(0);
  await app.press("id:split-hide");
  await app.waitFor("id:approve:pay-st1");
  await app.wait(2000);
  await app.press("id:approve:pay-st1");
  await app.waitFor(`id:status-waiting >> text:${before - 1} 等你`);
  expect(app.shows("id:attention:pay-st1")).toBe(false);
  expect(app.shows("id:subtask-state:pay-st1 >> text:等你批准")).toBe(false);
});

test("a press the writer refuses as stale decides nothing and says so; the request stays pending everywhere", async () => {
  const app = await start({ stale: "1" });
  const before = waitingCount();
  await openChild(app);
  await app.wait(2000);
  await app.press("id:split-timeline >> id:approve:pay-st1-approval");
  await app.waitFor("id:split-timeline >> id:approval-notice:pay-st1-approval");
  expect(delivery(app)).toBe("pay-st1 pay-st1-approval approve_once once");
  expect(app.shows(`id:status-waiting >> text:${before} 等你`)).toBe(true);
  expect(app.shows("id:attention:pay-st1")).toBe(true);
  expect(app.shows("id:subtask-state:pay-st1 >> text:等你批准")).toBe(true);
});

test("the parent row draws the waiting dot while its subtask's approval waits, and stops when it is decided", async () => {
  const app = await start({ rollup: "1" });
  await app.waitFor("id:thread:t-pay");
  expect(app.viewStyle("id:status:thread:t-pay")?.backgroundColor).toBe(WARNING);
  expect(app.shows("label:/^支付回调偶发 500，等你处理/")).toBe(true);
  await openChild(app);
  await app.wait(2000);
  await app.press("id:split-timeline >> id:approve:pay-st1-approval");
  await app.waitFor(`id:status-waiting >> text:${waitingCount() - 1} 等你`);
  expect(app.shows("id:status:thread:t-pay")).toBe(false);
});

const signed = (app: App) => app.texts().find((t) => / (approve_once|approve_session|approve_machine|decline|cancel) /.test(t)) ?? "";
const openAs = async (params: Record<string, string>, wait: string) => {
  const app = await start(params);
  await app.waitFor(wait);
  return app;
};

test("a read-only child offers only once, and a forced remembered scope is refused and signs nothing", async () => {
  // The same record in a main thread offers the dropdown: the fixture does offer session and project.
  const main = await openAs({ scopes: "1", open: "t-pay" }, "id:approve:pay-ap1");
  expect(main.count("id:allow-menu:pay-ap1")).toBe(1);
  const child = await openAs({ scopes: "1", child: "t-pay", open: "t-pay" }, "id:approve:pay-ap1");
  expect(child.shows("id:decline:pay-ap1")).toBe(true);
  expect(child.count("id:allow-menu:pay-ap1")).toBe(0);
  await child.press("id:force-session");
  await child.wait(100);
  expect(child.texts()).toContain("scope_not_offered");
  expect(signed(child)).toBe("");
});

test("a subagent-tagged approval inside a child is decided there, and stays historical where the child cannot decide", async () => {
  const app = await openAs({ subagents: "1", child: "t-subagents", open: "t-subagents" }, "id:subagent-approve:sub-sign-ap1");
  expect(app.shows("id:subagent-decline:sub-sign-ap1")).toBe(true);
  expect(app.shows("id:subagent-group-state:agents:sa-sign >> text:等你批准")).toBe(true);
  await app.wait(2000);
  await app.press("id:subagent-approve:sub-sign-ap1");
  await app.wait(100);
  expect(signed(app)).toBe("t-subagents sub-sign-ap1 approve_once once");
  const historical = await openAs({ subagents: "1", child: "t-subagents", open: "t-subagents", capability: "off" }, "id:subagent-group:agents:sa-sign");
  expect(historical.count("id:subagent-approve:sub-sign-ap1")).toBe(0);
});

test("a question in a child stays historical even where its approvals are decided", async () => {
  const app = await openAs({ child: "t-release", open: "t-release" }, "id:question:rel-q2");
  expect(app.shows("id:question:rel-q2 >> text:历史提问")).toBe(true);
  expect(app.count("id:submit:rel-q2")).toBe(0);
});

// rc7 P0: with the child open in the right pane, the parent card hands off to the right pane (no duplicate buttons);
// closing the pane restores the parent card's controls, and a decision there resolves the approval everywhere.
for (const [label, button, decision] of [["拒绝", "decline", "decline"], ["批准一次", "approve", "approve_once"]] as const) {
  test(`opening the child hands off to the right pane; closing restores ${label} on the parent's card and resolves everywhere`, async () => {
    const app = await start({ parent: "1" });
    const before = waitingCount();
    await app.waitFor(`id:status-waiting >> text:${before} 等你`);
    const block = blockCount(app);
    await openChild(app);
    expect(app.shows("id:subtask-approvals-in-split:pay-st1 >> text:1 条等你批准 → 在右侧处理")).toBe(true);
    expect(app.count("id:approve:pay-st1")).toBe(0);
    expect(app.count("id:decline:pay-st1")).toBe(0);
    await app.press("id:split-hide");
    await app.waitFor("id:approve:pay-st1");
    await app.wait(2000);
    await app.press(`id:${button}:pay-st1`);
    await app.waitFor(`id:status-waiting >> text:${before - 1} 等你`);
    expect(delivery(app)).toBe(`pay-st1 pay-st1-approval ${decision} once`);
    expect(app.shows("id:attention:pay-st1")).toBe(false);
    expect(blockCount(app)).toBe(block - 1);
    expect(app.shows("id:subtask-state:pay-st1 >> text:等你批准")).toBe(false);
    expect(app.count(`id:${button}:pay-st1`)).toBe(0);
  });
}

test("with the parent's card visible, a decision in the child's pane resolves the parent's handoff row and the counts too", async () => {
  const app = await start({ parent: "1" });
  const before = waitingCount();
  await openChild(app);
  await app.waitFor("id:subtask-approvals-in-split:pay-st1");
  await app.wait(2000);
  await app.press("id:split-timeline >> id:decline:pay-st1-approval");
  await app.waitFor(`id:status-waiting >> text:${before - 1} 等你`);
  expect(app.shows("id:attention:pay-st1")).toBe(false);
  expect(app.count("id:subtask-approvals-in-split:pay-st1")).toBe(0);
  expect(app.count("id:approve:pay-st1")).toBe(0);
  expect(app.shows("id:subtask-state:pay-st1 >> text:等你批准")).toBe(false);
});

test("a decision whose record never moves does not leave the parent's controls off for good: they return and say it is not confirmed", async () => {
  const app = await start({ parent: "1", inert: "1", settle: "600" });
  await app.waitFor("id:approve:pay-st1");
  await app.wait(2000);
  await app.press("id:decline:pay-st1");
  await expect(app.press("id:decline:pay-st1")).rejects.toMatchObject({ code: "ERR_NSH_TEST_DISABLED" });
  await app.waitFor("text:未确认审批决定。请等待子任务同步。");
  await app.press("id:decline:pay-st1");
  // The request is still pending everywhere: nothing resolved it.
  expect(app.shows("id:attention:pay-st1")).toBe(true);
});

test("R2-H8: opening a read-only child subtask in the split pane includes its approval in 审阅全部 and approves it", async () => {
  const app = await start({ review: "1" });
  await openChild(app);
  // Both main thread (pay-ap1) and split-pane read-only child subtask (pay-st1-approval) appear in 审阅全部（2）!
  await app.waitFor("id:approval-review-open >> text:审阅全部（2）");
  await app.press("id:approval-review-open");
  await app.waitFor("id:approval-review-modal");
  expect(app.shows("id:approval-review-row:pay-ap1")).toBe(true);
  expect(app.shows("id:approval-review-row:pay-st1-approval")).toBe(true);

  await app.waitFor("id:approval-review-approve >> text:批准选中的 2 条");
  await app.wait(2000);
  await app.press("id:approval-review-approve");
  await app.waitFor("id:approval-review-status:pay-st1-approval >> text:已批准");
  const all = app.texts().find((t) => t.startsWith("all:")) ?? "";
  expect(all).toContain("t-pay pay-ap1 approve_once once");
  expect(all).toContain("pay-st1 pay-st1-approval approve_once once");
});

test("parent subtask card renders the verified proposed file patch with accessible lines before approval on desktop and phone", async () => {
  const desktop = await start({ parent: "1", filePatch: "1", settle: "10" });
  await desktop.waitFor("id:subtask-approval-diff:pay-st1");
  expect(desktop.shows("id:subtask:pay-st1 >> text:编辑 apps/client/src/ui/mobile/usageLimitsModel.ts")).toBe(true);
  expect(desktop.shows("id:subtask-approval-counts:pay-st1")).toBe(true);
  expect(desktop.shows("id:subtask:pay-st1 >> text:+1 −1")).toBe(true);
  expect(desktop.shows("id:subtask-approval-diff:pay-st1 >> label:删除：const oldLine = 1;")).toBe(true);
  expect(desktop.shows("id:subtask-approval-diff:pay-st1 >> label:新增：const newLine = 2;")).toBe(true);
  expect(desktop.shows("id:command:pay-st1")).toBe(false);
  await desktop.wait(2000);
  await desktop.press("id:subtask:pay-st1 >> id:approve:pay-st1");
  await desktop.waitFor("text:pay-st1 pay-st1-approval approve_once once");

  const mobile = await open("./testing/SubtaskTreeApprovalsApp.tsx", {
    platform: "ios", width: 390, height: 844, host: { params: { phone: "1", parent: "1", filePatch: "1", settle: "10" } },
  });
  await mobile.waitFor("id:thread:t-pay");
  await mobile.press("id:thread:t-pay");
  await mobile.waitFor("id:subtask-approval-diff:pay-st1");
  expect(mobile.shows("id:subtask-approval-counts:pay-st1")).toBe(true);
  expect(mobile.shows("id:subtask:pay-st1 >> text:+1 −1")).toBe(true);
  expect(mobile.shows("id:subtask-approval-diff:pay-st1 >> label:删除：const oldLine = 1;")).toBe(true);
  expect(mobile.shows("id:subtask-approval-diff:pay-st1 >> label:新增：const newLine = 2;")).toBe(true);
  await mobile.wait(2000);
  await mobile.press("id:subtask:pay-st1 >> id:approve:pay-st1");
  await mobile.waitFor("text:pay-st1 pay-st1-approval approve_once once");
});
