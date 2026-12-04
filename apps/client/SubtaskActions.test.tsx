// Subtask states and the signed stop / cancel / reopen controls on the desktop card and the sidebar row: a queued subtask is never
// running, an untitled one is never an id, a control exists only for the exact current attempt on a writable thread whose writer
// serves it while connected, every refusal has words, and nothing changes the card but the verified record. Headless:
// `nsh test SubtaskActions.test.tsx`. The pure rules are tests/client-subagents and tests/integration/client-task-commands.test.ts.
import { expect, open, test } from "nsh/test";
import type { App } from "nsh/test";
import { TASK_PRESS_SETTLE_MS, taskCommandMessage, taskCommandUnconfirmed, type TaskCommandFailureKind } from "./src/data/subtask-actions";

const start = async (params: Record<string, string> = {}, wait = "id:subtask:s_nameless") => {
  const app = await open("./testing/SubtaskActionsApp.tsx", { platform: "macos", width: 1440, height: 3200, clock: {}, host: { params } });
  await app.waitFor("id:thread:t-pay");
  await app.press("id:thread:t-pay");
  await app.waitFor(wait);
  return app;
};

const calls = (app: App) => app.texts().find(text => /^(cancel|reopen) /.test(text)) ?? "";
const buttons = (app: App, card: string) => app.count(`id:subtask:s_${card} >> role:button`);
const pills = (app: App, card: string) => ["stop", "cancel", "reopen"].filter(action => app.shows(`id:task-${action}:s_${card}`));

test("a queued subtask says 排队中 on its card and its sidebar row, never 运行中", async () => {
  const app = await start();
  expect(app.shows("id:subtask-state:s_queued >> text:排队中")).toBe(true);
  expect(app.texts().some(text => text.includes("排在第 2 位"))).toBe(true);
  expect(app.shows("id:subtask:s_queued >> text:运行中")).toBe(false);
  expect(app.shows("id:subtask-state:s_running >> text:运行中")).toBe(true);
  // The row names the state in words (a queued subtask has no running dot), and the parent's counts say it too.
  expect(app.shows("id:subtask-row:s_queued >> text:/排队中/")).toBe(true);
  expect(app.shows("id:subtask-row:s_running >> text:/排队中/")).toBe(false);
  expect(app.shows("label:子任务：Card queued，dev-vm · 排队中")).toBe(true);
});

test("an untitled subtask is named by its instruction's first line, else 新线程, never an id", async () => {
  const app = await start();
  expect(app.shows("id:subtask:s_untitled >> text:Find the root cause")).toBe(true);
  expect(app.shows("id:subtask-row:s_untitled >> text:Find the root cause")).toBe(true);
  expect(app.shows("id:subtask:s_nameless >> text:新线程")).toBe(true);
  expect(app.shows("id:subtask-row:s_nameless >> text:新线程")).toBe(true);
  for (const text of app.texts().filter(text => !/^(cancel|reopen) /.test(text))) expect(text).not.toMatch(/tsk_/);
});

test("a source with the ports draws 停止 on running work, 取消 on work that never ran, 重新打开 on an open breaker, and nothing else", async () => {
  const app = await start();
  expect(Object.fromEntries(["running", "stalled", "queued", "not_delivered", "blocked", "tripped", "failed", "cancelling", "done", "waiting_input", "untitled", "nameless"]
    .map(card => [card, pills(app, card)]))).toEqual({
    running: ["stop"], stalled: ["stop"], queued: ["cancel"], not_delivered: ["cancel"], blocked: ["cancel"], tripped: ["reopen"],
    failed: [], cancelling: [], done: [], waiting_input: [], untitled: ["stop"], nameless: ["cancel"],
  });
  expect(app.shows("id:task-stop:s_running >> text:停止")).toBe(true);
  expect(app.shows("id:task-cancel:s_queued >> text:取消")).toBe(true);
  expect(app.shows("id:task-reopen:s_tripped >> text:重新打开")).toBe(true);
  expect(app.shows("id:subtask:s_tripped >> text:连续 3 次启动失败，已停止自动重试")).toBe(true);
  // Only these buttons: the reply box of a waiting card and the footers are the board's own controls.
  expect(buttons(app, "failed")).toBe(0);
  expect(buttons(app, "cancelling")).toBe(0);
});

test("stopping signs the exact attempt, holds the control, and leaves the card as it was until the record changes", async () => {
  const app = await start({ delay: "400" });
  await app.press("id:task-stop:s_running");
  await app.waitFor("id:task-stop:s_running >> text:正在停止…");
  expect(calls(app)).toBe("cancel t-pay tsk_running tsk_running.a1");
  // The held control is disabled: a press while it is in flight is refused by the control itself and sends nothing.
  await expect(app.press("id:task-stop:s_running")).rejects.toThrow();
  await app.wait(500);
  expect(calls(app)).toBe("cancel t-pay tsk_running tsk_running.a1");
  // The writer's answer is not the record: the card still says 运行中 and the control stays held.
  expect(app.shows("id:subtask-state:s_running >> text:运行中")).toBe(true);
  expect(app.shows("id:subtask-state:s_running >> text:正在取消")).toBe(false);
  expect(app.shows("id:task-stop:s_running >> text:正在停止…")).toBe(true);
  expect(app.shows("id:task-command-error:s_running")).toBe(false);
});

test("an applied press that no record confirms is released with an honest line after the settle time", async () => {
  const app = await start();
  await app.press("id:task-stop:s_running");
  await app.waitFor("id:task-stop:s_running >> text:正在停止…");
  await app.wait(TASK_PRESS_SETTLE_MS - 1_000);
  expect(app.shows("id:task-stop:s_running >> text:正在停止…")).toBe(true);
  await app.wait(2_000);
  await app.waitFor("id:task-command-error:s_running");
  expect(app.texts()).toContain(taskCommandUnconfirmed);
  // Nothing was confirmed, so the card is as it was and the control is back for another try.
  expect(app.shows("id:subtask-state:s_running >> text:运行中")).toBe(true);
  expect(app.shows("id:task-stop:s_running >> text:停止")).toBe(true);
});

test("reopening signs the exact attempt and the breaker chain", async () => {
  const app = await start();
  await app.press("id:task-reopen:s_tripped");
  await app.waitFor("text:reopen t-pay tsk_tripped tsk_tripped.a1 chain_1");
  expect(app.shows("id:subtask-state:s_tripped >> text:失败")).toBe(true);
  expect(app.shows("id:task-reopen:s_tripped >> text:正在重新打开…")).toBe(true);
});

test("cancelling work that never ran signs a cancel for its attempt", async () => {
  const app = await start();
  await app.press("id:task-cancel:s_queued");
  await app.waitFor("text:cancel t-pay tsk_queued tsk_queued.a1");
  expect(app.shows("id:subtask-state:s_queued >> text:排队中")).toBe(true);
});

const refusals: [string, TaskCommandFailureKind][] = [
  ["stale", "stale"], ["closed", "closed"], ["busy", "busy"], ["unknown", "unknown"], ["offline", "offline"], ["refused", "refused"],
  ["unsupported", "unsupported"], ["not_sent", "not_sent"], ["not_target", "not_target"], ["invalid", "invalid"], ["failed", "failed"],
  ["paused", "paused"], ["behind", "behind"],
];

for (const [answer, kind] of refusals) test(`a ${answer} answer says why in words and is never success`, async () => {
  const app = await start({ cancel: answer }, "id:task-stop:s_running");
  await app.press("id:task-stop:s_running");
  await app.waitFor("id:task-command-error:s_running");
  expect(app.texts()).toContain(taskCommandMessage("stop", kind));
  // Nothing was applied: the card is as it was, and the held label is gone.
  expect(app.shows("id:subtask-state:s_running >> text:运行中")).toBe(true);
  expect(app.shows("id:task-stop:s_running >> text:正在停止…")).toBe(false);
  for (const text of app.texts().filter(text => !/^(cancel|reopen) /.test(text))) expect(text).not.toMatch(/stale_attempt|delivery_unknown|tsk_/);
});

test("an uncertain answer keeps the control so the person can try again, a refusal that cannot change removes it", async () => {
  const uncertain = await start({ cancel: "unknown" }, "id:task-stop:s_running");
  await uncertain.press("id:task-stop:s_running");
  await uncertain.waitFor("id:task-command-error:s_running");
  expect(uncertain.shows("id:task-stop:s_running >> text:停止")).toBe(true);
  await uncertain.press("id:task-stop:s_running");
  await uncertain.waitFor("text:/^cancel t-pay tsk_running tsk_running.a1\\|cancel t-pay tsk_running tsk_running.a1$/");

  const stale = await start({ cancel: "stale" }, "id:task-stop:s_running");
  await stale.press("id:task-stop:s_running");
  await stale.waitFor("id:task-command-error:s_running");
  expect(stale.shows("id:task-stop:s_running")).toBe(false);
});

test("a reopen that the writer refuses says so, in its own words", async () => {
  const app = await start({ reopen: "busy" }, "id:task-reopen:s_tripped");
  await app.press("id:task-reopen:s_tripped");
  await app.waitFor("id:task-command-error:s_tripped");
  expect(app.texts()).toContain(taskCommandMessage("reopen", "busy"));
});

test("no control is drawn when it cannot work: no port, a writer that does not serve it, a read-only source, or no connection", async () => {
  for (const params of [{ port: "0" }, { cap: "none" }, { readonly: "1" }] as Record<string, string>[]) {
    const app = await start(params);
    for (const card of ["running", "queued", "tripped", "stalled", "not_delivered"]) expect(pills(app, card)).toEqual([]);
    await app.hover("id:subtask-row:s_running");
    expect(app.shows("id:subtask-menu:s_running")).toBe(false);
  }
  const app = await start({}, "id:task-stop:s_running");
  await app.press("id:go-offline");
  await app.waitFor("id:task-stop:s_running", { state: "gone" });
  for (const card of ["running", "queued", "tripped"]) expect(pills(app, card)).toEqual([]);
});

test("the sidebar row's menu has the same controls, for the same subtasks", async () => {
  const app = await start();
  await app.hover("id:subtask-row:s_running");
  await app.waitFor("id:subtask-menu:s_running");
  await app.press("id:subtask-menu:s_running");
  expect(app.shows("id:subtask-menu-stop:s_running >> text:停止")).toBe(true);
  await app.press("id:subtask-menu-stop:s_running");
  await app.waitFor("text:cancel t-pay tsk_running tsk_running.a1");
  // A row with no control has no "…" at all.
  await app.hover("id:subtask-row:s_waiting_input");
  expect(app.shows("id:subtask-menu:s_waiting_input")).toBe(false);
});

test("the row menu keeps a refusal in view and offers 取消 for a queued row", async () => {
  const app = await start({ cancel: "closed" });
  await app.hover("id:subtask-row:s_queued");
  await app.waitFor("id:subtask-menu:s_queued");
  await app.press("id:subtask-menu:s_queued");
  expect(app.shows("id:subtask-menu-cancel:s_queued >> text:取消")).toBe(true);
  await app.press("id:subtask-menu-cancel:s_queued");
  await app.waitFor("id:subtask-menu-error:s_queued");
  expect(app.texts()).toContain(taskCommandMessage("cancel", "closed"));
});
