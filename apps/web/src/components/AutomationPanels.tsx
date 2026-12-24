import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Bell,
  CalendarClock,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  ExternalLink,
  Eye,
  GitPullRequest,
  Globe,
  Inbox,
  Pause,
  Play,
  Plus,
  RotateCcw,
  ShieldCheck,
  ShieldOff,
  Trash2,
  Webhook,
  XCircle,
} from "lucide-react";
import {
  buildGlobalInboxItems,
  formatRelativeTime,
  formatWakeDateTimeInTimezone,
  formatWakeTimeInTimezone,
  selectThreadWakeSummary,
  type BosunDataSource,
  type BrowserShareScope,
  type BrowserShareSessionRecord,
  type GlobalInboxCategory,
  type GlobalInboxItem,
  type MachineId,
  type PlanLifecycleRecord,
  type ThreadId,
  type WakeAction,
  type WakeJobRecord,
  type WakeKind,
} from "@bosun/client-core";
import { EmptyState, SegmentedControl, StatusDot } from "./Primitives.tsx";

const WAKE_RECONCILE_COALESCE_MS = 1_000;
const WAKE_DUE_GRACE_MS = 500;
const WAKE_POST_DUE_BACKOFF_MS = [2_000, 5_000] as const;
const WAKE_VISIBLE_POLL_MS = 15_000;
const MAX_TIMEOUT_DELAY_MS = 2_000_000_000;

function isDocumentVisible(): boolean {
  return typeof document === "undefined" || document.visibilityState !== "hidden";
}

/**
 * Bounded, coalesced authoritative `wake_list` reconciler active ONLY while a Wake surface is mounted
 * and visible: reconciles on mount/connect, foreground return (`visibilitychange`/`focus`), shortly after
 * due times (with bounded follow-up backoff), and on a chained visible interval to catch remote cancellations.
 * Never mutates jobs locally, never persists outbox reads, and never invokes unrelated RPCs.
 */
function useWakeListReconciler(
  source: BosunDataSource,
  jobs: readonly WakeJobRecord[],
  enabled = true,
): void {
  const [, setSourceRev] = useState(0);
  const [connected, setConnected] = useState(() => source.connection() === "connected");
  const [visibleEpoch, setVisibleEpoch] = useState(0);
  const [dueCheckEpoch, setDueCheckEpoch] = useState(0);

  const inFlightRef = useRef(false);
  const lastCompletedAtRef = useRef(0);
  const queuedDueRef = useRef<{ queued: boolean; machineId?: MachineId }>({ queued: false });
  const pollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const dueTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const dueAttemptsRef = useRef<Map<string, number>>(new Map());
  const disposedRef = useRef(false);

  useEffect(() => {
    setConnected(source.connection() === "connected");
    return source.subscribe(ev => {
      setConnected(source.connection() === "connected");
      if (ev.type === "automation" || ev.type === "connection" || ev.type === "machines") {
        setSourceRev(v => v + 1);
      }
    });
  }, [source]);

  const clearTimers = useCallback(() => {
    if (pollTimerRef.current !== null) {
      clearTimeout(pollTimerRef.current);
      pollTimerRef.current = null;
    }
    if (dueTimerRef.current !== null) {
      clearTimeout(dueTimerRef.current);
      dueTimerRef.current = null;
    }
  }, []);

  const triggerRef = useRef<(reason: "mount" | "foreground" | "due" | "poll", targetMachineId?: MachineId) => void>(
    () => {},
  );

  const schedulePoll = useCallback(() => {
    if (pollTimerRef.current !== null) {
      clearTimeout(pollTimerRef.current);
      pollTimerRef.current = null;
    }
    if (
      !enabled ||
      disposedRef.current ||
      !isDocumentVisible() ||
      source.connection() !== "connected" ||
      typeof source.refreshWakeJobs !== "function"
    ) {
      return;
    }
    pollTimerRef.current = setTimeout(() => {
      pollTimerRef.current = null;
      triggerRef.current("poll");
    }, WAKE_VISIBLE_POLL_MS);
  }, [source, enabled]);

  const trigger = useCallback(
    (reason: "mount" | "foreground" | "due" | "poll", targetMachineId?: MachineId) => {
      if (
        !enabled ||
        disposedRef.current ||
        !isDocumentVisible() ||
        source.connection() !== "connected" ||
        typeof source.refreshWakeJobs !== "function"
      ) {
        return;
      }
      const now = Date.now();
      if (inFlightRef.current) {
        if (reason === "due") {
          if (!queuedDueRef.current.queued) {
            queuedDueRef.current =
              targetMachineId !== undefined ? { queued: true, machineId: targetMachineId } : { queued: true };
          } else if (queuedDueRef.current.machineId !== targetMachineId) {
            queuedDueRef.current = { queued: true };
          }
        }
        return;
      }
      if (
        reason !== "due" &&
        lastCompletedAtRef.current > 0 &&
        now - lastCompletedAtRef.current < WAKE_RECONCILE_COALESCE_MS
      ) {
        schedulePoll();
        return;
      }
      if (pollTimerRef.current !== null) {
        clearTimeout(pollTimerRef.current);
        pollTimerRef.current = null;
      }
      inFlightRef.current = true;
      void Promise.resolve(source.refreshWakeJobs(targetMachineId))
        .catch(() => {
          // Non-fatal: next foreground/due/visible tick can reconcile once reachable.
        })
        .finally(() => {
          inFlightRef.current = false;
          lastCompletedAtRef.current = Date.now();
          if (disposedRef.current) return;
          if (queuedDueRef.current.queued) {
            const nextTarget = queuedDueRef.current.machineId;
            queuedDueRef.current = { queued: false };
            triggerRef.current("due", nextTarget);
            return;
          }
          if (reason === "due") {
            setDueCheckEpoch(v => v + 1);
          }
          schedulePoll();
        });
    },
    [source, schedulePoll],
  );
  triggerRef.current = trigger;

  // 1. Visible mount, connection recovery, and foreground (`visibilitychange` / `focus`) reconciliation
  useEffect(() => {
    disposedRef.current = false;
    lastCompletedAtRef.current = 0;
    queuedDueRef.current = { queued: false };
    dueAttemptsRef.current.clear();

    if (!enabled || !connected || typeof source.refreshWakeJobs !== "function") {
      clearTimers();
      return () => {
        disposedRef.current = true;
        clearTimers();
      };
    }

    if (isDocumentVisible()) {
      trigger("mount");
    }

    const onVisibilityChange = () => {
      if (document.visibilityState === "hidden") {
        queuedDueRef.current = { queued: false };
        clearTimers();
        return;
      }
      if (document.visibilityState === "visible") {
        setVisibleEpoch(v => v + 1);
        trigger("foreground");
      }
    };

    const onFocus = () => {
      if (isDocumentVisible()) {
        trigger("foreground");
      }
    };

    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onVisibilityChange);
    }
    if (typeof window !== "undefined") {
      window.addEventListener("focus", onFocus);
    }

    return () => {
      disposedRef.current = true;
      queuedDueRef.current = { queued: false };
      clearTimers();
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibilityChange);
      }
      if (typeof window !== "undefined") {
        window.removeEventListener("focus", onFocus);
      }
    };
  }, [source, enabled, connected, trigger, clearTimers]);

  // 2. Post-due reconciliation timer (bounded backoff if daemon firing lags behind due timestamp)
  const dueSignature = jobs
    .filter(j => j.state === "scheduled" || j.state === "running")
    .map(j => `${j.id}:${j.machineId}:${j.state}:${j.revision}:${j.nextRunAtMs ?? ""}`)
    .join("|");

  useEffect(() => {
    if (dueTimerRef.current !== null) {
      clearTimeout(dueTimerRef.current);
      dueTimerRef.current = null;
    }
    if (!enabled || !connected || typeof source.refreshWakeJobs !== "function" || !isDocumentVisible()) {
      return;
    }

    const activeKeys = new Set<string>();
    const now = Date.now();
    let best: { delayMs: number; machineId: MachineId; dueKey: string; incrementAttempt: boolean } | null = null;

    for (const job of jobs) {
      if (job.state !== "scheduled" && job.state !== "running") continue;
      const dueKey = `${job.id}:${job.revision}:${job.nextRunAtMs ?? ""}:${job.state}`;
      activeKeys.add(dueKey);

      if (job.state === "scheduled" && typeof job.nextRunAtMs === "number" && job.nextRunAtMs > now) {
        const delayMs = Math.min(Math.max(0, job.nextRunAtMs - now) + WAKE_DUE_GRACE_MS, MAX_TIMEOUT_DELAY_MS);
        if (!best || delayMs < best.delayMs) {
          best = { delayMs, machineId: job.machineId, dueKey, incrementAttempt: false };
        }
      } else if (
        job.state === "running" ||
        (job.state === "scheduled" && typeof job.nextRunAtMs === "number" && job.nextRunAtMs <= now)
      ) {
        const attempts = dueAttemptsRef.current.get(dueKey) ?? 0;
        if (attempts < WAKE_POST_DUE_BACKOFF_MS.length) {
          const delayMs = WAKE_POST_DUE_BACKOFF_MS[attempts]!;
          if (!best || delayMs < best.delayMs) {
            best = { delayMs, machineId: job.machineId, dueKey, incrementAttempt: true };
          }
        }
      }
    }

    for (const key of dueAttemptsRef.current.keys()) {
      if (!activeKeys.has(key)) {
        dueAttemptsRef.current.delete(key);
      }
    }

    if (!best) return;
    const chosen = best;
    dueTimerRef.current = setTimeout(() => {
      dueTimerRef.current = null;
      if (chosen.incrementAttempt) {
        dueAttemptsRef.current.set(chosen.dueKey, (dueAttemptsRef.current.get(chosen.dueKey) ?? 0) + 1);
      }
      trigger("due", chosen.machineId);
    }, chosen.delayMs);

    return () => {
      if (dueTimerRef.current !== null) {
        clearTimeout(dueTimerRef.current);
        dueTimerRef.current = null;
      }
    };
  }, [source, enabled, connected, dueSignature, visibleEpoch, dueCheckEpoch, trigger]);
}

function wakeStripBadge(job: WakeJobRecord, sessionOffline: boolean, machineOnline?: boolean): {
  label: string;
  tone: "info" | "warning" | "neutral";
} {
  if (sessionOffline) {
    return { label: "离线", tone: "warning" };
  }
  if (job.state === "running") {
    return { label: "唤醒中", tone: "info" };
  }
  if (job.state === "waiting_online" || machineOnline === false) {
    return { label: "等待在线", tone: "warning" };
  }
  if (job.state === "paused") {
    return { label: "已暂停", tone: "neutral" };
  }
  return { label: "下次唤醒", tone: "info" };
}

/**
 * Compact next-wake strip docked directly above the active thread composer (desktop, right-split child pane,
 * and mobile). Renders strictly authoritative daemon Wake jobs for `threadId` with explicit date, job timezone,
 * live relative countdown, expandable multi-job list, and manage/resume/cancel controls without disturbing drafts.
 */
export function ThreadWakeBar({
  source,
  threadId,
  machineOnline,
  desktop = false,
  secondary = false,
  onManage,
}: {
  source: BosunDataSource;
  threadId: ThreadId;
  machineOnline?: boolean;
  desktop?: boolean;
  secondary?: boolean;
  onManage?: (threadId: ThreadId) => void;
}) {
  const allJobs = source.wakeJobs?.() ?? [];
  const summary = useMemo(() => selectThreadWakeSummary(allJobs, threadId), [allJobs, threadId]);
  const [expanded, setExpanded] = useState(false);
  const [busyJobId, setBusyJobId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  // Reconcile authoritative wake_list only while this thread actually has active wake jobs.
  useWakeListReconciler(source, summary?.all ?? [], summary !== null);

  useEffect(() => {
    setExpanded(false);
    setActionError(null);
    setBusyJobId(null);
  }, [threadId]);

  useEffect(() => {
    if (!summary) return;
    setNowMs(Date.now());
    const timer = setInterval(() => setNowMs(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, [summary !== null, threadId]);

  if (!summary) return null;

  const { primary, all } = summary;
  const sessionOffline = source.connection() !== "connected";
  const canMutate = !sessionOffline;
  const primaryBadge = wakeStripBadge(primary, sessionOffline, machineOnline);
  const primaryParts =
    typeof primary.nextRunAtMs === "number"
      ? formatWakeDateTimeInTimezone(primary.nextRunAtMs, primary.timezone, nowMs)
      : null;
  const primaryTimezone = primaryParts?.timezoneLabel ?? (primary.timezone.trim() || "本地时区");

  const runJobAction = async (jobId: string, label: string, fn: (() => Promise<unknown>) | undefined) => {
    setActionError(null);
    if (!canMutate) {
      setActionError("当前已离线，请恢复连接后再操作定时唤醒。");
      return;
    }
    if (!fn) {
      setActionError(`当前连接暂不支持${label}。`);
      return;
    }
    setBusyJobId(jobId);
    try {
      await fn();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : `${label}失败`);
    } finally {
      setBusyJobId(prev => (prev === jobId ? null : prev));
    }
  };

  const dockClass = [
    "bosun-wake-dock",
    desktop ? "bosun-wake-dock--desktop" : "",
    secondary ? "bosun-wake-dock--secondary" : "",
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <div
      className={dockClass}
      data-testid={secondary ? `thread-wake-bar:secondary:${threadId}` : "thread-wake-bar"}
      data-thread-id={threadId}
      data-primary-wake-id={primary.id}
    >
      <div className="composer-inner">
        <div className="bosun-wake-strip" role="region" aria-label="当前会话定时唤醒">
          <div className="bosun-wake-strip__row">
            <div className="bosun-wake-strip__main">
              <div className="bosun-wake-strip__top">
                <CalendarClock size={13} strokeWidth={1.8} aria-hidden="true" className="bosun-wake-strip__icon" />
                <span className={`badge badge--${primaryBadge.tone}`} data-testid="thread-wake-state">
                  {primaryBadge.label}
                </span>
                {primaryParts ? (
                  <span className="bosun-wake-strip__when tabular" data-testid="thread-wake-datetime">
                    {primaryParts.dateTimeLabel}
                  </span>
                ) : (
                  <span className="bosun-wake-strip__when mono" data-testid="thread-wake-datetime">
                    {primary.cronExpr ? `cron ${primary.cronExpr}` : primary.kind}
                  </span>
                )}
                <span className="bosun-wake-strip__tz mono" data-testid="thread-wake-timezone">
                  {primaryTimezone}
                </span>
                {primaryParts && (
                  <span className="bosun-wake-strip__rel tabular" data-testid="thread-wake-relative">
                    {primary.state === "paused"
                      ? `已暂停 · ${primaryParts.relativeLabel}`
                      : primary.state === "running"
                        ? "触发执行中"
                        : primaryParts.relativeLabel}
                  </span>
                )}
              </div>
              <div className="bosun-wake-strip__meta">
                <span className="bosun-wake-strip__title" data-testid="thread-wake-title">
                  {primary.title}
                </span>
                {sessionOffline && (
                  <span className="bosun-wake-strip__offline-hint" data-testid="thread-wake-offline">
                    当前离线，仅展示最近同步计划
                  </span>
                )}
                {!sessionOffline && (primary.state === "waiting_online" || machineOnline === false) && (
                  <span className="bosun-wake-strip__offline-hint" data-testid="thread-wake-waiting-online">
                    目标机器离线，恢复在线后合并触发
                  </span>
                )}
              </div>
            </div>

            <div className="bosun-wake-strip__actions">
              {all.length > 1 && (
                <button
                  type="button"
                  className="bosun-batch-quiet-btn bosun-wake-strip__btn tabular"
                  data-testid="thread-wake-expand"
                  aria-expanded={expanded}
                  onClick={() => setExpanded(v => !v)}
                >
                  {expanded ? <ChevronDown size={12} strokeWidth={1.8} /> : <ChevronRight size={12} strokeWidth={1.8} />}
                  <span>+{all.length - 1} 个</span>
                </button>
              )}
              {primary.state === "paused" && source.resumeWake && (
                <button
                  type="button"
                  className="bosun-batch-quiet-btn bosun-wake-strip__btn"
                  data-testid="thread-wake-resume"
                  disabled={!canMutate || busyJobId === primary.id}
                  title={!canMutate ? "离线状态暂不可恢复" : "恢复该定时唤醒"}
                  onClick={() =>
                    void runJobAction(primary.id, "恢复定时唤醒", () => source.resumeWake!(primary.id))
                  }
                >
                  恢复
                </button>
              )}
              {onManage && (
                <button
                  type="button"
                  className="bosun-batch-quiet-btn bosun-wake-strip__btn"
                  data-testid="thread-wake-manage"
                  onClick={() => onManage(threadId)}
                >
                  管理
                </button>
              )}
              {source.cancelWake && (
                <button
                  type="button"
                  className="bosun-batch-quiet-btn bosun-wake-strip__btn bosun-wake-strip__btn--danger"
                  data-testid="thread-wake-cancel"
                  disabled={!canMutate || busyJobId === primary.id}
                  title={!canMutate ? "离线状态暂不可取消" : "取消该定时唤醒"}
                  onClick={() =>
                    void runJobAction(primary.id, "取消定时唤醒", () => source.cancelWake!(primary.id))
                  }
                >
                  取消
                </button>
              )}
            </div>
          </div>

          {expanded && all.length > 1 && (
            <div className="bosun-wake-strip__list" data-testid="thread-wake-list">
              {all.slice(1).map(job => {
                const badge = wakeStripBadge(job, sessionOffline, machineOnline);
                const parts =
                  typeof job.nextRunAtMs === "number"
                    ? formatWakeDateTimeInTimezone(job.nextRunAtMs, job.timezone, nowMs)
                    : null;
                const tz = parts?.timezoneLabel ?? (job.timezone.trim() || "本地时区");
                return (
                  <div key={job.id} className="bosun-wake-strip__item" data-testid={`thread-wake-item:${job.id}`}>
                    <div className="bosun-wake-strip__item-info">
                      <span className={`badge badge--${badge.tone}`}>{badge.label}</span>
                      <span className="bosun-wake-strip__item-title">{job.title}</span>
                      <span className="bosun-wake-strip__item-when tabular">
                        {parts ? `${parts.dateTimeLabel} · ${tz} · ${parts.relativeLabel}` : `${job.cronExpr ?? job.kind} · ${tz}`}
                      </span>
                    </div>
                    <div className="bosun-wake-strip__item-actions">
                      {job.state === "paused" && source.resumeWake && (
                        <button
                          type="button"
                          className="bosun-batch-quiet-btn bosun-wake-strip__btn"
                          data-testid={`thread-wake-resume:${job.id}`}
                          disabled={!canMutate || busyJobId === job.id}
                          onClick={() =>
                            void runJobAction(job.id, "恢复定时唤醒", () => source.resumeWake!(job.id))
                          }
                        >
                          恢复
                        </button>
                      )}
                      {source.cancelWake && (
                        <button
                          type="button"
                          className="bosun-batch-quiet-btn bosun-wake-strip__btn bosun-wake-strip__btn--danger"
                          data-testid={`thread-wake-cancel:${job.id}`}
                          disabled={!canMutate || busyJobId === job.id}
                          onClick={() =>
                            void runJobAction(job.id, "取消定时唤醒", () => source.cancelWake!(job.id))
                          }
                        >
                          取消
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          {actionError && (
            <div className="bosun-wake-strip__error" role="alert" data-testid="thread-wake-error">
              {actionError}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// P1 (6): Global Task Center & Unified Inbox
// ---------------------------------------------------------------------------

type InboxFilter = "all" | GlobalInboxCategory;

export function GlobalInboxPanel({
  source,
  onOpenThread,
}: {
  source: BosunDataSource;
  onOpenThread: (threadId: ThreadId, itemId?: string) => void;
}) {
  const [filter, setFilter] = useState<InboxFilter>("all");
  const [machineFilter, setMachineFilter] = useState<string>("all");
  const [showRoutine, setShowRoutine] = useState(false);
  const [inboxError, setInboxError] = useState<string | null>(null);

  const machines = source.machines();
  const wakeJobs = source.wakeJobs?.() ?? [];
  useWakeListReconciler(source, wakeJobs);
  const allItems = useMemo(
    () =>
      buildGlobalInboxItems({
        threads: source.threads(),
        attentionItems: source.attentionItems(),
        subtasks: source.subtasks(),
        plans: source.planLifecycles?.() ?? [],
        childDecisions: source.childDecisions?.() ?? [],
        deliveryWatches: source.deliveryWatches?.() ?? [],
        wakeJobs,
      }),
    [source, source.threads(), source.attentionItems(), source.subtasks(), source.planLifecycles?.(), source.childDecisions?.(), source.deliveryWatches?.(), wakeJobs],
  );

  const machineScoped = useMemo(
    () => (machineFilter === "all" ? allItems : allItems.filter(i => i.machineId === machineFilter)),
    [allItems, machineFilter],
  );

  const counts = useMemo(() => {
    const out: Record<InboxFilter, number> = {
      all: machineScoped.length,
      needs_user: 0,
      waiting_external: 0,
      running: 0,
      failed: 0,
      done: 0,
    };
    for (const item of machineScoped) out[item.category] += 1;
    return out;
  }, [machineScoped]);

  const filtered = useMemo(
    () => (filter === "all" ? machineScoped : machineScoped.filter(i => i.category === filter)),
    [machineScoped, filter],
  );

  const primaryItems = useMemo(
    () => (filter === "all" ? filtered.filter(i => !i.routine) : filtered),
    [filtered, filter],
  );
  const routineItems = useMemo(
    () => (filter === "all" ? filtered.filter(i => i.routine) : []),
    [filtered, filter],
  );

  const canRetryItem = (item: GlobalInboxItem): boolean =>
    Boolean(item.canRetry && item.sourceKind === "subtask" && item.actionTargetId && source.retrySubtask);

  const canCancelItem = (item: GlobalInboxItem): boolean => {
    if (!item.canCancel || !item.actionTargetId) return false;
    if (item.sourceKind === "subtask") return true;
    if (item.sourceKind === "wake") return Boolean(source.cancelWake);
    if (item.sourceKind === "delivery_watch") return Boolean(source.cancelDeliveryWatch);
    if (item.sourceKind === "plan") return Boolean(source.cancelPlan);
    return false;
  };

  const handleRetry = async (item: GlobalInboxItem) => {
    setInboxError(null);
    if (!canRetryItem(item) || !item.actionTargetId || !source.retrySubtask) {
      setInboxError("当前连接暂不支持重试该任务。");
      return;
    }
    try {
      await source.retrySubtask(item.actionTargetId);
    } catch (err) {
      setInboxError(err instanceof Error ? err.message : "重试失败");
    }
  };

  const handleCancel = async (item: GlobalInboxItem) => {
    setInboxError(null);
    if (!canCancelItem(item) || !item.actionTargetId) {
      setInboxError("当前连接暂不支持取消该任务。");
      return;
    }
    try {
      if (item.sourceKind === "subtask") {
        await source.cancelSubtask(item.actionTargetId);
      } else if (item.sourceKind === "wake" && source.cancelWake) {
        await source.cancelWake(item.actionTargetId);
      } else if (item.sourceKind === "delivery_watch" && source.cancelDeliveryWatch) {
        await source.cancelDeliveryWatch(item.actionTargetId);
      } else if (item.sourceKind === "plan" && source.cancelPlan) {
        await source.cancelPlan(item.actionTargetId);
      }
    } catch (err) {
      setInboxError(err instanceof Error ? err.message : "取消失败");
    }
  };

  const renderRow = (item: GlobalInboxItem) => {
    const badgeTone =
      item.category === "needs_user"
        ? "warning"
        : item.category === "failed"
          ? "danger"
          : item.category === "waiting_external"
            ? "info"
            : item.category === "done"
              ? "success"
              : "neutral";

    return (
      <div key={item.id} className="bosun-auto-row" data-testid={`inbox-item:${item.id}`}>
        <div className="bosun-auto-row__main">
          <div className="bosun-auto-row__top">
            <span className={`badge badge--${badgeTone}`}>{item.badge}</span>
            <span className="truncate bosun-auto-row__title">{item.title}</span>
            <span className="tabular bosun-auto-row__when">{formatRelativeTime(item.updatedAt)}</span>
          </div>
          <div className="bosun-auto-row__sub">{item.subtitle}</div>
          <div className="bosun-auto-row__meta">
            <span>{item.machineName}</span>
            <span>·</span>
            <span>{item.projectName}</span>
          </div>
        </div>
        <div className="bosun-auto-row__actions">
          <button
            type="button"
            className="btn btn--secondary btn--sm"
            data-testid={`inbox-jump:${item.id}`}
            onClick={() => onOpenThread(item.threadId, item.itemId)}
          >
            定位会话
          </button>
          {canRetryItem(item) && (
            <button
              type="button"
              className="btn btn--ghost btn--sm"
              data-testid={`inbox-retry:${item.id}`}
              onClick={() => void handleRetry(item)}
            >
              <RotateCcw size={13} />
              <span>重试</span>
            </button>
          )}
          {canCancelItem(item) && (
            <button
              type="button"
              className="btn btn--ghost btn--sm"
              data-testid={`inbox-cancel:${item.id}`}
              onClick={() => void handleCancel(item)}
            >
              取消
            </button>
          )}
        </div>
      </div>
    );
  };

  return (
    <div className="bosun-auto-panel" data-testid="global-inbox-panel">
      {inboxError && (
        <div className="bosun-auto-error" data-testid="inbox-error">
          {inboxError}
        </div>
      )}
      <div className="bosun-auto-toolbar">
        <SegmentedControl
          size="sm"
          label="收件箱分类"
          scrollable
          testId="inbox-filter-segments"
          value={filter}
          onChange={setFilter}
          items={[
            { id: "all", label: "全部", count: counts.all },
            { id: "needs_user", label: "等你决策", count: counts.needs_user },
            { id: "waiting_external", label: "等待外部", count: counts.waiting_external },
            { id: "running", label: "运行中", count: counts.running },
            { id: "failed", label: "失败", count: counts.failed },
            { id: "done", label: "已完成", count: counts.done },
          ]}
        />
        {machines.length > 0 && (
          <div className="bosun-auto-machine-pills">
            <button
              type="button"
              className={`bosun-pill-btn${machineFilter === "all" ? " bosun-pill-btn--active" : ""}`}
              onClick={() => setMachineFilter("all")}
            >
              全部机器
            </button>
            {machines.map(m => (
              <button
                key={m.id}
                type="button"
                data-testid={`inbox-machine:${m.id}`}
                className={`bosun-pill-btn${machineFilter === m.id ? " bosun-pill-btn--active" : ""}`}
                onClick={() => setMachineFilter(m.id)}
              >
                <StatusDot tone={m.online ? "success" : "neutral"} />
                <span>{m.name}</span>
              </button>
            ))}
          </div>
        )}
      </div>

      {primaryItems.length === 0 && routineItems.length === 0 ? (
        <EmptyState icon={<Inbox size={24} strokeWidth={1.8} />} message="当前筛选下没有待关注事项。" />
      ) : (
        <div className="bosun-auto-list">
          {primaryItems.map(renderRow)}

          {routineItems.length > 0 && (
            <div className="bosun-auto-collapse-box">
              <button
                type="button"
                className="bosun-auto-collapse-btn"
                data-testid="inbox-expand-routine"
                aria-expanded={showRoutine}
                onClick={() => setShowRoutine(v => !v)}
              >
                <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                  {showRoutine ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                  <span>
                    {showRoutine ? "收起" : "展开"} {routineItems.length} 项常规运行/已完成事项
                  </span>
                </span>
                <span style={{ fontSize: 11.5, color: "var(--helper)" }}>默认折叠减少干扰</span>
              </button>
              {showRoutine && <div className="bosun-auto-list">{routineItems.map(renderRow)}</div>}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// P0 (2) Plan Lifecycle + P0 (3) Parent Child Decisions + P0 (4) CI/PR/Deploy Watches
// ---------------------------------------------------------------------------

const PLAN_STATUS_META: Record<
  PlanLifecycleRecord["status"],
  { label: string; tone: "warning" | "info" | "success" | "danger" | "neutral" }
> = {
  draft: { label: "草稿", tone: "neutral" },
  waiting_user: { label: "待你确认", tone: "warning" },
  revision_requested: { label: "待修订", tone: "warning" },
  approved: { label: "已批准", tone: "info" },
  running: { label: "执行中", tone: "success" },
  waiting_external: { label: "等待外部状态", tone: "info" },
  paused: { label: "已暂停", tone: "neutral" },
  completed: { label: "已完成", tone: "success" },
  cancelled: { label: "已取消", tone: "danger" },
};

export function PlanAndDeliveryPanel({
  source,
  onOpenThread,
}: {
  source: BosunDataSource;
  onOpenThread: (threadId: ThreadId) => void;
}) {
  const plans = source.planLifecycles?.() ?? [];
  const decisions = source.childDecisions?.() ?? [];
  const watches = source.deliveryWatches?.() ?? [];
  const plansSupported = Boolean(source.planLifecycles);
  const decisionsSupported = Boolean(source.childDecisions);
  const watchesSupported = Boolean(source.deliveryWatches);
  const automationAvailable = Boolean(
    plansSupported &&
      decisionsSupported &&
      watchesSupported &&
      source.confirmPlanLifecycle &&
      source.answerChildDecision &&
      source.cancelDeliveryWatch,
  );
  const [editingPlanId, setEditingPlanId] = useState<string | null>(null);
  const [editTitle, setEditTitle] = useState("");
  const [revisionNote, setRevisionNote] = useState<Record<string, string>>({});
  const [errorText, setErrorText] = useState<string | null>(null);

  const runAction = async (fn: () => Promise<unknown>) => {
    setErrorText(null);
    try {
      await fn();
    } catch (err) {
      setErrorText(err instanceof Error ? err.message : "操作失败");
    }
  };

  return (
    <div className="bosun-auto-panel" data-testid="plan-delivery-panel">
      {!automationAvailable && (
        <div className="bosun-auto-policy-note" data-testid="plan-delivery-unavailable">
          <ShieldOff size={16} strokeWidth={1.8} aria-hidden="true" style={{ flexShrink: 0, color: "var(--description)" }} />
          <span>当前连接模式暂未开放计划生命周期、子任务决策与外部观测操作接口（如本地桌面桥接模式）；已同步数据仅作只读展示，不会显示无响应按钮。</span>
        </div>
      )}
      {errorText && (
        <div className="bosun-auto-error" data-testid="plan-delivery-error">
          {errorText}
        </div>
      )}

      {/* 1. Complete Plan Lifecycle */}
      <section className="bosun-auto-section">
        <div className="bosun-auto-section__head">
          <span className="bosun-auto-section__title">计划生命周期</span>
          <span className="bosun-auto-count tabular">{plans.length}</span>
        </div>

        {plans.length === 0 ? (
          <div className="bosun-task-group__empty">暂无进行中的结构化计划。</div>
        ) : (
          <div className="bosun-auto-cards">
            {plans.map(plan => {
              const meta = PLAN_STATUS_META[plan.status];
              const isEditing = editingPlanId === plan.id;
              return (
                <article key={plan.id} className="surface-card bosun-auto-card" data-testid={`plan-card:${plan.id}`}>
                  <div className="bosun-auto-card__head">
                    <div style={{ minWidth: 0, flex: 1 }}>
                      <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                        <span className={`badge badge--${meta.tone}`} data-testid={`plan-status:${plan.id}`}>
                          {meta.label}
                        </span>
                        <span className="mono" style={{ fontSize: 11, color: "var(--helper)" }}>
                          rev {plan.revision} · 已确认 {plan.confirmedExecutions} 次
                        </span>
                      </div>
                      {isEditing ? (
                        <div style={{ display: "flex", gap: 6, marginTop: 8 }}>
                          <input
                            type="text"
                            className="field"
                            data-testid={`plan-edit-input:${plan.id}`}
                            value={editTitle}
                            onChange={e => setEditTitle(e.target.value)}
                          />
                          <button
                            type="button"
                            className="btn btn--primary btn--sm"
                            data-testid={`plan-edit-save:${plan.id}`}
                            onClick={() =>
                              void runAction(async () => {
                                if (!source.updatePlanLifecycle) {
                                  throw new Error("当前连接暂不支持编辑计划。");
                                }
                                await source.updatePlanLifecycle(plan.id, {
                                  expectedRevision: plan.revision,
                                  title: editTitle,
                                });
                                setEditingPlanId(null);
                              })
                            }
                          >
                            保存
                          </button>
                          <button
                            type="button"
                            className="btn btn--ghost btn--sm"
                            onClick={() => setEditingPlanId(null)}
                          >
                            取消
                          </button>
                        </div>
                      ) : (
                        <h3 className="bosun-auto-card__title">{plan.title}</h3>
                      )}
                      <div className="bosun-auto-card__goal">{plan.goal}</div>
                    </div>
                    <button
                      type="button"
                      className="btn btn--secondary btn--sm"
                      onClick={() => onOpenThread(plan.threadId)}
                    >
                      打开会话
                    </button>
                  </div>

                  {/* Plan Steps with owner, stage, dependencies, external wait badge */}
                  <div className="bosun-auto-steps">
                    {plan.items.map((step, idx) => (
                      <div key={step.id} className="bosun-auto-step">
                        <span className="bosun-auto-step__num tabular">{idx + 1}</span>
                        <div style={{ flex: 1, minWidth: 0 }}>
                          <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                            <span style={{ fontSize: 13, fontWeight: 500, color: "var(--title)" }}>{step.title}</span>
                            <span className="badge badge--neutral">{step.owner}</span>
                            {step.externalWait && (
                              <span className="badge badge--info" data-testid={`plan-ext-wait:${step.id}`}>
                                外部等待 · {step.externalWait.label}
                              </span>
                            )}
                          </div>
                          <div style={{ fontSize: 12, color: "var(--description)", marginTop: 2 }}>
                            {step.progress}
                            {step.dependsOn.length > 0 ? ` · 依赖 ${step.dependsOn.join(", ")}` : ""}
                          </div>
                        </div>
                        <span className="mono" style={{ fontSize: 11, color: "var(--helper)" }}>
                          {step.stage}
                        </span>
                      </div>
                    ))}
                  </div>

                  {/* Associated PR links */}
                  {plan.prLinks.length > 0 && (
                    <div className="bosun-auto-links">
                      {plan.prLinks.map(pr => (
                        <a
                          key={`${pr.repo}#${pr.number}`}
                          href={pr.url}
                          target="_blank"
                          rel="noreferrer"
                          className="bosun-auto-pr-chip"
                        >
                          <GitPullRequest size={12} />
                          <span>
                            {pr.repo} #{pr.number} ({pr.state})
                          </span>
                          {pr.commitSha && <span className="mono">{pr.commitSha.slice(0, 7)}</span>}
                        </a>
                      ))}
                    </div>
                  )}

                  {plan.revisionFeedback && (
                    <div style={{ fontSize: 12, color: "var(--warning-fg)" }}>
                      修订反馈：{plan.revisionFeedback}
                    </div>
                  )}

                  {/* Lifecycle Controls — only render operations supported by active source */}
                  {(Boolean(source.confirmPlanLifecycle) ||
                    Boolean(source.updatePlanLifecycle) ||
                    Boolean(source.requestPlanRevision) ||
                    Boolean(source.pausePlan) ||
                    Boolean(source.completePlan) ||
                    Boolean(source.resumePlan) ||
                    Boolean(source.cancelPlan)) && (
                    <div className="bosun-auto-card__actions">
                      {(plan.status === "waiting_user" || plan.status === "draft" || plan.status === "revision_requested") && (
                        <>
                          {source.confirmPlanLifecycle && (
                            <button
                              type="button"
                              className="btn btn--primary btn--sm"
                              data-testid={`plan-confirm:${plan.id}`}
                              onClick={() =>
                                void runAction(() =>
                                  source.confirmPlanLifecycle!(plan.id, plan.revision, plan.permissionMode),
                                )
                              }
                            >
                              <CheckCircle2 size={13} />
                              <span>确认执行 (Auto)</span>
                            </button>
                          )}
                          {source.updatePlanLifecycle && (
                            <button
                              type="button"
                              className="btn btn--secondary btn--sm"
                              data-testid={`plan-edit:${plan.id}`}
                              onClick={() => {
                                setEditingPlanId(plan.id);
                                setEditTitle(plan.title);
                              }}
                            >
                              编辑计划
                            </button>
                          )}
                          {source.requestPlanRevision && (
                            <>
                              <input
                                type="text"
                                className="field"
                                style={{ maxWidth: 210, height: 30, fontSize: 12 }}
                                placeholder="输入修订意见…"
                                data-testid={`plan-revise-input:${plan.id}`}
                                value={revisionNote[plan.id] ?? ""}
                                onChange={e => setRevisionNote(prev => ({ ...prev, [plan.id]: e.target.value }))}
                              />
                              <button
                                type="button"
                                className="btn btn--ghost btn--sm"
                                data-testid={`plan-revise:${plan.id}`}
                                onClick={() =>
                                  void runAction(() =>
                                    source.requestPlanRevision!(plan.id, revisionNote[plan.id] ?? "请细化验证步骤"),
                                  )
                                }
                              >
                                退回重拟
                              </button>
                            </>
                          )}
                        </>
                      )}
                      {(plan.status === "running" || plan.status === "waiting_external") && (
                        <>
                          {source.pausePlan && (
                            <button
                              type="button"
                              className="btn btn--secondary btn--sm"
                              data-testid={`plan-pause:${plan.id}`}
                              onClick={() => void runAction(() => source.pausePlan!(plan.id))}
                            >
                              <Pause size={13} />
                              <span>暂停</span>
                            </button>
                          )}
                          {source.completePlan && (
                            <button
                              type="button"
                              className="btn btn--ghost btn--sm"
                              data-testid={`plan-complete:${plan.id}`}
                              onClick={() => void runAction(() => source.completePlan!(plan.id, "手动标记完成"))}
                            >
                              标记完成
                            </button>
                          )}
                        </>
                      )}
                      {plan.status === "paused" && source.resumePlan && (
                        <button
                          type="button"
                          className="btn btn--primary btn--sm"
                          data-testid={`plan-resume:${plan.id}`}
                          onClick={() => void runAction(() => source.resumePlan!(plan.id))}
                        >
                          <Play size={13} />
                          <span>恢复执行</span>
                        </button>
                      )}
                      {plan.status !== "completed" && plan.status !== "cancelled" && source.cancelPlan && (
                        <button
                          type="button"
                          className="btn btn--ghost btn--sm"
                          data-testid={`plan-cancel:${plan.id}`}
                          onClick={() => void runAction(() => source.cancelPlan!(plan.id))}
                        >
                          取消计划
                        </button>
                      )}
                    </div>
                  )}
                </article>
              );
            })}
          </div>
        )}
      </section>

      {/* 2. Parent Agent Child Decision Resolution & Escalation */}
      <section className="bosun-auto-section">
        <div className="bosun-auto-section__head">
          <span className="bosun-auto-section__title">父 Agent 子任务决策</span>
          <span className="bosun-auto-count tabular">{decisions.length}</span>
        </div>

        {decisions.length === 0 ? (
          <div className="bosun-task-group__empty">暂无子任务决策记录。</div>
        ) : (
          <div className="bosun-auto-cards">
            {decisions.map(dec => (
              <article key={dec.id} className="surface-card bosun-auto-card" data-testid={`decision-card:${dec.id}`}>
                <div className="bosun-auto-card__head">
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                      {dec.state === "resolved_by_parent" ? (
                        <span className="badge badge--success">父 Agent 已自动处理</span>
                      ) : dec.state === "pending_user" ? (
                        <span className="badge badge--warning">升级等你决策</span>
                      ) : dec.state === "resolved_by_user" ? (
                        <span className="badge badge--info">你已批准</span>
                      ) : (
                        <span className="badge badge--danger">你已拒绝</span>
                      )}
                      {dec.policyBasis && (
                        <span className="mono" style={{ fontSize: 11, color: "var(--helper)" }}>
                          {dec.policyBasis}
                        </span>
                      )}
                    </div>
                    <div style={{ fontSize: 13.5, fontWeight: 600, color: "var(--title)", marginTop: 6 }}>
                      {dec.question}
                    </div>
                    {dec.rationale && (
                      <div style={{ fontSize: 12.5, color: "var(--description)", marginTop: 3 }}>
                        依据：{dec.rationale}
                      </div>
                    )}
                    {dec.answer && (
                      <div style={{ fontSize: 12.5, color: "var(--subtitle)", marginTop: 3 }}>
                        结论：{dec.answer}
                      </div>
                    )}
                  </div>
                  <button
                    type="button"
                    className="btn btn--secondary btn--sm"
                    onClick={() => onOpenThread(dec.parentThreadId)}
                  >
                    父会话
                  </button>
                </div>

                {dec.state === "pending_user" && source.answerChildDecision && (
                  <div className="bosun-auto-card__actions">
                    <button
                      type="button"
                      className="btn btn--primary btn--sm"
                      data-testid={`decision-approve:${dec.id}`}
                      onClick={() =>
                        void runAction(() =>
                          source.answerChildDecision!(dec.id, true, dec.options[0] ?? "批准执行"),
                        )
                      }
                    >
                      {dec.options[0] ?? "批准执行"}
                    </button>
                    <button
                      type="button"
                      className="btn btn--secondary btn--sm"
                      data-testid={`decision-reject:${dec.id}`}
                      onClick={() =>
                        void runAction(() =>
                          source.answerChildDecision!(dec.id, false, dec.options[1] ?? "拒绝变更"),
                        )
                      }
                    >
                      {dec.options[1] ?? "拒绝"}
                    </button>
                  </div>
                )}
              </article>
            ))}
          </div>
        )}
      </section>

      {/* 3. CI / PR / Deployment Observation Watches */}
      <section className="bosun-auto-section">
        <div className="bosun-auto-section__head">
          <span className="bosun-auto-section__title">CI / PR / 部署自动观测</span>
          <span className="bosun-auto-count tabular">{watches.length}</span>
        </div>

        {watches.length === 0 ? (
          <div className="bosun-task-group__empty">暂无外部检查观测任务。</div>
        ) : (
          <div className="bosun-auto-cards">
            {watches.map(w => {
              const tone =
                w.state === "watching" || w.state === "rate_limited"
                  ? "info"
                  : w.state === "passed"
                    ? "success"
                    : w.state === "failed" || w.state === "timed_out"
                      ? "danger"
                      : "neutral";
              return (
                <article key={w.id} className="surface-card bosun-auto-card" data-testid={`watch-card:${w.id}`}>
                  <div className="bosun-auto-card__head">
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                        <span className={`badge badge--${tone}`}>{w.state}</span>
                        <span className="badge badge--neutral" data-testid={`watch-readonly:${w.id}`}>
                          <Eye size={11} />
                          <span>只读观测 · 不自动合并/发布</span>
                        </span>
                        <span className="mono" style={{ fontSize: 11.5, color: "var(--helper)" }}>
                          {w.repo} @ {w.commitSha.slice(0, 7)}
                        </span>
                      </div>
                      <div style={{ fontSize: 13.5, fontWeight: 600, color: "var(--title)", marginTop: 6 }}>
                        {w.workflow} · 环境 {w.environment}
                        {w.deploymentVersion ? ` · ${w.deploymentVersion}` : ""}
                      </div>
                      {w.failureReason && (
                        <div style={{ fontSize: 12.5, color: "var(--danger-fg)", marginTop: 4 }}>
                          失败原因：{w.failureReason}
                        </div>
                      )}
                      {w.nextStep && (
                        <div style={{ fontSize: 12.5, color: "var(--description)", marginTop: 3 }}>
                          下一步建议：{w.nextStep}
                        </div>
                      )}
                    </div>
                    <div style={{ display: "flex", gap: 6 }}>
                      {w.logUrl && (
                        <a
                          href={w.logUrl}
                          target="_blank"
                          rel="noreferrer"
                          className="btn btn--secondary btn--sm"
                          data-testid={`watch-log:${w.id}`}
                        >
                          <ExternalLink size={12} />
                          <span>日志</span>
                        </a>
                      )}
                      {(w.state === "watching" || w.state === "rate_limited") && source.cancelDeliveryWatch && (
                        <button
                          type="button"
                          className="btn btn--ghost btn--sm"
                          data-testid={`watch-cancel:${w.id}`}
                          onClick={() => void runAction(() => source.cancelDeliveryWatch!(w.id))}
                        >
                          取消监听
                        </button>
                      )}
                    </div>
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
}

// ---------------------------------------------------------------------------
// P0 (1) Wake Timers + P1 (5) Cron & Authenticated Webhooks
// ---------------------------------------------------------------------------

export function WakeAndWebhookPanel({
  source,
  onOpenThread,
}: {
  source: BosunDataSource;
  onOpenThread: (threadId: ThreadId) => void;
}) {
  const jobs = source.wakeJobs?.() ?? [];
  useWakeListReconciler(source, jobs);
  const webhooks = source.webhookBindings?.() ?? [];
  const allThreads = source.threads();
  const topThreads = allThreads.filter(t => !t.parentThreadId);
  const threads = topThreads.length > 0 ? topThreads : allThreads;
  const machines = source.machines();
  const wakeSupported = Boolean(source.scheduleWake);
  const webhookSupported = Boolean(source.createWebhook);

  const [wakeTitle, setWakeTitle] = useState("");
  const [wakeKind, setWakeKind] = useState<WakeKind>("delay");
  const [wakeAction, setWakeAction] = useState<WakeAction>("notify_only");
  const [wakeContinuationPrompt, setWakeContinuationPrompt] = useState("");
  const [wakeTz, setWakeTz] = useState("Asia/Shanghai");
  const [wakeDelayMin, setWakeDelayMin] = useState("10");
  const [wakeCron, setWakeCron] = useState("0 9 * * 1-5");
  const [wakeThreadId, setWakeThreadId] = useState<string>(threads[0]?.id ?? "");

  const [whName, setWhName] = useState("");
  const [whSecret, setWhSecret] = useState("");
  const [whEvents, setWhEvents] = useState("workflow_run,deployment_status");
  const [whRate, setWhRate] = useState("20");

  const [formError, setFormError] = useState<string | null>(null);

  const selectedThread = threads.find(t => t.id === wakeThreadId) ?? threads[0];

  const runRowAction = async (fn: (() => Promise<unknown>) | undefined, label: string) => {
    setFormError(null);
    if (!fn) {
      setFormError(`当前连接暂不支持${label}。`);
      return;
    }
    try {
      await fn();
    } catch (err) {
      setFormError(err instanceof Error ? err.message : `${label}失败`);
    }
  };

  const handleScheduleWake = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);
    if (!selectedThread) {
      setFormError("请先创建或选择一个会话后再配置定时唤醒。");
      return;
    }
    if (!source.scheduleWake) {
      setFormError("当前连接暂不支持创建定时唤醒计划（需要在线中继会话与已升级守护进程）。");
      return;
    }
    if (wakeAction === "continue_thread" && !wakeContinuationPrompt.trim()) {
      setFormError("选择「授权自动续跑」时，必须填写到期后要注入会话的续跑指令。");
      return;
    }
    try {
      const mins = Math.max(1, Number(wakeDelayMin) || 10);
      await source.scheduleWake({
        threadId: selectedThread.id,
        machineId: selectedThread.location.machineId,
        title: wakeTitle.trim() || (wakeKind === "cron" ? "周期巡检任务" : "延迟唤醒检查"),
        kind: wakeKind,
        action: wakeAction,
        ...(wakeAction === "continue_thread" ? { continuationPrompt: wakeContinuationPrompt.trim() } : {}),
        timezone: wakeTz,
        ...(wakeKind === "cron" ? { cronExpr: wakeCron.trim() } : { delayMs: mins * 60_000 }),
        ...(selectedThread.location.projectId ? { projectId: selectedThread.location.projectId } : {}),
      });
      setWakeTitle("");
      setWakeContinuationPrompt("");
    } catch (err) {
      setFormError(err instanceof Error ? err.message : "创建定时任务失败");
    }
  };

  const handleCreateWebhook = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);
    if (!selectedThread) {
      setFormError("请先创建或选择一个会话后再配置 Webhook。");
      return;
    }
    if (!source.createWebhook) {
      setFormError("当前连接暂不支持创建 Webhook 触发器（需要在线中继会话与已升级守护进程）。");
      return;
    }
    if (whSecret.trim().length < 16) {
      setFormError("Webhook 验签密钥长度至少 16 位。");
      return;
    }
    try {
      await source.createWebhook({
        name: whName.trim() || "CI 事件 Webhook",
        threadId: selectedThread.id,
        machineId: selectedThread.location.machineId,
        allowedEvents: whEvents
          .split(",")
          .map(s => s.trim())
          .filter(Boolean),
        secret: whSecret,
        rateLimitPerMin: Math.max(1, Number(whRate) || 20),
      });
      setWhName("");
      setWhSecret("");
    } catch (err) {
      setFormError(err instanceof Error ? err.message : "创建 Webhook 失败");
    }
  };

  return (
    <div className="bosun-auto-panel" data-testid="wake-webhook-panel">
      {(!wakeSupported || !webhookSupported) && (
        <div className="bosun-auto-policy-note" data-testid="wake-webhook-unavailable">
          <ShieldOff size={16} strokeWidth={1.8} aria-hidden="true" style={{ flexShrink: 0, color: "var(--description)" }} />
          <span>当前连接模式暂未启用定时唤醒与 Webhook 写入接口，提交后不会假成功。</span>
        </div>
      )}
      {formError && (
        <div className="bosun-auto-error" data-testid="wake-webhook-error">
          {formError}
        </div>
      )}

      {/* Wake & Cron Creator + List */}
      <section className="bosun-auto-section">
        <div className="bosun-auto-section__head">
          <span className="bosun-auto-section__title">
            <CalendarClock size={14} strokeWidth={1.8} aria-hidden="true" /> 定时唤醒与 Cron 计划
          </span>
          <span className="bosun-auto-count tabular">{jobs.length}</span>
        </div>

        {wakeSupported ? (
          <form className="surface-card bosun-auto-form" data-testid="wake-create-form" onSubmit={e => void handleScheduleWake(e)}>
            <div className="bosun-auto-form-grid">
              <input
                type="text"
                className="field"
                data-testid="wake-title-input"
                placeholder="唤醒任务标题（如：10 分钟后复检 CI 状态）"
                value={wakeTitle}
                onChange={e => setWakeTitle(e.target.value)}
              />
              <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
                <SegmentedControl<WakeKind>
                  role="radiogroup"
                  size="xs"
                  scrollable
                  label="唤醒触发方式"
                  testId="wake-kind-segments"
                  value={wakeKind}
                  onChange={setWakeKind}
                  items={[
                    { id: "delay", label: "延迟唤醒", testId: "wake-kind-delay" },
                    { id: "next_check", label: "下次复检", testId: "wake-kind-next_check" },
                    { id: "cron", label: "Cron 周期", testId: "wake-kind-cron" },
                  ]}
                />
                <SegmentedControl<WakeAction>
                  role="radiogroup"
                  size="xs"
                  scrollable
                  label="到期执行模式"
                  testId="wake-action-segments"
                  value={wakeAction}
                  onChange={next => {
                    setWakeAction(next);
                    setFormError(null);
                  }}
                  items={[
                    { id: "notify_only", label: "仅提醒通知", testId: "wake-action-notify_only" },
                    { id: "continue_thread", label: "授权自动续跑", testId: "wake-action-continue_thread" },
                  ]}
                />
              </div>
              {wakeAction === "continue_thread" && (
                <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                  <textarea
                    rows={2}
                    className="field"
                    data-testid="wake-continuation-prompt"
                    placeholder="到期后自动注入该会话的续跑指令（例如：检查 CI 失败日志并修复回归测试）"
                    value={wakeContinuationPrompt}
                    onChange={e => setWakeContinuationPrompt(e.target.value)}
                  />
                  <div
                    data-testid="wake-continuation-note"
                    style={{ fontSize: 12, color: "var(--description)", lineHeight: 1.45 }}
                  >
                    将在所选会话与机器当前权限上限内通过队列续跑，不提升权限；取消或吊销设备后不会执行。
                  </div>
                </div>
              )}
              {wakeKind === "cron" ? (
                <input
                  type="text"
                  className="field mono"
                  data-testid="wake-cron-input"
                  placeholder="0 9 * * 1-5"
                  value={wakeCron}
                  onChange={e => setWakeCron(e.target.value)}
                />
              ) : (
                <input
                  type="number"
                  min={1}
                  className="field"
                  data-testid="wake-delay-input"
                  placeholder="延迟分钟数"
                  value={wakeDelayMin}
                  onChange={e => setWakeDelayMin(e.target.value)}
                />
              )}
              <div style={{ display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap" }}>
                {["Asia/Shanghai", "UTC", "America/Los_Angeles"].map(tz => (
                  <button
                    key={tz}
                    type="button"
                    className={`bosun-pill-btn mono${wakeTz === tz ? " bosun-pill-btn--active" : ""}`}
                    onClick={() => setWakeTz(tz)}
                  >
                    {tz}
                  </button>
                ))}
                {threads.length > 1 && (
                  <button
                    type="button"
                    className="bosun-pill-btn"
                    onClick={() => {
                      const idx = threads.findIndex(t => t.id === selectedThread?.id);
                      const next = threads[(idx + 1) % threads.length];
                      if (next) setWakeThreadId(next.id);
                    }}
                  >
                    会话：{selectedThread?.title.slice(0, 14) ?? "—"}
                  </button>
                )}
                <button
                  type="submit"
                  className="btn btn--primary btn--sm"
                  data-testid="wake-create-submit"
                  disabled={!selectedThread}
                >
                  <Plus size={13} />
                  <span>添加计划</span>
                </button>
              </div>
            </div>
          </form>
        ) : (
          <div className="bosun-auto-policy-note" data-testid="wake-unavailable-notice">
            <ShieldOff size={15} strokeWidth={1.8} aria-hidden="true" style={{ flexShrink: 0, color: "var(--description)" }} />
            <span>当前连接暂不支持创建定时唤醒与 Cron 计划，请连接本地守护进程或在线中继会话。</span>
          </div>
        )}

        <div className="bosun-auto-cards">
          {jobs.map(job => {
            const machineName = machines.find(m => m.id === job.machineId)?.name ?? job.machineId;
            const tone =
              job.state === "waiting_online"
                ? "warning"
                : job.state === "scheduled" || job.state === "running"
                  ? "info"
                  : job.state === "completed"
                    ? "success"
                    : "neutral";
            return (
              <article key={job.id} className="surface-card bosun-auto-card bosun-wake-card" data-testid={`wake-card:${job.id}`}>
                <div className="bosun-auto-card__head">
                  <div className="bosun-wake-card__content" data-testid={`wake-content:${job.id}`}>
                    <div className="bosun-wake-card__badges">
                      <span className={`badge badge--${tone}`} data-testid={`wake-state:${job.id}`}>
                        {job.state === "waiting_online"
                          ? "等待在线"
                          : job.state === "scheduled"
                            ? "已排程"
                            : job.state === "running"
                              ? "执行中"
                              : job.state === "paused"
                                ? "已暂停"
                                : job.state === "completed"
                                  ? "已完成"
                                  : job.state === "cancelled"
                                    ? "已取消"
                                    : job.state === "exhausted"
                                      ? "重试耗尽"
                                      : job.state}
                      </span>
                      <span
                        className={`badge badge--${(job.action ?? "notify_only") === "continue_thread" ? "info" : "neutral"}`}
                        data-testid={`wake-action-badge:${job.id}`}
                      >
                        {(job.action ?? "notify_only") === "continue_thread" ? "自动续跑" : "仅提醒"}
                      </span>
                      <span className="mono bosun-wake-card__schedule">
                        {job.cronExpr ? `cron ${job.cronExpr}` : job.kind} · {job.timezone}
                      </span>
                    </div>
                    <div className="bosun-wake-card__title">
                      {job.title}
                    </div>
                    {(job.action ?? "notify_only") === "continue_thread" && job.continuationPrompt && (
                      <div
                        data-testid={`wake-prompt-preview:${job.id}`}
                        className="bosun-wake-card__prompt"
                      >
                        续跑指令：{job.continuationPrompt}
                      </div>
                    )}
                    <div className="bosun-wake-card__meta">
                      目标机器：{machineName} · 离线策略：恢复在线合并补跑一次
                      {job.state !== "completed" &&
                      job.state !== "cancelled" &&
                      job.state !== "exhausted" &&
                      job.nextRunAtMs
                        ? ` · 下次触发 ${formatWakeTimeInTimezone(job.nextRunAtMs, job.timezone)}`
                        : job.lastFiredAtMs
                          ? ` · 上次触发 ${formatWakeTimeInTimezone(job.lastFiredAtMs, job.timezone)}`
                          : ""}
                    </div>
                  </div>
                  <div className="bosun-wake-card__actions" data-testid={`wake-actions:${job.id}`}>
                    <button type="button" className="btn btn--secondary btn--sm" onClick={() => onOpenThread(job.threadId)}>
                      会话
                    </button>
                    {(job.state === "scheduled" || job.state === "waiting_online") && source.pauseWake ? (
                      <button
                        type="button"
                        className="btn btn--ghost btn--sm"
                        data-testid={`wake-pause:${job.id}`}
                        onClick={() =>
                          void runRowAction(() => source.pauseWake!(job.id), "暂停定时任务")
                        }
                      >
                        暂停
                      </button>
                    ) : job.state === "paused" && source.resumeWake ? (
                      <button
                        type="button"
                        className="btn btn--primary btn--sm"
                        data-testid={`wake-resume:${job.id}`}
                        onClick={() =>
                          void runRowAction(() => source.resumeWake!(job.id), "恢复定时任务")
                        }
                      >
                        恢复
                      </button>
                    ) : null}
                    {job.state !== "cancelled" && job.state !== "completed" && source.cancelWake && (
                      <button
                        type="button"
                        className="btn btn--ghost btn--sm"
                        data-testid={`wake-cancel:${job.id}`}
                        onClick={() =>
                          void runRowAction(() => source.cancelWake!(job.id), "取消定时任务")
                        }
                      >
                        取消
                      </button>
                    )}
                    {source.deleteWake && (
                      <button
                        type="button"
                        className="btn btn--ghost btn--sm"
                        data-testid={`wake-delete:${job.id}`}
                        aria-label="删除定时任务"
                        onClick={() =>
                          void runRowAction(() => source.deleteWake!(job.id), "删除定时任务")
                        }
                      >
                        <Trash2 size={13} />
                      </button>
                    )}
                  </div>
                </div>
              </article>
            );
          })}
        </div>
      </section>

      {/* Authenticated Webhooks */}
      <section className="bosun-auto-section">
        <div className="bosun-auto-section__head">
          <span className="bosun-auto-section__title">
            <Webhook size={14} strokeWidth={1.8} aria-hidden="true" /> 验签 Webhook 触发器
          </span>
          <span className="bosun-auto-count tabular">{webhooks.length}</span>
        </div>

        {webhookSupported ? (
          <form className="surface-card bosun-auto-form" data-testid="webhook-create-form" onSubmit={e => void handleCreateWebhook(e)}>
            <div className="bosun-auto-form-grid">
              <input
                type="text"
                className="field"
                data-testid="webhook-name-input"
                placeholder="Webhook 名称（如：Staging 部署回调）"
                value={whName}
                onChange={e => setWhName(e.target.value)}
              />
              <input
                type="password"
                className="field"
                data-testid="webhook-secret-input"
                placeholder="HMAC-SHA256 验签密钥（至少 16 位）"
                value={whSecret}
                onChange={e => setWhSecret(e.target.value)}
              />
              <div style={{ display: "flex", gap: 6, flexWrap: "wrap", alignItems: "center" }}>
                <input
                  type="text"
                  className="field mono"
                  style={{ flex: 1, minWidth: 160 }}
                  data-testid="webhook-events-input"
                  placeholder="允许事件，逗号分隔"
                  value={whEvents}
                  onChange={e => setWhEvents(e.target.value)}
                />
                <input
                  type="number"
                  min={1}
                  max={120}
                  className="field"
                  style={{ width: 88 }}
                  value={whRate}
                  onChange={e => setWhRate(e.target.value)}
                  aria-label="每分钟限流"
                />
                <button
                  type="submit"
                  className="btn btn--primary btn--sm"
                  data-testid="webhook-create-submit"
                  disabled={!selectedThread}
                >
                  <Plus size={13} />
                  <span>添加 Webhook</span>
                </button>
              </div>
            </div>
          </form>
        ) : (
          <div className="bosun-auto-policy-note" data-testid="webhook-unavailable-notice">
            <ShieldOff size={15} strokeWidth={1.8} aria-hidden="true" style={{ flexShrink: 0, color: "var(--description)" }} />
            <span>当前连接暂不支持创建与管理 Webhook 触发器（桌面本地桥接暂未开放该写入接口，请在在线中继 Web 会话中使用）。</span>
          </div>
        )}

        <div className="bosun-auto-cards">
          {webhooks.map(wh => (
            <article key={wh.id} className="surface-card bosun-auto-card" data-testid={`webhook-card:${wh.id}`}>
              <div className="bosun-auto-card__head">
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                    <span className={`badge badge--${wh.paused ? "neutral" : "success"}`}>
                      {wh.paused ? "已暂停" : "已启用 · HMAC-SHA256"}
                    </span>
                    <span className="mono" style={{ fontSize: 11.5, color: "var(--helper)" }}>
                      限流 {wh.rateLimitPerMin}/min · 事件 {wh.allowedEvents.join(", ")}
                    </span>
                  </div>
                  <div style={{ fontSize: 13.5, fontWeight: 600, color: "var(--title)", marginTop: 5 }}>
                    {wh.name}
                  </div>
                  {wh.recentDeliveries && wh.recentDeliveries.length > 0 && (
                    <div style={{ marginTop: 6, display: "flex", flexDirection: "column", gap: 3 }}>
                      {wh.recentDeliveries.slice(0, 2).map((d, idx) => (
                        <div key={`${d.deliveryId}:${idx}`} style={{ fontSize: 11.5, color: "var(--description)" }}>
                          <span className="mono">{d.status}</span> · {d.eventType} · {d.summary}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
                <div style={{ display: "flex", gap: 6 }}>
                  {source.setWebhookPaused && (
                    <button
                      type="button"
                      className="btn btn--secondary btn--sm"
                      data-testid={`webhook-toggle:${wh.id}`}
                      onClick={() =>
                        void runRowAction(
                          () => source.setWebhookPaused!(wh.id, !wh.paused),
                          wh.paused ? "启用 Webhook" : "暂停 Webhook",
                        )
                      }
                    >
                      {wh.paused ? "启用" : "暂停"}
                    </button>
                  )}
                  {source.deleteWebhook && (
                    <button
                      type="button"
                      className="btn btn--ghost btn--sm"
                      data-testid={`webhook-delete:${wh.id}`}
                      aria-label="删除 Webhook"
                      onClick={() =>
                        void runRowAction(() => source.deleteWebhook!(wh.id), "删除 Webhook")
                      }
                    >
                      <Trash2 size={13} />
                    </button>
                  )}
                </div>
              </div>
            </article>
          ))}
        </div>
      </section>
    </div>
  );
}

// ---------------------------------------------------------------------------
// P1 (8): Explicit Scoped, Revocable Browser Sharing
// ---------------------------------------------------------------------------

export function BrowserSharePanel({
  source,
  onOpenThread,
}: {
  source: BosunDataSource;
  onOpenThread: (threadId: ThreadId) => void;
}) {
  const shares = source.browserShares?.() ?? [];
  const allThreads = source.threads();
  const topThreads = allThreads.filter(t => !t.parentThreadId);
  const threads = topThreads.length > 0 ? topThreads : allThreads;
  const shareSupported = Boolean(source.createBrowserShare);
  const [origin, setOrigin] = useState("http://127.0.0.1:4173");
  const [tabId, setTabId] = useState("tab_local_01");
  const [pathPrefix, setPathPrefix] = useState("/preview");
  const [label, setLabel] = useState("");
  const [scope, setScope] = useState<BrowserShareScope>("read_only");
  const [ttlMin, setTtlMin] = useState(30);
  const [errorText, setErrorText] = useState<string | null>(null);

  const defaultThread = threads[0];

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorText(null);
    if (!defaultThread) {
      setErrorText("请先创建或选择一个会话后再开启浏览器共享。");
      return;
    }
    if (!source.createBrowserShare) {
      setErrorText("当前连接暂不支持创建浏览器共享会话（需要在线中继会话与已升级守护进程）。");
      return;
    }
    try {
      await source.createBrowserShare({
        threadId: defaultThread.id,
        targetMachineId: defaultThread.location.machineId,
        label: label.trim() || `${origin} · ${tabId}`,
        scope,
        allowedOrigin: origin.trim(),
        allowedTabId: tabId.trim(),
        ...(pathPrefix.trim() ? { allowedPathPrefix: pathPrefix.trim() } : {}),
        ttlMs: ttlMin * 60_000,
      });
      setLabel("");
    } catch (err) {
      setErrorText(err instanceof Error ? err.message : "创建共享会话失败");
    }
  };

  return (
    <div className="bosun-auto-panel" data-testid="browser-share-panel">
      <div className="bosun-auto-policy-note">
        <ShieldCheck size={16} strokeWidth={1.8} aria-hidden="true" style={{ flexShrink: 0, color: "var(--info-fg)" }} />
        <span>
          浏览器共享仅限用户显式选择的来源与标签页，须通过受控浏览器标签页桥接执行（未连接桥接时默认失败关闭，不会向页面 URL 直接发起 HTTP 请求）；支持自动过期与一键撤销，严禁读取 Cookie、本地存储、个人配置、密码输入与支付提交。
        </span>
      </div>
      {errorText && (
        <div className="bosun-auto-error" data-testid="browser-share-error">
          {errorText}
        </div>
      )}
      {!shareSupported ? (
        <div className="bosun-auto-policy-note" data-testid="browser-share-unavailable-notice">
          <ShieldOff size={16} strokeWidth={1.8} aria-hidden="true" style={{ flexShrink: 0, color: "var(--description)" }} />
          <span>当前连接模式暂不支持发起或管理浏览器共享会话（桌面本地桥接暂未开放该接口，请在在线中继 Web 会话中使用）。</span>
        </div>
      ) : (
        <form className="surface-card bosun-auto-form" data-testid="browser-share-form" onSubmit={e => void handleCreate(e)}>
          <div className="bosun-auto-form-grid">
            <div style={{ display: "grid", gridTemplateColumns: "minmax(0, 1.4fr) minmax(0, 1fr)", gap: 8 }}>
              <input
                type="text"
                className="field mono"
                data-testid="browser-share-origin"
                placeholder="授权站点（如 http://127.0.0.1:4173）"
                value={origin}
                onChange={e => setOrigin(e.target.value)}
              />
              <input
                type="text"
                className="field mono"
                data-testid="browser-share-tab"
                placeholder="标签页 ID"
                value={tabId}
                onChange={e => setTabId(e.target.value)}
              />
            </div>
            <div style={{ display: "grid", gridTemplateColumns: "minmax(0, 1fr) minmax(0, 1fr)", gap: 8 }}>
              <input
                type="text"
                className="field"
                data-testid="browser-share-label"
                placeholder="共享说明（可选）"
                value={label}
                onChange={e => setLabel(e.target.value)}
              />
              <input
                type="text"
                className="field mono"
                placeholder="路径前缀（可选，如 /preview）"
                value={pathPrefix}
                onChange={e => setPathPrefix(e.target.value)}
              />
            </div>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
              <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                <button
                  type="button"
                  data-testid="browser-share-scope-read"
                  className={`bosun-pill-btn${scope === "read_only" ? " bosun-pill-btn--active" : ""}`}
                  onClick={() => setScope("read_only")}
                >
                  只读查看
                </button>
                <button
                  type="button"
                  data-testid="browser-share-scope-operate"
                  className={`bosun-pill-btn${scope === "operate" ? " bosun-pill-btn--active" : ""}`}
                  onClick={() => setScope("operate")}
                >
                  允许页面操作
                </button>
                {[15, 30, 60].map(m => (
                  <button
                    key={m}
                    type="button"
                    className={`bosun-pill-btn tabular${ttlMin === m ? " bosun-pill-btn--active" : ""}`}
                    onClick={() => setTtlMin(m)}
                  >
                    {m} 分钟
                  </button>
                ))}
              </div>
              <button
                type="submit"
                className="btn btn--primary btn--sm"
                data-testid="browser-share-submit"
                disabled={!defaultThread}
              >
                <Globe size={13} />
                <span>开启作用域共享</span>
              </button>
            </div>
          </div>
        </form>
      )}

      <div className="bosun-auto-cards">
        {shares.map(share => {
          const active = !share.revokedAtMs && share.expiresAtMs > Date.now();
          return (
            <article key={share.id} className="surface-card bosun-auto-card" data-testid={`browser-share-card:${share.id}`}>
              <div className="bosun-auto-card__head">
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                    <span className={`badge badge--${active ? (share.scope === "operate" ? "warning" : "success") : "neutral"}`}>
                      {active ? (share.scope === "operate" ? "共享中 · 允许操作" : "共享中 · 只读") : "已停止"}
                    </span>
                    <span className="mono" style={{ fontSize: 11.5, color: "var(--helper)" }}>
                      {share.allowedOrigin}
                      {share.allowedPathPrefix ?? ""} · {share.allowedTabId}
                    </span>
                  </div>
                  <div style={{ fontSize: 13.5, fontWeight: 600, color: "var(--title)", marginTop: 5 }}>
                    {share.label}
                  </div>
                  <div style={{ fontSize: 12, color: "var(--description)", marginTop: 2 }}>
                    <Clock size={11} style={{ display: "inline", verticalAlign: "-1px", marginRight: 4 }} />
                    {active
                      ? `将于 ${new Date(share.expiresAtMs).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" })} 自动失效`
                      : `已撤销（${share.revokeReason ?? "已过期"}）`}
                  </div>
                  {share.auditLog.length > 0 && (
                    <div style={{ marginTop: 6, display: "flex", flexDirection: "column", gap: 3 }}>
                      {share.auditLog.slice(-3).map((ev, idx) => (
                        <div key={idx} style={{ fontSize: 11.5, color: ev.allowed ? "var(--description)" : "var(--danger-fg)" }}>
                          {ev.allowed ? "允许" : "拦截"} · <span className="mono">{ev.action}</span> · {ev.reason}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
                <div style={{ display: "flex", gap: 6 }}>
                  <button type="button" className="btn btn--secondary btn--sm" onClick={() => onOpenThread(share.threadId)}>
                    会话
                  </button>
                  {active && source.revokeBrowserShare && (
                    <button
                      type="button"
                      className="btn btn--danger btn--sm"
                      data-testid={`browser-share-revoke:${share.id}`}
                      onClick={() => {
                        setErrorText(null);
                        void source
                          .revokeBrowserShare!(share.id, "user_clicked_stop")
                          .catch(err => setErrorText(err instanceof Error ? err.message : "撤销共享失败"));
                      }}
                    >
                      <ShieldOff size={13} />
                      <span>停止共享</span>
                    </button>
                  )}
                </div>
              </div>
            </article>
          );
        })}
      </div>
    </div>
  );
}

/**
 * Unobtrusive active browser-share status strip shown inside a thread ONLY when that thread
 * has an active scoped browser-share session, offering instant one-click revocation.
 */
export function ActiveBrowserShareBanner({
  shares,
  onRevoke,
}: {
  shares: readonly BrowserShareSessionRecord[];
  onRevoke?: (sessionId: string) => Promise<void> | void;
}) {
  const [revokeError, setRevokeError] = useState<string | null>(null);
  const active = shares.filter(s => !s.revokedAtMs && s.expiresAtMs > Date.now());
  if (active.length === 0) return null;
  const first = active[0]!;
  return (
    <div className="bosun-share-banner" data-testid="thread-browser-share-banner">
      <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0, flex: 1 }}>
        <Globe size={14} style={{ color: "var(--warning-fg)", flexShrink: 0 }} />
        <span className="truncate" style={{ fontSize: 12, color: "var(--subtitle)" }}>
          正在共享浏览器（{first.scope === "operate" ? "允许操作" : "只读"}）：
          <span className="mono">{first.allowedOrigin}</span> · {first.allowedTabId}
          {revokeError ? ` · 停止失败：${revokeError}` : ""}
        </span>
      </div>
      {onRevoke && (
        <button
          type="button"
          className="btn btn--danger btn--sm"
          style={{ minHeight: 24, padding: "0 8px", fontSize: 11.5 }}
          data-testid={`thread-browser-share-stop:${first.id}`}
          onClick={() => {
            setRevokeError(null);
            Promise.resolve(onRevoke(first.id)).catch(err => {
              setRevokeError(err instanceof Error ? err.message : "操作失败");
            });
          }}
        >
          <XCircle size={12} />
          <span>停止共享</span>
        </button>
      )}
    </div>
  );
}
