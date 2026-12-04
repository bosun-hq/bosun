// The 任务 view's cards as data (apps/client/src/data/task-board.ts): one card per task from the verified parent records and
// the incoming-task inbox, in 待处理 / 执行中 / 已结束, with the record's own state words. All records here are synthetic.
import { describe, expect, test } from "bun:test";
import type { RecordBody } from "@bosun/protocol";
import type { IncomingTask, IncomingTaskEntry } from "../../apps/client/src/data/incoming-tasks";
import { summarize } from "../../apps/client/src/data/record-view";
import { SUBTASK_STATE_LABEL } from "../../apps/client/src/data/subtask-copy";
import { attemptNumber, taskBoard, taskBoardNeedsYou, taskGroup, type TaskBoard } from "../../apps/client/src/data/task-board";
import type { Machine, SubtaskState, ThreadSummary } from "../../apps/client/src/data/types";

const MAC = "dev_mac";
const VM = "dev_vm";
const NOW = 1_000_000;

const header = (thread: string, parent?: { thread: string; task: string; attempt: string }): RecordBody => ({
  item: "itm_thread", kind: "thread", run: "run_0", ts: 1, status: "completed",
  data: { title: `Thread ${thread}`, runtime: "claude", project: { id: "prj_demo", name: "demo" }, ...(parent && { parent }) },
});

type TaskOptions = { item?: string; attempt?: number; ts?: number; child?: string; machine?: string; result?: string; summary?: string; extra?: Record<string, unknown> };
const task = (id: string, state: string, o: TaskOptions = {}): RecordBody => ({
  item: o.item ?? `itm_${id}`, kind: "task", run: "run_1", ts: o.ts ?? 10, status: "pending",
  data: {
    task: id, attempt: `${id}.a${o.attempt ?? 1}`, target: { machine: o.machine ?? VM, runtime: "codex", project: "prj_demo" },
    title: `Task ${id}`, state, ...(o.child && { childThread: o.child }),
    ...(o.result && { result: { summary: o.result } }), ...(o.summary && { summary: o.summary }), ...o.extra,
  },
});

const thread = (id: string, writer: string, records: RecordBody[], parent?: { thread: string; task: string; attempt: string }): ThreadSummary =>
  summarize(id, writer, [header(id, parent), ...records]);

const request = (task: string, attempt = 1, o: Partial<IncomingTask> = {}): IncomingTask => ({
  target: VM, thread: "thr_incoming", request: `req_${task}_${attempt}`, source: MAC, task, attempt: `${task}.a${attempt}`,
  spawnDigest: "A".repeat(43), project: "prj_demo", runtime: "codex", mode: "approval_required",
  textPreview: `Synthetic request ${task}`, expiresAt: NOW + 60_000, policyRevision: 1, ...o,
});
const pending = (r: IncomingTask): IncomingTaskEntry => ({ request: r, state: "pending", availability: "ready", canRemember: true });
const resolved = (r: IncomingTask, decision: "accept" | "decline", at = NOW - 5): IncomingTaskEntry =>
  ({ request: r, state: "resolved", decision, decidedBy: "dev_phone", at, availability: "ready", canRemember: false });

const machines: Machine[] = [
  { id: MAC, name: "Synthetic Mac", online: true, lastSeen: "刚刚" },
  { id: VM, name: "Synthetic VM", online: true, lastSeen: "刚刚" },
];

const keys = (board: TaskBoard) => ({
  pending: board.pending.map((c) => c.key), active: board.active.map((c) => c.key), ended: board.ended.map((c) => c.key),
});

describe("groups", () => {
  const ALL: SubtaskState[] = ["sending", "accepted", "not_delivered", "waiting_permission", "blocked", "blocked_failed", "pending_policy",
    "queued", "not_started", "running", "waiting_approval", "waiting_input", "stalled", "cancelling", "done", "failed", "declined",
    "cancelled", "paused", "unknown"];

  test("every state has one group, as the plan maps them", () => {
    const groups = Object.fromEntries(ALL.map((s) => [s, taskGroup(s)]));
    expect(groups).toEqual({
      sending: "pending", accepted: "pending", not_delivered: "pending", waiting_permission: "pending", blocked: "pending",
      blocked_failed: "pending", pending_policy: "pending", queued: "pending", waiting_approval: "pending", waiting_input: "pending",
      unknown: "pending",
      running: "active", stalled: "active", paused: "active", cancelling: "active",
      done: "ended", failed: "ended", declined: "ended", cancelled: "ended", not_started: "ended",
    });
  });

  test("each card says its record's own state, in the subtask card's words", () => {
    const parent = thread("thr_p", MAC, ALL.filter((s) => s !== "unknown").map((s, i) => task(`tsk_${s}`, s, { ts: 100 + i })));
    const board = taskBoard({ threads: [parent], machines, now: NOW });
    const cards = [...board.pending, ...board.active, ...board.ended];
    expect(cards).toHaveLength(ALL.length - 1);
    for (const card of cards) expect(card.label).toBe(SUBTASK_STATE_LABEL[card.state!]);
    expect(board.ended.find((c) => c.state === "failed")?.label).toBe("失败");
    expect(board.pending.find((c) => c.state === "not_delivered")?.label).toBe("未送达");
    expect(board.active.find((c) => c.state === "stalled")?.label).toBe("失联");
  });

  test("a state this build does not know is pending and never drawn as running", () => {
    const parent = thread("thr_p", MAC, [task("tsk_new", "teleporting")]);
    const board = taskBoard({ threads: [parent], machines, now: NOW });
    expect(board.active).toEqual([]);
    expect(board.pending).toMatchObject([{ state: "unknown", label: "状态未知", dot: "idle", needsYou: false }]);
    // A summary from a source that skipped the parser cannot smuggle a state into 执行中 either.
    const forged = { ...parent, subtasks: [{ ...parent.subtasks[0]!, state: "warp" as SubtaskState }] };
    const again = taskBoard({ threads: [forged], machines, now: NOW });
    expect(again.active).toEqual([]);
    expect(again.pending).toMatchObject([{ label: "状态未知", dot: "idle" }]);
  });

  test("cards that need a person come first in 待处理, the rest newest first", () => {
    const parent = thread("thr_p", MAC, [
      task("tsk_q", "queued", { ts: 50 }),
      task("tsk_ap", "waiting_approval", { ts: 20 }),
      task("tsk_in", "waiting_input", { ts: 30 }),
      task("tsk_bl", "blocked", { ts: 40 }),
    ]);
    const board = taskBoard({ threads: [parent], machines, now: NOW });
    expect(board.pending.map((c) => c.task)).toEqual(["tsk_in", "tsk_ap", "tsk_q", "tsk_bl"]);
    expect(taskBoardNeedsYou(board)).toBe(2);
  });

  test("fields come from the verified records: runtime, machine, parent, verified child and the latest summary", () => {
    const parent = thread("thr_p", MAC, [
      task("tsk_done", "done", { child: "thr_c", result: "Synthetic result line\nsecond line", ts: 70 }),
      task("tsk_run", "running", { child: "thr_forged", summary: "Working on the synthetic step", ts: 60 }),
    ]);
    const child = thread("thr_c", VM, [], { thread: "thr_p", task: "tsk_done", attempt: "tsk_done.a1" });
    // A child whose header does not point back to this task is not offered.
    const forged = thread("thr_forged", VM, [], { thread: "thr_other", task: "tsk_run", attempt: "tsk_run.a1" });
    const board = taskBoard({ threads: [parent, child, forged], machines, now: NOW });
    expect(board.ended[0]).toMatchObject({
      title: "Task tsk_done", runtime: "Codex", machineId: VM, childThreadId: "thr_c", latest: "Synthetic result line", updatedAt: 70,
      parent: { threadId: "thr_p", title: "Thread thr_p", itemId: "itm_tsk_done", machineId: MAC },
    });
    expect(board.active[0]!.childThreadId).toBeUndefined();
    expect(board.active[0]!.latest).toBe("Working on the synthetic step");
  });

  test("a long summary is shortened to one line", () => {
    const parent = thread("thr_p", MAC, [task("tsk_long", "done", { result: "x".repeat(400) })]);
    const latest = taskBoard({ threads: [parent], now: NOW }).ended[0]!.latest!;
    expect([...latest]).toHaveLength(140);
    expect(latest.endsWith("…")).toBe(true);
  });

  test("an offline target is marked; unknown presence is not offline", () => {
    const parent = thread("thr_p", MAC, [task("tsk_a", "not_delivered")]);
    const offline = taskBoard({ threads: [parent], machines: [machines[0]!, { ...machines[1]!, online: false }], now: NOW });
    expect(offline.pending[0]!.targetOffline).toBe(true);
    const unknown = taskBoard({ threads: [parent], machines: [machines[0]!, { ...machines[1]!, online: false, presenceUnknown: true }], now: NOW });
    expect(unknown.pending[0]!.targetOffline).toBe(false);
  });

  test("imported history is not a task board", () => {
    const parent = { ...thread("thr_p", MAC, [task("tsk_a", "running")]), imported: null };
    expect(keys(taskBoard({ threads: [parent], now: NOW }))).toEqual({ pending: [], active: [], ended: [] });
  });
});

describe("one card per task", () => {
  test("records of one task in one parent become one card, on the current attempt", () => {
    const parent = thread("thr_p", MAC, [
      task("tsk_a", "failed", { item: "itm_a1", attempt: 1, ts: 10 }),
      task("tsk_a", "running", { item: "itm_a2", attempt: 2, ts: 20, extra: { supersedes: "tsk_a.a1" } }),
    ]);
    const board = taskBoard({ threads: [parent], now: NOW });
    expect(board.ended).toEqual([]);
    expect(board.active).toMatchObject([{ key: JSON.stringify(["thr_p", "tsk_a"]), attempt: "tsk_a.a2", state: "running", parent: { itemId: "itm_a2" } }]);
  });

  test("a later attempt wins even when its record is older", () => {
    const parent = thread("thr_p", MAC, [
      task("tsk_a", "cancelled", { item: "itm_a1", attempt: 1, ts: 90 }),
      task("tsk_a", "queued", { item: "itm_a3", attempt: 3, ts: 30 }),
      task("tsk_a", "failed", { item: "itm_a2", attempt: 2, ts: 60 }),
    ]);
    const board = taskBoard({ threads: [parent], now: NOW });
    expect([...board.pending, ...board.active, ...board.ended]).toMatchObject([{ attempt: "tsk_a.a3", state: "queued" }]);
    expect(attemptNumber("tsk_a", "tsk_a.a12")).toBe(12);
    expect(attemptNumber("tsk_a", "tsk_b.a2")).toBe(0);
  });

  test("the same task ID under two parents is two tasks", () => {
    const a = thread("thr_a", MAC, [task("tsk_x", "running")]);
    const b = thread("thr_b", MAC, [task("tsk_x", "done")]);
    const board = taskBoard({ threads: [a, b], now: NOW });
    expect(board.active.map((c) => c.parent?.threadId)).toEqual(["thr_a"]);
    expect(board.ended.map((c) => c.parent?.threadId)).toEqual(["thr_b"]);
  });

  test("a record without a task ID is keyed by its timeline item", () => {
    const parent = thread("thr_p", MAC, [{ ...task("tsk_a", "running"), data: { ...task("tsk_a", "running").data, task: undefined, attempt: undefined } }]);
    expect(taskBoard({ threads: [parent], now: NOW }).active).toMatchObject([{ key: JSON.stringify(["thr_p", "item:itm_tsk_a"]) }]);
  });
});

describe("the inbox", () => {
  const parent = () => thread("thr_p", MAC, [task("tsk_in", "pending_policy", { ts: 40 }), task("tsk_other", "running", { ts: 30 })]);

  test("a request for the parent's current attempt joins its card", () => {
    const board = taskBoard({ threads: [parent()], incoming: [pending(request("tsk_in"))], machines, now: NOW });
    expect(board.pending).toHaveLength(1);
    expect(board.pending[0]).toMatchObject({ key: JSON.stringify(["thr_p", "tsk_in"]), state: "pending_policy", label: "等你允许",
      needsYou: true, incoming: { request: "req_tsk_in_1" }, expiresAt: NOW + 60_000 });
  });

  test("it joins only when the source is the parent's writer and the target and attempt match", () => {
    for (const change of [{ source: "dev_else" }, { target: "dev_else" }]) {
      const board = taskBoard({ threads: [parent()], incoming: [pending(request("tsk_in", 1, change))], now: NOW });
      // A waiting request with no parent here sorts as now, ahead of the parent's older record.
      expect(board.pending.map((c) => c.state)).toEqual([null, "pending_policy"]);
      expect(board.pending[1]!.incoming).toBeUndefined();
    }
    // An older attempt's request is history: no second card.
    const later = thread("thr_p", MAC, [task("tsk_in", "running", { attempt: 2 })]);
    const old = taskBoard({ threads: [later], incoming: [pending(request("tsk_in", 1))], now: NOW });
    expect([...old.pending, ...old.active, ...old.ended]).toHaveLength(1);
    expect(old.active[0]!.incoming).toBeUndefined();
    // A newer attempt the parent has not recorded yet is shown on its own, so the decision is not hidden.
    const ahead = taskBoard({ threads: [parent()], incoming: [pending(request("tsk_in", 2))], now: NOW });
    expect(ahead.pending.map((c) => [c.state, c.attempt])).toEqual([[null, "tsk_in.a2"], ["pending_policy", "tsk_in.a1"]]);
  });

  test("a request whose parent thread this client does not have is a card of its own", () => {
    const board = taskBoard({ threads: [], incoming: [pending(request("tsk_far"))], machines, now: NOW });
    expect(board.pending).toMatchObject([{ key: JSON.stringify(["", MAC, "tsk_far"]), state: null, offer: "waiting", label: "等你允许",
      needsYou: true, title: "Synthetic request tsk_far", runtime: "Codex", machineId: VM }]);
    expect(board.pending[0]!.parent).toBeUndefined();
  });

  test("expired, declined and accepted requests say so and sit where their words say", () => {
    const board = taskBoard({ threads: [], now: NOW, incoming: [
      pending(request("tsk_exp", 1, { expiresAt: NOW - 1 })),
      resolved(request("tsk_dec"), "decline"),
      resolved(request("tsk_acc"), "accept"),
    ] });
    expect(board.ended.map((c) => c.label).sort()).toEqual(["已拒绝", "已过期"]);
    expect(board.pending).toMatchObject([{ label: "已接单", needsYou: false }]);
    expect(board.active).toEqual([]);
  });

  test("of several requests for one task, the latest attempt is the card", () => {
    const board = taskBoard({ threads: [], now: NOW, incoming: [
      resolved(request("tsk_r", 1), "decline"), pending(request("tsk_r", 2)),
    ] });
    expect([...board.pending, ...board.ended]).toMatchObject([{ attempt: "tsk_r.a2", offer: "waiting" }]);
  });
});

test("the board does not depend on the order of its inputs", () => {
  const p1 = thread("thr_p1", MAC, [
    task("tsk_a", "failed", { item: "itm_a1", attempt: 1, ts: 10 }),
    task("tsk_a", "running", { item: "itm_a2", attempt: 2, ts: 20 }),
    task("tsk_b", "waiting_approval", { ts: 20, child: "thr_c" }),
    task("tsk_c", "done", { ts: 20 }),
    task("tsk_d", "done", { ts: 20 }),
    task("tsk_e", "pending_policy", { ts: 20 }),
  ]);
  const p2 = thread("thr_p2", VM, [task("tsk_a", "queued", { ts: 20, machine: MAC }), task("tsk_f", "cancelled", { ts: 20, machine: MAC })]);
  const child = thread("thr_c", VM, [], { thread: "thr_p1", task: "tsk_b", attempt: "tsk_b.a1" });
  const incoming = [pending(request("tsk_e")), pending(request("tsk_far")), resolved(request("tsk_gone"), "decline", 20), pending(request("tsk_far2"))];
  const reversed = (t: ThreadSummary) => ({ ...t, subtasks: [...t.subtasks].reverse() });
  const one = taskBoard({ threads: [p1, p2, child], incoming, machines, now: NOW });
  const two = taskBoard({ threads: [child, reversed(p2), reversed(p1)], incoming: [...incoming].reverse(), machines: [...machines].reverse(), now: NOW });
  expect(two).toEqual(one);
  expect(keys(one).active).toEqual([JSON.stringify(["thr_p1", "tsk_a"])]);
  // Equal times fall back to the key, so ties are stable too.
  expect(keys(one).ended).toEqual([
    JSON.stringify(["", MAC, "tsk_gone"]), JSON.stringify(["thr_p1", "tsk_c"]), JSON.stringify(["thr_p1", "tsk_d"]), JSON.stringify(["thr_p2", "tsk_f"]),
  ]);
});
