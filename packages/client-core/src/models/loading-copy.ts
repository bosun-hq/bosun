// Shared pure loading, timeout (>10s), error and auto-retry copy helpers.
// Zero UI imports so unit tests can verify every threshold and message directly.

export const LOADING_DELAY_MS = 300;
export const SLOW_WAIT_MS = 10_000;
export const QUOTA_REFRESH_COOLDOWN_MS = 15_000;
export const QUOTA_CLIENT_BACKOFF_MS = [5_000, 15_000, 60_000, 20 * 60_000, 40 * 60_000, 60 * 60_000] as const;

export type LoadPhase = "idle" | "loading" | "slow";

export interface QuotaRefreshState {
  loading: boolean;
  phase: LoadPhase | "error";
  error: string | null;
  nextRetryAt: number | null;
  failures: number;
}

export const IDLE_QUOTA_REFRESH: QuotaRefreshState = {
  loading: false,
  phase: "idle",
  error: null,
  nextRetryAt: null,
  failures: 0,
};

export function quotaClientBackoffMs(failures: number, rateLimited = false): number {
  const index = Math.max(1, Math.min(QUOTA_CLIENT_BACKOFF_MS.length, Math.trunc(failures))) - 1;
  const base = QUOTA_CLIENT_BACKOFF_MS[index]!;
  return rateLimited ? Math.max(60_000, base) : base;
}

/** Human-readable next automatic retry countdown, or "" when no future retry is scheduled. */
export function retryCountdownText(nextRetryAt: number | null | undefined, now: number): string {
  if (nextRetryAt == null || !Number.isFinite(nextRetryAt) || !Number.isFinite(now)) return "";
  const remainingMs = nextRetryAt - now;
  if (remainingMs <= 0) return "";
  const seconds = Math.ceil(remainingMs / 1_000);
  if (seconds < 60) return `将于 ${seconds} 秒后自动重试`;
  const minutes = Math.ceil(seconds / 60);
  if (minutes < 60) return `将于 ${minutes} 分钟后自动重试`;
  const hours = Math.ceil(minutes / 60);
  return `将于 ${hours} 小时后自动重试`;
}

export function quotaErrorText(code: string | null | undefined): string {
  switch (code) {
    case "rate_limited":
      return "上游请求受限，请稍后再试";
    case "busy":
      return "刚刚已刷新，请稍后再试";
    case "offline":
      return "机器离线，上线后自动获取额度";
    case "disconnected":
      return "未连接中继，恢复连接后自动获取额度";
    default:
      return "获取额度失败，请重试";
  }
}

/** The words for a refresh that failed, whatever was thrown. */
export function refreshFailureText(error: unknown): string {
  const code = (error as { code?: unknown } | null | undefined)?.code;
  return quotaErrorText(typeof code === "string" ? code : null);
}

export interface QuotaGapDisplay {
  text: string;
  loading: boolean;
  slow: boolean;
  retryable: boolean;
  retryIn: string;
}

/** Formats a missing-quota runtime row without ever displaying 「未知」 for loading or failure states. */
export function quotaGapMessage(
  state: "logged_out" | "login_unknown" | "no_figures",
  refresh?: Partial<QuotaRefreshState>,
  now = Date.now(),
): QuotaGapDisplay {
  if (state === "logged_out") {
    return { text: "未登录", loading: false, slow: false, retryable: false, retryIn: "" };
  }
  if (refresh?.loading) {
    const slow = refresh.phase === "slow";
    return {
      text: slow ? "正在等待机器返回额度，已超过 10 秒…" : "正在获取额度…",
      loading: true,
      slow,
      retryable: false,
      retryIn: "",
    };
  }
  if (refresh?.error) {
    const retryIn = retryCountdownText(refresh.nextRetryAt, now);
    return {
      text: retryIn ? `${refresh.error} · ${retryIn}` : refresh.error,
      loading: false,
      slow: false,
      retryable: true,
      retryIn,
    };
  }
  if (state === "login_unknown") {
    return { text: "未能确认登录状态", loading: false, slow: false, retryable: true, retryIn: "" };
  }
  return { text: "暂未获取到额度数据", loading: false, slow: false, retryable: true, retryIn: "" };
}

/** Compact StatusBar label for an account that has no reported quota figures yet. */
export function statusBarQuotaFallback(
  refresh?: Partial<QuotaRefreshState>,
  options?: { compact?: boolean; now?: number },
): string {
  if (refresh?.loading) {
    if (options?.compact) return refresh.phase === "slow" ? "等待额度…" : "获取额度…";
    return refresh.phase === "slow" ? "正在等待机器返回额度…" : "正在获取额度…";
  }
  if (refresh?.error) {
    if (options?.compact) return "额度获取失败";
    const retryIn = retryCountdownText(refresh.nextRetryAt, options?.now ?? Date.now());
    return retryIn ? `${refresh.error} · ${retryIn}` : refresh.error;
  }
  return "机器还没有返回额度";
}
