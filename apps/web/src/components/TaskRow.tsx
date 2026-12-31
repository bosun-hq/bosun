import React, { useMemo, useRef, useState } from "react";
import { GitMerge, GitPullRequest } from "lucide-react";
import {
  buildWorkTasks,
  formatRelativeTime,
  isMachineOffline,
  PULL_REQUEST_STATE_LABEL,
  pullRequestsOpenedIn,
  workTaskInput,
  type BosunDataSource,
  type PullRequestFix,
  type SubtaskItem,
  type ThreadId,
  type ThreadSummary,
  type WorkTask,
  type WorkTaskPullRequest,
  type WorkTaskTarget,
  stripMarkdown,
} from "@bosun/client-core";
import { useSendText } from "./DiffNotesBar.tsx";
import { IncomingTaskCard } from "./IncomingTaskCard.tsx";
import { SharedTaskActions } from "./OrchestrationMapView.tsx";
import { RuntimeLogo } from "./RuntimeLogo.tsx";
import { TaskRequestRow } from "./TaskRequestRow.tsx";
import { TaskMarks } from "./TaskMarks.tsx";
import { TaskStatusIcon } from "./TaskStatusIcon.tsx";
import { ActionButton } from "./kit.tsx";
import { GitHubAnchor } from "./pr-panel/GitHubAnchor.tsx";

/** With `threadId` it opens beside that thread, or beside `inThread`. */
export function PullRequestLink({ pr, threadId, inThread }: { pr: WorkTaskPullRequest; threadId?: ThreadId | undefined; inThread?: ThreadId | undefined }) {
  return (
    <GitHubAnchor
      threadId={threadId}
      inThread={inThread}
      href={pr.url}
      data-testid={`task-pr:${pr.number}`}
      className="bosun-pr-row"
      title={[`${pr.repo} #${pr.number}`, pr.title].filter(Boolean).join("\n")}
    >
      <span className={`bosun-pr-row__icon${pr.state ? ` bosun-pr-row__icon--${pr.state}` : ""}`}>
        {pr.state === "merged" ? <GitMerge size={14} strokeWidth={2} /> : <GitPullRequest size={14} strokeWidth={2} />}
      </span>
      <span className="tabular bosun-pr-row__number">#{pr.number}</span>
      {pr.state && <span className={`truncate bosun-pr-row__state bosun-pr-row__state--${pr.state}`}>{PULL_REQUEST_STATE_LABEL[pr.state]}</span>}
    </GitHubAnchor>
  );
}

/** The pull request of a thread's branch, in the line under the thread's header. */
export function ThreadPullRequest({ pr, threadId }: { pr: WorkTaskPullRequest; threadId?: ThreadId }) {
  return (
    <span className="thread-strip__pr" data-testid="thread-pr">
      <PullRequestLink pr={pr} threadId={threadId} />
    </span>
  );
}

/** What stops the pull request of a thread's branch. Its agent can be asked to fix it. */
export function ThreadPullRequestFixes({ pr, source, threadId }: { pr: WorkTaskPullRequest; source: BosunDataSource; threadId: ThreadId }) {
  if (!pr.fixes?.length) return null;
  return <div className="bosun-thread-pr">{pr.fixes.map(fix => <PullRequestFixRow key={fix.key} fix={fix} source={source} threadId={threadId} />)}</div>;
}

/** The conversation itself says whether it was sent, so every device knows. */
function wasSent(source: BosunDataSource, threadId: ThreadId, { key }: PullRequestFix): boolean {
  const earlier = source.threads().find(t => t.id === threadId)?.earlier ?? [];
  return [threadId, ...earlier.map(t => t.id)].some(id => {
    const snapshot = source.thread(id);
    return (
      snapshot?.items.some(i => i.kind === "user" && i.md.includes(key)) ||
      snapshot?.queued.some(q => q.text.includes(key)) ||
      source.waitingMessages?.(id).some(m => !m.failed && m.text.includes(key))
    );
  });
}

function PullRequestFixRow({ fix, source, threadId }: { fix: PullRequestFix; source: BosunDataSource; threadId: ThreadId }) {
  const sendText = useSendText(source, threadId);
  const [state, setState] = useState<"sending" | "sent" | { error: string } | null>(null);
  const sent = state === "sent" || wasSent(source, threadId, fix);

  const send = async () => {
    setState("sending");
    try {
      await sendText(fix.message);
      setState("sent");
    } catch (err) {
      setState({ error: err instanceof Error && err.message ? err.message : "请稍后重试。" });
    }
  };

  return (
    <div className="bosun-thread-pr__row" data-testid={`thread-pr-fix:${fix.kind}`}>
      <span className="truncate" title={fix.names.map(({ name }) => name).join("、")}>
        {fix.kind === "checks" ? "未通过：" : ""}
        {fix.names.map(({ name, url }, i) => (
          <React.Fragment key={name}>
            {i > 0 && "、"}
            {url ? <a href={url} target="_blank" rel="noreferrer">{name}</a> : name}
          </React.Fragment>
        ))}
        {fix.kind === "review" ? " 要求修改" : ""}
      </span>
      {typeof state === "object" && state && <span role="alert" className="truncate" style={{ color: "var(--danger)" }}>发送未完成：{state.error}</span>}
      {sent && state !== "sending" && <span className="bosun-thread-pr__sent">已发给智能体</span>}
      <ActionButton type="button" className="btn btn--secondary btn--sm" disabled={state === "sending"} onClick={() => send()}>
        {state === "sending" ? "发送中…" : sent ? "再发一次" : fix.kind === "checks" ? "让智能体修复" : "让智能体修改"}
      </ActionButton>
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

export function taskMeta(task: WorkTask, showProject: boolean, showParent: boolean, showMachine = true): string {
  return [showProject ? task.project.name : null, showMachine ? task.machineName : null, showParent && task.parentTitle ? `来自 ${task.parentTitle}` : null]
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

/** The conversations of the attempts before the current one. */
export function EarlierAttempts({ task, onOpenThread }: { task: WorkTask; onOpenThread: (threadId: ThreadId) => void }) {
  const [open, setOpen] = useState(false);
  const attempts = task.earlierAttempts ?? [];
  if (attempts.length === 0) return null;
  return (
    <div className="bosun-task-attempts" data-testid={`task-attempts:${task.id}`}>
      <button type="button" className="msg-more" aria-expanded={open} onClick={() => setOpen(!open)}>
        {open ? "收起之前的尝试" : `之前的 ${attempts.length} 次尝试`}
      </button>
      {open && attempts.map(({ threadId, attempt }, index) => (
        <button key={threadId} type="button" className="msg-more" data-testid={`task-attempt:${threadId}`} onClick={() => onOpenThread(threadId)}>
          第 {attempt ?? index + 1} 次尝试
        </button>
      ))}
    </div>
  );
}

/** One task: its status, what it is doing now, its pull requests, and what it asks the user. */
export function TaskRow({
  task,
  groups,
  showProject = false,
  showParent = true,
  showRoute = false,
  source,
  onOpenTarget,
  onOpenThread,
  onOpenSubtask,
}: {
  task: WorkTask;
  /** The groups it can go into. Without them it cannot be marked here. */
  groups?: readonly string[];
  showProject?: boolean;
  showParent?: boolean;
  /** Shows the machine, and which one sent the task there, in a pill of its own. */
  showRoute?: boolean;
  source: BosunDataSource;
  onOpenTarget: (target: WorkTaskTarget) => void;
  onOpenThread: (threadId: ThreadId, itemId?: string) => void;
  onOpenSubtask?: (parentThreadId: ThreadId, subtask: SubtaskItem) => void;
}) {
  if (task.incoming) return <IncomingTaskCard task={task.incoming} source={source} />;
  const offline = taskOffline(task, source);
  const from = task.subtask && source.threads().find(t => t.id === task.subtask!.parentThreadId)?.location.machineName;
  const route = showRoute && (from && from !== task.machineName ? `${from} → ${task.machineName}` : task.machineName);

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
              {stripMarkdown(task.latest)}
            </span>
          )}
          {offline && (
            <span data-testid={`task-offline:${task.id}`} className="bosun-task-row__meta">
              {offline}
            </span>
          )}
          <span className="bosun-task-row__meta-line">
            {!task.notStarted && <RuntimeLogo runtime={task.runtime} size={13} />}
            {route && <span data-testid={`task-route:${task.id}`} className="bosun-task-row__route truncate">{route}</span>}
            <span data-testid={`task-meta:${task.id}`} className="truncate bosun-task-row__meta">
              {[task.code, taskMeta(task, showProject, showParent, !route)].filter(Boolean).join(" · ")}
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
      <EarlierAttempts task={task} onOpenThread={onOpenThread} />
      {groups && <TaskMarks task={task} source={source} groups={groups} />}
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
