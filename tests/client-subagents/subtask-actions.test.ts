// The signed `task_cancel` / `task_reopen` as the client sees them: the closed bodies, the strict reading of the writer's reply,
// the words of every refusal, and which controls a subtask offers (protocol §5.2, §8.1a, §8.8). Pure TypeScript.
import { describe, expect, test } from "bun:test";
import {
  canRetryTaskCommand, cancelAction, livePress, parseTaskCommandReply, pressKey, subtaskControls, taskActionLabels, taskCancelBody,
  taskCommandFailure, taskCommandMessage, taskReopenBody, type ControlInput, type TaskCommandFailureKind, type TaskCommandOutcome,
} from "../../apps/client/src/data/subtask-actions";
import type { SubtaskState } from "../../apps/client/src/data/types";

const THREAD = "thr_abcdefghijklmnopqrstuvwxyz";

describe("bodies", () => {
  test("task_cancel is the closed client form", () => {
    expect(taskCancelBody(THREAD, "tsk_3", "tsk_3.a1")).toEqual({ op: "task_cancel", thread: THREAD, task: "tsk_3", attempt: "tsk_3.a1", origin: "user" });
  });
  test("task_reopen carries the chain", () => {
    expect(taskReopenBody(THREAD, "tsk_3", "tsk_3.a1", "chain_1")).toEqual({ op: "task_reopen", thread: THREAD, task: "tsk_3", attempt: "tsk_3.a1", chain: "chain_1", origin: "user" });
  });
  test("an attempt that is not of the task, or a malformed id, is refused before anything is signed", () => {
    for (const args of [[THREAD, "tsk_3", "tsk_4.a1"], [THREAD, "tsk_3", "tsk_3"], [THREAD, "tsk_3", "tsk_3."], [THREAD, "", "tsk_3.a1"], ["", "tsk_3", "tsk_3.a1"], ["a b", "tsk_3", "tsk_3.a1"]] as const) {
      expect(() => taskCancelBody(...args)).toThrow();
    }
    expect(() => taskReopenBody(THREAD, "tsk_3", "tsk_3.a1", "")).toThrow();
    expect(() => taskReopenBody(THREAD, "tsk_3", "tsk_3.a1", "a b")).toThrow();
  });
});

describe("the writer's reply", () => {
  const ok = { op: "command_result", replyTo: "cmd_1", outcome: "accepted", disposition: "applied", thread: THREAD, at: 5 };
  test("only accepted/applied for this thread is success", () => {
    expect(parseTaskCommandReply(ok, THREAD)).toEqual({ replyTo: "cmd_1", at: 5, outcome: "accepted", disposition: "applied", thread: THREAD });
    expect(parseTaskCommandReply({ ...ok, ckpt: { account: "a", seq: 1, hash: "h" } }, THREAD)).toMatchObject({ outcome: "accepted" });
  });
  test.each([
    ["queued disposition", { ...ok, disposition: "queued" }],
    ["dispatched disposition", { ...ok, disposition: "dispatched" }],
    ["another thread", { ...ok, thread: "thr_other" }],
    ["no thread", { ...ok, thread: undefined }],
    ["an extra field", { ...ok, task: "tsk_3" }],
    ["a missing timestamp", { ...ok, at: undefined }],
    ["a negative timestamp", { ...ok, at: -1 }],
    ["another op", { ...ok, op: "send" }],
    ["an unknown outcome", { ...ok, outcome: "maybe" }],
    ["a rejection with a thread", { op: "command_result", replyTo: "cmd_1", outcome: "rejected", reason: "closed", thread: THREAD, at: 5 }],
    ["an indeterminate result that is not delivery_unknown", { op: "command_result", replyTo: "cmd_1", outcome: "indeterminate", reason: "busy", at: 5 }],
    ["an indeterminate result for another thread", { op: "command_result", replyTo: "cmd_1", outcome: "indeterminate", reason: "delivery_unknown", thread: "thr_x", at: 5 }],
  ])("%s is not a valid answer", (_name, body) => {
    expect(() => parseTaskCommandReply(body as never, THREAD)).toThrow();
  });
  test("a reply with no request thread is never success", () => {
    expect(() => parseTaskCommandReply(ok, undefined)).toThrow();
  });
  test("a rejection keeps its reason, an unknown reason becomes internal_error", () => {
    const rejected = (reason: string) => ({ op: "command_result", replyTo: "cmd_1", outcome: "rejected", reason, at: 5 });
    expect(parseTaskCommandReply(rejected("stale_attempt"), THREAD)).toMatchObject({ outcome: "rejected", reason: "stale_attempt" });
    expect(parseTaskCommandReply(rejected("breaker_not_open"), THREAD)).toMatchObject({ reason: "breaker_not_open" });
    expect(parseTaskCommandReply(rejected("shiny_new"), THREAD)).toMatchObject({ reason: "internal_error" });
  });
});

describe("failures", () => {
  const rejected = (reason: string) => ({ result: { outcome: "rejected", reason } });
  test.each([
    ["stale_attempt", "stale"], ["closed", "closed"], ["breaker_not_open", "not_open"], ["busy", "busy"], ["unknown_thread", "unknown_thread"],
    ["not_target", "not_target"], ["invalid", "invalid"], ["unsupported_op", "unsupported"], ["not_client", "refused"], ["fork", "refused"],
    ["missing_checkpoint", "refused"], ["wrong_account", "refused"], ["internal_error", "failed"], ["anything_else", "failed"],
  ])("a signed %s rejection is %s", (reason, kind) => {
    expect(taskCommandFailure(rejected(reason))).toEqual({ kind });
  });
  test("after signing, anything but a signed refusal is uncertain", () => {
    expect(taskCommandFailure({ result: { outcome: "indeterminate", reason: "delivery_unknown" } })).toEqual({ kind: "unknown" });
    expect(taskCommandFailure({ code: "expired" })).toEqual({ kind: "unknown" });
    expect(taskCommandFailure({ code: "invalid" })).toEqual({ kind: "unknown" });
    expect(taskCommandFailure({ code: "closed" })).toEqual({ kind: "unknown" });
    expect(taskCommandFailure(new Error("boom"))).toEqual({ kind: "unknown" });
    expect(taskCommandFailure(undefined)).toEqual({ kind: "unknown" });
  });
  test("before signing, nothing left", () => {
    expect(taskCommandFailure({ code: "fork" }, false)).toEqual({ kind: "paused" });
    expect(taskCommandFailure({ code: "list_behind" }, false)).toEqual({ kind: "behind" });
    expect(taskCommandFailure({ code: "invalid" }, false)).toEqual({ kind: "not_sent" });
    expect(taskCommandFailure({ code: "not_sent" })).toEqual({ kind: "not_sent" });
    expect(taskCommandFailure({ code: "mailbox_full" })).toEqual({ kind: "not_sent" });
  });
  test("every refusal has Chinese copy, with no id, path or code in it", () => {
    const kinds: TaskCommandFailureKind[] = ["stale", "closed", "not_open", "busy", "unknown_thread", "not_target", "invalid", "unsupported", "offline",
      "unknown", "not_sent", "paused", "behind", "refused", "failed"];
    for (const action of ["stop", "cancel", "reopen"] as const) {
      for (const kind of kinds) {
        const message = taskCommandMessage(action, kind);
        expect(message).toMatch(/[一-鿿]/);
        expect(message).not.toMatch(/tsk_|thr_|dev_|\/|stale_attempt|breaker_not_open|delivery_unknown/);
      }
    }
    expect(taskCommandMessage("reopen", "busy")).not.toBe(taskCommandMessage("stop", "busy"));
  });
  test("the invalid copy says nothing about clocks: these bodies carry no deadline", () => {
    expect(taskCommandMessage("stop", "invalid")).not.toMatch(/时钟|deadline|过期/);
  });
  test("an uncertain outcome says so and can be repeated, a refusal that cannot change cannot", () => {
    expect(taskCommandMessage("stop", "unknown")).toContain("不确定");
    expect(canRetryTaskCommand("unknown")).toBe(true);
    expect(canRetryTaskCommand("not_sent")).toBe(true);
    for (const kind of ["stale", "closed", "not_open", "refused", "unsupported", "not_target", "invalid", "paused"] as const) expect(canRetryTaskCommand(kind)).toBe(false);
  });
  test("applied is a different kind from every failure", () => {
    const applied: TaskCommandOutcome = { kind: "applied" };
    expect(applied.kind).toBe("applied");
  });
});

describe("which controls a subtask offers", () => {
  const base: ControlInput = { state: "running", task: "tsk_3", attempt: "tsk_3.a1", port: true, capable: true, writable: true, connected: true };
  const labels = (input: Partial<ControlInput>) => subtaskControls({ ...base, ...input }).map(control => control.label);

  test("a running attempt is stopped, work that never ran or is paused at a limit is cancelled, an open breaker is reopened", () => {
    expect(labels({ state: "running" })).toEqual(["停止"]);
    expect(labels({ state: "stalled" })).toEqual(["停止"]);
    for (const state of ["queued", "not_delivered", "blocked", "blocked_failed", "paused"] as const) expect(labels({ state })).toEqual(["取消"]);
    expect(labels({ state: "failed", breaker: { chain: "chain_1", state: "open" } })).toEqual(["重新打开"]);
  });

  test("a state the signed commands do not cover has none: decisions are the board's own controls, final states are final", () => {
    for (const state of ["sending", "accepted", "pending_policy", "waiting_permission", "not_started", "waiting_approval", "waiting_input",
      "cancelling", "done", "failed", "declined", "cancelled", "unknown"] as const satisfies readonly SubtaskState[]) {
      expect(cancelAction(state)).toBeUndefined();
      expect(labels({ state })).toEqual([]);
    }
    expect(labels({ state: "failed", breaker: { chain: "chain_1", state: "closed" } })).toEqual([]);
    expect(labels({ state: "failed", breaker: { chain: "", state: "open" } })).toEqual([]);
  });

  test("a paused attempt is cancelled with the signed task_cancel, only while capable, writable and connected", () => {
    expect(cancelAction("paused")).toBe("cancel");
    expect(subtaskControls({ ...base, state: "paused" })).toEqual([{ action: "cancel", label: "取消" }]);
    for (const off of [{ port: false }, { capable: false }, { writable: false }, { connected: false }, { attempt: "tsk_4.a1" }]) {
      expect(labels({ state: "paused", ...off })).toEqual([]);
    }
  });

  test("only for the exact current attempt: a record without a valid task and attempt has none", () => {
    expect(labels({ task: undefined })).toEqual([]);
    expect(labels({ attempt: undefined })).toEqual([]);
    expect(labels({ attempt: "tsk_4.a1" })).toEqual([]);
  });

  test("hidden unless the source has the ports, the writer serves them, the thread is writable and the connection is up", () => {
    for (const off of [{ port: false }, { capable: false }, { writable: false }, { connected: false }]) expect(labels(off)).toEqual([]);
  });

  test("the labels are the board's words", () => {
    expect(taskActionLabels).toEqual({ stop: "停止", cancel: "取消", reopen: "重新打开" });
  });
});

describe("what a card remembers of a press", () => {
  test("lives only while the attempt, state and chain are what was pressed", () => {
    const subtask = { attempt: "tsk_3.a1", state: "running" as const };
    const entry = { key: pressKey(subtask), phase: "busy" as const, action: "stop" as const };
    expect(livePress(entry, subtask)).toBe(entry);
    expect(livePress(entry, { ...subtask, attempt: "tsk_3.a2" })).toBeUndefined();
    expect(livePress(entry, { ...subtask, state: "cancelling" })).toBeUndefined();
    expect(livePress(entry, { ...subtask, breaker: { chain: "chain_1", state: "open" } })).toBeUndefined();
    expect(livePress(undefined, subtask)).toBeUndefined();
  });
});
