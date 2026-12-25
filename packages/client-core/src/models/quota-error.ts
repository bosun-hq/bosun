// What the person reads when an agent's quota could not be refreshed.
import { QUOTA_ERROR_TEXT } from "./quota-error-text.ts";
import { extractRuntimeQuotaGroups } from "./quota-view-model.ts";
import { pastClockText } from "./reset-time.ts";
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
      if (!runtime.quotaError) return [];
      const why = `${who} 额度刷新失败：${QUOTA_ERROR_TEXT[runtime.quotaError.reason]}`;
      const shown = extractRuntimeQuotaGroups(machine, runtime, now).filter(group => group.quotaError).flatMap(group => group.windows);
      if (!shown.length) return [{ text: `${why}。`, cached: false }];
      const times = shown.flatMap(window => window.observedAt ?? []);
      return [{ text: `${why}。显示的是${times.length ? ` ${pastClockText(Math.min(...times), now)} 的` : ""}缓存数据。`, cached: true }];
    }));
}
