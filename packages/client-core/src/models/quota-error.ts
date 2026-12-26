// What the person reads when an agent's quota could not be refreshed.
import { QUOTA_ERROR_TEXT, quotaErrorStep, retryAtText } from "./quota-error-text.ts";
import { extractRuntimeQuotaGroups } from "./quota-view-model.ts";
import { pastClockText } from "./reset-time.ts";
import { runtimeBlock } from "./runtime-setup.ts";
import { isVisibleRuntime, runtimeById } from "./runtime-visibility.ts";
import { isUsageAllowed } from "./usage-history.ts";
import type { Machine, RuntimeLabel } from "../types.ts";

export interface QuotaFailure {
  text: string;
  /** Older numbers are still shown. */
  cached: boolean;
}

/** One line for each agent whose quota could not be read, or that needs a sign-in for it. */
export function quotaFailures(machines: readonly Machine[], now: number, only?: RuntimeLabel | null): QuotaFailure[] {
  return machines.filter(machine => machine.online && !machine.presenceUnknown).flatMap(machine =>
    (machine.runtimes ?? []).flatMap<QuotaFailure>(runtime => {
      const meta = runtimeById(runtime.id);
      if (!meta?.liveQuota || !isVisibleRuntime(runtime.id) || (only && meta.label !== only)) return [];
      if (machine.disabledRuntimes?.includes(runtime.id) || !isUsageAllowed(machine, runtime.id)) return [];
      const who = `“${machine.name}”的 ${meta.label}`;
      if (runtime.login === "logged_out") return [{ text: `${who} 未登录，请在这台机器上重新登录。`, cached: false }];
      // Nothing else on the usage pages names an agent that Bosun stopped.
      const block = runtime.buildState || !runtime.quotaError ? runtimeBlock(runtime, machine.name) : undefined;
      if (block) return [{ text: `没有 ${meta.label} 的额度：${block}`, cached: false }];
      if (!runtime.quotaError) return [];
      const why = `${who} 额度刷新失败：${QUOTA_ERROR_TEXT[runtime.quotaError.reason]}`;
      const retry = retryAtText(runtime.quotaError, now);
      const later = [quotaErrorStep(runtime.quotaError.reason, meta.label), retry].filter(Boolean).map(text => `${text}。`).join("");
      const shown = extractRuntimeQuotaGroups(machine, runtime, now).filter(group => group.quotaError).flatMap(group => group.windows);
      if (!shown.length) return [{ text: `${why}。${later}`, cached: false }];
      const times = shown.flatMap(window => window.observedAt ?? []);
      return [{ text: `${why}。显示的是${times.length ? ` ${pastClockText(Math.min(...times), now)} 的` : ""}缓存数据。${later}`, cached: true }];
    }));
}

/** Why no quota at all can be shown, as far as the machines tell. */
export function quotaEmptyText(machines: readonly Machine[], only?: RuntimeLabel | null): string {
  const reachable = machines.filter(machine => machine.online && !machine.presenceUnknown);
  const names = (list: readonly Machine[]) => list.map(machine => `“${machine.name}”`).join("、");
  if (machines.length && machines.every(machine => !machine.online && !machine.presenceUnknown)) return `暂无额度数据：${names(machines)} 离线，上线后才能读取。`;
  const wanted = (id: string) => {
    const meta = runtimeById(id);
    return !!meta?.liveQuota && isVisibleRuntime(id) && (!only || meta.label === only);
  };
  if (reachable.length && !reachable.some(machine => (machine.runtimes ?? []).some(runtime => wanted(runtime.id)))) {
    return `暂无额度数据：${names(reachable)} 上没有找到${only ? ` ${only}` : "可以读取额度的 agent"}。`;
  }
  return "暂无额度数据。";
}
