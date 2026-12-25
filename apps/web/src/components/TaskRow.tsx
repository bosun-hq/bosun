import React, { useMemo, useRef } from "react";
import { GitMerge, GitPullRequest } from "lucide-react";
import {
  buildWorkTasks,
  formatRelativeTime,
  isMachineOffline,
  PULL_REQUEST_STATE_LABEL,
  pullRequestsOpenedIn,
  workTaskInput,
  type BosunDataSource,
  type SubtaskItem,
  type ThreadId,
  type ThreadSummary,
  type WorkTask,
  type WorkTaskPullRequest,
  type WorkTaskTarget,
} from "@bosun/client-core";
import { IncomingTaskCard } from "./IncomingTaskCard.tsx";
import { SharedTaskActions } from "./OrchestrationMapView.tsx";
import { RuntimeLogo } from "./RuntimeLogo.tsx";
import { TaskRequestRow } from "./TaskRequestRow.tsx";
import { TaskStatusIcon } from "./TaskStatusIcon.tsx";

export function PullRequestLink({ pr }: { pr: WorkTaskPullRequest }) {
  return (
    <a
      href={pr.url}
      target="_blank"
      rel="noreferrer"
      data-testid={`task-pr:${pr.number}`}
      className="bosun-pr-row"
      title={`${pr.repo} #${pr.number}`}
    >
      <span className={`bosun-pr-row__icon${pr.state ? ` bosun-pr-row__icon--${pr.state}` : ""}`}>
        {pr.state === "merged" ? <GitMerge size={14} strokeWidth={2} /> : <GitPullRequest size={14} strokeWidth={2} />}
      </span>
      <span className="tabular bosun-pr-row__number">#{pr.number}</span>
      {pr.state && <span className="truncate">{PULL_REQUEST_STATE_LABEL[pr.state]}</span>}
    </a>
  );
}

/** The pull request of a thread's branch, under the thread's header. */
export function ThreadPullRequest({ pr }: { pr: WorkTaskPullRequest }) {
  return (
    <div className="bosun-thread-pr" data-testid="thread-pr">
      <PullRequestLink pr={pr} />
      {pr.title && <span className="truncate">{pr.title}</span>}
    </div>
  );
}

function PullRequestRow({ pr, rowsBelow, active }: { pr: WorkTaskPullRequest; rowsBelow: number; active: boolean }) {
  return (
    <>
      <span
        className={`bosun-pr-connector${active ? " bosun-pr-connector--active" : ""}`}
        style={{ "--rows-below": rowsBelow } as React.CSSProperties}
        aria-hidden="true"
      />
      <PullRequestLink pr={pr} />
    </>
  );
}

/** Opens the session of a task. */
export function taskOpener(
  task: WorkTask,
  onOpenThread: (threadId: ThreadId, itemId?: string) => void,
  onOpenSubtask?: (parentThreadId: ThreadId, subtask: SubtaskItem) => void,
) {
  const { subtask } = task;
  return () => {
    if (!subtask?.childThreadId) onOpenThread(task.threadId);
    // Without a child session, this explains in the parent why there is nothing to open.
    if (subtask && onOpenSubtask) onOpenSubtask(subtask.parentThreadId, subtask);
    else if (subtask?.childThreadId) onOpenThread(task.threadId);
  };
}

/** What the user has to know about a task whose machine cannot be reached. */
export function taskOffline(task: WorkTask, source: BosunDataSource): string | false {
  const machine = source.machines().find(m => m.id === task.machineId);
  return isMachineOffline(machine, source.connection() === "connected") && [
    "机器离线",
    machine?.lastSeenAt ? `最后同步 ${formatRelativeTime(machine.lastSeenAt)}` : null,
    source.threads().find(t => t.id === task.threadId)?.localChanges ? "改动还在那台机器上" : null,
  ].filter(Boolean).join(" · ");
}

export function taskMeta(task: WorkTask, showProject: boolean, showParent: boolean): string {
  return [showProject ? task.project.name : null, task.machineName, showParent && task.parentTitle ? `来自 ${task.parentTitle}` : null]
    .filter(Boolean)
    .join(" · ");
}

/** What a task asks the user, and what the user can do about it from the list. */
export function TaskAsks({
  task,
  source,
  onOpenTarget,
  onOpenThread,
  onOpenSubtask,
}: {
  task: WorkTask;
  source: BosunDataSource;
  onOpenTarget: (target: WorkTaskTarget) => void;
  onOpenThread: (threadId: ThreadId, itemId?: string) => void;
  onOpenSubtask?: (parentThreadId: ThreadId, subtask: SubtaskItem) => void;
}) {
  return (
    <>
      {task.requests.length > 0 && (
        <div className="bosun-task-requests">
          {task.requests.map(request => (
            <TaskRequestRow key={request.id} request={request} source={source} onOpenTarget={onOpenTarget} />
          ))}
        </div>
      )}
      {task.subtask && (
        <SharedTaskActions
          task={task.subtask}
          source={source}
          answeredInChild={task.requests.length > 0}
          onOpenThread={onOpenThread}
          {...(onOpenSubtask ? { onOpenSubtask } : {})}
        />
      )}
    </>
  );
}

/** One task: its status, what it is doing now, its pull requests, and what it asks the user. */
export function TaskRow({
  task,
  showProject = false,
  showParent = true,
  source,
  onOpenTarget,
  onOpenThread,
  onOpenSubtask,
}: {
  task: WorkTask;
  showProject?: boolean;
  showParent?: boolean;
  source: BosunDataSource;
  onOpenTarget: (target: WorkTaskTarget) => void;
  onOpenThread: (threadId: ThreadId, itemId?: string) => void;
  onOpenSubtask?: (parentThreadId: ThreadId, subtask: SubtaskItem) => void;
}) {
  if (task.incoming) return <IncomingTaskCard task={task.incoming} source={source} />;
  const offline = taskOffline(task, source);

  return (
    <div data-testid={`task-row:${task.id}`} className="bosun-task-row">
      <div className="bosun-task-row__thread">
        <TaskStatusIcon status={task.status} />
        <button type="button" data-testid={`task-open:${task.id}`} className="bosun-task-row__link" onClick={taskOpener(task, onOpenThread, onOpenSubtask)}>
          <span className="bosun-task-row__top">
            <span className="truncate bosun-task-row__title">{task.title}</span>
            {task.note && (
              <span data-testid={`task-status:${task.id}`} className="truncate bosun-task-row__status">
                {task.note}
              </span>
            )}
          </span>
          {task.latest && (
            <span data-testid={`task-latest:${task.id}`} className="truncate bosun-task-row__latest">
              {task.latest}
            </span>
          )}
          {offline && (
            <span data-testid={`task-offline:${task.id}`} className="bosun-task-row__meta">
              {offline}
            </span>
          )}
          <span className="bosun-task-row__meta-line">
            <RuntimeLogo runtime={task.runtime} size={13} />
            <span data-testid={`task-meta:${task.id}`} className="truncate bosun-task-row__meta">
              {taskMeta(task, showProject, showParent)}
            </span>
            <span className="tabular bosun-task-row__when">{formatRelativeTime(task.updatedAt)}</span>
          </span>
        </button>
        {task.pullRequests.map((pr, index) => (
          <PullRequestRow
            key={pr.url}
            pr={pr}
            rowsBelow={task.pullRequests.length - 1 - index}
            active={task.status === "running" || pr.state === "checks_running"}
          />
        ))}
      </div>

      <TaskAsks task={task} source={source} onOpenTarget={onOpenTarget} onOpenThread={onOpenThread} {...(onOpenSubtask ? { onOpenSubtask } : {})} />
    </div>
  );
}

/** Reads each session's opened pull requests, again only once that session has changed. */
function useOpenedPullRequests(source: BosunDataSource, threads: readonly ThreadSummary[]) {
  const cache = useRef(new Map<ThreadId, { source: BosunDataSource; updatedAt: number; prs: WorkTaskPullRequest[] }>());
  return useMemo(() => {
    const opened = new Map<ThreadId, WorkTaskPullRequest[]>();
    for (const thread of threads.flatMap(t => [...(t.earlier ?? []), t])) {
      let entry = cache.current.get(thread.id);
      if (!entry || entry.source !== source || entry.updatedAt !== thread.updatedAt) {
        const snapshot = source.thread(thread.id);
        if (!snapshot) continue;
        entry = { source, updatedAt: thread.updatedAt, prs: pullRequestsOpenedIn(snapshot) };
        cache.current.set(thread.id, entry);
      }
      if (entry.prs.length > 0) opened.set(thread.id, entry.prs);
    }
    return opened;
  }, [source, threads]);
}

/** Every task the source knows, with the pull requests its sessions opened. */
export function useWorkTasks(source: BosunDataSource): WorkTask[] {
  const input = workTaskInput(source);
  const { threads, subtasks, machines, attentionItems, incomingTasks, plans, childDecisions, deliveryWatches, wakeJobs } = input;
  const openedPullRequests = useOpenedPullRequests(source, threads);
  return useMemo(
    () => buildWorkTasks({ ...input, openedPullRequests }),
    [openedPullRequests, threads, subtasks, machines, attentionItems, incomingTasks, plans, childDecisions, deliveryWatches, wakeJobs],
  );
}
