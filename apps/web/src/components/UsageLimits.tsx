import React, { useRef, useState, type ReactNode } from "react";
import {
  clockText,
  heldPlaceholder,
  holdsMessages,
  limitCommand,
  limitMark,
  limitNoticeLine,
  limitStrip,
  limitWindowLabel,
  pausedWith,
  pausedWords,
  resetText,
  runtimeByLabel,
  runtimeShort,
  type BosunDataSource,
  type LimitAnswer,
  type LimitStrip,
  type Machine,
  type NoticeItem,
  type QueuedMessage,
  type SubtaskItem,
  type ThreadId,
  type ThreadSummary,
  type UsagePause,
} from "@bosun/client-core";
import { usePreferences } from "../state/preferences.tsx";
import { useNow } from "../settings/parts.tsx";
import { Icon } from "./Icon.tsx";
import { ActionButton, Button, Spinner, Toggle, type ButtonVariant } from "./kit.tsx";
import { RuntimeLogo } from "./RuntimeLogo.tsx";
import { SubtaskMoveNotes, useReassign } from "./SubtaskMoves.tsx";
import "../styles/limits.css";

/** Everything that shows work paused at a usage limit, and what the user can do about it. */

const NOTE_MS = 4_000;

/** Answers a pause. The note says why nothing went on. */
function useLimitAnswer(source: BosunDataSource, now: number) {
  const [busy, setBusy] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const latest = useRef(0);

  const answer = async (key: string, machineId: string, threadId: ThreadId, pause: UsagePause, what: LimitAnswer) => {
    if (busy || !source.resumeLimit) return;
    const turn = ++latest.current;
    setBusy(key);
    setNote(null);
    try {
      const goesOn = await source.resumeLimit(limitCommand(machineId, threadId, pause, what));
      if (what === "now" && !goesOn) {
        setNote(`仍未重置${pause.resetAt ? `，${resetText(pause.resetAt, now)} 再试` : ""}`);
        setTimeout(() => { if (latest.current === turn) setNote(null); }, NOTE_MS);
      }
    } catch {
      setNote(
        what === "now" ? "无法确认额度已重置"
          : what === "end" ? "没有发出：这个暂停可能已经变化"
            : "无法更新，当前暂停状态可能已经变更",
      );
    } finally {
      setBusy(null);
    }
  };
  return { busy, note, answer };
}

function Pill({ label, variant = "ghost", busy = false, disabled = false, testId, chevron = false, onClick }: {
  label: string;
  variant?: "primary" | "ghost" | "secondary";
  busy?: boolean;
  disabled?: boolean;
  testId: string;
  chevron?: boolean;
  onClick: () => void;
}) {
  return (
    <button type="button" className={`limit-pill limit-pill--${variant}`} data-testid={testId} aria-busy={busy || undefined} disabled={busy || disabled} onClick={onClick}>
      {busy && <Spinner size={12} />}
      {label}
      {chevron && <Icon name="chevron-down" size={12} />}
    </button>
  );
}

// ── the composer ─────────────────────────────────────────────────────────────

/** Reminders that were closed, until the page is loaded again. */
const dismissed = new Set<string>();

/** What the composer says about usage limits, and whether the machine holds what is sent. */
export function useLimitStrip(source: BosunDataSource, thread: ThreadSummary | undefined, machine: Machine | null, queued: number) {
  const { chat } = usePreferences();
  const now = useNow();
  const [, redraw] = useState(0);
  const strip = thread
    ? limitStrip({
        pause: thread.usagePause, runtime: thread.location.runtime, machine, machineName: thread.location.machineName,
        queued, remind: chat.remindLimit, dismissed, now,
      })
    : null;
  const dismiss = (key: string) => {
    dismissed.add(key);
    redraw(n => n + 1);
  };
  return { strip, now, dismiss, held: holdsMessages(strip) ? heldPlaceholder(strip, queued) : null };
}

/** The line on the composer's top edge: how close the limit is, or what the paused thread waits for. */
export function LimitStripBar({ strip, source, thread, machine, now, onOpenUsage, onDismiss, onSwitchRuntime }: {
  strip: LimitStrip;
  source: BosunDataSource;
  thread: ThreadSummary;
  machine: Machine | null;
  now: number;
  onOpenUsage?: (() => void) | undefined;
  onDismiss: (key: string) => void;
  onSwitchRuntime?: (() => void) | undefined;
}) {
  const { busy, note, answer } = useLimitAnswer(source, now);
  const { kind, pause, key } = strip;
  const act = (id: string, what: LimitAnswer) => () => void answer(id, thread.location.machineId, thread.id, pause!, what);
  const button = (id: string, label: string, what: LimitAnswer, variant?: "primary", disabled = false) => (
    <Pill testId={id} label={label} busy={busy === id} disabled={busy !== null || disabled} onClick={act(id, what)} {...(variant ? { variant } : {})} />
  );
  // What a child thread does next is up to the thread that started it.
  const own = pause && !thread.parentThreadId && machine?.supportsPauseActions;
  const unsettled = thread.running || !!pause?.deliveryUnknown;

  return (
    <div className="limit-strip" data-testid={`limit-strip:${kind}`} data-kind={kind} role="group" aria-label={`${strip.title}，${strip.detail}`}>
      <Icon name={kind === "scheduled" ? "clock" : "gauge"} size={16} />
      <span className="limit-strip__text truncate"><b>{strip.title}</b> · {strip.detail}</span>
      {note && <span className="limit-strip__note" role="status" data-testid="strip-note">{note}</span>}
      {kind === "near" && (
        <>
          {onOpenUsage && <Pill testId="strip-usage" label="查看用量" onClick={onOpenUsage} />}
          <button type="button" className="limit-strip__dismiss" data-testid="strip-dismiss" aria-label="本次不再提示" title="本次不再提示" onClick={() => onDismiss(key!)}>
            <Icon name="x" size={12} />
          </button>
        </>
      )}
      {kind === "limited" && pause && !pause.deliveryUnknown && pause.resetAt !== null && button("strip-auto", "重置后自动继续", "schedule", "primary")}
      {((kind === "limited" && pause?.deliveryUnknown) || kind === "scheduled") && button("strip-retry", "现在重试", "now")}
      {(kind === "limited" || kind === "postponed") && (
        <>
          {onSwitchRuntime && (own || !pause) && (
            <Pill testId="strip-switch" label="换个运行时" chevron disabled={busy !== null || unsettled} onClick={onSwitchRuntime} />
          )}
          {own && button("strip-end", "不再续跑", "end", undefined, unsettled)}
        </>
      )}
      {(kind === "scheduled" || kind === "postponed") && button("strip-cancel", "取消自动继续", "unschedule")}
      {kind === "ready" && button("strip-continue", "现在继续", "now", "primary")}
    </div>
  );
}

/** What waits for the reset, in the order it will be sent. */
export function LimitQueueChips({ queued, onRemove }: { queued: readonly QueuedMessage[]; onRemove: (id: string) => Promise<void> }) {
  const [busy, setBusy] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  if (queued.length === 0) return null;
  const remove = async (id: string) => {
    setBusy(id);
    setFailed(false);
    try {
      await onRemove(id);
    } catch {
      setFailed(true);
    } finally {
      setBusy(null);
    }
  };
  return (
    <div className="limit-queue" data-testid="limit-queue">
      {queued.map(({ id, text }, index) => (
        <span key={id} className="limit-chip" data-testid={`limit-queued:${index}`} data-busy={busy === id || undefined}>
          <span className="truncate" title={text}>排队 {index + 1} · {text}</span>
          <ActionButton type="button" aria-label="取消这条排队" disabled={busy !== null} onClick={() => remove(id)}>
            {busy === id ? <Spinner size={12} /> : <Icon name="x" size={12} />}
          </ActionButton>
        </span>
      ))}
      {failed && <span className="limit-error" role="alert">没有取消，请重试。</span>}
    </div>
  );
}

// ── the timeline ─────────────────────────────────────────────────────────────

const Detail = ({ label, children, mono = false }: { label: string; children: ReactNode; mono?: boolean }) => (
  <div><dt>{label}</dt><dd className={mono ? "mono" : undefined}>{children}</dd></div>
);

/** Where a run stopped at a limit. It says so in amber: nothing failed. */
export function LimitNotice({ item, source, thread }: { item: NoticeItem; source: BosunDataSource; thread: ThreadSummary }) {
  const [open, setOpen] = useState(false);
  const now = useNow();
  const { machineName } = thread.location;
  const runtime = item.runtime ?? thread.location.runtime;
  const limit = item.limit!;
  return (
    <div className="limit-notice-group">
      <div className="limit-notice" data-testid={`limit-notice:${item.id}`}>
        <Icon name="gauge" size={16} />
        <span>{limitNoticeLine(item, runtime, thread.usagePause, now)}</span>
        <button type="button" data-testid={`notice-details:${item.id}`} aria-label={open ? "收起详情" : "详情"} aria-expanded={open} onClick={() => setOpen(on => !on)}>
          {open ? "收起" : "详情"}
        </button>
      </div>
      {open && (
        <dl className="limit-detail" data-testid={`notice-body:${item.id}`}>
          <Detail label="账号">{runtimeShort(runtime)}</Detail>
          <Detail label="机器">{machineName}</Detail>
          <Detail label="哪个上限">
            {limitWindowLabel(limit.window)} · {limit.resetAt === null ? "重置时间未知" : `${resetText(limit.resetAt, now)} 重置`}
          </Detail>
          <Detail label="同时受影响">{pausedWith(source.threads(), source.subtasks(), thread.id, limit.account)}</Detail>
          {limit.message && <Detail label="原始信息" mono>{limit.message}</Detail>}
        </dl>
      )}
    </div>
  );
}

/** The conversation goes on here after a pause. */
export const LimitDivider = ({ item }: { item: NoticeItem }) => (
  <div className="limit-divider" data-testid={`limit-divider:${item.id}`} role="separator">
    <span>{clockText(item.ts)} · {item.title}</span>
  </div>
);

// ── subtasks ─────────────────────────────────────────────────────────────────

type OpenSubtask = (task: SubtaskItem) => void;

function LimitCard({ task, tone, badge, attention = false, onOpen, children }: {
  task: SubtaskItem;
  tone: "warning" | "info" | "success";
  badge: string;
  attention?: boolean;
  onOpen: OpenSubtask;
  children: ReactNode;
}) {
  return (
    <section className="limit-card" data-testid={`subtask:${task.id}`} data-attention={attention || undefined} aria-label={`子任务：${task.title} · ${badge}`}>
      <header>
        <span className="limit-card__dot" style={{ background: runtimeByLabel(task.runtime)?.colorVar ?? "var(--description)" }} />
        <span className="truncate limit-card__who">子任务 · {task.machine} · {runtimeShort(task.runtime)}</span>
        <span className={`badge badge--${tone}`} data-testid={`subtask-state:${task.id}`}>{badge}</span>
      </header>
      <div className="limit-card__body">
        <strong>{task.title}</strong>
        {children}
      </div>
      {task.childThreadId && (
        <button type="button" className="limit-card__foot" data-testid={`open:${task.id}`} onClick={() => onOpen(task)}>
          <span>打开子会话</span>
          <Icon name="chevron-right" size={14} />
        </button>
      )}
    </section>
  );
}

/** Cancels a subtask, and says so when it could not. */
function useCancel(source: BosunDataSource) {
  const [cancelling, setCancelling] = useState<ReadonlySet<string>>(new Set());
  const [failed, setFailed] = useState<Readonly<Record<string, string>>>({});
  const cancel = async (ids: readonly string[]) => {
    setCancelling(new Set(ids));
    setFailed({});
    await Promise.all(ids.map(async id => {
      try {
        await source.cancelSubtask(id);
      } catch (err) {
        setFailed(prev => ({ ...prev, [id]: err instanceof Error && err.message ? err.message : "没有取消，请重试。" }));
      }
    }));
    setCancelling(new Set());
  };
  return { cancelling, failed, cancel };
}

/** A subtask that waits for a reset. Its session stays where it ran and goes on there. */
export function PausedSubtaskCard({ task, source, onOpen }: { task: SubtaskItem; source: BosunDataSource; onOpen: OpenSubtask }) {
  const now = useNow();
  const { busy, note, answer } = useLimitAnswer(source, now);
  const { cancelling, failed, cancel } = useCancel(source);
  const pause = task.usagePause;
  const reassign = useReassign(source, [task]);
  const { look, badge, body } = pausedWords(task, reassign.offered, now);
  const waiting = busy !== null || cancelling.size > 0;

  const button = (id: string, label: string, what: LimitAnswer, variant: ButtonVariant) =>
    pause && task.childThreadId && task.machineId && source.resumeLimit && (
      <Button testId={`${id}:${task.id}`} label={label} variant={variant} busy={busy === id} disabled={waiting}
        onClick={() => answer(id, task.machineId!, task.childThreadId!, pause, what)} />
    );
  const move = (label: string, variant: ButtonVariant) =>
    reassign.offered && <Button testId={`reassign:${task.id}`} label={label} variant={variant} disabled={waiting} onClick={reassign.open} />;
  return (
    <LimitCard task={task} onOpen={onOpen} badge={badge} attention={look === "paused" || look === "long"}
      tone={look === "scheduled" ? "info" : look === "ready" ? "success" : "warning"}>
      <p data-testid={`paused-body:${task.id}`}>{body}</p>
      {note && <p className="limit-note" role="status">{note}</p>}
      {failed[task.id] && <p className="limit-error" role="alert" data-testid={`paused-error:${task.id}`}>{failed[task.id]}</p>}
      {reassign.failed[task.id] && <p className="limit-error" role="alert">{reassign.failed[task.id]}</p>}
      <div className="limit-card__actions">
        {look === "long" && move("改派到…", "primary")}
        {look === "paused" && button("resume", "重置后继续", "schedule", "primary")}
        {look === "long" && pause?.resetAt != null && button("resume", `${resetText(pause.resetAt, now).split(" ")[0]}继续`, "schedule", reassign.offered ? "tertiary" : "primary")}
        {look === "ready" && button("continue", "继续", "now", "primary")}
        {look === "scheduled" && button("unschedule", "取消自动继续", "unschedule", "secondary")}
        {look !== "long" && move("改派", "tertiary")}
        {look !== "scheduled" && (
            <Button testId={`cancel:${task.id}`} label="取消" busyLabel="正在取消" variant="tertiary"
              busy={cancelling.has(task.id)} disabled={waiting} onClick={() => cancel([task.id])} />
          )}
      </div>
      <SubtaskMoveNotes task={task} source={source} />
      {reassign.dialog}
    </LimitCard>
  );
}

/** Subtasks that the same reset frees, answered together. */
export function PausedGroupCard({ tasks, siblings, source, onOpen }: {
  tasks: readonly SubtaskItem[];
  /** Every subtask of the thread. */
  siblings: readonly SubtaskItem[];
  source: BosunDataSource;
  onOpen: OpenSubtask;
}) {
  const now = useNow();
  const [busy, setBusy] = useState(false);
  const [refused, setRefused] = useState<ReadonlySet<string>>(new Set());
  const { cancelling, failed, cancel } = useCancel(source);
  const first = tasks[0]!;
  const { resetAt } = first.usagePause!;
  const scheduled = tasks.every(task => task.usagePause!.autoResume);
  const reachable = tasks.filter(task => task.childThreadId && task.machineId);
  const running = siblings.filter(task => task.state === "running");
  const paused = siblings.filter(task => task.state === "paused");
  const reassign = useReassign(source, tasks);

  const answerAll = async (what: "schedule" | "unschedule") => {
    setBusy(true);
    setRefused(new Set());
    await Promise.all(reachable.map(async task => {
      try {
        await source.resumeLimit!(limitCommand(task.machineId!, task.childThreadId!, task.usagePause!, what));
      } catch {
        setRefused(prev => new Set([...prev, task.id]));
      }
    }));
    setBusy(false);
  };

  return (
    <section className="limit-group" data-testid={`limit-group:${first.id}`} aria-label={`${tasks.length} 个子任务因用量暂停`}>
      <header>
        <Icon name="gauge" size={16} />
        <span className="limit-group__title">
          <b>{tasks.length} 个子任务因 {runtimeShort(first.runtime)} 用量暂停</b> · {first.machine} · {resetText(resetAt, now)}{resetAt === null ? "" : " 重置"}
        </span>
        {source.resumeLimit && reachable.length > 0 && (scheduled
          ? <Pill testId="group-unschedule" label="全部取消自动继续" variant="secondary" busy={busy} onClick={() => void answerAll("unschedule")} />
          : resetAt !== null && <Pill testId="group-resume" label="全部重置后继续" variant="primary" busy={busy} onClick={() => void answerAll("schedule")} />)}
        {reassign.offered && <Pill testId="group-reassign" label="全部改派到…" disabled={busy} onClick={reassign.open} />}
      </header>
      <ul>
        {tasks.map(task => {
          const error = failed[task.id] ?? reassign.failed[task.id] ?? (refused.has(task.id) ? "没有发出，请重试。" : undefined);
          return (
            <li key={task.id}>
              <button type="button" data-testid={`group-row:${task.id}`} disabled={!task.childThreadId} onClick={() => onOpen(task)}>
                <RuntimeLogo runtime={task.runtime} size={14} />
                <span className="truncate limit-group__name">{task.title}</span>
                {error && <span className="limit-error" role="alert">{error}</span>}
                <span className={`badge badge--${task.usagePause!.autoResume ? "info" : "warning"}`} data-testid={`group-state:${task.id}`}>
                  {task.usagePause!.autoResume ? `${resetText(task.usagePause!.resetAt, now)} 继续` : "已暂停"}
                </span>
                <span className="tabular limit-group__since">{clockText(task.usagePause!.since)}</span>
              </button>
            </li>
          );
        })}
      </ul>
      <footer data-testid="waiting-footer">
        <Icon name="clock" size={14} />
        <span>
          等待 {running.length + paused.length} 个子任务 · {running.length} 个运行中 · <em>{paused.length} 个因用量暂停</em>
        </span>
        <Pill testId="stop-all" label="停止全部" busy={cancelling.size > 0} onClick={() => void cancel([...running, ...paused].map(task => task.id))} />
      </footer>
      {reassign.dialog}
    </section>
  );
}

/** A subtask that finished while the thread that waits for it is paused. */
export function ParentPausedCard({ task, pause, delivered, onOpen }: { task: SubtaskItem; pause: UsagePause; delivered: boolean; onOpen: OpenSubtask }) {
  const now = useNow();
  const waits = `主线程暂停中${pause.autoResume && pause.resetAt !== null ? `，${resetText(pause.resetAt, now)} 继续` : ""}`;
  return (
    <LimitCard task={task} onOpen={onOpen} badge="完成" tone="success">
      {task.resultSummary && <p>{task.resultSummary}</p>}
      <p>{delivered ? `结果已送达，${waits}。` : `结果已返回，${waits}，继续时会先读到它。`}</p>
    </LimitCard>
  );
}

// ── the sidebar and the settings ─────────────────────────────────────────────

/** On the row of a thread that waits for a reset, or whose subtasks do. */
export function ThreadLimitMark({ thread, subtasks }: { thread: ThreadSummary; subtasks: readonly SubtaskItem[] }) {
  const now = useNow();
  const mark = limitMark(thread, subtasks, now);
  return mark && (
    <span className="limit-mark tabular" data-testid={`limit-mark:${thread.id}`} role="img" aria-label={mark.label} title={mark.label}>
      {mark.gauge && <Icon name="gauge" size={14} />}
      {mark.text}
    </span>
  );
}

/** 对话 › 达到用量上限时 */
export function UsageLimitSettings({ source }: { source: BosunDataSource }) {
  const { chat, setChat } = usePreferences();
  const [failed, setFailed] = useState(false);
  const choice = source.usageLimitChoice?.();
  const save = async (change: Parameters<NonNullable<BosunDataSource["setUsageLimitChoice"]>>[0]) => {
    setFailed(false);
    try {
      await source.setUsageLimitChoice!(change);
    } catch {
      setFailed(true);
    }
  };
  const radio = (value: "ask" | "auto", label: string) => (
    <label className="limit-setting">
      <input type="radio" name="usage-limit" data-testid={`limit-setting:${value}`} checked={choice!.onLimit === value} onChange={() => void save({ onLimit: value })} />
      <span className="limit-setting__radio" aria-hidden="true" />
      {label}
    </label>
  );
  return (
    <div className="limit-settings" data-testid="usage-limit-settings">
      {choice && source.setUsageLimitChoice ? (
        <>
          <div role="radiogroup" aria-label="达到用量上限时">
            {radio("ask", "询问我（显示用量条，不自动做任何事）")}
            {radio("auto", "重置后自动继续（12 小时内重置的）")}
          </div>
          <div className="limit-setting limit-setting--toggle">
            <Toggle testId="limit-setting:subtasks" label="子任务也照此处理" checked={choice.subtasks} onChange={subtasks => save({ subtasks })} />
            <span>子任务也照此处理</span>
          </div>
        </>
      ) : <p>已连接并同步账号后可更新自动继续设置。</p>}
      <div className="limit-setting">
        <Toggle testId="limit-setting:remind" label="用量到 90% 时提醒" checked={chat.remindLimit} onChange={remindLimit => setChat({ remindLimit })} />
        <span>用量到 90% 时提醒</span>
      </div>
      {failed && <p className="limit-error" role="alert">无法更新用量设置，请重试。</p>}
      <p>不提供「自动改派」：换运行时会换权限、换账号、换计费，必须由你点一次。自动继续只会用原来的会话、原来的权限上限。</p>
    </div>
  );
}
