// The Usage-Limits board: one block per runtime, one row per window, one bar per account. The same
// account reported by several machines is one bar (its newest observation). Accounts are numbered
// 账号 1, 账号 2 per runtime in the order of their synced ids, never shown by id; the 所有账号 filter uses
// the same numbers (`accountLabels`). Pure, so it runs under `nsh test`.
import type { RuntimeLimitSummary } from "@bosun/identity";
import { runtimeNames } from "./runtime-labels";
import type { Machine, Runtime } from "./types";
import type { MachineQuota } from "./usage-quota";

export type QuotaBarRow = { key: string; label: string; window: string; limit: RuntimeLimitSummary };
export type QuotaWindow = {
  key: string;
  bars: QuotaBarRow[];
  /** The mean remaining share over the accounts that have one; a limited account counts as 0. Null when no account has a figure. */
  remaining: number | null;
  /** At least one account has reached this limit. */
  limited: boolean;
};
/** A machine that reports the runtime but no current window for it (logged out, login unknown, no figures). */
export type QuotaGap = { machine: string; state: "logged_out" | "login_unknown" | "no_figures" };
export type RuntimeQuotaGroup = {
  runtime: Runtime;
  /** Machines that contribute at least one figure; gaps are not counted. */
  machines: string[];
  /** What the machines report (`accountCount`), never fewer than the listed accounts that have figures; 0 when nothing says (older writers). */
  accounts: number;
  /** The runtime's only account is reported by several machines ("3 台机器共用 1 个账号"). */
  shared: boolean;
  windows: QuotaWindow[];
  gaps: QuotaGap[];
};

const WINDOW_ORDER = ["five_hour", "weekly", "primary", "secondary"];
const rank = (window: string) => { const i = WINDOW_ORDER.indexOf(window); return i < 0 ? WINDOW_ORDER.length : i; };

// A limited account always outranks a measured zero. Never let a mean hide an exhausted account.
// Match the status bar when a source derives its remaining share from 85% used.
export const LOW_REMAINING = 1 - 0.85;
export function quotaPriority(row: Pick<RuntimeLimitSummary, "remaining" | "limited">): number {
  return row.limited ? -1 : row.remaining ?? Infinity;
}
export function leastRemaining(window?: QuotaWindow): number {
  return window ? Math.min(...window.bars.map(bar => quotaPriority(bar.limit))) : Infinity;
}

/** Per runtime, the synced account ids in sorted order: 账号 1 is the first. Built from every machine, filtered or not. */
export function accountNumbers(machines: readonly Pick<Machine, "usage">[]): Map<string, { runtime: Runtime; n: number }> {
  const ids = new Map<Runtime, Set<string>>();
  for (const machine of machines) for (const account of machine.usage?.accounts ?? []) {
    const runtime = runtimeNames[account.runtime];
    ids.set(runtime, (ids.get(runtime) ?? new Set()).add(account.id));
  }
  const numbers = new Map<string, { runtime: Runtime; n: number }>();
  for (const [runtime, set] of ids) [...set].sort().forEach((id, index) => numbers.set(id, { runtime, n: index + 1 }));
  return numbers;
}

/** The label the 所有账号 filter uses: the same number as the bar, with the runtime when several runtimes have accounts. */
export function accountLabels(machines: readonly Pick<Machine, "usage">[]): (id: string) => string {
  const numbers = accountNumbers(machines);
  const several = new Set([...numbers.values()].map(entry => entry.runtime)).size > 1;
  return id => {
    const entry = numbers.get(id);
    return entry ? `${several ? `${entry.runtime} · ` : ""}账号 ${entry.n}` : "账号";
  };
}

export function quotaGroups(machines: readonly MachineQuota[], order: readonly Runtime[], numbers?: ReadonlyMap<string, { n: number }>): RuntimeQuotaGroup[] {
  const groups: RuntimeQuotaGroup[] = [];
  for (const runtime of order) {
    const gaps: QuotaGap[] = [];
    // account id -> window -> newest observation, and the machines that reported the account.
    const observed = new Map<string, Map<string, RuntimeLimitSummary>>();
    const reporters = new Map<string, Set<string>>();
    // Active-account windows of older writers: kept per machine, drawn only when no machine lists accounts for this runtime
    // (a listing writer already includes its active account, so a second bar would count it twice).
    const active = new Map<string, { name: string; windows: RuntimeLimitSummary[] }>();
    const counts: number[] = [];
    const keep = (key: string, machine: string, limit: RuntimeLimitSummary) => {
      const byWindow = observed.get(key) ?? new Map<string, RuntimeLimitSummary>();
      const seen = byWindow.get(limit.window);
      if (!seen || (limit.observedAt ?? 0) >= (seen.observedAt ?? 0)) byWindow.set(limit.window, limit);
      observed.set(key, byWindow);
      reporters.set(key, (reporters.get(key) ?? new Set()).add(machine));
    };
    for (const machine of machines) {
      if (machine.state !== "reported") continue;
      for (const entry of machine.runtimes.filter(row => row.runtime === runtime)) {
        if (entry.accountCount !== null) counts.push(entry.accountCount);
        let any = false;
        for (const account of entry.accounts ?? []) {
          for (const limit of account.windows) { keep(account.id, machine.name, limit); any = true; }
        }
        if (entry.windows.length) { active.set(machine.id, { name: machine.name, windows: entry.windows }); any = true; }
        if (!any) gaps.push({ machine: machine.name, state: entry.login === "logged_out" ? "logged_out" : entry.login === "unknown" ? "login_unknown" : "no_figures" });
      }
    }
    if (!machines.some(machine => machine.state === "reported" && machine.runtimes.some(row => row.runtime === runtime))) continue;
    // Without a listing the bars are the machines' own active accounts: labelled by machine, never numbered or counted as accounts.
    const byMachine = observed.size === 0;
    const machineNames = new Map<string, string>();
    if (byMachine) for (const [id, entry] of active) {
      machineNames.set(`machine:${id}`, entry.name);
      for (const limit of entry.windows) keep(`machine:${id}`, entry.name, limit);
    }
    const keys = [...observed.keys()].sort();
    const label = (key: string, index: number) => machineNames.get(key) ?? `账号 ${numbers?.get(key)?.n ?? index + 1}`;
    const windows = [...new Set(keys.flatMap(key => [...observed.get(key)!.keys()]))].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
    const rows: QuotaWindow[] = windows.map(window => {
      const bars = keys.flatMap((key, index) => {
        const limit = observed.get(key)!.get(window);
        return limit ? [{ key, label: label(key, index), window, limit }] : [];
      });
      bars.sort((a, b) => a.label.localeCompare(b.label, "zh", { numeric: true }));
      const known = bars.flatMap(bar => bar.limit.limited ? [0] : bar.limit.remaining === null ? [] : [bar.limit.remaining]);
      return { key: window, bars, remaining: known.length ? known.reduce((a, b) => a + b, 0) / known.length : null, limited: bars.some(bar => bar.limit.limited) };
    });
    // Ascending minimum puts every warning (<= 15%) ahead of healthy windows.
    // Stable ties retain the board's window order and the runtime registry order.
    rows.sort((a, b) => leastRemaining(a) - leastRemaining(b));
    const contributing = new Set([...reporters.values()].flatMap(set => [...set]));
    const accounts = Math.max(byMachine ? 0 : keys.length, ...counts);
    const shared = !byMachine && accounts === 1 && keys.length === 1 && (reporters.get(keys[0]!)?.size ?? 0) > 1;
    groups.push({ runtime, machines: [...contributing], accounts, shared, windows: rows, gaps });
  }
  return groups.filter(group => group.windows.length > 0 || group.gaps.length > 0)
    .sort((a, b) => leastRemaining(a.windows[0]) - leastRemaining(b.windows[0]));
}
