import { runtimeLimitIsCurrent, type RuntimeLimitSummary, type RuntimeSummary } from "@bosun/identity";
import { EXPERIMENTAL_RUNTIMES, EXPERIMENTAL_TAG, runtimeById, runtimeNames } from "./runtime-registry";

/** Runtimes offered as experimental: every place that names a runtime for a choice marks them. */
export { EXPERIMENTAL_RUNTIMES, EXPERIMENTAL_TAG, runtimeNames };
/** A runtime label with its experimental tag where it has one ("Antigravity · 实验性"). */
export const runtimeTitle = (label: string): string => EXPERIMENTAL_RUNTIMES.has(label) ? `${label} · ${EXPERIMENTAL_TAG}` : label;

const loginLabels = {
  logged_in: "已登录", logged_out: "未登录", unknown: undefined,
} as const satisfies Record<RuntimeSummary["login"], string | undefined>;

export const runtimeLoginLabel = (runtime: RuntimeSummary) =>
  runtime.apiKeyAuth ? "API 密钥授权" : loginLabels[runtime.login];

export const windowLabels: Record<RuntimeLimitSummary["window"], string> = {
  five_hour: "5 小时额度", weekly: "每周额度", primary: "主要额度", secondary: "次要额度", unknown: "额度",
};

export function runtimeDetails(runtime: RuntimeSummary): string {
  const version = runtime.version ?? "版本未知";
  const accounts = runtime.accountCount === null ? "账号数未知" : `${runtime.accountCount} 个账号`;
  return `${version} · ${runtimeLoginLabel(runtime) ?? "登录状态未知"} · ${accounts}`;
}

export function runtimeHealth(runtime: RuntimeSummary): string {
  return runtime.healthy === undefined ? "健康状态未知" : runtime.healthy ? "健康检查通过" : "健康检查未通过";
}

export function runtimePrivacy(runtime: RuntimeSummary): string[] {
  if (!runtimeById(runtime.id)?.settings.privacy) return [];
  const state = (enabled: boolean | undefined) => enabled === undefined ? "未知" : enabled ? "已启用" : "已关闭";
  return [
    `会话日志上传 · ${state(runtime.privacy?.sessionLogUpload)}`,
    `遥测 · ${state(runtime.privacy?.telemetry)}`,
  ];
}

export function runtimeQuota(runtime: RuntimeSummary, now: number): string[] {
  const windows = runtime.limits.flatMap(limit => {
    if (!runtimeLimitIsCurrent(limit, now)) return [];
    const status = limit.limited ? "已达上限" :
      limit.remaining === null ? "暂未获取剩余额度" : `剩余 ${Math.round(limit.remaining * 100)}%`;
    return [`${windowLabels[limit.window]} · ${status}`];
  });
  return windows.length ? windows : ["暂未获取到额度数据"];
}
