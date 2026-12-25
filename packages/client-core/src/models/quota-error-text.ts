import type { RuntimeQuotaError } from "@bosun/identity";
import { pastClockText } from "./reset-time.ts";

export const QUOTA_ERROR_TEXT: Record<RuntimeQuotaError["reason"], string> = {
  network: "网络连接失败",
  timeout: "读取超时",
  failed: "命令行工具出错",
  unreadable: "返回的内容无法识别",
  stopped: "读取会消耗 token，已停止",
};

/** How old the numbers of a failed reading are, and why there are no newer ones. */
export function cachedQuotaText(error: RuntimeQuotaError, observedAt: number | null, now: number): string {
  const age = observedAt === null ? "更新时间未知" : `更新于 ${pastClockText(observedAt, now)}`;
  return `缓存数据，${age} · 刷新失败：${QUOTA_ERROR_TEXT[error.reason]}`;
}
