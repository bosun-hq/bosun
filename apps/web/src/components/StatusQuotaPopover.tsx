// Verbatim Web port of `origin/main` `apps/client/src/ui/StatusBar.tsx`
// (`StatusText`, `QuotaLine`, `StatusPopup`, `QuotaWindowRow`, `QuotaGroupBlock`, `QuotaDetail`)
// and `apps/client/src/store.ts` (`refreshQuota` state machine).
import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { RefreshCw } from "lucide-react";
import {
  formatLimitReset,
  IDLE_QUOTA_REFRESH,
  LOADING_DELAY_MS,
  lowRemaining,
  QUOTA_REFRESH_COOLDOWN_MS,
  quotaClientBackoffMs,
  quotaErrorText,
  quotaObservationDigest,
  quotaRowLabel,
  quotaUpdatedText,
  resetText,
  runtimeAccounts,
  runtimeByLabel,
  runtimeShort,
  SLOW_WAIT_MS,
  statusBarQuotaFallback,
  type BosunDataSource,
  type ConnectionState,
  type Machine,
  type MachineId,
  type NormalizedQuotaGroup,
  type NormalizedQuotaWindow,
  type PopoverQuotaView,
  type QuotaRefreshState,
  type RuntimeLabel,
  type StatusAccount,
  type StatusReading,
  type StatusWindow,
  type ThreadId,
} from "@bosun/client-core";
import { RuntimeLogo } from "./RuntimeLogo.tsx";
import { ActionButton } from "./kit.tsx";

const EXIT_ANIMATION_MS = 130;

function prefersReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

const clampPct = (value: number): `${number}%` =>
  `${Math.round(Math.max(0, Math.min(1, value)) * 100)}%`;

function seriesColorVar(runtime: RuntimeLabel): string {
  return runtimeByLabel(runtime)?.colorVar ?? "var(--description)";
}

function windowName(w: StatusWindow): string {
  if (w.lengthMin === 300 || w.window === "five_hour") return "5 小时";
  if (w.lengthMin === 10080 || w.window === "weekly") return "每周";
  return w.window === "primary" ? "主窗口" : w.window === "secondary" ? "次窗口" : "用量";
}

function quotaBarColor(window: NormalizedQuotaWindow, brandColor: string): string {
  if (window.limited) return "var(--danger)";
  if (window.low) return "var(--warning)";
  if (window.stale) return "var(--helper)";
  return brandColor || "var(--primary)";
}

function quotaPercentColor(window: NormalizedQuotaWindow): string {
  if (window.limited) return "var(--danger)";
  if (window.low) return "var(--warning-fg)";
  if (window.remaining === null || window.stale) return "var(--helper)";
  return "var(--title)";
}

function extractErrorCode(error: unknown): string | undefined {
  if (error && typeof error === "object" && "code" in error && typeof (error as { code?: unknown }).code === "string") {
    return (error as { code: string }).code;
  }
  return undefined;
}

export function StatusText({
  children,
  tone = "normal",
  testId,
  className,
}: {
  children: string;
  tone?: "normal" | "warning" | "muted" | "danger";
  testId?: string;
  className?: string;
}) {
  return (
    <span
      data-testid={testId}
      className={`bosun-status-text bosun-status-text--${tone} ${className ?? "bosun-status-text--nowrap"}`}
    >
      {children}
    </span>
  );
}

/** `.btn.btn-sm`: a 26pt pill with 12pt text ported from `apps/client/src/ui/limits/parts.tsx`. */
export function QuotaSmallButton({
  label,
  variant = "secondary",
  onClick,
  testId,
  disabled = false,
}: {
  label: string;
  variant?: "primary" | "ghost" | "secondary" | "surface";
  onClick?: () => void;
  testId?: string;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      data-testid={testId}
      aria-label={label}
      disabled={disabled}
      onClick={onClick}
      className={`bosun-quota-small-btn bosun-quota-small-btn--${variant}`}
    >
      {label}
    </button>
  );
}

/**
 * Verbatim Web adaptation of `StatusBar.tsx` `StatusPopup` + `motion.ts` `popupMotion`:
 * - Width: `min(wide ? 356 : 328, 100vw - 24px)`
 * - Surface: `rounded-xl` (12px), `1px solid var(--hairline)`, `var(--popover)`, `var(--shadow-popover)`
 * - Motion: `180ms cubic-bezier(0.22, 1, 0.36, 1)` enter, `130ms cubic-bezier(0.4, 0, 1, 1)` exit
 *   (skipped immediately when `navigating === true` or `prefers-reduced-motion: reduce`),
 *   `pointer-events: none` immediately on exit.
 */
export function StatusPopup({
  open,
  setOpen,
  trigger,
  children,
  align,
  wide = false,
  navigating = false,
}: {
  open: boolean;
  setOpen: (value: boolean) => void;
  trigger: React.ReactNode;
  children: React.ReactNode;
  align: "start" | "end";
  wide?: boolean;
  navigating?: boolean;
}) {
  const rootRef = useRef<HTMLDivElement | null>(null);
  const [rendered, setRendered] = useState(open);
  const [closing, setClosing] = useState(false);

  useEffect(() => {
    if (open) {
      setRendered(true);
      setClosing(false);
      return;
    }
    if (!rendered) return;
    if (navigating || prefersReducedMotion()) {
      setClosing(false);
      setRendered(false);
      return;
    }
    setClosing(true);
    const timer = setTimeout(() => {
      setClosing(false);
      setRendered(false);
    }, EXIT_ANIMATION_MS);
    return () => clearTimeout(timer);
  }, [open, navigating, rendered]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        setOpen(false);
        const triggerBtn = rootRef.current?.querySelector<HTMLElement>("button,[role='button']");
        triggerBtn?.focus();
      }
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open, setOpen]);

  return (
    <div ref={rootRef} className="bosun-status-popup-anchor">
      {trigger}
      {rendered && (
        <div
          className={`bosun-status-popup bosun-status-popup--${align}${wide ? " bosun-status-popup--wide" : ""}${closing ? " bosun-status-popup--closing" : " bosun-status-popup--open"}`}
          data-state={closing ? "closing" : "open"}
          aria-hidden={closing || undefined}
          onAnimationEnd={e => {
            if (closing && e.target === e.currentTarget) {
              setClosing(false);
              setRendered(false);
            }
          }}
        >
          {children}
        </div>
      )}
    </div>
  );
}

/**
 * Verbatim port of `StatusBar.tsx` `QuotaLine` (lines 116-186):
 * 13px runtime logo, optional short label + 38×4 mini bar (`width >= 360`), tabular value,
 * optional period (`width >= 440`), and rich multi-line hover tooltip.
 */
export function QuotaLine({
  reading,
  width,
  onWidth,
  accounts,
  view,
  machines,
  machineLabel,
  now,
}: {
  reading: StatusReading;
  width: number;
  onWidth: (row: StatusReading, measuredWidth: number) => void;
  accounts: readonly StatusAccount[];
  view: PopoverQuotaView;
  machines: readonly Machine[];
  machineLabel: (id: MachineId) => string;
  now: number;
}) {
  const ref = useRef<HTMLSpanElement | null>(null);
  const tone: "normal" | "warning" | "muted" | "danger" = reading.limited
    ? "danger"
    : lowRemaining(reading)
      ? "warning"
      : reading.stale
        ? "muted"
        : "normal";

  const description = [
    runtimeShort(reading.runtime),
    reading.limited ? "已达上限" : reading.remaining != null ? "剩余" : reading.description,
    reading.limited && reading.remaining == null ? "" : reading.value,
    reading.period,
  ]
    .filter(Boolean)
    .join(" ");

  const tooltipText = (() => {
    const lines = [description];
    const section = view.sections.find(s => s.runtime === reading.runtime);
    if (section && section.groups.some(g => g.windows.length > 0)) {
      if (view.sharedMachineName) lines.push(view.sharedMachineName);
      for (const group of section.groups) {
        const heading = view.multiMachine
          ? [group.machineName, group.label].filter(Boolean).join(" · ")
          : group.label ?? "";
        for (const w of group.windows) {
          const prefix = [heading, w.shortLabel].filter(Boolean).join(" · ");
          const tail = w.notStarted ? "未开始" : w.resetFullText;
          lines.push([`${prefix} ${w.percentText}`, tail].filter(Boolean).join(" · "));
        }
      }
    } else if (reading.machine) {
      const host = machines.find(m => m.id === reading.machine);
      const rt = host?.runtimes?.find(candidate => candidate.id === runtimeByLabel(reading.runtime)?.id);
      const sample = rt?.nativeUsage?.find(item => item.at === reading.at && item.label === reading.description);
      lines.push([machineLabel(reading.machine), sample?.label].filter(Boolean).join(" · "));
      const date = formatLimitReset(sample?.resetAt, now).date;
      if (date) lines.push(`${date} 重置`);
    } else {
      const account = runtimeAccounts(accounts).find(a => a.runtime === reading.runtime);
      if (account) {
        lines.push(quotaRowLabel(account, machineLabel));
        for (const w of account.windows) {
          const date = formatLimitReset(w.resetAt, now).date;
          if (date) lines.push(`${windowName(w)} · ${date} 重置`);
        }
      }
    }
    if (reading.stale) lines.push(quotaUpdatedText(reading.at || null, now));
    return lines.filter(Boolean).join("\n");
  })();

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const w = Math.ceil(el.getBoundingClientRect().width);
    if (w > 0) onWidth(reading, w);
  }, [reading, width, onWidth]);

  return (
    <span
      ref={ref}
      data-testid={`quota:${reading.runtime}`}
      aria-label={description}
      title={tooltipText}
      className="bosun-quota-line"
    >
      <span className="bosun-quota-line__icon">
        <RuntimeLogo runtime={reading.runtime} size={13} testId={`quota-logo:${reading.runtime}`} />
      </span>
      {width >= 360 && <StatusText>{runtimeShort(reading.runtime)}</StatusText>}
      {reading.remaining != null && width >= 360 && (
        <span data-testid={`quota-meter:${reading.runtime}`} className="bosun-quota-mini-bar">
          <span
            data-testid={`quota-fill:${reading.runtime}`}
            className="bosun-quota-mini-bar__fill"
            style={{
              width: clampPct(reading.remaining),
              background: reading.stale
                ? "var(--fill-strong)"
                : reading.limited
                  ? "var(--danger)"
                  : lowRemaining(reading)
                    ? "var(--warning)"
                    : seriesColorVar(reading.runtime),
            }}
          />
        </span>
      )}
      <StatusText tone={tone}>
        {reading.limited && reading.remaining == null ? "已达上限" : reading.value}
      </StatusText>
      {reading.period && width >= 440 && (
        <StatusText tone="muted" testId={`quota-reset:${reading.runtime}`}>
          {reading.period}
        </StatusText>
      )}
    </span>
  );
}

/** Verbatim port of `StatusBar.tsx` `QuotaWindowRow` (lines 221-261). */
export function QuotaWindowRow({
  runtime,
  groupKey,
  window: w,
  brandColor,
}: {
  runtime: RuntimeLabel;
  groupKey: string;
  window: NormalizedQuotaWindow;
  brandColor: string;
}) {
  const label = `${w.shortLabel} 剩余 ${w.percentText}${w.resetFullText ? `，${w.resetFullText}` : ""}`;
  return (
    <div
      data-testid={`quota-window-row:${runtime}:${groupKey}:${w.window}`}
      className="bosun-quota-window-row"
      aria-label={label}
      title={w.resetFullText || undefined}
    >
      <span className="bosun-quota-window-row__label">{w.shortLabel}</span>
      <div className="bosun-quota-window-row__track">
        {w.remaining !== null && (
          <div
            data-testid={`quota-bar-fill:${runtime}:${groupKey}:${w.window}`}
            className="bosun-quota-window-row__fill"
            style={{
              width: clampPct(w.remaining),
              background: quotaBarColor(w, brandColor),
            }}
          />
        )}
      </div>
      <span
        data-testid={w.remaining === null ? `quota-unknown:${groupKey}:${w.window}` : undefined}
        className="bosun-quota-window-row__pct tabular"
        style={{ color: quotaPercentColor(w) }}
      >
        {w.percentText}
      </span>
      <span
        data-testid={`quota-window-reset:${runtime}:${groupKey}:${w.window}`}
        className="bosun-quota-window-row__reset tabular"
        style={{ color: w.notStarted ? "var(--helper)" : "var(--description)" }}
      >
        {w.resetShortText}
      </span>
    </div>
  );
}

/** Verbatim port of `StatusBar.tsx` `QuotaGroupBlock` (lines 263-329). */
export function QuotaGroupBlock({
  runtime,
  brandColor,
  group,
  multiMachine,
  now,
  quotaRefresh,
  checking,
  onRetry,
  onRecheck,
  onOpenTask,
}: {
  runtime: RuntimeLabel;
  brandColor: string;
  group: NormalizedQuotaGroup;
  multiMachine: boolean;
  now: number;
  quotaRefresh: QuotaRefreshState;
  checking: string | null;
  onRetry?: () => void;
  onRecheck: (machineId: MachineId) => void;
  onOpenTask: (threadId: ThreadId) => void;
}) {
  const heading = multiMachine
    ? [group.machineName, group.label].filter(Boolean).join(" · ")
    : group.label ?? "";

  return (
    <div
      data-testid={group.accountId ? `quota-account:${group.accountId}` : `quota-group:${runtime}:${group.key}`}
      className="bosun-quota-group"
    >
      {heading && <div className="bosun-quota-group__heading">{heading}</div>}
      {group.windows.length > 0 ? (
        <div className="bosun-quota-group__windows">
          {group.windows.map(w => (
            <QuotaWindowRow
              key={w.window}
              runtime={runtime}
              groupKey={group.key}
              window={w}
              brandColor={brandColor}
            />
          ))}
        </div>
      ) : group.emptyState ? (
        <div className="bosun-quota-group__empty">
          <StatusText
            tone={group.emptyState === "missing" && quotaRefresh.error ? "danger" : "muted"}
            className="bosun-status-text--flex"
          >
            {group.emptyState === "recheck_login"
              ? checking === group.machineId
                ? "正在重新检测…"
                : "暂时无法确认登录状态"
              : (!quotaRefresh.loading && group.emptyReason) || statusBarQuotaFallback(quotaRefresh, { now })}
          </StatusText>
          {!checking && !quotaRefresh.loading && onRetry && (
            <QuotaSmallButton
              testId={group.accountId ? `quota-retry:${group.accountId}` : `quota-retry:${runtime}`}
              label="重试"
              variant="secondary"
              onClick={() =>
                group.emptyState === "recheck_login" && group.machineId
                  ? onRecheck(group.machineId)
                  : onRetry()
              }
            />
          )}
        </div>
      ) : !group.limited && (
        <StatusText tone="muted">{statusBarQuotaFallback(quotaRefresh, { now })}</StatusText>
      )}

      {group.staleNote && (
        <StatusText
          {...(group.accountId ? { testId: `quota-stale:${group.accountId}` } : {})}
          tone="muted"
        >
          {group.staleNote}
        </StatusText>
      )}
      {group.limited && group.limitedNote && (
        <StatusText tone="danger" className="bosun-status-text--wrap">
          {group.limitedNote}
        </StatusText>
      )}
      {(group.scheduledContinues ?? []).map(entry => (
        <button
          key={entry.threadId}
          type="button"
          className="bosun-quota-continue-btn"
          onClick={() => onOpenTask(entry.threadId)}
        >
          <span className="truncate">{`${resetText(entry.resumeAt, now)} 自动继续 · ${entry.title}`}</span>
        </button>
      ))}
    </div>
  );
}

/** Verbatim port of `StatusBar.tsx` `QuotaDetail` (lines 331-418). */
export function QuotaDetail({
  connection,
  now,
  view,
  quotaRefresh,
  notes,
  onRefresh,
  onRecheckMachine,
  onOpenTask,
  onOpenUsage,
}: {
  connection: ConnectionState;
  now: number;
  view: PopoverQuotaView;
  quotaRefresh: QuotaRefreshState;
  /** Why numbers are missing, in place of the empty text. */
  notes?: React.ReactNode;
  onRefresh: (options?: { manual?: boolean; machineId?: MachineId }) => Promise<boolean>;
  onRecheckMachine?: (machineId: MachineId) => Promise<void>;
  onOpenTask: (threadId: ThreadId) => void;
  onOpenUsage: () => void;
}) {
  const [checking, setChecking] = useState<string | null>(null);
  const retry = connection === "connected" ? () => void onRefresh({ manual: true }) : undefined;

  const recheck = async (id: MachineId) => {
    if (checking || connection !== "connected") return;
    setChecking(id);
    try {
      await onRecheckMachine?.(id);
      await onRefresh({ manual: true, machineId: id });
    } catch {
      // Leave the empty row available for a later retry without restoring the old account.
    } finally {
      setChecking(null);
    }
  };

  return (
    <div data-testid="quota-details" className="bosun-quota-detail">
      <div className="bosun-quota-detail__header">
        <div className="bosun-quota-detail__title-row">
          <span className="bosun-quota-detail__title">运行时用量</span>
          <div className="bosun-quota-detail__header-right">
            <StatusText tone="muted">剩余额度</StatusText>
            <ActionButton
              type="button"
              data-testid="quota-popover-refresh"
              aria-label="刷新额度"
              title="刷新额度"
              disabled={connection !== "connected" || quotaRefresh.loading}
              busy={quotaRefresh.loading}
              className="bosun-quota-refresh-btn"
              onClick={() => onRefresh({ manual: true })}
            >
              <RefreshCw
                size={14}
                strokeWidth={1.8}
                className={quotaRefresh.loading ? "bosun-spin" : undefined}
              />
            </ActionButton>
          </div>
        </div>
        {view.sharedMachineName && (
          <div data-testid="quota-machine" className="bosun-quota-detail__machine">
            {view.sharedMachineName}
          </div>
        )}
      </div>

      <div data-testid="quota-scroll" className="bosun-quota-detail__scroll">
        {notes}
        {view.sections.length === 0 && !notes && (
          <div className="bosun-quota-detail__empty">
            {connection === "connected" ? "暂无可用运行时额度" : "未连接中继，恢复连接后自动获取额度"}
          </div>
        )}
        {quotaRefresh.error && view.sections.some(s => s.groups.length > 0) &&
          !view.sections.some(s => s.groups.some(g => g.emptyState === "missing")) && (
          <StatusText tone="danger" testId="quota-refresh-error" className="bosun-status-text--wrap">
            {quotaRefresh.error}
          </StatusText>
        )}
        {view.sections.map((section, index) => (
          <div
            key={section.runtime}
            data-testid={`quota-block:${section.runtime}`}
            className={`bosun-quota-section${index > 0 ? " bosun-quota-section--divided" : ""}`}
          >
            <div className="bosun-quota-section__header">
              <span className="bosun-quota-section__logo">
                <RuntimeLogo
                  runtime={section.runtime}
                  size={16}
                  testId={`quota-heading-logo:${section.runtime}`}
                />
              </span>
              <span className="bosun-quota-section__title">{section.title}</span>
              {section.updatedAt && (
                <StatusText tone="muted">{quotaUpdatedText(section.updatedAt, now)}</StatusText>
              )}
            </div>
            <div className="bosun-quota-section__groups">
              {section.groups.map(group => (
                <QuotaGroupBlock
                  key={group.key}
                  runtime={section.runtime}
                  brandColor={section.brandColor}
                  group={group}
                  multiMachine={view.multiMachine}
                  now={now}
                  quotaRefresh={quotaRefresh}
                  checking={checking}
                  {...(retry ? { onRetry: retry } : {})}
                  onRecheck={id => void recheck(id)}
                  onOpenTask={onOpenTask}
                />
              ))}
            </div>
          </div>
        ))}
      </div>

      <div className="bosun-quota-detail__footer">
        <span className="bosun-quota-detail__footnote">仅显示主力运行时</span>
        <QuotaSmallButton testId="quota-usage" label="打开用量页 →" variant="secondary" onClick={onOpenUsage} />
      </div>
    </div>
  );
}

/**
 * Verbatim port of `origin/main` `apps/client/src/store.ts` `refreshQuota` state machine:
 * - Delayed loading (>300ms), slow wait (>10s), cooldown (15s), exponential / rate-limit backoff,
 * - Automatic retry scheduling, auto-clearing error when fresher quota arrives or connection recovers.
 */
export function useQuotaRefresh(
  source: BosunDataSource,
  machines: readonly Machine[],
  connection: ConnectionState,
  nowFn: () => number = () => Date.now(),
): {
  quotaRefresh: QuotaRefreshState;
  refreshQuota: (options?: { manual?: boolean; machineId?: MachineId }) => Promise<boolean>;
} {
  const [quotaRefresh, setQuotaRefresh] = useState<QuotaRefreshState>(IDLE_QUOTA_REFRESH);
  const stateRef = useRef<QuotaRefreshState>(IDLE_QUOTA_REFRESH);
  stateRef.current = quotaRefresh;

  const sourceRef = useRef(source);
  sourceRef.current = source;
  const connectionRef = useRef(connection);
  connectionRef.current = connection;
  const nowRef = useRef(nowFn);
  nowRef.current = nowFn;

  const inFlightRef = useRef(false);
  const lastAutoAtRef = useRef(0);
  const disposedRef = useRef(false);
  const delayTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const slowTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const retryTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const prevDigestRef = useRef<string | null>(null);
  const prevOnlineIdsRef = useRef<Set<string>>(new Set());

  const clearTimers = useCallback(() => {
    clearTimeout(delayTimerRef.current);
    clearTimeout(slowTimerRef.current);
    clearTimeout(retryTimerRef.current);
    delayTimerRef.current = undefined;
    slowTimerRef.current = undefined;
    retryTimerRef.current = undefined;
  }, []);

  const clearQuotaError = useCallback(() => {
    clearTimeout(retryTimerRef.current);
    retryTimerRef.current = undefined;
    setQuotaRefresh(IDLE_QUOTA_REFRESH);
  }, []);

  useEffect(() => {
    disposedRef.current = false;
    return () => {
      disposedRef.current = true;
      clearTimers();
    };
  }, [clearTimers]);

  // Reset refresh state when switching data source (e.g., sign-out / account switch).
  useEffect(() => {
    clearTimers();
    inFlightRef.current = false;
    lastAutoAtRef.current = 0;
    prevDigestRef.current = null;
    prevOnlineIdsRef.current = new Set();
    setQuotaRefresh(IDLE_QUOTA_REFRESH);
  }, [source, clearTimers]);

  const scheduleAutoRetry = useCallback(
    (targetAt: number, machineId: MachineId | undefined, run: (opts: { manual: boolean; machineId?: MachineId }) => Promise<boolean>) => {
      clearTimeout(retryTimerRef.current);
      const delay = Math.max(1, targetAt - nowRef.current());
      retryTimerRef.current = setTimeout(() => {
        retryTimerRef.current = undefined;
        if (disposedRef.current || connectionRef.current !== "connected") return;
        const cur = stateRef.current;
        if (cur.nextRetryAt !== null && nowRef.current() < cur.nextRetryAt) {
          scheduleAutoRetry(cur.nextRetryAt, machineId, run);
          return;
        }
        void run({ manual: true, ...(machineId ? { machineId } : {}) });
      }, delay);
    },
    [],
  );

  const refreshQuota = useCallback(
    async (options?: { manual?: boolean; machineId?: MachineId }): Promise<boolean> => {
      if (disposedRef.current || inFlightRef.current) return false;
      const t = nowRef.current();
      const conn = connectionRef.current;
      if (conn !== "connected") {
        if (options?.manual) {
          setQuotaRefresh(prev => ({
            loading: false,
            phase: "error",
            error: quotaErrorText("disconnected"),
            nextRetryAt: null,
            failures: prev.failures,
          }));
        }
        return false;
      }
      const prev = stateRef.current;
      if (!options?.manual && lastAutoAtRef.current > 0 && t - lastAutoAtRef.current < QUOTA_REFRESH_COOLDOWN_MS) {
        return false;
      }
      // Strictly respect upstream rate-limit backoff until the retry window opens.
      if (prev.error === quotaErrorText("rate_limited") && prev.nextRetryAt !== null && t < prev.nextRetryAt) {
        if (!retryTimerRef.current) {
          scheduleAutoRetry(prev.nextRetryAt, options?.machineId, refreshQuota);
        }
        return false;
      }
      if (!options?.manual) lastAutoAtRef.current = t;
      inFlightRef.current = true;
      clearTimers();
      setQuotaRefresh({
        loading: true,
        phase: "idle",
        error: null,
        nextRetryAt: null,
        failures: prev.failures,
      });
      delayTimerRef.current = setTimeout(() => {
        if (!disposedRef.current && inFlightRef.current) {
          setQuotaRefresh(cur => (cur.loading && cur.phase === "idle" ? { ...cur, phase: "loading" } : cur));
        }
      }, LOADING_DELAY_MS);
      slowTimerRef.current = setTimeout(() => {
        if (!disposedRef.current && inFlightRef.current) {
          setQuotaRefresh(cur => (cur.loading ? { ...cur, phase: "slow" } : cur));
        }
      }, SLOW_WAIT_MS);
      try {
        await sourceRef.current.refreshUsage(options?.machineId);
        if (disposedRef.current) return false;
        setQuotaRefresh(IDLE_QUOTA_REFRESH);
        return true;
      } catch (error) {
        if (disposedRef.current) return false;
        const code = extractErrorCode(error);
        const rateLimited = code === "rate_limited";
        const failures = Math.min(6, prev.failures + 1);
        const retryMs = code === "busy" ? QUOTA_REFRESH_COOLDOWN_MS : quotaClientBackoffMs(failures, rateLimited);
        const shouldAutoRetry = code !== "offline" && code !== "disconnected";
        const retryAt = shouldAutoRetry ? nowRef.current() + retryMs : null;
        setQuotaRefresh({
          loading: false,
          phase: "error",
          error: quotaErrorText(code),
          nextRetryAt: retryAt,
          failures,
        });
        if (shouldAutoRetry && retryAt !== null) {
          scheduleAutoRetry(retryAt, options?.machineId, refreshQuota);
        }
        return false;
      } finally {
        inFlightRef.current = false;
        clearTimeout(delayTimerRef.current);
        clearTimeout(slowTimerRef.current);
        delayTimerRef.current = undefined;
        slowTimerRef.current = undefined;
      }
    },
    [clearTimers, scheduleAutoRetry],
  );

  // Auto-clear transient error when fresher quota arrives or an offline machine comes online.
  const digest = quotaObservationDigest(machines, nowFn());
  const onlineKey = machines
    .filter(m => m.online && !m.presenceUnknown)
    .map(m => m.id)
    .sort()
    .join(",");

  useEffect(() => {
    const prevDigest = prevDigestRef.current;
    prevDigestRef.current = digest;
    const nextOnline = new Set(onlineKey ? onlineKey.split(",") : []);
    let cameOnline = false;
    for (const id of nextOnline) {
      if (!prevOnlineIdsRef.current.has(id)) {
        cameOnline = true;
        break;
      }
    }
    prevOnlineIdsRef.current = nextOnline;

    const qr = stateRef.current;
    if (
      qr.phase === "error" &&
      ((prevDigest !== null && prevDigest !== digest && digest.length > 0) ||
        (cameOnline && (qr.error === quotaErrorText("offline") || qr.error === quotaErrorText("disconnected"))))
    ) {
      clearQuotaError();
    }
  }, [digest, onlineKey, clearQuotaError]);

  // Auto-clear error on relay reconnect (unless rate-limit backoff or machines still offline).
  useEffect(() => {
    if (connection !== "connected") return;
    const qr = stateRef.current;
    if (qr.phase !== "error") return;
    const rateLimited = qr.error === quotaErrorText("rate_limited");
    const stillOffline = qr.error === quotaErrorText("offline") && !onlineKey;
    if (!stillOffline && (!rateLimited || (qr.nextRetryAt !== null && nowRef.current() >= qr.nextRetryAt))) {
      clearQuotaError();
    }
  }, [connection, onlineKey, clearQuotaError]);

  return { quotaRefresh, refreshQuota };
}
