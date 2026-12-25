import React, { useId, useState } from "react";
import { ChevronDown, CloudOff, GitMerge, GitPullRequest } from "lucide-react";
import {
  formatRelativeTime,
  PULL_REQUEST_STATE_LABEL,
  type BosunDataSource,
  type SubtaskItem,
  type ThreadId,
  type WorkTask,
  type WorkTaskTarget,
} from "@bosun/client-core";
import { IncomingTaskCard } from "./IncomingTaskCard.tsx";
import { RuntimeLogo } from "./RuntimeLogo.tsx";
import { PullRequestLink, TaskAsks, taskMeta, taskOffline, taskOpener } from "./TaskRow.tsx";
import { TaskStatusIcon } from "./TaskStatusIcon.tsx";
import { TicketRow } from "./Tickets.tsx";
import type { UnsentStart } from "../screens/NewThreadScreen.tsx";

/** One task on one line. What it asks for, and what it is doing now, unfolds under it. */
export function TaskLine({
  task,
  showProject = false,
  source,
  onOpenTarget,
  onOpenThread,
  onOpenSubtask,
  onCreatedUnsent,
}: {
  task: WorkTask;
  showProject?: boolean;
  source: BosunDataSource;
  onOpenTarget: (target: WorkTaskTarget) => void;
  onOpenThread: (threadId: ThreadId, itemId?: string) => void;
  onOpenSubtask?: (parentThreadId: ThreadId, subtask: SubtaskItem) => void;
  onCreatedUnsent?: (unsent: UnsentStart) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const detailId = useId();
  if (task.ticket) {
    return (
      <TicketRow
        source={source}
        chatId={task.threadId}
        ticket={task.ticket}
        code={task.code}
        {...(showProject ? { projectName: task.project.name } : {})}
        onOpenThread={onOpenThread}
        {...(onCreatedUnsent ? { onCreatedUnsent } : {})}
      />
    );
  }
  if (task.incoming) return <IncomingTaskCard task={task.incoming} source={source} />;
  const offline = taskOffline(task, source);
  const [request] = task.requests;
  const pr = task.pullRequests.at(-1);
  const label = expanded ? "收起详情" : "展开详情";

  return (
    <div data-testid={`task-row:${task.id}`} className="bosun-task-line">
      <div className="bosun-task-line__row">
        <button
          type="button"
          data-testid={`task-open:${task.id}`}
          className="bosun-task-line__open"
          title={task.title}
          onClick={taskOpener(task, onOpenThread, onOpenSubtask)}
        >
          <span className="bosun-task-line__code" data-testid={`task-code:${task.id}`}>
            {task.code}
          </span>
          <TaskStatusIcon status={task.status} size={16} />
          <span className="truncate bosun-task-line__title">{task.title}</span>
          {!request && task.note && (
            <span data-testid={`task-status:${task.id}`} className="truncate bosun-task-line__note">
              {task.note}
            </span>
          )}
        </button>
        {request && (
          <button
            type="button"
            data-testid={`task-asks:${task.id}`}
            className="badge badge--warning bosun-task-line__asks"
            aria-expanded={expanded}
            aria-controls={detailId}
            onClick={() => setExpanded(v => !v)}
          >
            {request.label}
            {task.requests.length > 1 && <span className="tabular">{task.requests.length}</span>}
          </button>
        )}
        {pr && (
          <a
            href={pr.url}
            target="_blank"
            rel="noreferrer"
            className="bosun-task-line__pr tabular"
            title={[`${pr.repo} #${pr.number}`, pr.state && PULL_REQUEST_STATE_LABEL[pr.state]].filter(Boolean).join(" · ")}
          >
            <span className={`bosun-pr-row__icon${pr.state ? ` bosun-pr-row__icon--${pr.state}` : ""}`}>
              {pr.state === "merged" ? <GitMerge size={13} strokeWidth={2} /> : <GitPullRequest size={13} strokeWidth={2} />}
            </span>
            #{pr.number}
          </a>
        )}
        {offline && (
          <span className="bosun-task-line__offline" title={offline} role="img" aria-label={offline}>
            <CloudOff size={14} strokeWidth={1.8} />
          </span>
        )}
        <RuntimeLogo runtime={task.runtime} size={14} />
        <span className="tabular bosun-task-line__when">{formatRelativeTime(task.updatedAt)}</span>
        <button
          type="button"
          data-testid={`task-expand:${task.id}`}
          className="bosun-task-line__expand"
          aria-label={`${label}：${task.title}`}
          title={label}
          aria-expanded={expanded}
          aria-controls={detailId}
          onClick={() => setExpanded(v => !v)}
        >
          <ChevronDown size={14} strokeWidth={1.8} />
        </button>
      </div>
      {expanded && (
        <div id={detailId} className="bosun-task-line__detail">
          {task.latest && (
            <p data-testid={`task-latest:${task.id}`} className="bosun-task-line__latest">
              {task.latest}
            </p>
          )}
          <p data-testid={`task-meta:${task.id}`} className="bosun-task-row__meta">
            {taskMeta(task, showProject, true)}
          </p>
          {offline && (
            <p data-testid={`task-offline:${task.id}`} className="bosun-task-row__meta">
              {offline}
            </p>
          )}
          {request && task.note && <p className="bosun-task-row__meta">{task.note}</p>}
          {task.pullRequests.map(p => (
            <PullRequestLink key={p.url} pr={p} />
          ))}
          <TaskAsks task={task} source={source} onOpenTarget={onOpenTarget} onOpenThread={onOpenThread} {...(onOpenSubtask ? { onOpenSubtask } : {})} />
        </div>
      )}
    </div>
  );
}
