// A subtask's thread is listed once (dogfood v12: it showed under its parent AND at the top of its project). The summaries are the
// ones a live source builds from signed records (`summarize`), so the parent's task and the child's header are the real shapes;
// the lists are the two the app draws: the desktop project tree (`topLevelThreads`, what `store.visibleThreads` applies) and,
// in apps/client/MobileThreadModels.test.ts, the iPhone list. The sidebar and thread-list hosts are
// apps/client/SidebarSubtasks.test.tsx and MobileShell.test.tsx. Pure data, so the root `bun test` covers it.
import { describe, expect, test } from "bun:test";
import type { RecordBody } from "@bosun/protocol";
import { attention, pendingApprovalsInTree, waitingThreadIds } from "../../apps/client/src/data/pending-approvals";
import { summarize } from "../../apps/client/src/data/record-view";
import { threadActivity } from "../../apps/client/src/data/sidebar-rows";
import { buildSidebarGroups, threadTaskStatus } from "../../apps/client/src/data/sidebar-tasks";
import { nestedChildIds, topLevelThreads } from "../../apps/client/src/data/thread-tree";
import type { ThreadSummary } from "../../apps/client/src/data/types";

const PARENT = "thr_parent";
const CHILD = "thr_child";
const GRAND = "thr_grand";
const MAC = "dev_mac";
const VM = "dev_vm";

const header = (thread: string, parent?: { thread: string; task: string; attempt: string }, extra: Record<string, unknown> = {}): RecordBody => ({
  item: "itm_thread", kind: "thread", run: "run_0", ts: 1, status: "completed",
  data: { title: thread, runtime: "claude", project: { id: "prj_pay", name: "pay-gateway" }, ...(parent && { parent }), ...extra },
});
const task = (id: string, state: string, child: string | undefined, machine = VM): RecordBody => ({
  item: id, kind: "task", run: "run_1", ts: 10, status: "pending",
  data: { task: id, attempt: `${id}.a1`, target: { machine, runtime: "codex", project: "prj_pay" }, title: `Task ${id}`, state,
    ...(child && { childThread: child }), ...(state === "waiting_approval" && { pending: { approval: "itm_ap" } }) },
});
const approval: RecordBody = {
  item: "itm_ap", kind: "approval_request", run: "run_2", ts: 20, status: "waiting",
  data: { request: "req_1", bind: "bind_1", type: "command", action: { shell: "bun test" }, choices: ["approve_once", "decline"], scope: ["once"] },
};

const parent = (state = "waiting_approval") => summarize(PARENT, MAC, [header(PARENT), task("tsk_a", state, CHILD)]);
const child = (linked = true, state = "waiting_approval") => summarize(CHILD, VM,
  [header(CHILD, linked ? { thread: PARENT, task: "tsk_a", attempt: "tsk_a.a1" } : undefined), ...(state === "waiting_approval" ? [approval] : [])]);
const ids = (list: readonly ThreadSummary[]) => list.map((thread) => thread.id);

describe("a subtask's thread under its parent", () => {
  test("the child the parent's task points at is the parent's row, in either order of the input", () => {
    expect(ids(topLevelThreads([parent(), child()]))).toEqual([PARENT]);
    expect(ids(topLevelThreads([child(), parent()]))).toEqual([PARENT]);
    expect(nestedChildIds([parent(), child()])).toEqual(new Set([CHILD]));
  });

  test("a running or finished subtask is the same: its thread is the parent's, never a second row", () => {
    for (const state of ["running", "done", "failed", "queued"]) {
      expect(ids(topLevelThreads([parent(state), child(true, state)]))).toEqual([PARENT]);
    }
  });

  test("a thread nobody else lists stays, and so do all the parent's other threads", () => {
    const other = summarize("thr_other", MAC, [header("thr_other")]);
    expect(ids(topLevelThreads([other, parent(), child()]))).toEqual(["thr_other", PARENT]);
  });
});

describe("a subtask's thread on its own, when its parent cannot show it", () => {
  test("the parent is not in the list: archived, filtered out by a search or a filter, or not loaded yet", () => {
    expect(ids(topLevelThreads([child()]))).toEqual([CHILD]);
    // The sidebar passes the list after dropping archived threads and after the search: an archived parent is simply absent.
    const archived = { ...parent(), archived: true };
    expect(ids(topLevelThreads([archived, child()].filter((thread) => !thread.archived)))).toEqual([CHILD]);
  });

  test("the header names a parent whose task does not point back: never trusted to hide a thread", () => {
    // The task has no child, a child on another machine than the task named, or another attempt.
    const withoutChild = summarize(PARENT, MAC, [header(PARENT), task("tsk_a", "running", undefined)]);
    expect(ids(topLevelThreads([withoutChild, child()]))).toEqual([PARENT, CHILD]);
    const elsewhere = summarize(CHILD, "dev_other", [header(CHILD, { thread: PARENT, task: "tsk_a", attempt: "tsk_a.a1" })]);
    expect(ids(topLevelThreads([parent("running"), elsewhere]))).toEqual([PARENT, CHILD]);
    const retried = summarize(CHILD, VM, [header(CHILD, { thread: PARENT, task: "tsk_a", attempt: "tsk_a.a2" })]);
    expect(ids(topLevelThreads([parent("running"), retried]))).toEqual([PARENT, CHILD]);
    // A child that does not name the parent at all.
    expect(ids(topLevelThreads([parent(), child(false)]))).toEqual([PARENT, CHILD]);
  });

  test("imported history has no nested rows, so its children are listed", () => {
    const imported: ThreadSummary = { ...parent(), imported: null };
    expect(ids(topLevelThreads([imported, child()]))).toEqual([PARENT, CHILD]);
  });

  test("only one level is drawn under a row: a grandchild is listed when its parent is itself nested", () => {
    const mid = summarize(CHILD, VM, [header(CHILD, { thread: PARENT, task: "tsk_a", attempt: "tsk_a.a1" }), task("tsk_b", "running", GRAND)]);
    const grand = summarize(GRAND, VM, [header(GRAND, { thread: CHILD, task: "tsk_b", attempt: "tsk_b.a1" })]);
    expect(ids(topLevelThreads([parent("running"), mid, grand]))).toEqual([PARENT, GRAND]);
    // Without the middle thread loaded the grandchild's parent is absent, and the grandchild is listed too.
    expect(ids(topLevelThreads([parent("running"), grand]))).toEqual([PARENT, GRAND]);
  });

  test("a cycle in the headers lists the whole cycle, whatever the order of the input", () => {
    // A -> B -> C -> A: each task names the next thread and each header names the previous one.
    const ring = (name: string, next: string, previous: string, taskId: string, previousTask: string) =>
      summarize(name, MAC, [header(name, { thread: previous, task: previousTask, attempt: `${previousTask}.a1` }), task(taskId, "running", next, MAC)]);
    const a = ring("thr_a", "thr_b", "thr_c", "tsk_ab", "tsk_ca");
    const b = ring("thr_b", "thr_c", "thr_a", "tsk_bc", "tsk_ab");
    const c = ring("thr_c", "thr_a", "thr_b", "tsk_ca", "tsk_bc");
    for (const order of [[a, b, c], [b, c, a], [c, a, b], [a, c, b], [c, b, a], [b, a, c]]) {
      expect(ids(topLevelThreads(order))).toEqual(ids(order));
    }
    // A thread hanging off the cycle is still nested under the member that points at it.
    const tail = summarize("thr_tail", MAC, [header("thr_tail", { thread: "thr_a", task: "tsk_at", attempt: "tsk_at.a1" })]);
    const a2 = summarize("thr_a", MAC, [header("thr_a", { thread: "thr_c", task: "tsk_ca", attempt: "tsk_ca.a1" }), task("tsk_ab", "running", "thr_b", MAC), task("tsk_at", "running", "thr_tail", MAC)]);
    expect(ids(topLevelThreads([tail, a2, b, c]))).toEqual(["thr_a", "thr_b", "thr_c"]);
  });
});

describe("an ended subtask stays under its parent instead of popping into the sidebar", () => {
  test("a verified ended subtask never becomes a standalone row even if its own thread carries new_result", () => {
    for (const state of ["done", "failed", "declined", "cancelled", "paused", "unknown"]) {
      const unread = { ...child(true, state), badge: "new_result" as const };
      expect(ids(topLevelThreads([parent(state), unread]))).toEqual([PARENT]);
      expect(ids(topLevelThreads([parent(state), child(true, state)]))).toEqual([PARENT]);
    }
    // A blocked task has no thread yet (its record names none), so there is nothing to nest.
    expect(ids(topLevelThreads([parent("blocked_failed"), child(true, "blocked_failed")]))).toEqual([PARENT, CHILD]);
    // A subtask still in flight is nested whatever its thread's badge says.
    expect(ids(topLevelThreads([parent("running"), { ...child(true, "running"), badge: "new_result" as const }]))).toEqual([PARENT]);
  });

  test("sidebar status filters never leak a verified child thread when parent and child statuses differ", () => {
    const doneParent: ThreadSummary = { ...parent("done"), workStatus: "done" };
    const reviewChild: ThreadSummary = { ...child(true, "done"), badge: "new_result" };
    const groups = buildSidebarGroups({
      threads: [doneParent, reviewChild],
      machineLabel: (id) => id,
      statusOf: (t) => threadTaskStatus(t),
      filter: { query: "", machineId: null, status: "pending", groupBy: "project" },
    });
    const shownIds = groups.flatMap((g) => g.threads.map((t) => t.id));
    expect(shownIds).toEqual([]);
  });
});

describe("a child in another project than its parent", () => {
  test("a verified child is the parent's row, wherever it lives; an unverified one is listed in its own project", () => {
    const elsewhere = (verified: boolean) => summarize(CHILD, VM, [
      { ...header(CHILD, verified ? { thread: PARENT, task: "tsk_a", attempt: "tsk_a.a1" } : undefined), data: { title: CHILD, runtime: "codex",
        project: { id: "prj_core", name: "pay-core" }, ...(verified && { parent: { thread: PARENT, task: "tsk_a", attempt: "tsk_a.a1" } }) } }]);
    expect(elsewhere(true).location.project).toBe("pay-core");
    expect(parent().location.project).toBe("pay-gateway");
    expect(ids(topLevelThreads([parent(), elsewhere(true)]))).toEqual([PARENT]);
    expect(ids(topLevelThreads([parent(), elsewhere(false)]))).toEqual([PARENT, CHILD]);
  });
});

describe("counts and badges are not counted twice", () => {
  test("等你处理 and the waiting dots read the whole index, so listing the child once changes none of them", () => {
    const index = [parent(), child()];
    const listed = topLevelThreads(index);
    // One request: the parent's task and the child's own approval are the same thing (pending-approvals), whether or not the child is listed.
    expect(attention(index, (id) => id)).toHaveLength(1);
    expect(pendingApprovalsInTree(index)).toHaveLength(1);
    expect(attention(listed, (id) => id)).toHaveLength(1);
    // The parent's row waits (its subtask does); the child's row is gone, so no second dot.
    const dots = waitingThreadIds(pendingApprovalsInTree(index), index);
    expect(dots.has(PARENT)).toBe(true);
    expect(listed.filter((thread) => threadActivity(thread, dots.has(thread.id)) === "waiting").map((thread) => thread.id)).toEqual([PARENT]);
  });

  test("a listed child on its own still counts its own request once", () => {
    const alone = [child()];
    expect(attention(alone, (id) => id)).toHaveLength(1);
    expect(topLevelThreads(alone).filter((thread) => threadActivity(thread) === "waiting")).toHaveLength(1);
  });
});
