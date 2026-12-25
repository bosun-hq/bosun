import { isLowRemaining, type Machine, type QuotaGap, type QuotaLimitItem } from "@bosun/client-core";

export const isLow = (limit: QuotaLimitItem) => limit.kind === "percent" && isLowRemaining((limit.remainingPct ?? 100) / 100, limit.limited);

export interface LimitWindow {
  key: string;
  label: string;
  /** One for each account, or for each machine that names no account. */
  bars: QuotaLimitItem[];
  /** The mean share that is left, for windows that count in percent. */
  remaining: number | null;
  limited: boolean;
}

export interface LimitGroup {
  runtime: string;
  runtimeId?: QuotaLimitItem["runtimeId"];
  windows: LimitWindow[];
  gaps: QuotaGap[];
  meta: string;
}

/** The windows of each agent with the ones that run out first at the top. `limits` come in that order. */
export function limitGroups(limits: readonly QuotaLimitItem[], gaps: readonly QuotaGap[]): LimitGroup[] {
  const groups = new Map<string, LimitGroup>();
  const groupOf = (runtime: string) => {
    const group = groups.get(runtime) ?? { runtime, windows: [], gaps: [], meta: "" };
    groups.set(runtime, group);
    return group;
  };
  for (const limit of limits) {
    const group = groupOf(limit.runtime);
    group.runtimeId ??= limit.runtimeId;
    const key = `${limit.windowLabel}:${limit.kind}`;
    let window = group.windows.find(entry => entry.key === key);
    if (!window) group.windows.push(window = { key, label: limit.windowLabel, bars: [], remaining: null, limited: false });
    window.bars.push(limit);
  }
  for (const gap of gaps) groupOf(gap.runtime).gaps.push(gap);
  for (const group of groups.values()) {
    for (const window of group.windows) {
      const shares = window.bars.filter(bar => bar.kind === "percent").map(bar => (bar.limited ? 0 : bar.remainingPct ?? 0));
      window.remaining = shares.length ? Math.round(shares.reduce((sum, share) => sum + share, 0) / shares.length) : null;
      window.limited = window.bars.some(bar => bar.limited);
    }
    group.meta = groupMeta(group);
  }
  return [...groups.values()];
}

function groupMeta({ windows }: LimitGroup): string {
  const bars = windows.flatMap(window => window.bars);
  const accounts = new Set(bars.flatMap(bar => bar.account ?? []));
  if (accounts.size === 0) return windows.length ? `${windows.length} 个窗口` : "";
  const machines = new Set(bars.flatMap(bar => bar.machineName.split("、")));
  return machines.size > accounts.size ? `${machines.size} 台机器共用 ${accounts.size} 个账号` : `${accounts.size} 个账号`;
}

/** Machines that cannot say anything now and have no older reading on the page. */
export const silentMachines = (machines: readonly Machine[], limits: readonly QuotaLimitItem[]) =>
  machines.filter(machine => (!machine.online || machine.presenceUnknown) && !limits.some(limit => limit.machineId === machine.id));
