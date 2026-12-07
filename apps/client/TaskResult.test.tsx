// A subtask's result is not the user's message: in the queue it is one quiet line with no actions, in the transcript a row named
// after the subtask, and a rejected queue action says why.
import { expect, open, test } from "nsh/test";

const TITLE = "定位 SignatureMismatch 的根因，给出最小修复 diff，并跑签名相关测试";

test("a queued subtask result is a quiet line without the user's queue actions", async () => {
  const app = await open("./testing/TaskResultApp.tsx", { platform: "macos", width: 960, height: 900, clock: {} });
  await app.waitFor("id:queued-result:1");
  // The thread's turn waits on an approval of its own, so the line says what the result waits for.
  expect(app.texts()).toContain(`子任务「${TITLE}」的结果已返回，这一轮在等你批准，处理后交给 agent`);
  // The writer accepts no edit, cancel or promote for a result: none is offered.
  expect(app.shows("id:queued-promote:1")).toBe(false);
  expect(app.shows("id:queued-edit:1")).toBe(false);
  expect(app.shows("id:queued-remove:1")).toBe(false);
  expect(app.shows("id:queued-bubble:1")).toBe(false);
  // The user's own queued message keeps its actions, and the count names only the user's messages.
  expect(app.shows("id:queued-promote:0")).toBe(true);
  expect(app.shows("id:queued-edit:0")).toBe(true);
  expect(app.shows("id:queued-summary")).toBe(false);
  app.dispose();
});

test("a rejected promote says why instead of a generic failure", async () => {
  const app = await open("./testing/TaskResultApp.tsx", { platform: "macos", width: 960, height: 900, clock: {} });
  await app.waitFor("id:queued-promote:0");
  await app.press("id:queued-promote:0");
  await app.waitFor("id:queued-error:0");
  expect(app.texts()).toContain("这一轮已经结束，消息会按顺序发出");
  expect(app.texts()).not.toContain("立即发送失败，请重试");
  app.dispose();
});

test("a delivered subtask result is a row named after the subtask, folded when long and never a user bubble", async () => {
  const app = await open("./testing/TaskResultApp.tsx", { platform: "macos", width: 960, height: 900, clock: {} });
  await app.waitFor("id:task-result:itm_task_result_short");
  expect(app.texts()).toContain("子任务结果");
  expect(app.texts()).toContain(TITLE);
  expect(app.texts()).toContain("dev-vm · Codex");
  expect(app.texts()).toContain("· 并入本轮");
  expect(app.shows("id:task-result-source:itm_task_result_short")).toBe(true);
  expect(app.shows("id:task-result-copy:itm_task_result_short")).toBe(true);
  // Not the user's prompt: no bubble, quote or retry.
  expect(app.shows("id:msg-bubble:itm_task_result_short")).toBe(false);
  expect(app.shows("id:msg-quote:itm_task_result_short")).toBe(false);
  expect(app.texts().some(text => text.startsWith("[result of"))).toBe(false);
  // Short results show whole; long ones start folded and open on 展开.
  expect(app.shows("id:task-result-more:itm_task_result_short")).toBe(false);
  expect(app.shows("id:task-result-more:itm_task_result_long")).toBe(true);
  await app.press("id:task-result-more:itm_task_result_long");
  expect(app.texts()).toContain("收起");
  app.dispose();
});
