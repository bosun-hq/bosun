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
