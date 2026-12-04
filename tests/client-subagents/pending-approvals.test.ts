// A request that waits for the user anywhere in a thread tree reaches every surface once (#302): the 等你处理 block of the sidebar,
// the waiting dot of the parent row, the status bar's count and the notification aggregates, all from the same verified
// summaries. The parent's task record and the child's own approval record are one request seen twice, so it counts once; when
// the child's record is decided the entry is gone from all of them. Pure data, so the root `bun test` covers it.
import { describe, expect, test } from "bun:test";
import type { RecordBody } from "@bosun/protocol";
import { attention, nestedPendingByRoot, pendingApprovalsInTree, pendingInTree, waitingThreadIds } from "../../apps/client/src/data/pending-approvals";
import { parentTimelineItems } from "../../apps/client/src/data/subagent";
import { summarize } from "../../apps/client/src/data/record-view";
import { threadActivity } from "../../apps/client/src/data/sidebar-rows";
import { projectStatus } from "../../apps/client/src/data/status";
import type { ThreadSummary, TimelineItem } from "../../apps/client/src/data/types";
import { readVerifiedActivitySnapshot } from "../../apps/client/src/notify/activity-snapshot";
import { readAndroidActivity } from "../../apps/client/src/notify/android-activity";

const PARENT = "thr_parent";
const CHILD = "thr_child";
const GRAND = "thr_grand";
const MAC = "dev_mac";
const VM = "dev_vm";

const header = (thread: string, parent?: { thread: string; task: string; attempt: string }): RecordBody => ({
  item: "itm_thread", kind: "thread", run: "run_0", ts: 1, status: "completed",
  data: { title: thread, runtime: "claude", project: { id: "prj_pay", name: "pay-gateway" }, ...(parent && { parent }) },
});
const task = (id: string, state: string, child: string | undefined, machine = VM, ts = 10): RecordBody => ({
  item: id, kind: "task", run: "run_1", ts, status: "pending",
  data: { task: id, attempt: `${id}.a1`, target: { machine, runtime: "codex", project: "prj_pay" }, title: `Task ${id}`, state,
    ...(child && { childThread: child }), ...(state === "waiting_approval" && { pending: { approval: "itm_ap" } }) },
});
const approval = (status: RecordBody["status"] = "waiting"): RecordBody => ({
  item: "itm_ap", kind: "approval_request", run: "run_2", ts: 20, status,
  data: { request: "req_1", bind: "bind_1", type: "command", action: { shell: "bun test" }, choices: ["approve_once", "decline"], scope: ["once"] },
});

type World = { parent: ThreadSummary; child: ThreadSummary; grand?: ThreadSummary };
/** A parent whose task points at a child thread; the child holds the request (or, decided, not). */
function world({ taskState = "waiting_approval", decided = false, linked = true, grandApproval = false }: {
  taskState?: string; decided?: boolean; linked?: boolean; grandApproval?: boolean;
} = {}): World {
  const parent = summarize(PARENT, MAC, [header(PARENT), task("tsk_a", taskState, CHILD)]);
  const childRecords = [header(CHILD, linked ? { thread: PARENT, task: "tsk_a", attempt: "tsk_a.a1" } : undefined),
    ...(grandApproval ? [task("tsk_b", "running", GRAND)] : []), approval(decided ? "completed" : "waiting")];
  const child = summarize(CHILD, VM, childRecords);
  const grand = grandApproval
    ? summarize(GRAND, VM, [header(GRAND, { thread: CHILD, task: "tsk_b", attempt: "tsk_b.a1" }), { ...approval(), item: "itm_gap" }])
    : undefined;
  return { parent, child, ...(grand && { grand }) };
}
const all = (w: World) => [w.parent, w.child, ...(w.grand ? [w.grand] : [])];

describe("pendingInTree", () => {
  test("a subtask's approval is one request, whether the parent's task or the child's own record is read", () => {
    const w = world();
    expect(w.parent.subtasks[0]!.state).toBe("waiting_approval");
    expect(w.child.waiting).toEqual(["approval"]);
    const entries = pendingInTree(all(w));
    expect(entries.map(e => e.key)).toEqual([`task:${PARENT}:tsk_a`]);
    expect(entries[0]).toMatchObject({ threadId: PARENT, parentThreadId: PARENT, subtaskItemId: "tsk_a", childThreadId: CHILD, kind: "approval", machineId: VM });
    expect(pendingApprovalsInTree(all(w))).toHaveLength(1);
  });

  test("the order of the input does not matter: child first or parent first is still one", () => {
    const w = world();
    expect(pendingInTree([w.child, w.parent])).toHaveLength(1);
    expect(pendingInTree([w.parent, w.child])).toHaveLength(1);
  });

  test("a child whose own record waits before its task caught up is the task's request, not a second one", () => {
    const w = world({ taskState: "running" });
    expect(w.parent.subtasks[0]!.state).toBe("running");
    const entries = pendingInTree(all(w));
    expect(entries.map(e => e.key)).toEqual([`task:${PARENT}:tsk_a`]);
    expect(entries[0]!.kind).toBe("approval");
  });

  test("a child that its parent's task does not point back to stays its own request (never merged by a guess)", () => {
    const w = world({ linked: false });
    const entries = pendingInTree(all(w));
    expect(entries.map(e => e.key).sort()).toEqual([`task:${PARENT}:tsk_a`, `thread:${CHILD}`].sort());
  });

  test("a child on another machine than the task named is not the task's thread", () => {
    const w = world();
    const moved = { ...w.child, location: { ...w.child.location, machineId: "dev_other" } };
    expect(pendingInTree([w.parent, moved]).map(e => e.key).sort()).toEqual([`task:${PARENT}:tsk_a`, `thread:${CHILD}`].sort());
  });

  test("walks the whole tree: a grandchild's approval is listed once, under its own parent", () => {
    const w = world({ taskState: "running", grandApproval: true });
    const entries = pendingInTree(all(w));
    // The child thread's approval (itm_ap) represents tsk_a; the grandchild's request represents tsk_b under the child.
    expect(entries.map(e => e.key).sort()).toEqual([`task:${CHILD}:tsk_b`, `task:${PARENT}:tsk_a`].sort());
    expect(entries.find(e => e.key === `task:${CHILD}:tsk_b`)).toMatchObject({ threadId: CHILD, childThreadId: GRAND, kind: "approval" });
  });

  test("resolved everywhere: once the child's record is decided and the task moved on, nothing waits", () => {
    const decided = world({ taskState: "running", decided: true });
    expect(decided.child.waiting).toEqual([]);
    expect(pendingInTree(all(decided))).toEqual([]);
    expect(attention(all(decided), id => id)).toEqual([]);
    expect(projectStatus(new Map(all(decided).map(t => [t.id, t]))).waiting).toEqual([]);
  });

  test("a stale task that still says waiting while the child is decided is the parent's record to move, and stays listed until it does", () => {
    // Both are verified records: the entry derives from the parent's task state, never from a local flag.
    const stale = world({ decided: true });
    expect(pendingInTree(all(stale)).map(e => e.key)).toEqual([`task:${PARENT}:tsk_a`]);
  });

  test("a thread's own request and a subtask's are both listed; revoked and imported threads wait for nobody", () => {
    const w = world();
    const own = { ...w.parent, waiting: ["approval" as const] };
    expect(pendingInTree([own, w.child]).map(e => e.key)).toEqual([`thread:${PARENT}`, `task:${PARENT}:tsk_a`]);
    expect(pendingInTree([{ ...own, writerRevoked: true as const }, w.child]).map(e => e.key)).toEqual([`thread:${CHILD}`]);
    expect(pendingInTree([{ ...own, imported: null } as ThreadSummary, w.child]).map(e => e.key)).toEqual([`thread:${CHILD}`]);
  });

  test("waiting_input is a reply, and counts as a request but not as an approval", () => {
    const w = world({ taskState: "waiting_input" });
    const entries = pendingInTree([w.parent]);
    expect(entries[0]).toMatchObject({ kind: "reply" });
    expect(pendingApprovalsInTree([w.parent])).toEqual([]);
  });
});

describe("the surfaces agree", () => {
  test("等你处理, the status bar and the dot count the same single request", () => {
    const w = world();
    const threads = all(w);
    expect(attention(threads, id => id).map(a => a.key)).toEqual(["tsk_a"]);
    expect(attention(threads, id => id)[0]).toMatchObject({ threadId: PARENT, childThreadId: CHILD, detail: "dev_vm · 批准" });
    const status = projectStatus(new Map(threads.map(t => [t.id, t])));
    expect(status.waiting).toHaveLength(1);
    expect(status.waiting[0]).toMatchObject({ waitingFor: "approval", parentThreadId: PARENT, subtaskItemId: "tsk_a" });
    // The same count from every surface, in both directions of the input order.
    const reversed = [...threads].reverse();
    expect(attention(reversed, id => id)).toHaveLength(1);
    expect(projectStatus(new Map(reversed.map(t => [t.id, t]))).waiting).toHaveLength(1);
  });

  test("an unlinked child agrees too: two requests in 等你处理 and in the status bar", () => {
    const threads = all(world({ linked: false }));
    expect(attention(threads, id => id)).toHaveLength(2);
    expect(projectStatus(new Map(threads.map(t => [t.id, t]))).waiting).toHaveLength(2);
  });

  test("the parent row and every ancestor draw the waiting dot, a sibling does not", () => {
    const w = world({ taskState: "running", grandApproval: true });
    const entries = pendingInTree(all(w));
    const rows = waitingThreadIds(entries, all(w));
    expect([...rows].sort()).toEqual([CHILD, PARENT].sort());
    expect(threadActivity(w.parent, rows.has(w.parent.id))).toBe("waiting");
    // The grandchild is the request itself (represented by its task), so the roll-up does not add a second row for it.
    expect(rows.has(GRAND)).toBe(false);
    const quiet = world({ taskState: "running", decided: true });
    expect(threadActivity(quiet.parent, waitingThreadIds(pendingInTree(all(quiet)), all(quiet)).has(PARENT))).toBe(null);
  });
});

describe("the notification aggregates", () => {
  test("only requests below a root count extra; a root's own request is its run's", () => {
    const w = world();
    const groups = nestedPendingByRoot(all(w));
    expect(groups).toHaveLength(1);
    expect(groups[0]!.root.id).toBe(PARENT);
    expect(groups[0]!.entries).toHaveLength(1);
    const own = { ...w.parent, waiting: ["approval" as const], subtasks: [] };
    expect(nestedPendingByRoot([own])).toEqual([]);
    // Grandchild under a child under the parent: both entries belong to the one root.
    const deep = world({ taskState: "running", grandApproval: true });
    const [group] = nestedPendingByRoot(all(deep));
    expect(group!.root.id).toBe(PARENT);
    expect(group!.entries).toHaveLength(2);
  });

  const source = (threads: ThreadSummary[]) => ({
    threads: async () => threads.map((t, seq) => ({ ...t, seq })),
    thread: async (id: string) => ({ summary: threads.find(t => t.id === id)!, run: null, progress: null, queued: [], seq: 0 }) as never,
    machines: async () => [{ id: MAC, name: "Mac mini", online: true }, { id: VM, name: "dev-vm", online: true }] as never,
    timeline: async () => [],
  });

  test("the Live Activity aggregate counts the subtask's approval once, under the root thread, and clears when it is decided", async () => {
    const w = world();
    const now = 100_000;
    const open = await readVerifiedActivitySnapshot(source(all(w)) as never, now);
    expect(open.counts).toMatchObject({ approvals: 1, waiting: 1 });
    expect(open.state).toBe("approval");
    expect(open.threads.map(t => [t.id, t.state, t.approvalItem])).toEqual([[PARENT, "approval", "tsk_a"]]);
    const decided = world({ taskState: "running", decided: true });
    const closed = await readVerifiedActivitySnapshot(source(all(decided)) as never, now);
    expect(closed.counts).toMatchObject({ approvals: 0, waiting: 0 });
    expect(closed.threads).toEqual([]);
  });

  test("the Android aggregate counts it once as well", async () => {
    const w = world();
    const open = await readAndroidActivity(source(all(w)) as never, 1);
    expect(open).toMatchObject({ approvals: 1, waiting: 1, running: 0 });
    expect(open.rows).toHaveLength(1);
    expect(open.rows[0]!.state).toBe("approval");
    const closed = await readAndroidActivity(source(all(world({ taskState: "running", decided: true }))) as never, 1);
    expect(closed).toMatchObject({ approvals: 0, waiting: 0, rows: [] });
  });
});

// Each guard of `linkedChild` has a test that fails without it: with the guard gone, the child would be merged into the task
// (one request instead of the task's and the child's own), and the status bar and the sidebar would no longer agree on its row.
describe("a child is the task's thread only when everything points back", () => {
  const parentOf = (extra: { child?: string; self?: { thread: string; task: string; attempt: string } } = {}, state = "waiting_approval", withOwn = false) =>
    summarize(PARENT, MAC, [header(PARENT, extra.self), task("tsk_a", state, extra.child ?? CHILD, extra.child === PARENT ? MAC : VM),
      ...(withOwn ? [{ ...approval(), item: "itm_own" }] : [])]);
  const childOf = (parent: { thread: string; task: string; attempt: string }, revoked = false): ThreadSummary => {
    const summary = summarize(CHILD, VM, [header(CHILD, parent), approval()]);
    return revoked ? { ...summary, writerRevoked: true as const } : summary;
  };
  const status = (threads: ThreadSummary[]) => projectStatus(new Map(threads.map(t => [t.id, t])));
  const agree = (threads: ThreadSummary[]) => {
    const approvals = pendingApprovalsInTree(threads).length;
    expect(attention(threads, id => id).filter(a => a.detail.endsWith("批准")).length).toBe(approvals);
    expect(status(threads).waiting.filter(w => w.waitingFor === "approval").length).toBe(approvals);
    return approvals;
  };
  const link = { thread: PARENT, task: "tsk_a", attempt: "tsk_a.a1" };

  test("the linked case is one request on every surface", () => {
    expect(agree([parentOf(), childOf(link)])).toBe(1);
  });

  test("an attempt mismatch (a1 header, a2 task) is not the same request: the task and the child are two", () => {
    const base = task("tsk_a", "waiting_approval", CHILD);
    const parent = summarize(PARENT, MAC, [header(PARENT), { ...base, data: { ...base.data, attempt: "tsk_a.a2" } }]);
    const threads = [parent, childOf(link)];
    expect(pendingInTree(threads).map(e => e.key).sort()).toEqual([`task:${PARENT}:tsk_a`, `thread:${CHILD}`].sort());
    expect(agree(threads)).toBe(2);
  });

  test("a task mismatch is not the same request", () => {
    const threads = [parentOf(), childOf({ ...link, task: "tsk_other" })];
    expect(pendingInTree(threads).map(e => e.key).sort()).toEqual([`task:${PARENT}:tsk_a`, `thread:${CHILD}`].sort());
    expect(agree(threads)).toBe(2);
  });

  test("a parent thread that the header names wrongly is not the task's parent", () => {
    expect(agree([parentOf(), childOf({ ...link, thread: "thr_elsewhere" })])).toBe(2);
  });

  test("a revoked child has nobody to answer for it: only the task's row remains, opening the parent", () => {
    const threads = [parentOf(), childOf(link, true)];
    expect(pendingInTree(threads).map(e => e.key)).toEqual([`task:${PARENT}:tsk_a`]);
    // Not linked, so the status row opens the task's card in the parent, never the revoked child.
    expect(status(threads).waiting[0]).toMatchObject({ threadId: PARENT, itemId: "tsk_a" });
    expect(agree(threads)).toBe(1);
  });

  test("a task that is still pending_policy has no child to speak of: the child's own request is its own", () => {
    const threads = [parentOf({}, "pending_policy"), childOf(link)];
    expect(pendingInTree(threads).map(e => e.key)).toEqual([`thread:${CHILD}`]);
    // The status bar also lists the permission the task waits for; that is not an approval and not in 等你处理.
    expect(status(threads).waiting.map(w => w.waitingFor).sort()).toEqual(["approval", "permission"]);
    expect(agree(threads)).toBe(1);
  });

  test("a task that names its own parent as its child does not swallow the parent's own request", () => {
    const own = parentOf({ child: PARENT, self: link }, "waiting_approval", true);
    expect(own.waiting).toEqual(["approval"]);
    expect(pendingInTree([own]).map(e => e.key).sort()).toEqual([`task:${PARENT}:tsk_a`, `thread:${PARENT}`].sort());
    expect(agree([own])).toBe(2);
  });
});

describe("the item the Live Activity reveals is in the root thread", () => {
  test("a grandchild's approval counts under the root but names no item the root does not hold", async () => {
    const parent = summarize(PARENT, MAC, [header(PARENT), task("tsk_a", "running", CHILD)]);
    const child = summarize(CHILD, VM, [header(CHILD, { thread: PARENT, task: "tsk_a", attempt: "tsk_a.a1" }), task("tsk_b", "waiting_approval", GRAND)]);
    const grand = summarize(GRAND, VM, [header(GRAND, { thread: CHILD, task: "tsk_b", attempt: "tsk_b.a1" }), { ...approval(), item: "itm_gap" }]);
    const threads = [parent, child, grand];
    const snapshot = await readVerifiedActivitySnapshot({
      threads: async () => threads.map((t, seq) => ({ ...t, seq })),
      thread: async (id: string) => ({ summary: threads.find(t => t.id === id)!, run: null, progress: null, queued: [], seq: 0 }) as never,
      machines: async () => [{ id: MAC, name: "Mac mini", online: true }, { id: VM, name: "dev-vm", online: true }] as never,
      timeline: async () => [],
    } as never, 100_000);
    expect(snapshot.counts.approvals).toBe(1);
    expect(snapshot.threads.map(t => [t.id, t.approvalItem])).toEqual([[PARENT, undefined]]);
  });
});

test("a paged-out subagent cannot hide a pending decision or add its ordinary transcript to the parent", () => {
  const owner = { kind: "subagent", id: "sa", state: "running", title: "Fixture", body: "" } satisfies TimelineItem;
  const tagged = [
    { kind: "approval", id: "approval", state: "pending" },
    { kind: "question", id: "question", state: "waiting" },
    { kind: "plan_review", id: "plan", state: "waiting" },
    { kind: "secret", id: "secret", state: "waiting" },
    { kind: "question", id: "answered", state: "answered" },
    { kind: "assistant", id: "words", streaming: false },
  ].map(item => ({ ...item, subagent: owner.id }) as TimelineItem);
  expect(parentTimelineItems(tagged).map(item => item.id)).toEqual(["approval", "question", "plan", "secret"]);
  expect(parentTimelineItems([owner, ...tagged]).map(item => item.id)).toEqual([owner.id]);
  const nested = { ...owner, id: "nested", subagent: owner.id };
  const nestedPlan = { ...tagged.find(item => item.kind === "plan_review")!, subagent: nested.id };
  expect(parentTimelineItems([owner, nested, nestedPlan]).map(item => item.id)).toEqual([owner.id, "plan"]);
});
