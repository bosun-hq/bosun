import { runtimeLimitIsCurrent, type RuntimeLimitSummary } from "@bosun/identity";
import { runtimeNames } from "./runtime-labels";
import type { ConnectionState, Machine, Runtime } from "./types";
import type { UsageFilter } from "./usageModel";
import { runtimeById } from "./runtime-registry";

export type RuntimeQuota = {
  runtime: Runtime;
  accountCount: number | null;
  login: "logged_in" | "logged_out" | "unknown";
  windows: RuntimeLimitSummary[];
  accounts?: { id: string; windows: RuntimeLimitSummary[] }[];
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
    const reported = runtimes.flatMap<RuntimeQuota>(({ id: runtimeId, accountCount, login, limits, nativeUsage }) => {
      const runtime = runtimeNames[runtimeId];
      if (machine.machineSettings?.runtimePreferences?.disabled.includes(runtimeId)) return [];
      if (filter.runtime && filter.runtime !== runtime) return [];
      const accounts = (activeOnly ? [] : machine.usage?.accounts ?? []).filter(account => account.runtime === runtimeId &&
        (!filter.account || account.id === filter.account)).map(({ id, windows }) => ({
        id,
        windows: windows.filter(window => window.observedAt <= now && runtimeLimitIsCurrent(window, now)),
      }));
      const windows = login === "logged_in" && !filter.account && !accounts.some(account => account.windows.length)
        ? limits.filter(limit => (limit.observedAt === undefined || limit.observedAt <= now) && runtimeLimitIsCurrent(limit, now)) : [];
      if (!activeOnly && !filter.account && !windows.length && !accounts.some(a => a.windows.length) &&
          nativeUsage?.some(reading => reading.unit === "%")) {
        hasNativeQuota = true;
        return [];
      }
      if (accounts.length) return [{ runtime, accountCount, login, windows, accounts }];
      return filter.account ? [] : [{ runtime, accountCount, login, windows }];
    });
    return reported.length || hasNativeQuota ? { id, name, state: "reported", runtimes: reported } : { id, name, state: "no_runtime" };
  });
}

/** True when at least one online machine has a logged-in quota-bearing runtime (Claude/Codex) without current quota windows. */
export function hasMissingLiveQuota(machines: readonly Machine[], now: number): boolean {
  for (const machine of machines) {
    if (!machine.online || machine.presenceUnknown || machine.runtimes == null) continue;
    for (const runtime of machine.runtimes) {
      if (!runtimeById(runtime.id)?.usage.liveQuota || runtime.login !== "logged_in") continue;
      const hasRuntimeWindow = runtime.limits.some(limit =>
        (limit.observedAt === undefined || limit.observedAt <= now) && runtimeLimitIsCurrent(limit, now));
      const hasAccountWindow = (machine.usage?.accounts ?? []).some(account =>
        account.runtime === runtime.id &&
        account.windows.some(window => window.observedAt <= now && runtimeLimitIsCurrent(window, now)));
      if (!hasRuntimeWindow && !hasAccountWindow) return true;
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
      for (const limit of runtime.limits) {
        if ((limit.observedAt === undefined || limit.observedAt <= now) && runtimeLimitIsCurrent(limit, now)) {
          note(`${machine.id}:${runtime.id}`, limit.observedAt ?? 0);
        }
      }
    }
    for (const account of machine.usage?.accounts ?? []) {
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
