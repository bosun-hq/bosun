import React, { useState, type ReactNode } from "react";
import {
  stageAsks,
  canReopenSubtask,
  canRetrySubtask,
  formatRelativeTime,
  reopenSubtask,
  retryCount,
  type BosunDataSource,
  type SubtaskItem,
  type SubtaskState,
  type ThreadId,
  type TimelineItem,
  type WorkTask,
  type WorkTaskTarget,
} from "@bosun/client-core";
import { ApprovalCard } from "./cards/ApprovalCard.tsx";
import { InsideCard, useItemPlace, type CardTone } from "./cards/Card.tsx";
import { PlanReviewCard } from "./cards/PlanReviewCard.tsx";
import { QuestionCard } from "./cards/QuestionCard.tsx";
import { SecretCard } from "./cards/SecretCard.tsx";
import { Icon } from "./Icon.tsx";
import { Button } from "./kit.tsx";
import { MarkdownBody } from "./MarkdownBody.tsx";
import { folds } from "./Messages.tsx";
import { SubtaskMoveNotes } from "./SubtaskMoves.tsx";
import { SubtaskRetryDialog } from "./SubtaskRetryDialog.tsx";
import { stageLook, SubtaskStage } from "./SubtaskStages.tsx";
import { TaskRequestRow } from "./TaskRequestRow.tsx";
import { EarlierAttempts, PullRequestLink } from "./TaskRow.tsx";
import { TaskStatusIcon } from "./TaskStatusIcon.tsx";
import "../styles/subtask-card.css";

const LOOK: Readonly<Record<SubtaskState, { label: string; tone: CardTone; ring: CardTone }>> = {
  queued: { label: "排队中", tone: "neutral", ring: "neutral" },
  running: { label: "运行中", tone: "success", ring: "neutral" },
  paused: { label: "已暂停", tone: "warning", ring: "warning" },
  waiting_approval: { label: "等你批准", tone: "warning", ring: "warning" },
  waiting_input: { label: "等你回复", tone: "info", ring: "info" },
  done: { label: "完成", tone: "success", ring: "neutral" },
  failed: { label: "失败", tone: "danger", ring: "danger" },
  not_started: { label: "未启动", tone: "warning", ring: "warning" },
  declined: { label: "已拒绝", tone: "muted", ring: "neutral" },
  cancelled: { label: "已取消", tone: "muted", ring: "neutral" },
};

type Ask = Extract<TimelineItem, { kind: "approval" | "question" | "plan_review" | "secret" }>;

const waits = (item: TimelineItem): item is Ask =>
  item.kind === "approval" ? item.state === "pending"
  : (item.kind === "question" || item.kind === "plan_review" || item.kind === "secret") && item.state === "waiting";

const errorText = (reason: unknown) => (reason instanceof Error && reason.message ? reason.message : "没有成功，请重试。");

/** What the subtask's own session asks, answered here. The answer goes to that session. */
function ChildAsk({ item, childId, source }: { item: Ask; childId: ThreadId; source: BosunDataSource }) {
  switch (item.kind) {
    case "approval":
      return <ApprovalCard item={item} onApprove={async (id, decision, feedback) => { await source.approve(childId, id, decision, feedback); }} />;
    case "question":
      return <QuestionCard item={item} onAnswer={(id, answer) => source.answerQuestion(childId, id, answer)} />;
    case "plan_review":
      return <PlanReviewCard item={item} onReview={(id, decision) => source.reviewPlan(childId, id, decision)} />;
    case "secret":
      return <SecretCard item={item} onProvide={(id, value, delivery) => source.provideSecret(childId, id, value, delivery)} onDecline={id => source.declineSecret(childId, id)} />;
  }
}

/** The answer to a subtask that asked with its report, not with a question card in its session. */
export function ReplyField({ task, source }: { task: SubtaskItem; source: BosunDataSource }) {
  const [text, setText] = useState("");
  /** The option being sent, or "" for the written answer. */
  const [sending, setSending] = useState<string>();
  const [error, setError] = useState<string>();
  const words = text.trim();
  const busy = sending !== undefined;
  const options = task.question?.options ?? [];
  const send = async (answer: string, option = "") => {
    if (!answer || busy) return;
    setSending(option);
    setError(undefined);
    try {
      await (task.question ? source.replyToSubtask(task.id, answer, task.question.id) : source.replyToSubtask(task.id, answer));
      setText("");
    } catch (reason) {
      setError(errorText(reason));
    }
    setSending(undefined);
  };
  return (
    <form className="subtask-reply" onSubmit={event => { event.preventDefault(); void send(words); }}>
      {options.length > 0 && (
        <div className="subtask-reply__options" role="group" aria-label="选项">
          {options.map(option => (
            <Button key={option} testId={`task-option:${task.id}:${option}`} label={option} variant="secondary" compact busy={sending === option} disabled={busy} onClick={() => send(option, option)} />
          ))}
        </div>
      )}
      <div className="subtask-reply__field">
        <input data-testid={`task-reply-input:${task.id}`} aria-label="回复子任务" placeholder={options.length > 0 ? "或者写别的回答" : "回复子任务"} value={text} disabled={busy} onChange={event => setText(event.target.value)} />
        <Button testId={`task-reply-send:${task.id}`} label="回复" variant="primary" compact submit busy={sending === ""} disabled={busy || !words} />
      </div>
      <small>由你的设备签名发出，子任务能确认是你本人的回复</small>
      {error && <p className="ask__error" role="alert">{error}</p>}
    </form>
  );
}

/** What the subtask was told when it started. */
function SentContext({ childId, source }: { childId: ThreadId; source: BosunDataSource }) {
  const first = source.thread(childId)?.items.find(item => item.kind === "user");
  if (first?.kind !== "user") return <small>还没有可验证的上下文记录。</small>;
  return (
    <div className="subtask-context">
      <MarkdownBody markdown={first.md} size="card" />
      {first.attachments?.map(file => <small key={file.id}>附件 · {file.name}</small>)}
      <small>未携带父对话历史</small>
    </div>
  );
}

const bodyOf = (task: SubtaskItem): string => {
  if (task.state === "done") return task.resultSummary || task.summary;
  if (task.state === "failed" || task.state === "not_started") return task.errorDetail ?? task.summary;
  return task.currentAction ?? task.summary;
};

/** A badge is for what still holds the next one up. */
function DependencyState({ task }: { task: SubtaskItem }) {
  const { label, tone } = stageLook(task) ?? LOOK[task.state];
  return tone === "success" ? <small>{label}</small> : <span className="ask__badge" data-tone={tone}>{label}</span>;
}

/** A subtask in the conversation, where the agent started it. Its state changes in place. */
export function SubtaskCard({ work, task, siblings, source, shownBeside = false, onOpen, onOpenTarget, onOpenThread, onReply }: {
  work: WorkTask;
  task: SubtaskItem;
  /** Every subtask of the thread. */
  siblings: readonly SubtaskItem[];
  source: BosunDataSource;
  /** Its session is open in the right panel. */
  shownBeside?: boolean;
  onOpen: (task: SubtaskItem) => void;
  onOpenTarget: (target: WorkTaskTarget) => void;
  onOpenThread: (threadId: ThreadId, itemId?: string) => void;
  /** Sends the next message of the thread to this subtask. */
  onReply?: ((task: SubtaskItem) => void) | undefined;
}) {
  const itemPlace = useItemPlace(task.id);
  const [open, setOpen] = useState(false);
  const [context, setContext] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [doing, setDoing] = useState<string>();
  const [error, setError] = useState<string>();

  const { id, state, childThreadId: childId } = task;
  const connected = source.connection() === "connected";
  const machine = source.machines().find(m => m.id === task.machineId);
  const child = childId ? source.thread(childId) : undefined;
  const asks = connected ? (child?.items ?? []).filter(waits) : [];
  // Its session can ask before the parent's record says so.
  const asked = LOOK[asks.length === 0 ? state : asks.some(item => item.kind !== "question") ? "waiting_approval" : "waiting_input"];
  const ask = stageAsks(task);
  // Once it is done, what matters is where its commits are.
  const stage = ask || (state === "done" && asks.length === 0) ? stageLook(task) : undefined;
  const look = stage ? { ...stage, ring: ask ? "warning" as const : asked.ring } : asked;
  const shownHere = new Set(asks.map(item => item.id));
  // Whatever is not answered in the card keeps its way there.
  const requests = work.requests.filter(({ target }) => !(target.type === "thread" && target.itemId && shownHere.has(target.itemId)));
  const over = state === "done" || state === "failed" || state === "declined" || state === "cancelled" || state === "not_started";
  const unreachable = task.machineOnline === false && machine?.presenceUnknown !== true;
  const offline = !over && unreachable;
  const text = ask === "start" ? "" : state === "waiting_input" ? (asks.length > 0 ? "" : task.pendingPrompt ?? bodyOf(task))
    : state === "waiting_approval" && asks.length > 0 ? "" : bodyOf(task);
  const place = child?.summary.location.project;

  // One line says enough about work that goes on or is over. What needs the person is open from the start.
  const [folded, setFolded] = useState<boolean>();
  const calls = ask !== undefined || asks.length > 0 || requests.length > 0 || work.status === "needs_you" || state === "waiting_input" || state === "waiting_approval" || state === "failed" || state === "not_started" || look.tone === "danger" || offline;
  const unfolded = !(folded ?? !calls);

  const run = async (name: string, action: () => Promise<void>) => {
    if (doing) return;
    setDoing(name);
    setError(undefined);
    try {
      await action();
    } catch (reason) {
      setError(errorText(reason));
    }
    setDoing(undefined);
  };
  const action = (name: string, label: string, busyLabel: string, variant: "primary" | "secondary" | "tertiary", act: () => Promise<void>) => (
    <Button testId={`task-${name}:${id}`} label={label} busyLabel={busyLabel} variant={variant} busy={doing === name} disabled={doing !== undefined} onClick={() => run(name, act)} />
  );

  const canStop = connected && (state === "running" || state === "queued");
  const canRetry = connected && canRetrySubtask(source, task);
  const canReply = connected && onReply !== undefined && (state === "done" || state === "running");
  const canSeeContext = childId !== undefined && child !== undefined && !task.moves?.supersedes;
  const buttons: ReactNode[] = [
    state === "waiting_approval" && connected && asks.length === 0 && requests.length === 0 && (
      <React.Fragment key="approval">
        {action("approve", "批准一次", "正在批准…", "primary", () => source.approveSubtask(id, "approve_once"))}
        {action("decline", "拒绝", "正在拒绝…", "tertiary", () => source.approveSubtask(id, "decline"))}
      </React.Fragment>
    ),
    canStop && <React.Fragment key="stop">{state === "queued"
      ? action("stop", "取消", "正在取消…", "tertiary", () => source.cancelSubtask(id))
      : action("stop", "停止", "正在停止…", "secondary", () => source.cancelSubtask(id))}</React.Fragment>,
    canRetry && (
      <React.Fragment key="retry">
        <Button testId={`task-retry:${id}`} label="重试" busyLabel="正在重试…" variant="primary" busy={doing === "retry"} disabled={doing !== undefined || unreachable} onClick={() => setConfirming(true)} />
        {retryCount(task) && <small className="tabular">{retryCount(task)}</small>}
        {unreachable && <small data-testid={`task-retry-offline:${id}`}>{task.machine} 离线，它上线后才能重试。</small>}
      </React.Fragment>
    ),
    connected && canReopenSubtask(source, task) && <React.Fragment key="reopen">{action("reopen", "重新打开", "正在重新打开…", "primary", () => reopenSubtask(source, task))}</React.Fragment>,
    canReply && <Button key="reply" testId={`task-reply:${id}`} label="回复这个子任务" variant="tertiary" compact={state === "done" && !ask} onClick={() => onReply!(task)} />,
    canSeeContext && <Button key="context" testId={`task-context:${id}`} label={context ? "收起带去的上下文" : "带去的上下文"} variant="tertiary" compact={!ask} onClick={() => setContext(on => !on)} />,
  ].filter(Boolean);

  // The stage puts them beside its own buttons.
  const decides = ask !== undefined && connected && source.integrateSubtask !== undefined;

  return (
    <section {...itemPlace} className="ask subtask-card" data-testid={`subtask:${id}`} data-ring={look.ring} data-open={unfolded || undefined} data-beside={shownBeside || undefined} aria-label={`子任务：${task.title} · ${look.label}${shownBeside ? "，右栏当前会话" : ""}`}>
      <header className="subtask-card__line">
        <TaskStatusIcon status={work.status} size={16} />
        {childId
          ? <button type="button" className="subtask-card__title" title={task.title} data-testid={`task-open:${id}`} onClick={() => onOpen(task)}>{task.title}</button>
          : <strong className="subtask-card__title" title={task.title}>{task.title}</strong>}
        {!unfolded && work.pullRequests.map(pr => <PullRequestLink key={pr.url} pr={pr} threadId={childId} inThread={child?.summary.parentThreadId} />)}
        {!unfolded && <small className="truncate subtask-card__where">{task.machine}</small>}
        <span className="ask__state" data-tone={look.tone} data-testid={`subtask-state:${id}`}>{look.label}</span>
        <button type="button" className="subtask-card__fold" aria-label={unfolded ? "收起子任务" : "展开子任务"} aria-expanded={unfolded} data-testid={`subtask-fold:${id}`} onClick={() => setFolded(unfolded)}>
          <Icon name="chevron-right" size={14} />
        </button>
      </header>
      {unfolded && <div className="ask__body">
        <small className="truncate subtask-card__meta">{[task.machine, task.runtime, place, work.code, formatRelativeTime(task.updatedAt), shownBeside && "正在右侧显示"].filter(Boolean).join(" · ")}</small>
        {offline && <small data-testid={`subtask-target-offline:${id}`}>执行机离线{machine?.lastSeenAt ? ` · 最后在线 ${formatRelativeTime(machine.lastSeenAt)}` : ""}</small>}
        {text && (
          <div className="task-result__body" data-testid={`subtask-body:${id}`} data-folded={(folds(text) && !open) || undefined}>
            <MarkdownBody markdown={text} size="card" />
          </div>
        )}
        {folds(text) && <button type="button" className="msg-more subtask-card__more" aria-expanded={open} onClick={() => setOpen(on => !on)}>{open ? "收起" : "展开"}</button>}

        {shownBeside && asks.length > 0 ? (
          <button type="button" className="subtask-card__beside" data-testid={`subtask-approvals-in-split:${id}`} onClick={() => onOpen(task)}>
            <Icon name="shield" size={14} />
            <span>{asks.length} 条等你处理 → 在右侧处理</span>
          </button>
        ) : (
          <InsideCard.Provider value>
            {asks.map(item => <ChildAsk key={item.id} item={item} childId={childId!} source={source} />)}
          </InsideCard.Provider>
        )}
        {requests.map(request => <TaskRequestRow key={request.id} request={request} source={source} onOpenTarget={onOpenTarget} />)}
        {state === "waiting_input" && connected && asks.length === 0 && requests.length === 0 && <ReplyField task={task} source={source} />}

        {task.dependsOn && task.dependsOn.length > 0 && !over && (
          <div className="subtask-card__deps" data-testid={`task-dependencies:${id}`}>
            <small>前置任务</small>
            {task.dependsOn.map(name => {
              const before = siblings.find(other => other.id === name);
              return (
                <div key={name}>
                  <span className="truncate">{before?.title ?? name}</span>
                  {before && <DependencyState task={before} />}
                </div>
              );
            })}
          </div>
        )}
        <SubtaskStage task={task} siblings={siblings} source={source} inPanel actions={decides && buttons} />
        {work.pullRequests.length > 0 && (
          <div className="subtask-card__prs">
            {work.pullRequests.map((pr, index) => (
              <React.Fragment key={pr.url}>
                <span
                  className={`bosun-pr-connector${work.status === "running" || pr.state === "checks_running" ? " bosun-pr-connector--active" : ""}`}
                  style={{ "--rows-below": work.pullRequests.length - 1 - index } as React.CSSProperties} aria-hidden="true"
                />
                <PullRequestLink pr={pr} threadId={childId} inThread={child?.summary.parentThreadId} />
              </React.Fragment>
            ))}
          </div>
        )}
        {buttons.length > 0 && !decides && <div className="ask__row" data-testid={`subtask-actions:${id}`}>{buttons}</div>}
        {context && canSeeContext && <SentContext childId={childId!} source={source} />}
        {error && <p className="ask__error" role="alert" data-testid={`task-action-error:${id}`}>{error}</p>}
        <SubtaskMoveNotes task={task} source={source} withReassign />
        <EarlierAttempts task={work} onOpenThread={onOpenThread} />
      </div>}
      {confirming && (
        <SubtaskRetryDialog
          source={source} task={task} available={canRetry && !unreachable} onClose={() => setConfirming(false)}
          onConfirm={() => { setConfirming(false); void run("retry", () => source.retrySubtask!(id)); }}
        />
      )}
    </section>
  );
}
