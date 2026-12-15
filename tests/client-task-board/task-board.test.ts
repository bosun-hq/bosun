// The 任务 view's cards as data (apps/client/src/data/task-board.ts): one card per task from the verified parent records and
// the incoming-task inbox, in 待处理 / 执行中 / 已结束, with the record's own state words. All records here are synthetic.
import { describe, expect, test } from "bun:test";
import type { RecordBody } from "@bosun/protocol";
import type { IncomingTask, IncomingTaskEntry } from "../../apps/client/src/data/incoming-tasks";
import { summarize, taskItem } from "../../apps/client/src/data/record-view";
import { SUBTASK_STATE_LABEL } from "../../apps/client/src/data/subtask-copy";
import { attemptNumber, nextTaskBoardChange, settleTaskItem, terminalTaskUpdates, taskBoard, taskBoardNeedsYou, taskGroup, type TaskBoard } from "../../apps/client/src/data/task-board";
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
    // A newer attempt the parent has not recorded yet is the parent's card, as that attempt, so the decision is not hidden.
    const ahead = taskBoard({ threads: [parent()], incoming: [pending(request("tsk_in", 2))], now: NOW });
    expect(ahead.pending.map((c) => [c.key, c.state, c.attempt, c.needsYou])).toEqual([[JSON.stringify(["thr_p", "tsk_in"]), null, "tsk_in.a2", true]]);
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
    expect(board.ended.map((c) => c.label).sort()).toEqual(["已拒绝", "已接单", "已过期"]);
    expect(board.ended.find(c => c.offer === "accepted")).toMatchObject({ state: null, needsYou: false });
    expect(board.pending).toEqual([]);
    expect(board.active).toEqual([]);
  });

  test.each(["claude", "codex"] as const)("a completed %s child settles a standalone accepted card", runtime => {
    const task = "tsk_remote";
    const attempt = task + ".a1";
    const childId = "thr_target_child";
    const signedHeader = header(childId, { thread: "thr_absent_parent", task, attempt });
    const child = summarize(childId, VM, [
      { ...signedHeader, data: { ...signedHeader.data, runtime } },
      { item: "run_remote", kind: "run", ts: NOW - 1, status: "completed", data: { runtime } },
    ]);
    const accepted = resolved(request(task, 1, { runtime }), "accept");
    const board = taskBoard({ threads: [child], incoming: [accepted], now: NOW });
    expect(board.pending).toEqual([]);
    expect(board.active).toEqual([]);
    expect(board.ended).toMatchObject([{ state: "done", label: "完成",
      childThreadId: childId, offer: "accepted", updatedAt: NOW - 1, needsYou: false }]);
  });

  test("a stale admitted parent accepts only unambiguous terminal evidence for the exact child", () => {
    const id = "tsk_exact";
    const binding = { task: id, attempt: id + ".a1", thread: "thr_p" };
    const receipt = resolved(request(id), "accept");
    const parent = thread("thr_p", MAC, [task(id, "accepted", { child: "thr_target" })]);
    const child = summarize("thr_target", VM, [
      { ...header("thr_target", binding), data: { parent: binding, runtime: "codex" } },
      { item: "run", kind: "run", ts: NOW, status: "completed", data: { runtime: "codex" } },
    ]);
    const board = (threads: ThreadSummary[], incoming: IncomingTaskEntry[] = [receipt]) =>
      taskBoard({ threads, incoming, now: NOW });
    for (const entries of [[receipt], []]) {
      expect(board([parent, child], entries).ended).toMatchObject([{ state: "done", needsYou: false, updatedAt: NOW }]);
    }
    for (const threads of [
      [parent, child, { ...child, id: "thr_other" }],
      [parent, { ...child, id: "thr_other" }],
      [parent, { ...child, relationshipHeader: { ...child.relationshipHeader!, parent: { ...binding, attempt: id + ".a2" } } }],
      [parent, { ...child, relationshipHeader: { ...child.relationshipHeader!, parent: { ...binding, thread: "thr_other" } } }],
      [parent, { ...child, location: { ...child.location, machineId: MAC } }],
      [parent, { ...child, writerRevoked: true as const }],
      [parent, { ...child, historyUnavailable: true as const }],
      [parent, { ...child, delegatedRun: { status: "interrupted" as const, at: NOW } }],
    ]) expect(board(threads).pending).toMatchObject([{ state: "accepted" }]);
    expect(board([parent, child], [resolved(request(id), "decline")]).pending).toMatchObject([{ state: "accepted" }]);
    const cancelled = thread("thr_p", MAC, [task(id, "cancelled", { child: child.id })]);
    expect(board([cancelled, child]).ended).toMatchObject([{ state: "cancelled" }]);
  });

  test("board, parent controls and timeline derive the same terminal receipt without changing the parent record", () => {
    const id = "tsk_parent_receipt";
    const binding = { thread: "thr_parent", task: id, attempt: id + ".a1" };
    const record = task(id, "requested", { child: "thr_target", summary: "Waiting for target machine" });
    const parent = thread(binding.thread, MAC, [record]);
    const item = taskItem(record);
    const receipt = resolved(request(id), "accept");
    const child = summarize("thr_target", VM, [
      { ...header("thr_target", binding), data: { parent: binding, runtime: "codex" } },
      { item: "run", kind: "run", ts: NOW, status: "completed", data: { runtime: "codex" } },
    ]);
    for (const [status, state] of [["completed", "done"], ["failed", "failed"], ["cancelled", "cancelled"]] as const) {
      const input = { threads: [parent, { ...child, delegatedRun: { status, at: NOW } }], incoming: [receipt], now: NOW };
      const update = terminalTaskUpdates(input).get(parent.id)?.get(item.id);
      const card = taskBoard(input).ended[0]!;
      expect(card.state).toBe(state);
      expect(card.parent?.subtask.state).toBe(state);
      expect(card.latest).not.toBe(item.body);
      expect(settleTaskItem(item, update)).toMatchObject({ state, body: card.latest, childThreadId: child.id });
      expect(item.state).toBe("sending");
      expect(parent.subtasks[0]!.state).toBe("sending");
      for (const other of [
        { ...item, attempt: id + ".a2" }, { ...item, task: "tsk_another" }, { ...item, id: "other" },
        { ...item, childThreadId: "thr_other" }, { ...item, machineId: MAC }, { ...item, target: VM + " · Claude Code" },
        { ...item, state: "waiting_approval" as const }, { ...item, state: "waiting_input" as const },
        { ...item, state: "cancelled" as const }, { ...item, awaitingApproval: true as const },
      ]) expect(settleTaskItem(other, update)).toBe(other);
    }
    const input = { threads: [parent, child], incoming: [receipt], now: NOW };
    for (const incoming of [[], [pending(request(id))], [resolved(request(id), "decline")],
      [receipt, pending(request(id, 2))], [resolved(request(id, 1, { source: VM }), "accept")]]) {
      expect(terminalTaskUpdates({ ...input, incoming }).size).toBe(0);
    }
    // Neither an ambiguous match, a revoked writer nor a reused child thread during a retry is proof.
    for (const threads of [
      [parent, child, { ...child, id: "thr_duplicate" }], [{ ...parent, writerRevoked: true as const }, child],
      [parent, { ...child, historyUnavailable: true as const }], [parent, { ...child, waiting: ["approval" as const] }],
      [thread(parent.id, MAC, [record, task(id, "requested", { item: "item2", attempt: 2, child: child.id })]), child],
    ]) expect(terminalTaskUpdates({ ...input, threads }).size).toBe(0);
  });

  test("active child evidence and queued parent evidence are kept, but nearby attempts cannot settle a receipt", () => {
    const taskId = "tsk_remote";
    const receipt = resolved(request(taskId), "accept");
    const binding = { thread: "thr_p", task: taskId, attempt: taskId + ".a1" };
    const run = { item: "run_remote", kind: "run", ts: NOW - 1, status: "running", data: {} } as const;
    const child = thread("thr_target", VM, [run], binding);
    const parent = thread("thr_p", MAC, [task(taskId, "queued", { child: child.id })]);
    expect(taskBoard({ threads: [child], incoming: [receipt], now: NOW }).active).toMatchObject([
      { state: "running", childThreadId: child.id },
    ]);
    expect(taskBoard({ threads: [child, parent], incoming: [receipt], now: NOW }).pending).toMatchObject([
      { state: "queued", parent: { threadId: parent.id } },
    ]);

    const complete = { ...run, status: "completed" } as const;
    const exact = thread("thr_target", VM, [complete], binding);
    const otherAttempt = thread("thr_other_attempt", VM, [complete], { ...binding, attempt: taskId + ".a2" });
    const wrongWriter = thread("thr_other_writer", MAC, [complete], binding);
    const conflicting = thread("thr_conflicting", VM, [complete], binding);
    const wrongParent = thread("thr_p", "dev_unrelated", []);
    for (const threads of [[otherAttempt], [wrongWriter], [{ ...exact, writerRevoked: true as const }],
      [exact, conflicting], [exact, wrongParent]]) {
      const board = taskBoard({ threads, incoming: [receipt], now: NOW });
      expect(board.pending).toEqual([]);
      expect(board.active).toEqual([]);
      expect(board.ended).toMatchObject([{ state: null, label: "已接单", needsYou: false }]);
      expect(board.ended[0]!.childThreadId).toBeUndefined();
    }
  });

  test.each([["approval_request", "waiting_approval"], ["question", "waiting_input"]] as const)(
    "a verified %s on the child is counted even before the parent catches up", (kind, expected) => {
      const taskId = "tsk_waiting";
      const attempt = taskId + ".a2";
      const parentId = "thr_p";
      const child = thread("thr_target", VM, [
        { item: "run_remote", kind: "run", ts: NOW - 2, status: "waiting", data: {} },
        { item: "pending", kind, ts: NOW - 1, status: "waiting", data: {} },
      ], { thread: parentId, task: taskId, attempt });
      const offer = resolved(request(taskId, 2), "accept");
      const parent = thread(parentId, MAC, [task(taskId, "waiting_approval")]);
      for (const threads of [[child], [parent, child]]) {
        const board = taskBoard({ threads, incoming: [offer], now: NOW });
        expect(board.pending).toMatchObject([{ attempt, state: expected, childThreadId: child.id, needsYou: true }]);
        expect(taskBoardNeedsYou(board)).toBe(1);
      }
      const other = { ...offer, request: request(taskId, 3) };
      const unmatched = taskBoard({ threads: [child], incoming: [other], now: NOW });
      expect(taskBoardNeedsYou(unmatched)).toBe(0);
    },
  );

  test("of several requests for one task, the latest attempt is the card", () => {
    const board = taskBoard({ threads: [], now: NOW, incoming: [
      resolved(request("tsk_r", 1), "decline"), pending(request("tsk_r", 2)),
    ] });
    expect([...board.pending, ...board.ended]).toMatchObject([{ attempt: "tsk_r.a2", offer: "waiting" }]);
  });
});

describe("one card while the parent and the inbox sync on their own", () => {
  const all = (board: TaskBoard) => [...board.pending, ...board.active, ...board.ended];
  const parentKey = JSON.stringify(["thr_p", "tsk_r"]);
  const noAttempt = (body: RecordBody): RecordBody => ({ ...body, data: { ...body.data, attempt: undefined } });

  test("the inbox first, then the parent: one card at every step, in either input order", () => {
    const offer = pending(request("tsk_r"));
    const alone = taskBoard({ threads: [], incoming: [offer], machines, now: NOW });
    expect(all(alone)).toMatchObject([{ key: JSON.stringify(["", MAC, "tsk_r"]), offer: "waiting", needsYou: true }]);
    for (const [wire, state] of [["requested", "sending"], ["not_delivered", "not_delivered"], ["pending_policy", "pending_policy"]]) {
      const parent = thread("thr_p", MAC, [task("tsk_r", wire!)]);
      const one = taskBoard({ threads: [parent], incoming: [offer], machines, now: NOW });
      const two = taskBoard({ threads: [parent], incoming: [offer], machines: [...machines].reverse(), now: NOW });
      expect(two).toEqual(one);
      expect(all(one)).toMatchObject([{ key: parentKey, state, needsYou: true, incoming: { request: "req_tsk_r_1" }, expiresAt: NOW + 60_000 }]);
      expect(taskBoardNeedsYou(one)).toBe(1);
    }
  });

  test("a retry the parent has not recorded yet is the parent's card, as the new attempt, until the record catches up", () => {
    const failed = thread("thr_p", MAC, [task("tsk_r", "not_started", { attempt: 1, ts: 40 })]);
    const behind = taskBoard({ threads: [failed], incoming: [resolved(request("tsk_r", 1), "accept"), pending(request("tsk_r", 2))], machines, now: NOW });
    expect(all(behind)).toHaveLength(1);
    expect(behind.pending[0]).toMatchObject({ key: parentKey, state: null, offer: "waiting", label: "等你允许", attempt: "tsk_r.a2",
      needsYou: true, title: "Task tsk_r", machineId: VM, parent: { threadId: "thr_p", itemId: "itm_tsk_r" }, incoming: { attempt: "tsk_r.a2" } });
    // The parent's record of the new attempt joins the same card.
    const caught = thread("thr_p", MAC, [task("tsk_r", "pending_policy", { attempt: 2, ts: 50 })]);
    const after = taskBoard({ threads: [caught], incoming: [resolved(request("tsk_r", 1), "accept"), pending(request("tsk_r", 2))], machines, now: NOW });
    expect(all(after)).toMatchObject([{ key: parentKey, state: "pending_policy", attempt: "tsk_r.a2", needsYou: true }]);
  });

  test("a reassign to another machine joins the card only once the recorded attempt has ended", () => {
    const other = { target: "dev_other" };
    const cancelled = thread("thr_p", MAC, [task("tsk_r", "cancelled", { attempt: 1 })]);
    const moved = taskBoard({ threads: [cancelled], incoming: [pending(request("tsk_r", 2, other))], now: NOW });
    expect(all(moved)).toMatchObject([{ key: parentKey, state: null, attempt: "tsk_r.a2", machineId: "dev_other", needsYou: true }]);
    // A live attempt keeps its card: another machine's request for a later attempt cannot hide it.
    const running = thread("thr_p", MAC, [task("tsk_r", "running", { attempt: 1 })]);
    const live = taskBoard({ threads: [running], incoming: [pending(request("tsk_r", 2, other))], now: NOW });
    expect(all(live).map((c) => [c.key, c.state])).toEqual([[JSON.stringify(["", MAC, "tsk_r"]), null], [parentKey, "running"]]);
    // The same attempt on another machine is a different request, not this task's.
    const same = taskBoard({ threads: [cancelled], incoming: [pending(request("tsk_r", 1, other))], now: NOW });
    expect(all(same)).toHaveLength(2);
  });

  test("a parent's record that names no attempt joins a request on its own target", () => {
    const parent = thread("thr_p", MAC, [noAttempt(task("tsk_r", "pending_policy"))]);
    const board = taskBoard({ threads: [parent], incoming: [pending(request("tsk_r"))], now: NOW });
    expect(all(board)).toMatchObject([{ key: parentKey, state: "pending_policy", needsYou: true, incoming: { request: "req_tsk_r_1" } }]);
    const elsewhere = taskBoard({ threads: [parent], incoming: [pending(request("tsk_r", 1, { target: "dev_other" }))], now: NOW });
    expect(all(elsewhere)).toHaveLength(2);
  });
});

describe("what waits for you", () => {
  const parentKey = JSON.stringify(["thr_p", "tsk_r"]);

  test("a decided request stops waiting even while the parent's record still says 等你允许", () => {
    const parent = thread("thr_p", MAC, [task("tsk_r", "pending_policy")]);
    for (const [entry, label] of [[resolved(request("tsk_r"), "accept"), "已接单"], [resolved(request("tsk_r"), "decline"), "已拒绝"],
      [pending(request("tsk_r", 1, { expiresAt: NOW - 1 })), "已过期"]] as const) {
      const board = taskBoard({ threads: [parent], incoming: [entry], now: NOW });
      expect(board.pending).toMatchObject([{ key: parentKey, state: "pending_policy", label, needsYou: false }]);
      expect(board.pending[0]!.expiresAt).toBeUndefined();
      expect(taskBoardNeedsYou(board)).toBe(0);
    }
  });

  test("a request still shown as pending does not wait once the record is past admission", () => {
    const parent = thread("thr_p", MAC, [task("tsk_r", "running")]);
    const board = taskBoard({ threads: [parent], incoming: [pending(request("tsk_r"))], now: NOW });
    expect(board.active).toMatchObject([{ key: parentKey, state: "running", needsYou: false }]);
    expect(taskBoardNeedsYou(board)).toBe(0);
    expect(nextTaskBoardChange(board, NOW)).toBeNull();
  });

  test("the board says when it next changes on its own, and a request past its deadline no longer waits", () => {
    const parent = thread("thr_p", MAC, [task("tsk_r", "pending_policy")]);
    const incoming = [pending(request("tsk_r", 1, { expiresAt: NOW + 5_000 })), pending(request("tsk_far", 1, { expiresAt: NOW + 9_000 }))];
    const before = taskBoard({ threads: [parent], incoming, now: NOW });
    expect(taskBoardNeedsYou(before)).toBe(2);
    expect(nextTaskBoardChange(before, NOW)).toBe(NOW + 5_000);
    const first = taskBoard({ threads: [parent], incoming, now: NOW + 5_000 });
    expect(taskBoardNeedsYou(first)).toBe(1);
    expect(nextTaskBoardChange(first, NOW + 5_000)).toBe(NOW + 9_000);
    const both = taskBoard({ threads: [parent], incoming, now: NOW + 9_000 });
    expect(taskBoardNeedsYou(both)).toBe(0);
    expect(nextTaskBoardChange(both, NOW + 9_000)).toBeNull();
    // Records that wait for an approval have no deadline of their own.
    expect(nextTaskBoardChange(taskBoard({ threads: [thread("thr_p", MAC, [task("tsk_a", "waiting_approval")])], now: NOW }), NOW)).toBeNull();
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
