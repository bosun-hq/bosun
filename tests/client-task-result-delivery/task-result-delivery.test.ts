// Whether a finished subtask's outcome reached the parent agent, as the parent thread's records show it
// (apps/client/src/data/task-result-delivery.ts), and the line the subtask and task board cards show. All records are synthetic.
import { describe, expect, test } from "bun:test";
import type { RecordBody } from "@bosun/protocol";
import { summarize, taskResultOf } from "../../apps/client/src/data/record-view";
import { taskBoard } from "../../apps/client/src/data/task-board";
import { taskResultDeliveries, taskResultNote } from "../../apps/client/src/data/task-result-delivery";
import type { SubtaskState } from "../../apps/client/src/data/types";

const header: RecordBody = {
  item: "itm_thread", kind: "thread", run: "run_0", ts: 1, status: "completed",
  data: { title: "Parent", runtime: "claude", project: { id: "prj_demo", name: "demo" } },
};

const card = (state: string, attempt = "tsk_1.a1"): RecordBody => ({
  item: "tsk_1", kind: "task", run: "run_1", ts: 10, status: state === "done" ? "completed" : "failed",
  data: { task: "tsk_1", attempt, state, title: "Check the build", target: { machine: "dev_vm", runtime: "codex", project: "prj_demo" },
    ...(state === "done" && { result: { summary: "All green" } }) },
});

const result = (status: RecordBody["status"], attempt = "tsk_1.a1", suffix = "", tagged = true): RecordBody => ({
  item: `itm_task_result_${attempt}${suffix}`, kind: "user_message", run: "run_2", ts: 20, status,
  data: { text: "[result of tsk_1]\nAll green", origin: "agent", from: "thr_child",
    ...(tagged && { taskResultRuntimeGen: "gen_1", taskResultAttempt: attempt }) },
});

const receipt = (attempt = "tsk_1.a1"): RecordBody => ({
  item: `ntc_task_result_${attempt}`, kind: "notice", run: "run_2", ts: 21, status: "completed",
  data: { level: "info", code: "task_result_delivered", task: "tsk_1", attempt },
});

const judge = (records: RecordBody[], state: SubtaskState = "done", attempt: string | undefined = "tsk_1.a1") =>
  taskResultDeliveries(records, body => taskResultOf(body)?.attempt)(attempt, state);

describe("taskResultDeliveries", () => {
  test("a receipt means delivered, by either path, whatever the result message says", () => {
    expect(judge([receipt()])).toBe("delivered"); // task_status: no result message at all
    expect(judge([result("completed"), receipt()])).toBe("delivered");
    expect(judge([result("pending"), receipt()])).toBe("delivered");
  });

  test("a queued or dispatching result message waits in the queue", () => {
    expect(judge([result("pending")])).toBe("queued");
    expect(judge([result("running")])).toBe("queued");
  });

  test("a result handed to the runtime without a receipt is unknown", () => {
    expect(judge([result("completed")])).toBe("unknown");
    expect(judge([result("waiting")])).toBe("unknown");
    // The runtime's delivered record of a redelivery carries no binding fields; its item names the attempt.
    expect(judge([result("cancelled"), result("completed", "tsk_1.a1", "_2", false)])).toBe("unknown");
  });

  test("a final outcome with neither a result message nor a receipt is unconfirmed", () => {
    expect(judge([])).toBe("unconfirmed");
    expect(judge([result("cancelled")])).toBe("unconfirmed");
    for (const state of ["failed", "cancelled", "declined", "not_started"] as const) expect(judge([], state)).toBe("unconfirmed");
  });

  test("a redelivery waiting in the queue outranks the cancelled message it replaced", () => {
    expect(judge([result("cancelled"), result("pending", "tsk_1.a1", "_2")])).toBe("queued");
  });

  test("only the card's own attempt counts", () => {
    expect(judge([result("completed", "tsk_1.a1"), receipt("tsk_1.a1")], "done", "tsk_1.a2")).toBe("unconfirmed");
    expect(judge([receipt("tsk_1.a2")], "done", "tsk_1.a1")).toBe("unconfirmed");
  });

  test("states without a final outcome, and cards without an attempt, are not judged", () => {
    for (const state of ["running", "waiting_input", "paused", "blocked_failed", "stalled", "cancelling", "unknown"] as const) {
      expect(judge([], state)).toBeUndefined();
    }
    expect(taskResultDeliveries([], body => taskResultOf(body)?.attempt)(undefined, "done")).toBeUndefined();
  });

  test("a receipt identified only by its item still counts", () => {
    const legacy = { ...receipt(), data: { level: "info", code: "task_result_delivered", text: "The task result reached the parent agent." } };
    expect(judge([legacy])).toBe("delivered");
  });

  test("a user's own message with a result-like item is not a result", () => {
    const own = { ...result("completed"), data: { text: "[result of tsk_1]\nAll green", origin: "user" } };
    expect(judge([own])).toBe("unconfirmed");
  });
});

describe("taskResultNote", () => {
  test("says only what is true until a receipt arrives, and nothing for a queued result", () => {
    expect(taskResultNote("unconfirmed")).toBe("结果已返回，尚未确认 agent 已收到");
    expect(taskResultNote("unknown")).toBe("子任务的结果已交给 agent，未收到确认，不会重复发送");
    expect(taskResultNote("queued")).toBeUndefined();
    expect(taskResultNote(undefined)).toBeUndefined();
  });
});

describe("summaries and the task board", () => {
  test("the parent summary carries the judgement of the current attempt's card", () => {
    expect(summarize("thr_parent", "dev_mac", [header, card("done")]).subtasks[0]?.resultDelivery).toBe("unconfirmed");
    expect(summarize("thr_parent", "dev_mac", [header, card("done"), result("pending")]).subtasks[0]?.resultDelivery).toBe("queued");
    expect(summarize("thr_parent", "dev_mac", [header, card("done"), result("completed"), receipt()]).subtasks[0])
      .toHaveProperty("resultDelivery", "delivered");
    expect(summarize("thr_parent", "dev_mac", [header, card("running")]).subtasks[0]).not.toHaveProperty("resultDelivery");
    // A retry is judged on its own attempt: the earlier attempt's receipt does not cover it.
    expect(summarize("thr_parent", "dev_mac", [header, receipt(), card("failed", "tsk_1.a2")]).subtasks[0]?.resultDelivery)
      .toBe("unconfirmed");
  });

  test("the board card carries it for the note under the card", () => {
    const parent = summarize("thr_parent", "dev_mac", [header, card("done")]);
    const [ended] = taskBoard({ threads: [parent], now: 100 }).ended;
    expect(ended?.resultDelivery).toBe("unconfirmed");
    expect(taskResultNote(ended?.resultDelivery)).toBe("结果已返回，尚未确认 agent 已收到");
    const delivered = summarize("thr_parent", "dev_mac", [header, card("done"), receipt()]);
    expect(taskResultNote(taskBoard({ threads: [delivered], now: 100 }).ended[0]?.resultDelivery)).toBeUndefined();
  });

  test("Rust bosund canonical notice wire format (`{ level: info, code: task_result_delivered, task, attempt }`) clears the warning via parseRecordBody", async () => {
    const { parseRecordBody } = await import("@bosun/protocol");
    const rawRustNotice = {
      item: "ntc_task_result_tsk_1.a1",
      kind: "notice",
      run: "run_parent_2",
      ts: 22,
      status: "completed",
      data: {
        level: "info",
        code: "task_result_delivered",
        task: "tsk_1",
        attempt: "tsk_1.a1",
      },
    };
    const parsed = parseRecordBody(rawRustNotice);
    expect(parsed).not.toBeNull();
    // Without the Rust notice, completed `itm_task_result` stays honestly "unknown".
    const withoutNotice = summarize("thr_parent", "dev_mac", [header, card("done"), result("completed")]);
    expect(withoutNotice.subtasks[0]?.resultDelivery).toBe("unknown");
    expect(taskResultNote(withoutNotice.subtasks[0]?.resultDelivery)).toBe("子任务的结果已交给 agent，未收到确认，不会重复发送");
    // With the exact parsed Rust notice, it resolves to "delivered" and clears the warning.
    const withNotice = summarize("thr_parent", "dev_mac", [header, card("done"), result("completed"), parsed!]);
    expect(withNotice.subtasks[0]?.resultDelivery).toBe("delivered");
    expect(taskResultNote(taskBoard({ threads: [withNotice], now: 100 }).ended[0]?.resultDelivery)).toBeUndefined();
  });
});
