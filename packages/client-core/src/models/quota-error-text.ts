import type { RuntimeQuotaError } from "@bosun/identity";
import { pastClockText, resetText } from "./reset-time.ts";

export const QUOTA_ERROR_TEXT: Record<RuntimeQuotaError["reason"], string> = {
  network: "网络连接失败",
  timeout: "读取超时",
  failed: "命令行工具出错",
  unreadable: "返回的内容无法识别",
  stopped: "读取会消耗 token，已停止",
  outdated: "命令行工具版本太旧，更新后才能读取",
  rate_limited: "服务商限制了读取次数，稍后会自动重试",
};

/** What the person can do about it, or that Bosun does it. Empty when the reason says it already. */
export function quotaErrorStep(reason: RuntimeQuotaError["reason"], agent: string): string {
  switch (reason) {
    case "network":
    case "timeout": return "Bosun 会自动重试，也可以点刷新";
    case "failed": return `请在这台机器的终端里确认 ${agent} 能正常使用，再点刷新`;
    case "unreadable": return "请更新 Bosun 后再试";
    case "stopped": return `${agent} 更新到其他版本后会重新读取`;
    case "outdated":
    case "rate_limited": return "";
  }
}

/** When a refresh by hand is possible again, after one a moment ago. */
export function retryAtText(error: RuntimeQuotaError, now: number): string {
  return error.retryAt && error.retryAt > now ? `刚刚已刷新，${resetText(error.retryAt, now)} 后可再试` : "";
}

/** How old the numbers of a failed reading are, and why there are no newer ones. */
export function cachedQuotaText(error: RuntimeQuotaError, observedAt: number | null, now: number): string {
  const age = observedAt === null ? "更新时间未知" : `更新于 ${pastClockText(observedAt, now)}`;
  const retry = retryAtText(error, now);
  return `缓存数据，${age} · 刷新失败：${QUOTA_ERROR_TEXT[error.reason]}${retry && ` · ${retry}`}`;
}
