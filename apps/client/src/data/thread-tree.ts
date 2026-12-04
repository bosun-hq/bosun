// Which threads a list shows on their own (the sidebar's project tree, the iPhone thread list). A subtask's thread is the
// parent thread's: its parent's row carries it (the nested 子任务 row while it runs, the waiting dot and the counts), so the same
// thread must not also be listed at the top of its own project. It is listed on its own only when its parent cannot show it
// in that list:
//   - the parent is not in the list at all (archived, filtered out, not loaded yet, another account's);
//   - the parent is imported history (no nested rows);
//   - the parent's task does not point at it (the verified link of `linkedChild`, so a header that merely names a parent is never
//     trusted to hide a thread);
//   - the parent is itself nested under a grandparent (only one level is drawn under a row);
//   - the headers form a cycle (every thread of the cycle is listed, whatever the order of the input);
//   - the subtask has ended and its thread holds a result nobody has looked at (badge `new_result`): the nested row is gone, and
//     the thread's own dot must not be lost with it. Once it is read it leaves the list and is reached through the parent's card.
// A verified child nests under its parent wherever it lives: a child on another machine or in another project (Main.png's
// dev-vm 子任务 under pay-gateway) is the parent's row, not a row of its own project.
// Pure, no UI imports: the root `bun test` covers it (tests/client-subagents/thread-tree.test.ts).
import { linkedChild } from "./pending-approvals";
import { isImported } from "./t3";
import type { SubtaskState, ThreadId, ThreadSummary } from "./types";

/** Subtasks the tree nests under their thread: the ones still in flight. */
export const LIVE_SUBTASK = new Set<SubtaskState>([
  "sending",
  "accepted",
  "not_delivered",
  "waiting_permission",
  "blocked",
  "queued",
  "pending_policy",
  "not_started",
  "running",
  "waiting_approval",
  "waiting_input",
  "stalled",
  "cancelling",
]);

/** The threads of `shown` whose parent's row carries them. */
export function nestedChildIds(shown: readonly ThreadSummary[]): Set<ThreadId> {
  const byId = new Map<ThreadId, ThreadSummary>(shown.map((thread) => [thread.id, thread]));
  // child -> the parents in the list whose task verifiably points at it and whose nested row (or card) carries it.
  const claimedBy = new Map<ThreadId, ThreadId[]>();
  for (const parent of shown) {
    if (isImported(parent)) continue;
    for (const task of parent.subtasks) {
      const child = linkedChild(byId, parent, task);
      // An ended subtask has no nested row: its thread keeps its own row while it holds an unseen result.
      if (!child || (!LIVE_SUBTASK.has(task.state) && child.badge === "new_result")) continue;
      claimedBy.set(child.id, [...(claimedBy.get(child.id) ?? []), parent.id]);
    }
  }
  // A thread that is its own ancestor is in a cycle of headers; the whole cycle is listed.
  const inCycle = (start: ThreadId): boolean => {
    const seen = new Set<ThreadId>();
    const stack = [...(claimedBy.get(start) ?? [])];
    while (stack.length) {
      const id = stack.pop()!;
      if (id === start) return true;
      if (seen.has(id)) continue;
      seen.add(id);
      stack.push(...(claimedBy.get(id) ?? []));
    }
    return false;
  };
  const cycle = new Set([...claimedBy.keys()].filter(inCycle));
  const memo = new Map<ThreadId, boolean>();
  // Nested only under a parent that is a row of its own. Without the cycle threads the claims form a forest, so this ends.
  const isNested = (id: ThreadId): boolean => {
    if (cycle.has(id)) return false;
    const known = memo.get(id);
    if (known !== undefined) return known;
    const nested = (claimedBy.get(id) ?? []).some((parent) => !isNested(parent));
    memo.set(id, nested);
    return nested;
  };
  return new Set(shown.filter((thread) => isNested(thread.id)).map((thread) => thread.id));
}

/** `shown` without the subtask threads that their parents' rows carry. */
export function topLevelThreads<T extends ThreadSummary>(shown: readonly T[]): T[] {
  const nested = nestedChildIds(shown);
  return nested.size === 0 ? [...shown] : shown.filter((thread) => !nested.has(thread.id));
}
