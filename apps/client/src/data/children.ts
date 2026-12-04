// The thread's children (会话关系) derived from its timeline items, so the details panel shows
// exactly what the timeline shows.
import type { SubtaskSummary, TimelineItem } from "./types";

/** A child of the thread, as 会话关系 lists it. */
export type Child = Omit<SubtaskSummary, "state" | "task" | "attempt"> & {
  state: string;
  task?: string | undefined;
  attempt?: string | undefined;
};

/** Children from the timeline: every subtask card (Bosun task items; child threads when they come). */
export function childrenOf(items: readonly TimelineItem[]): Child[] {
  return items.flatMap((i) => {
    if (i.kind !== "subtask") return [];
    const [firstPart = "", runtime = ""] = i.target.split(" · ");
    // The machine is its id (`machineId`), which the screens turn into its name; the first part of the line is only the fallback.
    const machine = i.machineId || firstPart;
    const { id, title, state, childThreadId, task, attempt, dependsOn, blockedBy, supersedes } = i;
    return [{ id, title, machine, runtime, state, ...(childThreadId && { childThreadId }),
      ...(task && { task }), ...(attempt && { attempt }), ...(dependsOn && { dependsOn }),
      ...(blockedBy && { blockedBy }), ...(supersedes && { supersedes }) }];
  });
}
