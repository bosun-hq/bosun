import { runtimeLimitIsCurrent, USAGE_CLOCK_SKEW_MS, type RuntimeLimitSummary, type RuntimeQuotaGroup } from "@bosun/identity";
import { runtimeNames } from "./runtime-labels";
import type { ConnectionState, Machine, Runtime } from "./types";
import type { UsageFilter } from "./usageModel";
import { isVisibleRuntime, runtimeById } from "./runtime-registry";

export type RuntimeQuota = {
  runtime: Runtime;
  accountCount: number | null;
  login: "logged_in" | "logged_out" | "unknown";
  windows: RuntimeLimitSummary[];
  accounts?: { id: string; windows: RuntimeLimitSummary[] }[];
  quotaGroups?: RuntimeQuotaGroup[];
  /** Optional account-key-scoped physical log source id (`logsrc_*`) for host-level reporter dedup. */
  sourceId?: string;
};

export type MachineQuota = Pick<Machine, "id" | "name"> & (
  | { state: "offline" | "presence_unknown" | "inventory_unknown" | "no_runtime"; runtimes?: never }
  | { state: "reported"; runtimes: RuntimeQuota[] }
);

/** Keep quota separate per machine and account. Older writers supply only active-account windows. */
export function usageQuota(
  machines: readonly Machine[], connection: ConnectionState, filter: UsageFilter, now: number,
  activeOnly = false,
): MachineQuota[] {
  return machines.filter(machine => !filter.machineId || filter.machineId === machine.id).map(machine => {
    const { id, name, online, presenceUnknown, runtimes } = machine;
    if (connection !== "connected" || presenceUnknown) return { id, name, state: "presence_unknown" };
    if (!online) return { id, name, state: "offline" };
    if (runtimes == null) return { id, name, state: "inventory_unknown" };
    let hasNativeQuota = false;
    const reported = runtimes.flatMap<RuntimeQuota>(({ id: runtimeId, accountCount, login, limits, quotaGroups: rawQuotaGroups, nativeUsage }) => {
      if (!isVisibleRuntime(runtimeId)) return [];
      const runtime = runtimeNames[runtimeId];
      if (machine.machineSettings?.runtimePreferences?.disabled.includes(runtimeId)) return [];
      if (filter.runtime && filter.runtime !== runtime) return [];
      const accounts = (activeOnly || login !== "logged_in" ? [] : machine.usage?.accounts ?? []).filter(account => account.runtime === runtimeId &&
        (!filter.account || account.id === filter.account)).map(({ id, windows }) => ({
        id,
        windows: windows.filter(window => window.observedAt <= now && runtimeLimitIsCurrent(window, now)),
      }));
      const currentQuotaGroups = login === "logged_in" && !filter.account
        ? (rawQuotaGroups ?? []).flatMap<RuntimeQuotaGroup>(group => {
            const valid = group.windows.filter(window =>
              (window.observedAt === undefined || window.observedAt <= now + USAGE_CLOCK_SKEW_MS) &&
              runtimeLimitIsCurrent(window, now));
            return valid.length > 0 ? [{ ...group, windows: valid }] : [];
          })
        : [];
      const windows = login === "logged_in" && !filter.account && !accounts.some(account => account.windows.length)
        ? limits.filter(limit => (limit.observedAt === undefined || limit.observedAt <= now) && runtimeLimitIsCurrent(limit, now)) : [];
      const hasCurrentNativePercent = login === "logged_in" && (nativeUsage ?? []).some(item =>
        item.unit === "%" &&
        Number.isFinite(item.value) && item.value >= 0 && item.value <= 100 &&
        item.at <= now + USAGE_CLOCK_SKEW_MS &&
        runtimeLimitIsCurrent({ resetAt: item.resetAt ?? null, observedAt: item.at }, now));
      if (!activeOnly && !filter.account && !windows.length && !accounts.some(a => a.windows.length) &&
          !currentQuotaGroups.length && hasCurrentNativePercent) {
        hasNativeQuota = true;
        return [];
      }
      const rawSource = (machine.usage?.sources as Partial<Record<string, string>> | undefined)?.[runtimeId];
      const sourceId = typeof rawSource === "string" ? rawSource : undefined;
      const extra = {
        ...(currentQuotaGroups.length > 0 && { quotaGroups: currentQuotaGroups }),
        ...(sourceId && { sourceId }),
      };
      if (accounts.length) return [{ runtime, accountCount, login, windows, accounts, ...extra }];
      return filter.account ? [] : [{ runtime, accountCount, login, windows, ...extra }];
    });
    return reported.length || hasNativeQuota ? { id, name, state: "reported", runtimes: reported } : { id, name, state: "no_runtime" };
  });
}

/** True when at least one online machine has a logged-in visible quota-bearing runtime without current quota windows. */
export function hasMissingLiveQuota(machines: readonly Machine[], now: number): boolean {
  for (const machine of machines) {
    if (!machine.online || machine.presenceUnknown || machine.runtimes == null) continue;
    for (const runtime of machine.runtimes) {
      if (!isVisibleRuntime(runtime.id)) continue;
      if (machine.machineSettings?.runtimePreferences?.disabled.includes(runtime.id)) continue;
      if (!runtimeById(runtime.id)?.usage.liveQuota || runtime.login !== "logged_in") continue;
      const hasRuntimeWindow = runtime.limits.some(limit =>
        (limit.observedAt === undefined || limit.observedAt <= now) && runtimeLimitIsCurrent(limit, now));
      const hasAccountWindow = (machine.usage?.accounts ?? []).some(account =>
        account.runtime === runtime.id &&
        account.windows.some(window => window.observedAt <= now && runtimeLimitIsCurrent(window, now)));
      const hasGroupWindow = (runtime.quotaGroups ?? []).some(group =>
        group.windows.some(window =>
          (window.observedAt === undefined || window.observedAt <= now + USAGE_CLOCK_SKEW_MS) &&
          runtimeLimitIsCurrent(window, now)));
      const hasNativePercent = (runtime.nativeUsage ?? []).some(item =>
        item.unit === "%" &&
        Number.isFinite(item.value) && item.value >= 0 && item.value <= 100 &&
        item.at <= now + USAGE_CLOCK_SKEW_MS &&
        runtimeLimitIsCurrent({ resetAt: item.resetAt ?? null, observedAt: item.at }, now));
      if (!hasRuntimeWindow && !hasAccountWindow && !hasGroupWindow && !hasNativePercent) return true;
    }
  }
  return false;
}

/** Snapshot of current quota observation timestamps per online machine/runtime/account for detecting freshly arrived quota. */
export function quotaObservationDigest(machines: readonly Machine[], now: number): Map<string, number> {
  const digest = new Map<string, number>();
  const note = (key: string, observedAt: number) => {
    const prev = digest.get(key);
    if (prev === undefined || observedAt > prev) digest.set(key, observedAt);
  };
  for (const machine of machines) {
    if (!machine.online || machine.presenceUnknown) continue;
    for (const runtime of machine.runtimes ?? []) {
      if (!isVisibleRuntime(runtime.id)) continue;
      if (machine.machineSettings?.runtimePreferences?.disabled.includes(runtime.id)) continue;
      for (const limit of runtime.limits) {
        if ((limit.observedAt === undefined || limit.observedAt <= now) && runtimeLimitIsCurrent(limit, now)) {
          note(`${machine.id}:${runtime.id}`, limit.observedAt ?? 0);
        }
      }
      for (const group of runtime.quotaGroups ?? []) {
        for (const window of group.windows) {
          if ((window.observedAt === undefined || window.observedAt <= now + USAGE_CLOCK_SKEW_MS) &&
              runtimeLimitIsCurrent(window, now)) {
            note(`${machine.id}:${runtime.id}:group:${group.key}`, window.observedAt ?? 0);
          }
        }
      }
      for (const item of runtime.nativeUsage ?? []) {
        if (item.unit === "%" &&
            Number.isFinite(item.value) && item.value >= 0 && item.value <= 100 &&
            item.at <= now + USAGE_CLOCK_SKEW_MS &&
            runtimeLimitIsCurrent({ resetAt: item.resetAt ?? null, observedAt: item.at }, now)) {
          note(`${machine.id}:${runtime.id}:native:${item.label}`, item.at);
        }
      }
    }
    for (const account of machine.usage?.accounts ?? []) {
      if (!isVisibleRuntime(account.runtime)) continue;
      if (machine.machineSettings?.runtimePreferences?.disabled.includes(account.runtime)) continue;
      for (const window of account.windows) {
        if (window.observedAt <= now && runtimeLimitIsCurrent(window, now)) {
          note(`${machine.id}:${account.runtime}:${account.id}`, window.observedAt);
        }
      }
    }
  }
  return digest;
}

/** True when `next` introduces a newly populated quota series or strictly newer observation timestamp than `prev`. */
export function hasFresherQuota(prev: ReadonlyMap<string, number>, next: ReadonlyMap<string, number>): boolean {
  for (const [key, observedAt] of next) {
    const earlier = prev.get(key);
    if (earlier === undefined || observedAt > earlier) return true;
  }
  return false;
}
