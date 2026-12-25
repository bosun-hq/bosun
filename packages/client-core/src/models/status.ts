// StatusBar readings, duration/reset formatting, and responsive density/slot math
// ported verbatim from `apps/client/src/data/status.ts` (origin/main b57ea271).
import { runtimeLimitIsCurrent, USAGE_CLOCK_SKEW_MS, USAGE_STALE_MS, type RuntimeSummary } from "@bosun/identity";
import { compactNumber, formatMoney } from "./format.ts";
import { formatLimitReset } from "./limit-reset.ts";
import {
  hasCurrentQuotaGroups,
  isLowRemaining,
  isWindowCurrent,
  shortWindowLabel,
  type PopoverFallbackAccount,
  type QuotaWindowKind,
} from "./quota-view-model.ts";
import { pastClockText, resetText } from "./reset-time.ts";
import {
  isVisibleRuntime,
  isVisibleRuntimeLabel,
  runtimeById,
  runtimeByLabel,
  VISIBLE_RUNTIMES,
  visibleMachineRuntimes,
} from "./runtime-visibility.ts";
import { isUsageAllowed } from "./usage-history.ts";
import type { Machine, MachineId, RuntimeLabel, ThreadSnapshot } from "../types.ts";

export interface StatusWindow {
  window: QuotaWindowKind;
  used: number | null;
  resetAt: number | null;
  observedAt?: number;
  lengthMin: number;
}

export interface StatusAccount extends PopoverFallbackAccount {
  spentToday?: string;
}

export function limitedDisplayReset(
  windows: readonly { limited: boolean; resetAt: number | null }[],
  now?: number,
): number | null {
  const known = windows.flatMap(window =>
    window.limited && window.resetAt !== null && (now === undefined || window.resetAt > now) ? [window.resetAt] : [],
  );
  return known.length ? Math.max(...known) : null;
}

export const limitedResetAt = (limited: NonNullable<StatusAccount["limited"]>): number | null =>
  limited.displayResetAt !== undefined && limited.displayResetAt !== null ? limited.displayResetAt : limited.resetAt;

/** A reading older than USAGE_STALE_MS, or so far ahead of the clock that it cannot be believed, or with no time at all. */
export function staleObservation(at: number | null | undefined, now: number): boolean {
  if (at == null || !Number.isFinite(at) || !Number.isFinite(now)) return true;
  const age = now - at;
  return age > USAGE_STALE_MS || age < -USAGE_CLOCK_SKEW_MS;
}

/** An old reading, or one from before a failed one. */
function isCached(runtime: Pick<RuntimeSummary, "quotaError">, at: number, now: number): boolean {
  return staleObservation(at, now) || (runtime.quotaError !== undefined && at <= runtime.quotaError.at);
}

export function quotaState(account: StatusAccount): "normal" | "warning" | "limited" | "unknown" {
  if (account.stale) return "unknown";
  if (account.limited) return "limited";
  if ((account.billing === "window" && !account.windows.length) || (account.billing === "metered" && !account.spentToday)) {
    return "unknown";
  }
  return account.windows.some(w => w.used !== null && isLowRemaining(1 - w.used)) ? "warning" : "normal";
}

/** The most urgent account for the compact summary. The popover shows every account. */
export function runtimeAccounts(accounts: readonly StatusAccount[]): StatusAccount[] {
  return VISIBLE_RUNTIMES.flatMap(({ label: runtime }) => {
    const matching = accounts.filter(account => account.runtime === runtime);
    const weight = (a: StatusAccount) => {
      if (quotaState(a) === "unknown") return -1;
      if (a.limited) return 2;
      return Math.max(0, ...a.windows.map(w => w.used ?? 0));
    };
    return matching.length ? [matching.reduce((a, b) => (weight(b) > weight(a) ? b : a))] : [];
  });
}

/** `42%`; `—` for a share nobody reported (never 0% or 100%). */
export const percent = (share: number | null): string => (share === null ? "—" : `${Math.round(share * 100)}%`);

export function limitedResetText(account: Pick<StatusAccount, "limited">, now: number, zone?: string): string {
  const at = account.limited ? limitedResetAt(account.limited) : null;
  return at === null ? "重置时间未知" : `${resetText(at, now, zone)} 重置`;
}

export const limitedText = (account: Pick<StatusAccount, "limited">, now: number, zone?: string): string =>
  `已达上限 · ${limitedResetText(account, now, zone)}`;

export function limitedRowText(
  account: Pick<StatusAccount, "limited" | "windows">,
  now: number,
  zone?: string,
): string {
  const at = account.limited ? limitedResetAt(account.limited) : null;
  const covered =
    at !== null &&
    account.windows.some(
      w => w.resetAt === at && formatLimitReset(w.resetAt, now, zone === undefined ? {} : { timeZone: zone }).date !== null,
    );
  return covered ? "已达上限" : limitedText(account, now, zone);
}

export function quotaUpdatedText(at: number | null | undefined, now: number, zone?: string): string {
  if (at == null || !Number.isFinite(at)) return "更新时间未知";
  return `更新于 ${pastClockText(at, now, zone)}`;
}

export function quotaStaleText(at: number | null | undefined, now: number): string {
  const age = at == null ? null : now - at;
  return age !== null && age <= USAGE_STALE_MS && age >= -USAGE_CLOCK_SKEW_MS ? "" : quotaUpdatedText(at, now);
}

/**
 * The status bar's one duration format: compact units, no spaces, two largest units at most:
 * `40s`, `12m`, `2h48m`, `4d6h`. A zero tail is dropped (`2h`, `4d`).
 */
export function compactSpan(ms: number): string {
  if (!Number.isFinite(ms)) return "0s";
  const seconds = Math.floor(Math.max(0, ms) / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return minutes % 60 ? `${hours}h${minutes % 60}m` : `${hours}h`;
  const days = Math.floor(hours / 24);
  return hours % 24 ? `${days}d${hours % 24}h` : `${days}d`;
}

/** Time to a window's reset, rounded up to a whole minute so it never reads 0m before the reset. */
export function resetIn(at: number | null, now: number): string {
  if (at === null || !Number.isFinite(at) || !Number.isFinite(now)) return "重置时间未知";
  const minutes = Math.max(0, Math.ceil((at - now) / 60_000));
  return minutes ? compactSpan(minutes * 60_000) : "待更新";
}

export const ageText = (since: number, now: number): string =>
  !(now - since >= 60_000) ? "刚刚" : compactSpan(now - since);

export function quotaRowLabel(account: StatusAccount, machineName: (id: MachineId) => string): string {
  const machines = account.machines.map(machineName).join("、");
  return account.label === "当前账号" || !account.label ? machines : `${machines} · ${account.label}`;
}

export function offlineFor(
  machine: Pick<Machine, "online" | "presenceUnknown" | "lastSeenAt">,
  now: number,
): string | null {
  if (machine.online || machine.presenceUnknown || machine.lastSeenAt == null) return null;
  const away = now - machine.lastSeenAt;
  return away >= 60_000 && Number.isFinite(away) ? compactSpan(away) : null;
}

export function offlineNote(
  machines: readonly Pick<Machine, "name" | "online" | "presenceUnknown" | "lastSeenAt">[],
  now: number,
): string | null {
  const offline = machines.filter(machine => !machine.online && !machine.presenceUnknown);
  if (!offline.length) return null;
  const [machine] = offline;
  if (offline.length > 1 || !machine) return `${offline.length} 台离线`;
  const away = offlineFor(machine, now);
  return away ? `${machine.name} 离线 ${away}` : `${machine.name} 离线`;
}

/** How full a thread's context is, or null while its agent has not said. */
export function threadContext(
  snapshot: Pick<ThreadSnapshot, "summary" | "contextUsedTokens" | "contextLimitTokens">,
  machine: Pick<Machine, "runtimes"> | null | undefined,
): { used: number; size: number } | null {
  const { contextUsedTokens: used, contextLimitTokens: size } = snapshot;
  if (used !== undefined && size) return { used, size };
  const readings = (machine?.runtimes ?? []).flatMap(rt => [...(rt.contextUsages ?? []), ...(rt.contextUsage ? [rt.contextUsage] : [])]);
  return readings
    .filter(reading => reading.threadId === snapshot.summary.id && reading.size > 0)
    .reduce<(typeof readings)[number] | null>((best, reading) => (!best || reading.at > best.at ? reading : best), null);
}

/** What a thread and its last turn used, or null while its agent has not said. */
export function threadUsage(
  thread: Pick<ThreadSnapshot["summary"], "id">,
  machine: Pick<Machine, "runtimes"> | null | undefined,
): { total: string; turn: string } | null {
  const row = (machine?.runtimes ?? []).flatMap(rt => rt.threadUsages ?? [])
    .filter(usage => usage.threadId === thread.id)
    .sort((a, b) => b.at - a.at)[0];
  const text = ({ input, output, costUsd }: { input: number; output: number; costUsd: number | null }) =>
    `${compactNumber(input + output)} token${costUsd === null ? "" : ` · 约 ${formatMoney(costUsd)}`}`;
  return row ? { total: text(row.total), turn: text(row.turn) } : null;
}

export type StatusDensity = "full" | "medium" | "numbers";

/** The status bar sits under the main panel, excluding the sidebar. */
export const statusDensity = (width: number): StatusDensity =>
  width >= 960 ? "full" : width >= 720 ? "medium" : "numbers";

/**
 * The breakpoints are upper bounds. Reserve the measured system controls,
 * both 10pt outer and 4pt quota insets and the two gaps around the spacer.
 * Each separator needs two 8pt gaps plus its hairline.
 */
export function statusSlots(
  width: number,
  sizes?: { system: number; readings: number[]; more: number },
): number {
  const cap = ({ full: 3, medium: 2, numbers: 1 } as const)[statusDensity(width)];
  if (!sizes) return cap;
  const available = width - sizes.system - 2 * (10 + 4 + 6);
  let taken = 0;
  for (let i = 0; i < Math.min(cap, sizes.readings.length); i++) {
    taken += sizes.readings[i]! + (i ? 17 : 0);
    const extra = i + 1 < sizes.readings.length ? 8 + sizes.more : 0;
    if (taken + extra > available) return i;
  }
  return Math.min(cap, sizes.readings.length);
}

const clampShare = (share: number) => Math.min(1, Math.max(0, share));

/** The active account's tightest current window. Expired or missing figures do not imply a full allowance. */
export function runtimeRemaining(
  machine: Machine | null | undefined,
  runtime: RuntimeLabel | undefined,
  now: number,
): number | null {
  const row = visibleMachineRuntimes(machine).find(rt => runtimeById(rt.id)?.label === runtime);
  if (!row || !machine?.online || machine.presenceUnknown) return null;
  if (row.limits.some(limit => limit.limited && limit.remaining === null && runtimeLimitIsCurrent(limit, now))) return null;
  const groupWindows = (row.quotaGroups ?? []).flatMap(group => group.windows.filter(w => isWindowCurrent(w, now)));
  if (groupWindows.some(w => w.limited && w.remaining === null)) return null;
  const groupRem = groupWindows.flatMap(w => (w.remaining !== null ? [w.remaining] : []));
  const accountRem = (machine.usage?.accounts ?? [])
    .filter(account => account.runtime === row.id)
    .flatMap(account =>
      account.windows.flatMap(w =>
        w.observedAt <= now && runtimeLimitIsCurrent(w, now) && w.remaining !== null ? [w.remaining] : [],
      ),
    );
  const limits = row.limits.flatMap(limit =>
    (limit.observedAt === undefined || limit.observedAt <= now) &&
    runtimeLimitIsCurrent(limit, now) &&
    limit.remaining !== null
      ? [limit.remaining]
      : [],
  );
  const native = groupRem.length
    ? []
    : (row.nativeUsage ?? []).flatMap(item =>
        item.unit === "%" &&
        item.at <= now &&
        runtimeLimitIsCurrent({ resetAt: item.resetAt ?? null, observedAt: item.at }, now)
          ? [item.value / 100]
          : [],
      );
  const all = [...groupRem, ...accountRem, ...limits, ...native];
  return all.length ? clampShare(Math.min(...all)) : null;
}

export type StatusReading = {
  runtime: RuntimeLabel;
  at: number;
  value: string;
  period: string;
  remaining?: number | null;
  limited?: boolean;
  stale?: boolean;
  /** Non-account readings still name their machine in the details. */
  machine?: MachineId;
  description?: string;
  /** A subscription was verified, but the latest availability probe was inconclusive. */
  recheckLogin?: boolean;
};

export function lowRemaining(row: StatusReading): boolean {
  return !row.stale && isLowRemaining(row.remaining ?? null, !!row.limited);
}

function accountReading(account: StatusAccount, now: number): StatusReading {
  const { runtime, updatedAt, limited, windows, stale = false, spentToday } = account;
  const at = updatedAt ?? 0;
  if (account.billing === "metered") return { runtime, at, stale, value: spentToday || "—", period: "今日" };
  const window = limited
    ? windows.find(w => w.window === limited.window)
    : windows.reduce<StatusWindow | undefined>((a, b) => (!a || (b.used ?? -1) > (a.used ?? -1) ? b : a), undefined);
  const remaining = window?.used == null ? null : clampShare(1 - window.used);
  const reset = limited ? limitedResetAt(limited) : window?.resetAt;
  const period = stale
    ? "上次"
    : limited || reset != null
      ? resetIn(reset ?? null, now)
      : window?.window === "weekly" || window?.lengthMin === 10080
        ? "周"
        : window?.lengthMin === 300
          ? "5h"
          : "";
  return { runtime, at, stale, limited: !!limited, remaining, value: percent(remaining), period };
}

const shortPeriod = (label: string) =>
  /周|weekly/i.test(label) ? "周" : /5h|five_hour/i.test(label) ? "5h" : /今日|今天|today/i.test(label) ? "今日" : "";

type NativeReading = { row: StatusReading & { machine: MachineId }; unit: "%" | "tokens" | "次"; resetAt: number | undefined };

function machineReadings(summary: StatusReading, samples: NativeReading[]) {
  const groups = new Map<MachineId, Map<string, StatusReading>>();
  const add = (machine: MachineId, key: string, row: StatusReading) => {
    const readings = groups.get(machine) ?? new Map<string, StatusReading>();
    const old = readings.get(key);
    if (!old || row.at > old.at) readings.set(key, row);
    groups.set(machine, readings);
  };
  if (summary.machine && !samples.some(sample => sample.row === summary)) add(summary.machine, "summary", summary);
  for (const { row, unit, resetAt } of samples) {
    const period = resetAt || row.stale ? row.period : unit === "%" ? "" : unit === "tokens" ? "token" : "次";
    add(row.machine, `${unit}:${row.description}`, { ...row, period });
  }
  return [...groups].map(([machine, readings]) => ({ machine, readings: [...readings.values()] }));
}

/**
 * Filter at the presentation boundary. Computes compact StatusBar readings, live quota fallback rows,
 * login-probe retry rows, and per-machine reading details.
 */
export function statusReadings(
  machines: readonly Machine[],
  all: readonly StatusAccount[],
  now: number,
  previousLogins?: ReadonlyMap<MachineId, ReadonlySet<string>>,
) {
  const hosts = machines
    .filter(machine => machine.online && !machine.presenceUnknown)
    .map(machine => ({ machine, runtimes: visibleMachineRuntimes(machine) }));
  const hasDirectQuota = (host: (typeof hosts)[number], runtime: RuntimeLabel) => {
    const rt = host.runtimes.find(candidate => runtimeById(candidate.id)?.label === runtime);
    if (!rt) return false;
    if (hasCurrentQuotaGroups(rt, now)) return true;
    const hasAccountWindows = (host.machine.usage?.accounts ?? []).some(
      acc => acc.runtime === rt.id && acc.windows.some(w => w.observedAt <= now && runtimeLimitIsCurrent(w, now)),
    );
    if (hasAccountWindows) return true;
    const hasCurrentLimits = rt.limits.some(limit => isWindowCurrent(limit, now));
    if (hasCurrentLimits) return true;
    return (rt.nativeUsage ?? []).some(
      item =>
        item.unit === "%" &&
        item.at <= now + USAGE_CLOCK_SKEW_MS &&
        runtimeLimitIsCurrent({ resetAt: item.resetAt ?? null, observedAt: item.at }, now),
    );
  };
  const accounts = all.flatMap(account => {
    if (!isVisibleRuntimeLabel(account.runtime)) return [];
    const empty = !account.windows.length && !account.limited && !account.spentToday && !account.scheduledContinues?.length;
    if (!runtimeByLabel(account.runtime)?.liveQuota && empty) return [];
    const ids = account.machines.filter(id =>
      hosts.some(
        h =>
          h.machine.id === id &&
          h.runtimes.some(rt => runtimeById(rt.id)?.label === account.runtime) &&
          (!empty || !hasDirectQuota(h, account.runtime)),
      ),
    );
    return ids.length ? [{ ...account, machines: ids }] : [];
  });

  const rows = new Map<RuntimeLabel, StatusReading>();
  const native = new Map<RuntimeLabel, NativeReading[]>();

  // A current limit outranks a token counter, even if the counter was just sampled.
  const priority = (row: StatusReading) =>
    row.stale || (row.value === "—" && !row.limited)
      ? 0
      : row.limited
        ? 4
        : lowRemaining(row)
          ? 3
          : row.remaining != null
            ? 2
            : 1;
  const compare = (a: StatusReading, b: StatusReading) =>
    priority(b) - priority(a) ||
    (lowRemaining(a) && lowRemaining(b) ? (a.remaining ?? 1) - (b.remaining ?? 1) : 0) ||
    b.at - a.at;
  const remember = (row: StatusReading, target = rows) => {
    const old = target.get(row.runtime);
    if (!old || compare(row, old) < 0) target.set(row.runtime, row);
  };
  for (const account of runtimeAccounts(accounts)) remember(accountReading(account, now));

  for (const { machine, runtimes } of hosts) {
    for (const rt of runtimes) {
      const meta = runtimeById(rt.id);
      if (!meta) continue;
      const runtime = meta.label;
      const origin = { runtime, machine: machine.id };
      const history = machine.usage?.extended?.days ?? machine.usage?.history?.days ?? [];
      const days = history.filter(day => day.runtime === rt.id);
      const latest = days.reduce((day, row) => (row.day > day ? row.day : day), "");
      if (latest) {
        const tokens = days
          .filter(row => row.day === latest)
          .reduce((sum, row) => sum + row.input + row.output, 0);
        remember({
          ...origin,
          at: Date.parse(latest),
          value: compactNumber(tokens),
          period: latest.slice(5),
          description: "输入与输出",
        });
      }
      const turns = rt.turnUsage ?? [];
      const turn = turns.reduce<(typeof turns)[number] | undefined>(
        (best, row) => (row.thread === "" && (!best || row.day > best.day) ? row : best),
        undefined,
      );
      if (turn) {
        remember({
          ...origin,
          at: turn.at,
          value: compactNumber(turn.input + turn.output),
          period: turn.day.slice(5),
          description: "输入与输出",
        });
      }
      const context = rt.contextUsage;
      // A share of the context used would read like a share of the quota left.
      if (!meta.liveQuota && context && context.size > 0) {
        remember({
          ...origin,
          at: context.at,
          value: percent(clampShare(context.used / context.size)),
          period: "上下文",
          description: "已用上下文",
        });
      }

      const hasStructuredGroups = hasCurrentQuotaGroups(rt, now);
      if (hasStructuredGroups) {
        for (const group of rt.quotaGroups ?? []) {
          for (const w of group.windows) {
            if (!isWindowCurrent(w, now)) continue;
            const remaining = w.remaining === null ? null : clampShare(w.remaining);
            const stale = !w.limited && w.observedAt !== undefined && isCached(rt, w.observedAt, now);
            const period = stale
              ? "上次"
              : w.notStarted
                ? "未开始"
                : w.limited || w.resetAt != null
                  ? resetIn(w.resetAt, now)
                  : w.window === "weekly"
                    ? "周"
                    : w.window === "five_hour"
                      ? "5h"
                      : "";
            const description = [group.label, shortWindowLabel(w.window)].filter(Boolean).join(" · ");
            remember({
              ...origin,
              at: w.observedAt ?? 0,
              stale,
              limited: w.limited,
              remaining,
              value: percent(remaining),
              period,
              description,
            });
          }
        }
      } else {
        let sawAccountWindow = false;
        for (const acc of machine.usage?.accounts ?? []) {
          if (acc.runtime !== rt.id) continue;
          for (const w of acc.windows) {
            if (w.observedAt > now || !runtimeLimitIsCurrent(w, now)) continue;
            sawAccountWindow = true;
            const remaining = w.remaining === null ? null : clampShare(w.remaining);
            const stale = !w.limited && isCached(rt, w.observedAt, now);
            const period = stale
              ? "上次"
              : w.limited || w.resetAt != null
                ? resetIn(w.resetAt, now)
                : w.window === "weekly"
                  ? "周"
                  : w.window === "five_hour"
                    ? "5h"
                    : "";
            remember({
              ...origin,
              at: w.observedAt,
              stale,
              limited: w.limited,
              remaining,
              value: percent(remaining),
              period,
              description: shortWindowLabel(w.window),
            });
          }
        }
        if (!sawAccountWindow) {
          for (const w of rt.limits) {
            if (!isWindowCurrent(w, now)) continue;
            const remaining = w.remaining === null ? null : clampShare(w.remaining);
            const stale = !w.limited && w.observedAt !== undefined && isCached(rt, w.observedAt, now);
            const period = stale
              ? "上次"
              : w.limited || w.resetAt != null
                ? resetIn(w.resetAt, now)
                : w.window === "weekly"
                  ? "周"
                  : w.window === "five_hour"
                    ? "5h"
                    : "";
            remember({
              ...origin,
              at: w.observedAt ?? 0,
              stale,
              limited: w.limited,
              remaining,
              value: percent(remaining),
              period,
              description: shortWindowLabel(w.window),
            });
          }
        }
        for (const item of rt.nativeUsage ?? []) {
          if (
            !item.label.trim() ||
            !Number.isFinite(item.value) ||
            item.value < 0 ||
            (item.unit === "%" && item.value > 100) ||
            !Number.isSafeInteger(item.at) ||
            item.at <= 0 ||
            item.at > now + USAGE_CLOCK_SKEW_MS ||
            (item.resetAt != null && !runtimeLimitIsCurrent({ resetAt: item.resetAt }, now))
          ) {
            continue;
          }
          const shared = { ...origin, at: item.at, description: item.label };
          const period = item.resetAt ? resetIn(item.resetAt, now) : shortPeriod(item.label);
          let row: NativeReading["row"];
          if (item.unit === "%") {
            const remaining = clampShare(item.value / 100);
            const stale = item.resetAt == null && staleObservation(item.at, now);
            row = { ...shared, remaining, stale, value: percent(remaining), period: stale ? "上次" : period };
          } else {
            row = { ...shared, value: compactNumber(item.value), period: period || (item.unit === "次" ? "次" : "Token") };
          }
          remember(row);
          const samples = native.get(runtime) ?? [];
          samples.push({ row, unit: item.unit, resetAt: item.resetAt });
          native.set(runtime, samples);
        }
      }
      // An installed, authenticated runtime whose first refresh is pending still has a route to Retry.
      if (!rows.has(runtime) && meta.liveQuota) {
        remember({ ...origin, at: 0, value: isUsageAllowed(machine, rt.id) ? "—" : "待允许", period: "" });
      }
    }
  }

  // Keep only the identity of verified runtime rows across an inconclusive probe.
  const logins = new Map<MachineId, Set<string>>();
  for (const machine of machines) {
    if (!machine.online || machine.presenceUnknown) {
      const prev = previousLogins?.get(machine.id);
      if (prev?.size) logins.set(machine.id, new Set(prev));
    }
  }
  for (const { machine, runtimes } of hosts) {
    const known = new Set<string>();
    for (const rt of machine.runtimes ?? []) {
      if (!isVisibleRuntime(rt.id)) continue;
      const meta = runtimeById(rt.id);
      if (!meta || !meta.liveQuota) continue;
      const runtime = meta.label;
      const installed = !("installed" in rt) || (rt as { installed?: boolean }).installed === true;
      if (
        rt.apiKeyAuth ||
        rt.login === "logged_out" ||
        !installed ||
        machine.disabledRuntimes?.includes(rt.id) ||
        machine.blockedRuntimes?.includes(rt.id)
      ) {
        continue;
      }
      if (rt.login !== "logged_in" && !rt.loginProbeFailed && !previousLogins?.get(machine.id)?.has(rt.id)) continue;
      known.add(rt.id);
      if (!runtimes.includes(rt) && !rows.has(runtime)) {
        remember({ runtime, machine: machine.id, at: 0, value: "—", period: "", recheckLogin: true });
      }
    }
    if (known.size) logins.set(machine.id, known);
  }

  const stripPriority = (row: StatusReading) => (row.recheckLogin ? 1.5 : priority(row));
  return {
    accounts,
    logins,
    rows: [...rows.values()].sort((a, b) => stripPriority(b) - stripPriority(a) || compare(a, b)),
    details: (runtime: RuntimeLabel) => {
      const summary = rows.get(runtime);
      return summary ? machineReadings(summary, native.get(runtime) ?? []) : [];
    },
  };
}
