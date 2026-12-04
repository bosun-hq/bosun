// The 任务 view (ui/TaskBoard.tsx) on the production app shell over synthetic data (testing/TaskBoardApp.tsx): the sidebar entry
// and its dot, the three groups with each card's own state words, a press back to the parent thread, the stop / cancel controls
// only where the signed command exists, and the offline mark. Headless: `nsh test TaskBoard.test.tsx`.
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

test("a request whose parent thread is not here is a card of its own that opens the inbox", async () => {
  const app = await start();
  const id = "id:task-row:incoming:tsk_far";
  expect(app.shows(`id:task-group-pending >> ${id}`)).toBe(true);
  expect(app.shows(`id:task-status:incoming:tsk_far >> text:等你允许`)).toBe(true);
  // No decision is made here: no 接单 or 拒绝 on the board.
  expect(app.shows("id:task-board >> text:接单")).toBe(false);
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
