import React, { useState } from "react";
import { stageAsks, pausedGroups, type BosunDataSource, type SubtaskItem, type ThreadId, type TimelineItem, type UsagePause, type WorkTaskTarget } from "@bosun/client-core";
import { SubtaskCard } from "./SubtaskCard.tsx";
import { useWorkTasks } from "./TaskRow.tsx";
import { ParentPausedCard, PausedGroupCard, PausedSubtaskCard } from "./UsageLimits.tsx";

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
  items,
  pause,
  source,
  onOpenTarget,
  onOpenThread,
  onOpenSubtask,
  onOpenArtifact,
  besideId,
  onReply,
}: {
  subtasks: readonly SubtaskItem[];
  /** Everything in the thread. */
  items: readonly TimelineItem[];
  /** Set while the thread itself waits for a usage limit. */
  pause?: UsagePause | undefined;
  source: BosunDataSource;
  onOpenTarget: (target: WorkTaskTarget) => void;
  onOpenThread: (threadId: ThreadId, itemId?: string) => void;
  onOpenSubtask?: (parentThreadId: ThreadId, subtask: SubtaskItem) => void;
  onOpenArtifact?: ((threadId: ThreadId, artifactId: string) => void) | undefined;
  /** The session that the right panel shows. */
  besideId?: ThreadId | null | undefined;
  onReply?: ((task: SubtaskItem) => void) | undefined;
}) {
  const [showAll, setShowAll] = useState(false);
  const siblings = items.filter(i => i.kind === "subtask");
  const byId = new Map(useWorkTasks(source).map(t => [t.id, t]));
  // What one reset frees is answered in one place, where the first of it was started.
  const groups = pausedGroups(items);
  const groupOf = (id: string) => groups.find(group => group.some(task => task.id === id));
  const tasks = subtasks.flatMap(s => (groupOf(s.id)?.[0]!.id ?? s.id) === s.id ? byId.get(s.id) ?? [] : []);
  const finished = tasks.filter(t => !(t.subtask && stageAsks(t.subtask)) && (t.status === "done" || t.status === "ended"));
  const folded = showAll || finished.length <= FINISHED_SHOWN ? new Set() : new Set(finished.slice(FINISHED_SHOWN));

  if (tasks.length === 0) return null;
  const open = (task: SubtaskItem) => {
    if (onOpenSubtask) onOpenSubtask(task.parentThreadId, task);
    else if (task.childThreadId) onOpenThread(task.childThreadId);
  };
  const limitCard = (id: string) => {
    const task = subtasks.find(s => s.id === id);
    if (task?.state === "paused") {
      const group = groupOf(id);
      return group
        ? <PausedGroupCard tasks={group} siblings={siblings} source={source} onOpen={open} />
        : <PausedSubtaskCard task={task} source={source} onOpen={open} />;
    }
    if (!pause || task?.state !== "done") return null;
    const delivered = items.some(i => i.kind === "user" && i.subtaskResult?.taskId === id);
    return <ParentPausedCard task={task} pause={pause} delivered={delivered} onOpen={open} />;
  };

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
            {limitCard(task.id) ?? subtasks.filter(s => s.id === task.id).map(s => (
              <SubtaskCard
                key={s.id} work={task} task={s} siblings={siblings} source={source} shownBeside={s.childThreadId !== undefined && s.childThreadId === besideId}
                onOpen={open} onOpenTarget={onOpenTarget} onOpenThread={onOpenThread} onOpenArtifact={onOpenArtifact} onReply={onReply}
              />
            ))}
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
