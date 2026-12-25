import React, { useState } from "react";
import type { BosunDataSource, SubtaskItem, ThreadId, TimelineItem, WorkTaskTarget } from "@bosun/client-core";
import { TaskRow, useWorkTasks } from "./TaskRow.tsx";

const FINISHED_SHOWN = 3;

/**
 * Puts the subtasks of each message together: every subtask dispatched before the next message belongs to the first
 * one. Returns the group under its first subtask and an empty list for the others.
 */
export function groupDispatched(items: readonly TimelineItem[]): Map<string, SubtaskItem[]> {
  const groups = new Map<string, SubtaskItem[]>();
  let current: SubtaskItem[] | null = null;
  for (const item of items) {
    if (item.kind === "user" || item.kind === "assistant") current = null;
    else if (item.kind === "subtask") {
      if (current) {
        current.push(item);
        groups.set(item.id, []);
      } else {
        current = [item];
        groups.set(item.id, current);
      }
    }
  }
  return groups;
}

/** The tasks a message started, hanging from it, with their live state. */
export function DispatchedTasks({
  subtasks,
  source,
  onOpenTarget,
  onOpenThread,
  onOpenSubtask,
}: {
  subtasks: readonly SubtaskItem[];
  source: BosunDataSource;
  onOpenTarget: (target: WorkTaskTarget) => void;
  onOpenThread: (threadId: ThreadId, itemId?: string) => void;
  onOpenSubtask?: (parentThreadId: ThreadId, subtask: SubtaskItem) => void;
}) {
  const [showAll, setShowAll] = useState(false);
  const byId = new Map(useWorkTasks(source).map(t => [t.id, t]));
  const tasks = subtasks.flatMap(s => byId.get(s.id) ?? []);
  const finished = tasks.filter(t => t.status === "done" || t.status === "ended");
  const folded = showAll || finished.length <= FINISHED_SHOWN ? new Set() : new Set(finished.slice(FINISHED_SHOWN));

  return (
    <div className="bosun-dispatched" data-testid="dispatched-tasks">
      {tasks
        .filter(t => !folded.has(t))
        .map(task => (
          <div key={task.id} className="bosun-dispatched__item">
            <span
              className={`bosun-dispatched__line${task.status === "running" ? " bosun-pr-connector--active" : ""}`}
              aria-hidden="true"
            />
            <TaskRow
              task={task}
              showParent={false}
              source={source}
              onOpenTarget={onOpenTarget}
              onOpenThread={onOpenThread}
              {...(onOpenSubtask ? { onOpenSubtask } : {})}
            />
          </div>
        ))}
      {folded.size > 0 && (
        <button type="button" className="btn btn--ghost btn--sm" data-testid="dispatched-more" onClick={() => setShowAll(true)}>
          还有 {folded.size} 个已结束
        </button>
      )}
    </div>
  );
}
