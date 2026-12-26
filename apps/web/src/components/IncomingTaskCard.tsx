import React, { useEffect, useRef, useState } from "react";
import { X } from "lucide-react";
import {
  effortLabel,
  INCOMING_MODE_TEXT,
  incomingTaskBlock,
  type BosunDataSource,
  type IncomingTask,
  type IncomingTaskDecision,
  modelText,
} from "@bosun/client-core";
import { useModalFocus } from "./useModalFocus.ts";
import { ActionButton } from "./kit.tsx";

function timeLeft(ms: number): string {
  if (ms < 60_000) return "不到 1 分钟后过期";
  if (ms < 3_600_000) return `${Math.floor(ms / 60_000)} 分钟后过期`;
  return `${Math.floor(ms / 3_600_000)} 小时后过期`;
}

/** The current time, read again every half minute and at `until`. */
function useClock(until: number): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (until <= now) return;
    const timer = setTimeout(() => setNow(Date.now()), Math.min(30_000, until - now));
    return () => clearTimeout(timer);
  }, [now, until]);
  return now;
}

function useDecision(source: BosunDataSource, task: IncomingTask, onSettled?: () => void) {
  const [remember, setRemember] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [settled, setSettled] = useState<string | null>(null);
  const now = useClock(task.expiresAt);
  const current: IncomingTask = task.state === "pending" && task.expiresAt <= now ? { ...task, state: "expired" } : task;
  const block = settled ? undefined : incomingTaskBlock(current, source.connection() === "connected");

  const decide = async (decision: IncomingTaskDecision) => {
    if (busy || settled) return;
    setBusy(true);
    setError(null);
    try {
      const outcome = await source.decideIncomingTask!(task.id, decision, remember && !task.onceOnly);
      const done = decision === "accept" ? "已接受。" : "已拒绝。";
      setSettled(outcome.rememberSkipped ? `${done}“${task.targetName}”的规则刚刚改过，所以没有记住这个选择。` : done);
      if (!outcome.rememberSkipped) onSettled?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : "没有发送成功，请重试。");
    } finally {
      setBusy(false);
    }
  };
  return { task: current, now, block, remember, setRemember, busy, error, settled, decide };
}

type Decision = ReturnType<typeof useDecision>;

/** Everything the user signs for: who asks, where it runs, what it may do, and the whole text. */
function RequestDetails({ decision }: { decision: Decision }) {
  const { task, now, block, error, settled, remember, setRemember, busy } = decision;
  const rows: [string, React.ReactNode][] = [
    ["来自", task.sourceName],
    ["运行在", [task.targetName, task.location.runtime, modelText(task.location.model), task.location.effort && `推理强度${effortLabel(task.location.effort)}`].filter(Boolean).join(" · ")],
    [
      "目录",
      <>
        {task.location.project || "不属于任何项目"}
        {task.location.path && <small>{task.location.path}</small>}
      </>,
    ],
    ["权限", INCOMING_MODE_TEXT[task.mode]],
    ...(task.state === "pending" ? ([["期限", timeLeft(task.expiresAt - now)]] as [string, string][]) : []),
  ];
  return (
    <>
      <dl className="bosun-incoming__facts">
        {rows.map(([label, value]) => (
          <div key={label}>
            <dt>{label}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>
      <div className="bosun-incoming__text" data-testid={`incoming-text:${task.requestId}`} tabIndex={0} role="group" aria-label="任务内容">
        {task.text}
        {!task.textComplete && "…"}
      </div>
      {block && (
        <p className="bosun-incoming__note" role="status" data-testid={`incoming-block:${task.requestId}`}>
          {block.reason}
        </p>
      )}
      {settled && (
        <p className="bosun-incoming__note" role="status">
          {settled}
        </p>
      )}
      {error && (
        <p className="bosun-task-request__error bosun-incoming__error" role="alert">
          {error}
        </p>
      )}
      {!settled && !task.onceOnly && (!block || block.decline) && (
        <label className="bosun-incoming__remember">
          <input
            type="checkbox"
            data-testid={`incoming-remember:${task.requestId}`}
            checked={remember}
            disabled={busy}
            onChange={e => setRemember(e.target.checked)}
          />
          <span>以后来自“{task.sourceName}”的任务都这样处理，不再询问</span>
        </label>
      )}
    </>
  );
}

function DecisionButtons({ decision, size }: { decision: Decision; size?: "sm" }) {
  const { task, block, busy, settled, decide } = decision;
  if (settled) return null;
  const small = size ? " btn--sm" : "";
  return (
    <>
      <ActionButton
        type="button"
        className={`btn btn--secondary${small}`}
        data-testid={`incoming-decline:${task.requestId}`}
        disabled={busy || Boolean(block && !block.decline)}
        onClick={() => decide("decline")}
      >
        拒绝
      </ActionButton>
      <ActionButton
        type="button"
        className={`btn btn--primary${small}`}
        data-testid={`incoming-accept:${task.requestId}`}
        disabled={busy || Boolean(block)}
        onClick={() => decide("accept")}
      >
        接受
      </ActionButton>
    </>
  );
}

/** A task from another machine, in a list of tasks. */
export function IncomingTaskCard({ task, source }: { task: IncomingTask; source: BosunDataSource }) {
  const decision = useDecision(source, task);
  return (
    <section className="bosun-task-row bosun-incoming" data-testid={`incoming-task:${task.requestId}`} aria-label={`来自“${task.sourceName}”的任务`}>
      <h3 className="bosun-incoming__title">
        <span>“{task.sourceName}”请求运行一个任务</span>
        <span className="badge badge--warning">待接受</span>
      </h3>
      <RequestDetails decision={decision} />
      <div className="bosun-incoming__actions">
        <DecisionButtons decision={decision} size="sm" />
      </div>
    </section>
  );
}

/** The same request, opened from a place that has no room for it. */
export function IncomingTaskDialog({ taskId, source, onClose }: { taskId: string; source: BosunDataSource; onClose: () => void }) {
  const live = source.incomingTasks?.().find(t => t.id === taskId);
  const [last, setLast] = useState(live);
  // It leaves the source once someone decides. The dialog keeps showing what it was about.
  if (live && live !== last && JSON.stringify(live) !== JSON.stringify(last)) setLast(live);
  useEffect(() => {
    if (!last) onClose();
  }, [last, onClose]);
  if (!last) return null;
  return <OpenDialog task={live ?? last} gone={!live} source={source} onClose={onClose} />;
}

function OpenDialog({ task, gone, source, onClose }: { task: IncomingTask; gone: boolean; source: BosunDataSource; onClose: () => void }) {
  const dialog = useRef<HTMLDivElement>(null);
  useModalFocus(dialog);
  const decision = useDecision(source, task, onClose);
  const { busy, settled } = decision;
  const elsewhere = gone && !busy && !settled && decision.task.state === "pending";

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || busy) return;
      e.preventDefault();
      onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [busy, onClose]);

  return (
    <div
      className="bosun-modal-backdrop"
      onMouseDown={e => {
        if (e.target === e.currentTarget && !busy) onClose();
      }}
    >
      <div ref={dialog} className="bosun-modal" role="dialog" aria-modal="true" aria-labelledby="incoming-task-title" data-testid="incoming-task-dialog">
        <header className="bosun-modal__head">
          <h2 id="incoming-task-title" className="bosun-modal__title">
            “{task.sourceName}”请求运行一个任务
          </h2>
          <button type="button" className="bosun-modal__close" aria-label="关闭" autoFocus onClick={onClose} disabled={busy}>
            <X size={16} strokeWidth={1.8} aria-hidden="true" />
          </button>
        </header>
        <div className="bosun-modal__body bosun-incoming">
          <RequestDetails
            decision={elsewhere ? { ...decision, block: { reason: "这个请求已经处理过或撤回了。", decline: false } } : decision}
          />
        </div>
        {!elsewhere && !settled && (
          <footer className="bosun-modal__foot">
            <DecisionButtons decision={decision} />
          </footer>
        )}
      </div>
    </div>
  );
}
