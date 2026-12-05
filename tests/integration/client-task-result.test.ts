import { expect, test } from "bun:test";
import type { RecordBody } from "@bosun/protocol";
import { queueActionError } from "../../apps/client/src/data/queue-copy";
import { pendingQueue, summarize, taskResultOf, timelineItem } from "../../apps/client/src/data/record-view";
import { turnFooters } from "../../apps/client/src/data/turn-footer";

const TASK = "tsk_00000000-0000-4000-8000-000000000001";
const ATTEMPT = TASK + ".a1";
const CHILD = "thr_child";

const result = (over: Partial<RecordBody> = {}, data: Record<string, unknown> = {}): RecordBody => ({
  item: "itm_task_result_" + ATTEMPT, kind: "user_message", ts: 1_800_000_000_000, status: "completed", run: "run_2",
  data: { text: `[result of ${TASK}]\n## 结论\n签名错误来自编码。`, origin: "agent", from: CHILD, delivery: "queue", ...data },
  ...over,
} as RecordBody);

test("a delivered task result projects as a result row, not a user prompt", () => {
  expect(timelineItem(result())).toEqual({
    kind: "task_result", id: "itm_task_result_" + ATTEMPT, md: "## 结论\n签名错误来自编码。", task: TASK, attempt: ATTEMPT,
    childThreadId: CHILD, steer: false, run: "run_2", ts: 1_800_000_000_000,
  });
  // A redelivered result keeps its attempt; a steered one joined the running turn.
  expect(timelineItem(result({ item: "itm_task_result_" + ATTEMPT + "_2" }, { delivery: "steer" })))
    .toMatchObject({ kind: "task_result", attempt: ATTEMPT, steer: true });
  // The user's own message, even one starting with the same words, stays a user row.
  expect(timelineItem(result({ item: "itm_user_1" }, { origin: "user", from: "dev_mac" }))).toMatchObject({ kind: "user" });
  expect(taskResultOf(result({}, { origin: "user" }))).toBeUndefined();
});

test("a queued task result carries its binding and delivery-unknown state, never the user's actions", () => {
  const { run: _run, ...queued } = result({ status: "pending" },
    { taskResultRuntimeGen: "gen_1", taskResultAttempt: ATTEMPT, queue: { position: 2 } });
  const pending: RecordBody = queued;
  const user = { item: "itm_q1", kind: "user_message", ts: 1, status: "pending",
    data: { text: "顺便看下重试", origin: "user", from: "dev_mac", delivery: "queue", queue: { position: 1 } } } as RecordBody;
  expect(pendingQueue([pending, user])).toEqual([
    { id: "itm_q1", text: "顺便看下重试" },
    { id: "itm_task_result_" + ATTEMPT, text: "## 结论\n签名错误来自编码。", taskResult: { task: TASK, childThreadId: CHILD } },
  ]);
  const unknown = { ...pending, status: "waiting" as const, data: { ...pending.data, dispatch: { state: "unknown", run: "run_1", at: 2 } } };
  expect(pendingQueue([unknown])[0]?.taskResult).toEqual({ task: TASK, childThreadId: CHILD, unknown: true });
});

test("a task result never names the thread, but closes the turn it started", () => {
  const header = { item: "itm_thread", kind: "thread", ts: 1, status: "completed",
    data: { machine: "dev_mac", runtime: "codex", project: { id: "p", name: "p" } } } as unknown as RecordBody;
  const prompt = { item: "itm_u1", kind: "user_message", ts: 3, status: "completed",
    data: { text: "修一下签名", origin: "user", from: "dev_mac", delivery: "new" } } as RecordBody;
  const summary = summarize("thr_parent", "dev_mac", [header, result({ ts: 2 }), prompt]);
  expect(summary.title).toBe("修一下签名");
  const items = [
    { kind: "assistant", id: "a1", md: "开始", run: "run_1", streaming: false },
    timelineItem(result())!,
    { kind: "assistant", id: "a2", md: "收到结果", run: "run_2", streaming: false },
  ] as Parameters<typeof turnFooters>[0];
  expect([...turnFooters(items).owners]).toEqual(["a1", "a2"]);
});

test("a rejected queue action says why", () => {
  const rejected = (code: string) => Object.assign(new Error(code), { code });
  expect(queueActionError("promote", rejected("stale_run"))).toBe("这一轮已经结束，消息会按顺序发出");
  expect(queueActionError("promote", rejected("denied"))).toBe("这条消息不能立即发送");
  expect(queueActionError("edit", rejected("already_dispatched"))).toBe("这条消息已经发出，无法修改");
  expect(queueActionError("cancel", rejected("busy"))).toBe("机器正在处理另一条消息，请稍后再试");
  expect(queueActionError("promote", rejected("limited"))).toBe("已达用量上限，重置后按顺序发出");
  expect(queueActionError("edit", rejected("expired"))).toBe("这条消息已过期，不会再发送");
  expect(queueActionError("promote", rejected("runtime_unavailable"))).toBe("运行时暂时不可用，请稍后再试");
  expect(queueActionError("cancel", rejected("unavailable"))).toBe("机器暂时无法处理，请稍后再试");
  expect(queueActionError("promote", rejected("toString"))).toBe("立即发送失败，请重试");
  expect(queueActionError("edit", new Error("network"))).toBe("保存失败，请重试");
  expect(queueActionError("cancel", undefined)).toBe("取消失败，请重试");
});
