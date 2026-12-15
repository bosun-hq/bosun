// The 任务 view (ui/TaskBoard.tsx) on the production app shell over synthetic data (testing/TaskBoardApp.tsx): the sidebar entry
// and its dot (out when the last waiting card is decided or a waiting request passes its deadline), the three groups with each
// card's own state words, a press back to the parent thread, the stop / cancel controls and the decisions (接单 / 拒绝, 批准一次 /
// 拒绝, 去回复, 去审阅计划) only where the signed command exists, and the offline mark. Headless: `nsh test TaskBoard.test.tsx`.
// The projection itself is tests/client-task-board (root `bun test`).
import { expect, open, test } from "nsh/test";
import type { App } from "nsh/test";

const start = async (params: Record<string, string> = {}) => {
  const app = await open("./testing/TaskBoardApp.tsx", { platform: "macos", width: 1440, height: 1600, clock: {}, host: { params } });
  await app.waitFor("id:nav-tasks");
  await app.press("id:nav-tasks");
  await app.waitFor("id:task-board");
  return app;
};

const row = (id: string) => `id:task-row:t-pay:tsk_${id}`;
const calls = (app: App) => app.texts().find(text => /^(cancel|reopen) /.test(text)) ?? "";
const fixtureCalls = (app: App) => app.texts().find(text => /^(decide|approve_once|decline) /.test(text)) ?? "";
const FAR = "incoming:tsk_far";
const APPROVAL = "t-pay:tsk_approval";

test("the sidebar's 任务 button opens the view, and its dot says a card waits for you", async () => {
  const app = await start();
  expect(app.shows("label:/^任务，\\d+ 个等你处理$/")).toBe(true);
  expect(app.shows("id:tasks-attention")).toBe(true);
  expect(app.shows("id:task-group-pending")).toBe(true);
  expect(app.shows("id:task-group-active")).toBe(true);
  expect(app.shows("id:task-group-ended")).toBe(true);
});

test("each card sits in its group and says its own state", async () => {
  const app = await start();
  for (const [id, group, words] of [
    ["approval", "pending", "等你批准"], ["queued", "pending", "排队中"], ["undelivered", "pending", "未送达"],
    ["future", "pending", "状态未知"], ["running", "active", "运行中"], ["done", "ended", "完成"], ["failed", "ended", "失败"],
  ] as const) {
    expect(app.shows(`id:task-group-${group} >> ${row(id)}`)).toBe(true);
    expect(app.shows(`id:task-status:t-pay:tsk_${id} >> text:${words}`)).toBe(true);
  }
  // A state this build does not know is never drawn as running.
  expect(app.shows(`id:task-group-active >> ${row("future")}`)).toBe(false);
  // A card that needs you comes first in 待处理.
  expect(app.texts().indexOf("Board approval")).toBeLessThan(app.texts().indexOf("Board queued"));
  // The latest summary of the verified record, one line.
  expect(app.shows(`${row("done")} >> text:Synthetic result: 12 checks passed`)).toBe(true);
  expect(app.shows(`${row("running")} >> text:/Synthetic step 3 of 5/`)).toBe(true);
});

test("a finished task whose outcome the agent has not confirmed says so in one quiet line", async () => {
  const app = await start();
  expect(app.shows(`${row("failed")} >> id:task-result-note:t-pay:tsk_failed`)).toBe(true);
  expect(app.shows(`${row("failed")} >> text:结果已返回，尚未确认 agent 已收到`)).toBe(true);
  // A receipt in the parent's records ends it; a task still running has no outcome to confirm.
  expect(app.shows("id:task-result-note:t-pay:tsk_done")).toBe(false);
  expect(app.shows("id:task-result-note:t-pay:tsk_running")).toBe(false);
});

test("a request whose parent thread is not here is a card of its own that opens the inbox", async () => {
  const app = await start();
  const id = "id:task-row:incoming:tsk_far";
  expect(app.shows(`id:task-group-pending >> ${id}`)).toBe(true);
  expect(app.shows(`id:task-status:incoming:tsk_far >> text:等你允许`)).toBe(true);
  await app.press("id:task-open:incoming:tsk_far");
  await app.waitFor("id:machines-view");
  expect(app.shows("id:incoming-tasks")).toBe(true);
});

test("a press on a card opens its parent thread at the task's card", async () => {
  const app = await start();
  await app.press("id:task-open:t-pay:tsk_queued");
  await app.waitFor("text:thread:t-pay");
  await app.waitFor("id:subtask:b_queued");
  expect(app.shows("id:task-board")).toBe(false);
});

test("cold remote completion stays settled when navigating from the board to its parent", async () => {
  const app = await start({ receipt: "1" });
  expect(app.shows("id:task-status:t-pay:tsk_remote >> text:完成")).toBe(true);
  expect(app.shows("id:task-cancel:t-pay:tsk_remote")).toBe(false);
  expect(app.shows("id:task-row:t-pay:tsk_remote >> text:Waiting for target machine")).toBe(false);
  await app.press("id:task-open:t-pay:tsk_remote");
  await app.waitFor("id:subtask:b_remote");
  expect(app.shows("id:subtask-state:b_remote >> text:完成")).toBe(true);
  expect(app.shows("id:subtask:b_remote >> text:Waiting for target machine")).toBe(false);
});

test("a previous remote completion cannot settle a retry on the same target and item", async () => {
  const app = await start({ receipt: "retry" });
  expect(app.shows("id:task-status:t-pay:tsk_remote >> text:发送中")).toBe(true);
  await app.press("id:task-open:t-pay:tsk_remote");
  await app.waitFor("id:subtask:b_remote");
  expect(app.shows("id:subtask-state:b_remote >> text:发送中")).toBe(true);
  expect(app.shows("id:subtask:b_remote >> text:Waiting for target machine")).toBe(true);
});

test("stop and cancel appear only where the signed command exists, and the card waits for the record", async () => {
  const app = await start();
  expect(app.shows("id:task-stop:t-pay:tsk_running")).toBe(true);
  expect(app.shows("id:task-cancel:t-pay:tsk_queued")).toBe(true);
  expect(app.shows("id:task-cancel:t-pay:tsk_undelivered")).toBe(true);
  for (const id of ["approval", "future", "done", "failed"]) {
    expect(app.shows(`id:task-stop:t-pay:tsk_${id}`)).toBe(false);
    expect(app.shows(`id:task-cancel:t-pay:tsk_${id}`)).toBe(false);
  }
  await app.press("id:task-stop:t-pay:tsk_running");
  await app.waitFor("text:cancel t-pay tsk_running tsk_running.a1");
  expect(calls(app)).toBe("cancel t-pay tsk_running tsk_running.a1");
  // The command was applied, but the card moves only with the verified record.
  expect(app.shows(`id:task-status:t-pay:tsk_running >> text:运行中`)).toBe(true);
  expect(app.shows("id:task-stop:t-pay:tsk_running >> text:正在停止…")).toBe(true);
});

test("without the port, read-only, or offline there is no control to draw", async () => {
  for (const params of [{ port: "0" }, { readonly: "1" }] as Record<string, string>[]) {
    const app = await start(params);
    expect(app.shows("id:task-stop:t-pay:tsk_running")).toBe(false);
    expect(app.shows("id:task-cancel:t-pay:tsk_queued")).toBe(false);
    if (params.readonly) expect(app.shows("id:task-board-readonly")).toBe(true);
  }
  const app = await start();
  await app.press("id:go-offline");
  await app.waitFor("id:task-board-offline");
  expect(app.shows("id:task-stop:t-pay:tsk_running")).toBe(false);
});

test("a target machine that is offline is marked on its card", async () => {
  const app = await start();
  expect(app.shows("id:task-offline:t-pay:tsk_undelivered >> text:MacBook Pro 离线")).toBe(true);
  expect(app.shows("id:task-offline:t-pay:tsk_queued")).toBe(false);
});

test("已结束 shows 30 cards, then 显示更多", async () => {
  const app = await start({ ended: "40" });
  await app.waitFor("id:task-group-ended-more");
  await app.press("id:task-group-ended-more");
  await app.waitFor("id:task-row:t-pay:tsk_old0");
  expect(app.shows("id:task-group-ended-more")).toBe(false);
});

test("with nothing to show, the view says so in one sentence", async () => {
  const app = await start({ empty: "1" });
  await app.waitFor("id:task-board-empty");
  expect(app.shows("id:tasks-attention")).toBe(false);
});

test("a waiting request is accepted once on its card, with the inbox's project and mode, and the dot goes out with it", async () => {
  const app = await start({ offer: "1" });
  expect(app.shows("id:tasks-attention")).toBe(true);
  expect(app.shows(`id:task-offer:${FAR} >> text:/需审批/`)).toBe(true);
  expect(app.shows(`id:task-accept:${FAR}`)).toBe(true);
  expect(app.shows(`id:task-decline:${FAR}`)).toBe(true);
  // Never the inbox's 记住: a board decision is for this attempt only.
  expect(app.shows("id:task-board >> label:记住此来源的决定")).toBe(false);
  await app.wait(1000);
  await app.press(`id:task-accept:${FAR}`);
  await app.waitFor("text:decide accept req_far false");
  // The resolved request is the card's state now; nothing waits, and the sidebar's dot is out.
  await app.waitFor(`id:task-status:${FAR} >> text:已接单`);
  expect(app.shows(`id:task-accept:${FAR}`)).toBe(false);
  expect(app.shows("id:tasks-attention")).toBe(false);
  expect(app.shows("label:任务")).toBe(true);
});

test("declining a request goes through the same decision", async () => {
  const app = await start({ offer: "1" });
  await app.wait(1000);
  await app.press(`id:task-decline:${FAR}`);
  await app.waitFor("text:decide decline req_far false");
  await app.waitFor(`id:task-group-ended >> id:task-row:${FAR}`);
  expect(app.shows("id:tasks-attention")).toBe(false);
});

test("the sidebar's dot goes out when the only waiting request passes its deadline, without anything else changing", async () => {
  const app = await start({ offer: "1", expire: "90000" });
  expect(app.shows("id:tasks-attention")).toBe(true);
  await app.clock!.runFor(91_000);
  await app.waitFor(`id:task-status:${FAR} >> text:已过期`);
  expect(app.shows("id:tasks-attention")).toBe(false);
  expect(app.shows(`id:task-accept:${FAR}`)).toBe(false);
  // Leave the board: the sidebar's own board went out at the deadline too.
  await app.press("id:task-open:t-pay:tsk_queued");
  await app.waitFor("id:subtask:b_queued");
  expect(app.shows("id:tasks-attention")).toBe(false);
});

test("a child's tool approval is approved once on its card after the same review as in the thread", async () => {
  const app = await start();
  await app.waitFor(`id:approve:task:${APPROVAL}`);
  // The approval is shown in full, and has only just appeared: its controls are off for the dwell, and nothing is signed.
  expect(app.shows(`id:command:task:${APPROVAL} >> text:/pytest .*test_board/`)).toBe(true);
  await expect(app.press(`id:approve:task:${APPROVAL}`)).rejects.toMatchObject({ code: "ERR_NSH_TEST_DISABLED" });
  expect(fixtureCalls(app)).toBe("");
  // Only 批准一次 and 拒绝: no wider scope is offered here.
  expect(app.shows("id:task-board >> text:/本会话|本项目|这台机器/")).toBe(false);
  await app.wait(2000);
  await app.press(`id:approve:task:${APPROVAL}`);
  await app.waitFor("text:approve_once t-pay b_approval itm_ap bind_ap");
});

test("an awaiting newer attempt opens its verified child without offering the earlier parent's approval", async () => {
  const app = await start({ ahead: "1" });
  await app.waitFor(`id:task-status:${APPROVAL} >> text:等你批准`);
  await app.waitFor(`id:task-child:${APPROVAL}`);
  expect(app.shows(`id:task-approval:${APPROVAL}`)).toBe(false);
  expect(app.shows(`id:approve:task:${APPROVAL}`)).toBe(false);
  expect(app.shows("text:/pytest .*test_board/")).toBe(false);
  expect(fixtureCalls(app)).toBe("");
  await app.press(`id:task-open:${APPROVAL}`);
  await app.waitFor("text:thread:pay-st1");
  expect(app.shows("id:task-board")).toBe(false);
});

test("a child's approval can be declined on its card", async () => {
  const app = await start();
  await app.waitFor(`id:decline:task:${APPROVAL}`);
  await app.wait(2000);
  await app.press(`id:decline:task:${APPROVAL}`);
  await app.waitFor("text:decline t-pay b_approval itm_ap bind_ap");
});

test("a question or a plan has one button to its card in the thread, and no form on the board", async () => {
  const app = await start({ kind: "plan" });
  await app.waitFor(`id:task-review-plan:${APPROVAL}`);
  expect(app.shows(`id:approve:task:${APPROVAL}`)).toBe(false);
  expect(app.shows("id:task-answer:t-pay:tsk_question")).toBe(true);
  await app.press("id:task-answer:t-pay:tsk_question");
  await app.waitFor("id:subtask:b_question");
  expect(app.shows("id:task-board")).toBe(false);
  const again = await start({ kind: "plan" });
  await again.waitFor(`id:task-review-plan:${APPROVAL}`);
  await again.press(`id:task-review-plan:${APPROVAL}`);
  await again.waitFor("id:subtask:b_approval");
});

test("without the signed port, read-only or offline, no decision is drawn on the board", async () => {
  const none = await start({ approval: "0" });
  expect(none.shows(`id:approve:task:${APPROVAL}`)).toBe(false);
  expect(none.shows(`id:task-approval:${APPROVAL}`)).toBe(false);
  const readOnly = await start({ readonly: "1" });
  for (const id of [`id:task-accept:${FAR}`, `id:approve:task:${APPROVAL}`, "id:task-answer:t-pay:tsk_question"]) {
    expect(readOnly.shows(id)).toBe(false);
  }
  const app = await start();
  await app.waitFor(`id:task-accept:${FAR}`);
  await app.press("id:go-offline");
  await app.waitFor("id:task-board-offline");
  for (const id of [`id:task-accept:${FAR}`, `id:approve:task:${APPROVAL}`, "id:task-answer:t-pay:tsk_question"]) {
    expect(app.shows(id)).toBe(false);
  }
});
