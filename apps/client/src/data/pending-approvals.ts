// What waits for the user anywhere in a thread tree, as one pure answer for every surface (#302): the sidebar's 等你处理 block,
// the dot of the parent row, the status bar's count, the window title and the notification aggregates all read this, so a
// request is counted once however many places show it. Nothing here holds state: the input is the verified thread
// summaries, so when a record changes (an approval is decided, a task leaves `waiting_approval`) the entry is gone everywhere.
//
// Two records describe one subtask approval (docs/protocol.md §8): the parent's task record (`waiting_approval`, with the
// request's id in `pending.approval`) and the child thread's own `approval_request`. The card in the parent and the card in the
// child are two views of the same request, so a child that the parent's task points back to is represented by the task's entry
// and never listed a second time. Pure TypeScript with no UI imports: the root `bun test` covers it (tests/client-subagents).
import { waitingSubtaskDetail } from "./sidebar-rows";
import { isImported } from "./t3";
import type { MachineId, SubtaskSummary, ThreadId, ThreadSummary, WaitingKind } from "./types";

/** What a request waits for: a thread's own kinds, or a subtask asking for a reply. */
export type PendingKind = WaitingKind | "reply";

export type Pending = {
  /** One identity per request: `task:<parent>:<item>` for a subtask, `thread:<id>` for a thread's own. */
  key: string;
  /** Where it opens: the parent thread for a subtask, else the thread itself. */
  threadId: ThreadId;
  /** The thread the request is listed under (a subtask's parent); absent for a thread's own request. */
  parentThreadId?: ThreadId;
  /** The task card's item in the parent. */
  subtaskItemId?: string;
  /** The verified child thread of that task, which holds the request's own card. */
  childThreadId?: ThreadId;
  title: string;
  runtime: string;
  machineId: MachineId;
  since: number;
  kind: PendingKind;
};

const asKind = (value: WaitingKind | undefined): PendingKind | undefined => value;

/** The child thread a task points at, when the child's own header points back to this exact task and attempt on the machine
 * the task named. Anything else is not the same request seen twice, and is never merged. */
export function linkedChild(threads: ReadonlyMap<ThreadId, ThreadSummary>, parent: ThreadSummary, task: SubtaskSummary): ThreadSummary | undefined {
  if (task.state === "pending_policy" || !task.childThreadId) return;
  const child = threads.get(task.childThreadId);
  const lineage = child?.relationshipHeader?.parent;
  if (child && child.id !== parent.id && !child.writerRevoked && !child.historyUnavailable &&
      task.task && lineage?.thread === parent.id && lineage.task === task.task &&
      lineage.attempt === task.attempt && child.location.machineId === task.machine) return child;
}

const taskWaiting = (task: SubtaskSummary): PendingKind | undefined =>
  task.state === "waiting_approval" ? "approval" : task.state === "waiting_input" ? "reply" : undefined;

/**
 * Every request that waits for the user in `threads`, each once, in the order of `threads` (a thread's own request first, then
 * its subtasks'). A subtask waiting on a decision is listed under its parent; its verified child thread is represented by that
 * entry, and so is a child whose own record waits while the task has not caught up. Threads whose writer was revoked or whose
 * history is unavailable have nobody to answer for, and imported history is a record of the past: none of them waits.
 */
export function pendingInTree(threads: Iterable<ThreadSummary>): Pending[] {
  const list = [...threads].filter(thread => !thread.writerRevoked && !thread.historyUnavailable && !isImported(thread));
  const byId = new Map<ThreadId, ThreadSummary>(list.map(thread => [thread.id, thread]));
  const represented = new Set<ThreadId>();
  const tasks = new Map<string, { child?: ThreadSummary; kind: PendingKind }>();
  for (const parent of list) {
    for (const task of parent.subtasks) {
      const child = linkedChild(byId, parent, task);
      const kind = asKind(child?.waiting[0]) ?? taskWaiting(task);
      if (!kind) continue;
      if (child) represented.add(child.id);
      tasks.set(`${parent.id}\0${task.id}`, { ...(child && { child }), kind });
    }
  }
  const out: Pending[] = [];
  const seen = new Set<string>();
  const add = (entry: Pending) => {
    if (seen.has(entry.key)) return;
    seen.add(entry.key);
    out.push(entry);
  };
  for (const thread of list) {
    if (thread.waiting.length > 0 && !represented.has(thread.id)) {
      add({ key: `thread:${thread.id}`, threadId: thread.id, title: thread.title, runtime: thread.location.runtime,
        machineId: thread.location.machineId, since: thread.updatedAt, kind: thread.waiting[0]! });
    }
    for (const task of thread.subtasks) {
      const found = tasks.get(`${thread.id}\0${task.id}`);
      if (!found) continue;
      add({ key: `task:${thread.id}:${task.id}`, threadId: thread.id, parentThreadId: thread.id, subtaskItemId: task.id,
        ...((found.child?.id ?? task.childThreadId) && { childThreadId: (found.child?.id ?? task.childThreadId)! }),
        title: task.title, runtime: task.runtime, machineId: task.machine, since: task.updatedAt ?? thread.updatedAt, kind: found.kind });
    }
  }
  return out;
}

/** The requests that are approvals: the count a person reads as `14 等你` while the rest wait on answers and secrets. */
export const pendingApprovalsInTree = (threads: Iterable<ThreadSummary>): Pending[] =>
  pendingInTree(threads).filter(entry => entry.kind === "approval");

/** The thread ids whose row draws the waiting dot: each thread with a request of its own or of one of its subtasks, and every
 * ancestor of a thread that has one (a grandparent's row also waits). A cycle in the headers ends the walk. */
export function waitingThreadIds(entries: readonly Pending[], threads: Iterable<ThreadSummary>): Set<ThreadId> {
  const parentOf = new Map<ThreadId, ThreadId | undefined>();
  for (const thread of threads) parentOf.set(thread.id, thread.parentThreadId ?? thread.relationshipHeader?.parent?.thread);
  const out = new Set<ThreadId>();
  for (const entry of entries) {
    let id: ThreadId | undefined = entry.threadId;
    for (let depth = 0; id !== undefined && !out.has(id) && depth < 16; depth++) {
      out.add(id);
      id = parentOf.get(id);
    }
  }
  return out;
}

/** The requests below one root thread. The notification aggregates read runs only: a root whose own turn waits is counted by
 * its run, so only what waits below a root (a subtask's request, or a child thread's own) is added to their counts. */
export type NestedPending = { root: ThreadSummary; entries: Pending[] };

/** The requests below each root thread (a subtask's, or a child thread's own), by root, for the aggregates that read runs only. */
export function nestedPendingByRoot(threads: readonly ThreadSummary[], kind: PendingKind = "approval"): NestedPending[] {
  const byId = new Map<ThreadId, ThreadSummary>(threads.map(thread => [thread.id, thread]));
  const rootOf = (start: ThreadId): ThreadSummary | undefined => {
    let thread = byId.get(start);
    for (let depth = 0; thread && depth < 16; depth++) {
      const parent = thread.parentThreadId ?? thread.relationshipHeader?.parent?.thread;
      const next = parent === undefined ? undefined : byId.get(parent);
      if (!next) return thread;
      thread = next;
    }
    return thread;
  };
  const roots = new Map<ThreadId, NestedPending>();
  for (const entry of pendingInTree(threads)) {
    if (entry.kind !== kind) continue;
    const owner = byId.get(entry.threadId);
    // A root thread's own request is its run's; below the root, or on a child thread, it is nested.
    const nested = entry.parentThreadId !== undefined || owner?.parentThreadId !== undefined || owner?.relationshipHeader?.parent !== undefined;
    if (!nested) continue;
    const root = rootOf(entry.threadId);
    if (!root) continue;
    const group = roots.get(root.id) ?? { root, entries: [] };
    group.entries.push(entry);
    roots.set(root.id, group);
  }
  return [...roots.values()];
}

// --- 等你处理 ----------------------------------------------------------------------------------------------------------

export const waitingLabel: Record<WaitingKind, string> = { approval: "批准", question: "回答", plan: "确认计划", secret: "填写密钥" };

/** A row of the sidebar's "等你处理" section: a thread's own approval, or a subtask waiting for
 * approval or a reply. */
export type Attention = {
  key: string;
  threadId: ThreadId;
  childThreadId?: ThreadId;
  title: string;
  runtime: string;
  /** "批准", "dev-vm · 批准", "dev-vm · 回复" */
  detail: string;
  /** The request's stable identity (`Pending.key`), what it waits for first (a thread's most urgent kind) and since when:
   * the order of "下一个等你处理的事项" (data/waiting-order.ts). */
  pendingKey: string;
  kind: PendingKind;
  since: number;
};

/** A thread's most urgent waiting kind: an approval or a question before a plan, a plan before a secret. */
const URGENCY: readonly WaitingKind[] = ["approval", "question", "plan", "secret"];
const mostUrgent = (kinds: readonly WaitingKind[]): WaitingKind => URGENCY.find((kind) => kinds.includes(kind)) ?? kinds[0]!;

/** What a subtask's request is in the words of its row: `批准`, `回复`, and the child's own kinds when it waits ahead of its task. */
const subtaskWhat = (kind: PendingKind) => kind === "approval" ? "批准" : kind === "reply" || kind === "question" ? "回复" : waitingLabel[kind];

/** 等你处理: every request that waits for the user, once: a thread's own, and its subtasks' at any depth. A child thread that its
 * parent's task points back to is that task's row, never a second one. */
export function attention(threads: ThreadSummary[], machineLabel: (machineId: string) => string): Attention[] {
  const sorted = [...threads].sort((a, b) => b.updatedAt - a.updatedAt);
  const byId = new Map(sorted.map((thread) => [thread.id, thread]));
  const out: Attention[] = [];
  for (const entry of pendingInTree(sorted)) {
    if (entry.subtaskItemId === undefined) {
      const t = byId.get(entry.threadId)!;
      const what = waitingLabel[t.waiting[0]!];
      out.push({ key: t.id, threadId: t.id, title: t.title, runtime: t.location.runtime, detail: t.waiting.length > 1 ? `${what} · ${t.waiting.length}` : what,
        pendingKey: entry.key, kind: mostUrgent(t.waiting), since: entry.since });
      continue;
    }
    out.push({ key: entry.subtaskItemId, threadId: entry.threadId, ...(entry.childThreadId && { childThreadId: entry.childThreadId }), title: entry.title,
      runtime: entry.runtime, detail: waitingSubtaskDetail(byId.get(entry.threadId)!.location.machineId, entry.machineId, subtaskWhat(entry.kind), machineLabel),
      pendingKey: entry.key, kind: entry.kind, since: entry.since });
  }
  return out;
}
