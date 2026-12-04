// How a task record becomes a card, a sidebar row, a status count and a notification (protocol §8.2, §8.5, §8.8): every state has
// its own words, a queued subtask is never running, and a name is never an id. Pure data, so the root `bun test` covers it.
import { describe, expect, test } from "bun:test";
import type { RecordBody } from "@bosun/protocol";
import { summarize, taskItem } from "../../apps/client/src/data/record-view";
import { progressItemLabel, subagentText, subtaskItem } from "../../apps/client/src/data/progress";
import { subtaskRowDetail } from "../../apps/client/src/data/sidebar-rows";
import { projectStatus } from "../../apps/client/src/data/status";
import { SignalTracker } from "../../apps/client/src/notify/signals";
import type { SubtaskState, ThreadSummary } from "../../apps/client/src/data/types";

// The card's words live in a TSX module that needs the nsh runtime; the table is mirrored here and pinned by SubtaskStates.test.tsx.
const queue = { reason: "fan_out", position: 2, limit: 4 };
const record = (data: Record<string, unknown>, status: RecordBody["status"] = "pending"): RecordBody => ({
  item: "tsk_3", kind: "task", run: "run_1", ts: 1, status,
  data: { task: "tsk_3", attempt: "tsk_3.a1", target: { machine: "dev_vm", runtime: "codex", project: "prj_pay" }, title: "Fix the callback", ...data },
});

describe("a queued subtask", () => {
  test("is queued, not running, with its place from the record", () => {
    const item = taskItem(record({ state: "queued", queue }));
    expect(item.state).toBe("queued");
    expect(item.queue).toEqual({ position: 2, limit: 4 });
    expect(item.body).toBe("排在第 2 位，同时最多运行 4 个子任务。");
  });

  test("with a malformed queue field is still queued, with no place and no invented one", () => {
    for (const bad of [{ position: 0, limit: 4, reason: "fan_out" }, { position: 1, limit: 4 }, { position: "2", limit: 4, reason: "fan_out" }, "soon"]) {
      const item = taskItem(record({ state: "queued", queue: bad }));
      expect(item.state).toBe("queued");
      expect(item.queue).toBeUndefined();
      expect(item.body).toBe("在排队，有空位后自动开始。");
    }
  });

  test("a persisted intent that found the queue full reads as queued, unless it still waits for a prerequisite", () => {
    expect(taskItem(record({ state: "blocked", reason: "queue_full" })).state).toBe("queued");
    expect(taskItem(record({ state: "blocked", reason: "queue_full" })).body).toBe("排队的子任务太多，腾出位置后会自动继续");
    expect(taskItem(record({ state: "blocked", reason: "queue_full", blockedBy: ["tsk_1"] })).state).toBe("blocked");
    // A reopened or retried attempt carries `supersedes`; with no prerequisite it still waits for the queue (§8.8).
    const retried = taskItem(record({ state: "blocked", reason: "queue_full", attempt: "tsk_3.a2", supersedes: "tsk_3.a1" }));
    expect(retried.state).toBe("queued");
    expect(retried.supersedes).toBe("tsk_3.a1");
    expect(taskItem(record({ state: "blocked", attempt: "tsk_3.a2", supersedes: "tsk_3.a1" })).state).toBe("blocked");
    expect(taskItem(record({ state: "blocked" })).state).toBe("blocked");
  });

  test("says 排队中 on its sidebar row, which has no running dot of its own", () => {
    const parent = "dev_mac";
    expect(subtaskRowDetail(parent, { machine: "dev_vm", state: "queued" }, id => id === "dev_vm" ? "dev-vm" : id)).toBe("dev-vm · 排队中");
    expect(subtaskRowDetail(parent, { machine: parent, state: "queued" }, id => id)).toBe("排队中");
    expect(subtaskRowDetail(parent, { machine: parent, state: "running" }, id => id)).toBeUndefined();
    expect(subtaskRowDetail(parent, { machine: "dev_vm", state: "running" }, () => "dev-vm")).toBe("dev-vm");
    expect(subtaskRowDetail(parent, { machine: parent, state: "unknown" }, id => id)).toBe("状态未知");
  });

  test("is not counted as running by the status bar, and not as running by the progress pill", () => {
    const running = { ...record({ state: "running" }, "running"), item: "tsk_4" };
    (running.data as Record<string, unknown>).task = "tsk_4";
    (running.data as Record<string, unknown>).attempt = "tsk_4.a1";
    const summary = summarize("thr_a", "dev_mac", [record({ state: "queued", queue }), running]);
    expect(summary.subtasks.map(task => task.state)).toEqual(["queued", "running"]);
    const status = projectStatus(new Map([[summary.id, summary as ThreadSummary]]));
    expect(status.running.map(task => task.subtaskItemId)).toEqual(["tsk_4"]);
    expect(status.waiting).toEqual([]);

    const [queued, active] = summary.subtasks.map(task => subtaskItem(task, 0));
    expect(queued).toMatchObject({ state: "pending", queued: true });
    expect(active).toMatchObject({ state: "running" });
    expect(progressItemLabel(queued!)).toBe("排队中");
    expect(progressItemLabel({ state: "pending" })).toBe("待启动");
    expect(subagentText([queued!, active!])).toBe("1 个运行中 · 1 个排队中");
    expect(subagentText([queued!])).toBe("1 个排队中");
  });

  test("raises no notification", () => {
    const tracker = new SignalTracker({ titleOf: () => "线程", machine: (id) => id, place: () => "" });
    const item = { ...taskItem(record({ state: "queued", queue })), kind: "subtask" };
    expect(tracker.take({ type: "item", threadId: "thr_a", item } as never)).toEqual([]);
  });
});

describe("every state has its own honest words", () => {
  const wire: [string, SubtaskState][] = [
    ["requested", "sending"], ["not_delivered", "not_delivered"], ["accepted", "accepted"], ["pending_policy", "pending_policy"],
    ["not_started", "not_started"], ["running", "running"], ["waiting_approval", "waiting_approval"], ["waiting_input", "waiting_input"],
    ["stalled", "stalled"], ["paused", "paused"], ["cancelling", "cancelling"], ["done", "done"], ["failed", "failed"],
    ["cancelled", "cancelled"], ["declined", "declined"], ["blocked", "blocked"], ["blocked_failed", "blocked_failed"], ["queued", "queued"],
  ];
  test.each(wire)("%s is %s", (state, shown) => {
    expect(taskItem(record({ state })).state).toBe(shown);
  });

  test("a state this build does not know is `unknown`, never running", () => {
    for (const state of ["warming_up", "", 7, null, {}]) {
      expect(taskItem(record({ state }, "running")).state).toBe("unknown");
    }
  });

  test("a record from before `state` existed reads from its generic status", () => {
    const old = (status: RecordBody["status"]) => taskItem({ ...record({}), status, data: { ...record({}).data, state: undefined } }).state;
    expect(old("completed")).toBe("done");
    expect(old("failed")).toBe("failed");
    expect(old("running")).toBe("running");
  });

  test("a reason code reads as words, and an unknown code is hidden, never printed", () => {
    expect(taskItem(record({ state: "not_started", reason: "runtime_logged_out" })).body).toBe("目标机器上的运行时未登录");
    expect(taskItem(record({ state: "failed", reason: "start_breaker_open" })).body).toBe("连续 3 次启动失败，已停止自动重试");
    expect(taskItem(record({ state: "failed", reason: "target_revoked" })).body).toBe("目标机器已移除");
    expect(taskItem(record({ state: "failed", reason: "some_new_code" })).body).toBe("");
    // Unknown codes of any shape, and free text, are hidden: only a code with words is printed.
    for (const reason of ["some-new-code", "someNewCode", "E_NOENT", "ENOENT", "timeoutexceededbyalongmargin", "x", "Codex ran out of credits", "runtime_logged_out2"]) {
      expect(taskItem(record({ state: "failed", reason })).body).toBe("");
    }
    expect(taskItem(record({ state: "failed", reason: "some_new_code", summary: "它写的总结" })).body).toBe("它写的总结");
  });

  test("an open breaker is projected whole or not at all, and only a valid one", () => {
    expect(taskItem(record({ state: "failed", breaker: { chain: "chain_1", failedStarts: 3, state: "open" } })).breaker).toEqual({ chain: "chain_1", state: "open" });
    for (const breaker of [{ chain: "chain_1", failedStarts: 2, state: "open" }, { chain: "chain_1", failedStarts: 4, state: "closed" }, { chain: "", failedStarts: 3, state: "open" },
      { chain: "chain_1", failedStarts: 3, state: "open", extra: 1 }, "open"]) {
      expect(taskItem(record({ state: "failed", breaker })).breaker).toBeUndefined();
    }
    const summary = summarize("thr_a", "dev_mac", [record({ state: "failed", breaker: { chain: "chain_1", failedStarts: 3, state: "open" } }, "failed")]);
    expect(summary.subtasks[0]!.breaker).toEqual({ chain: "chain_1", state: "open" });
  });
});
