import { runtimeLimitIsCurrent, USAGE_CLOCK_SKEW_MS, USAGE_STALE_MS, type RuntimeSummary } from "@bosun/identity";
import type { AccountSnapshot, AccountWindow } from "./limits";
import { formatLimitReset } from "./limitReset";
import { runtimeLabel } from "./runtime-identity";
import { clockText, pastClockText, resetText } from "./reset-time";
import type { MachineQuota } from "./usage-quota";
import { linkedChild } from "./pending-approvals";
import type { Machine, MachineId, Runtime, ThreadId, ThreadSummary, WaitingKind } from "./types";
import { isVisibleRuntime, isVisibleRuntimeLabel, runtimeByLabel, runtimeNames, USAGE_RUNTIMES, VISIBLE_RUNTIMES } from "./runtime-registry";
import { hasCurrentQuotaGroups, isLowRemaining, isWindowCurrent, shortWindowLabel } from "./quota-view-model";
import { visibleRuntimes } from "../models";
import { sourceBalance } from "./usageModel";
import { compactNumber } from "../ui/charts/fish/scale";

/** One window of a status account. `used` is null when the runtime reported the window (its reset, its observation) but no
 * remaining share: the figures it does have are shown, and the percentage is left unknown, never guessed. */
export type StatusWindow = Omit<AccountWindow, "used"> & { used: number | null };

export type StatusAccount = Omit<AccountSnapshot, "windows"> & {
  windows: StatusWindow[];
  updatedAt: number | null;
  stale?: boolean;
  scheduledContinues?: { threadId: ThreadId; title: string; resumeAt: number }[];
};

export type StatusTask = {
  threadId: ThreadId;
  itemId?: string;
  parentThreadId?: ThreadId;
  subtaskItemId?: string;
  title: string;
  runtime: Runtime;
  machineId: MachineId;
  since: number;
  waitingFor?: WaitingKind | "permission" | "reply";
};

export type StatusSnapshot = { accounts: StatusAccount[]; running: StatusTask[]; waiting: StatusTask[] };
export const EMPTY_STATUS: StatusSnapshot = { accounts: [], running: [], waiting: [] };

/** Build the status inventory from the same authenticated summaries as the thread index. */
export function projectStatus(threads: ReadonlyMap<ThreadId, ThreadSummary>): StatusSnapshot {
  const running: StatusTask[] = [];
  const waiting: StatusTask[] = [];
  const representedChildren = new Set<ThreadId>();
  for (const parent of threads.values()) {
    if (parent.writerRevoked || parent.historyUnavailable) continue;
    for (const task of parent.subtasks) {
      const parentWaiting = task.state === "waiting_approval" ? "approval" :
        task.state === "waiting_input" ? "reply" : (task.state === "pending_policy" || task.state === "waiting_permission") ? "permission" : undefined;
      if (!parentWaiting && task.state !== "running" && task.state !== "cancelling") continue;
      const child = linkedChild(threads, parent, task);
      if (child) representedChildren.add(child.id);
      const waitingFor = child?.waiting[0] ?? parentWaiting;
      const entry: StatusTask = {
        threadId: child ? child.id : parent.id,
        ...(!child && { itemId: task.id }),
        parentThreadId: parent.id,
        subtaskItemId: task.id,
        title: task.title,
        runtime: runtimeLabel(task.runtime, true),
        machineId: task.machine,
        since: task.updatedAt ?? parent.updatedAt,
        ...(waitingFor && { waitingFor }),
      };
      (waitingFor ? waiting : running).push(entry);
    }
  }
  for (const thread of threads.values()) {
    if (thread.writerRevoked || thread.historyUnavailable || representedChildren.has(thread.id)) continue;
    const { id, title, updatedAt, location, badge } = thread;
    const entry = { threadId: id, title, since: updatedAt, runtime: location.runtime, machineId: location.machineId };
    if (thread.waiting.length) waiting.push({ ...entry, waitingFor: thread.waiting[0]! });
    else if (badge === "running") running.push(entry);
  }
  waiting.sort((a, b) => a.since - b.since);
  return { accounts: [], running, waiting };
}

/**
 * The reset to print for an account that is limited: the latest reset known to be ahead among its limited windows (the account is blocked until the last one lifts). A limited
 * window with no reset (older daemons send an account-level entry like that) never hides another window's known one; null only
 * when none is known. Words only: `limited.resetAt`, the figure auto-continue trusts, keeps its conservative meaning.
 */
export function limitedDisplayReset(windows: readonly { limited: boolean; resetAt: number | null }[], now?: number): number | null {
  const known = windows.flatMap(window => window.limited && window.resetAt !== null && (now === undefined || window.resetAt > now) ? [window.resetAt] : []);
  return known.length ? Math.max(...known) : null;
}

/** The reset a limited account's words show: the display figure when there is one, else the trusted one. */
export const limitedResetAt = (limited: NonNullable<StatusAccount["limited"]>): number | null =>
  limited.displayResetAt !== undefined && limited.displayResetAt !== null ? limited.displayResetAt : limited.resetAt;

/** The status bar uses the active login reported by each machine, without guessing an account alias. */
export function projectQuotaStatus(machines: readonly MachineQuota[], now?: number): StatusAccount[] {
  return machines.flatMap(machine => (machine.runtimes ?? []).map(({ runtime, windows }) => {
    // Conservative: the latest reset, and a limited window with none (null) beats every known one. This is what the composer
    // strip hands to the continue logic; it must not become an earlier time than the block really lifts at.
    const limited = windows.filter(window => window.limited)
      .reduce<(typeof windows)[number] | null>((result, window) => !result ||
        (window.resetAt ?? Infinity) > (result.resetAt ?? Infinity) ? window : result, null);
    return {
      account: `${machine.id}:${runtime}`,
      label: "当前账号",
      runtime,
      machines: [machine.id],
      billing: "window",
      // A window with no remaining share is kept with `used: null` while its reset or its observation is known. One that has
      // none of the three says nothing at all and is dropped, so an account with only such windows stays 额度未知.
      windows: windows.filter(({ remaining, resetAt, observedAt }) => remaining !== null || resetAt !== null || observedAt !== undefined)
        .map(({ window, remaining, resetAt, observedAt }) => ({
          window, used: remaining === null ? null : 1 - remaining, resetAt, ...(observedAt !== undefined && { observedAt }),
          lengthMin: window === "five_hour" ? 300 : window === "weekly" ? 10_080 : 0,
        })),
      limited: limited ? { window: limited.window, resetAt: limited.resetAt, displayResetAt: limitedDisplayReset(windows, now) } : null,
      updatedAt: Math.max(0, ...windows.map(window => window.observedAt ?? 0)) || null,
      // Every figure is observed and all of them are old: the bar greys out (额度未知 · 上次 hh:mm) instead of showing them as current.
      // A limit with a reset still ahead stays a limit, and a figure with no observation time is not guessed to be old.
      ...(now !== undefined && !limited && windows.length > 0 &&
        windows.every(window => window.observedAt !== undefined && staleObservation(window.observedAt, now)) && { stale: true }),
    } satisfies StatusAccount;
  }));
}

/** The account as the continue logic and the reassign picker know it: only the windows that have a share. */
export function knownWindows(account: StatusAccount): AccountSnapshot {
  return { ...account, windows: account.windows.flatMap(window => window.used === null ? [] : [{ ...window, used: window.used }]) };
}

/** A reading older than USAGE_STALE_MS (#553), or so far ahead of the clock that it cannot be believed, or with no time at all. */
export function staleObservation(at: number | null | undefined, now: number): boolean {
  if (at == null || !Number.isFinite(at) || !Number.isFinite(now)) return true;
  const age = now - at;
  return age > USAGE_STALE_MS || age < -USAGE_CLOCK_SKEW_MS;
}

/** An old reading, or one from before a failed one. */
function isCached(runtime: Pick<RuntimeSummary, "quotaError">, at: number, now: number): boolean {
  return staleObservation(at, now) || (runtime.quotaError !== undefined && at <= runtime.quotaError.at);
}

/** The age line under an account's rows: empty while its oldest figure is fresh, `更新于 hh:mm` once any is old or its time unknown. */
export function quotaStaleLine(account: StatusAccount, now: number): string {
  if (!account.windows.length) return "";
  const times = account.windows.map((window) => window.observedAt ?? account.updatedAt);
  const oldest = times.some((at) => at == null) ? null : Math.min(...(times as number[]));
  // A window with no share has nothing else to say how old it is, so its update time is always shown.
  return staleObservation(oldest, now) || account.windows.some((window) => window.used === null) ? quotaUpdatedText(oldest, now) : "";
}

export function quotaState(account: StatusAccount): "normal" | "warning" | "limited" | "unknown" {
  if (account.stale) return "unknown";
  if (account.limited) return "limited";
  if ((account.billing === "window" && !account.windows.length) ||
    (account.billing === "metered" && !account.spentToday)) return "unknown";
  return account.windows.some((w) => w.used !== null && isLowRemaining(1 - w.used)) ? "warning" : "normal";
}

/** The most urgent account for the compact summary. The popover shows every account. */
export function runtimeAccounts(accounts: StatusAccount[]): StatusAccount[] {
  return VISIBLE_RUNTIMES.flatMap(({label: runtime}) => {
    const matching = accounts.filter((account) => account.runtime === runtime);
    const weight = (a: StatusAccount) => {
      if (quotaState(a) === "unknown") return -1;
      if (a.limited) return 2;
      return Math.max(0, ...a.windows.map((w) => w.used ?? 0));
    };
    return matching.length ? [matching.reduce((a, b) => weight(b) > weight(a) ? b : a)] : [];
  });
}

/** `42%`; `—` for a share nobody reported (never 0% or 100%). */
export const percent = (share: number | null) => share === null ? "—" : `${Math.round(share * 100)}%`;
export { clockText };

/** `12月4日 00:38 重置`, `重置时间未知`: the reset of a limited account, with the date once it is not today. */
export function limitedResetText(account: Pick<StatusAccount, "limited">, now: number, zone?: string): string {
  const at = account.limited ? limitedResetAt(account.limited) : null;
  return at === null ? "重置时间未知" : `${resetText(at, now, zone)} 重置`;
}

/** The popover's line under a limited account and the bar's wide pill text. */
export const limitedText = (account: Pick<StatusAccount, "limited">, now: number, zone?: string) =>
  `已达上限 · ${limitedResetText(account, now, zone)}`;

/**
 * The popover's line under a limited account. A window row that already dates this same reset says it, so the line is just
 * `已达上限`; with no row covering it (or no known reset) the line keeps its own time.
 */
export function limitedRowText(account: Pick<StatusAccount, "limited" | "windows">, now: number, zone?: string): string {
  const at = account.limited ? limitedResetAt(account.limited) : null;
  const covered = at !== null && account.windows.some((w) => w.resetAt === at && formatLimitReset(w.resetAt, now, zone === undefined ? {} : { timeZone: zone }).date !== null);
  return covered ? "已达上限" : limitedText(account, now, zone);
}

/** One window's row in the popover: the share (`—` when none was reported) and `5 小时 · 2h48m`. */
export function quotaWindowRow(window: StatusWindow, windowName: string, now: number): { percent: string; reset: string } {
  return { percent: percent(window.used === null ? null : clampShare(1 - window.used)), reset: `${windowName} · ${resetIn(window.resetAt, now)}` };
}

/** The bar's grey `上次 14:02` for an account whose figures are old: the date joins once the reading is from an earlier day. */
export const lastSeenText = (at: number, now: number, zone?: string) => `上次 ${pastClockText(at, now, zone)}`;

export function quotaUpdatedText(at: number | null | undefined, now: number, zone?: string): string {
  if (at == null || !Number.isFinite(at)) return "更新时间未知";
  return `更新于 ${pastClockText(at, now, zone)}`;
}

/** The observation line for one figure on a surface the board draws without one (the composer strip):
 * empty while the figure is fresh, the usual wording once it is old or its age is unknown. A time
 * ahead of the clock by no more than the usual clock skew counts as fresh; a larger lead is not
 * believed, so a badly skewed `observedAt` cannot hide a stale reading. */
export function quotaStaleText(at: number | null | undefined, now: number): string {
  const age = at == null ? null : now - at;
  return age !== null && age <= USAGE_STALE_MS && age >= -USAGE_CLOCK_SKEW_MS ? "" : quotaUpdatedText(at, now);
}

/**
 * The status bar's one duration format (Desktop-Statusbar): compact units, no spaces, the two largest
 * units at most: `40s`, `12m`, `2h48m`, `4d6h`. A zero tail is dropped (`2h`, `4d`). Used by the bar,
 * the quota popover's resets, the activity list's ages and the offline note, so they never disagree.
 * The Usage page and the iPhone have their own formatters and do not use this one.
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

/** How long ago something happened, for the activity list: `刚刚` under a minute (the clock ticks once a minute, so no seconds), then `3m`, `2h5m`. */
export const ageText = (since: number, now: number) => !(now - since >= 60_000) ? "刚刚" : compactSpan(now - since);

/** The runtimes that have accounts, in the bar's order, each with its accounts and the newest update among them. */
export function quotaBlocks(accounts: readonly StatusAccount[]): { runtime: Runtime; accounts: StatusAccount[]; updatedAt: number | null }[] {
  return USAGE_RUNTIMES.flatMap((runtime) => {
    const own = accounts.filter((account) => account.runtime === runtime);
    const times = own.flatMap((account) => account.updatedAt == null ? [] : [account.updatedAt]);
    return own.length ? [{ runtime, accounts: own, updatedAt: times.length ? Math.max(...times) : null }] : [];
  });
}

/** The row title of an account in the quota popover: its machines, then its name unless the source gave none (`当前账号`). */
export function quotaRowLabel(account: StatusAccount, machineName: (id: MachineId) => string): string {
  const machines = account.machines.map(machineName).join("、");
  return account.label === "当前账号" || !account.label ? machines : `${machines} · ${account.label}`;
}

/** Tasks running on a machine, for the connection popover. */
export const runningOn = (running: readonly StatusTask[], machineId: MachineId) =>
  running.filter((task) => task.machineId === machineId).length;

/**
 * How long a machine has been away, `2h`: from the last signed message the directory saw from it (the verified contact, else its
 * last published inventory), so it is "at least this long since we heard from it". Null while its presence is unknown (the relay is
 * down: not offline, just not known), when no time is known, and under a minute or for a time ahead of the clock.
 */
export function offlineFor(machine: Pick<Machine, "online" | "presenceUnknown" | "lastSeenAt">, now: number): string | null {
  if (machine.online || machine.presenceUnknown || machine.lastSeenAt == null) return null;
  const away = now - machine.lastSeenAt;
  return away >= 60_000 && Number.isFinite(away) ? compactSpan(away) : null;
}

/**
 * The bar's note beside `2/3 台` when machines are offline: `dev-vm 离线 2h`, or `2 台离线` for several. Null when all are online
 * and while presence is unknown: a dropped relay says so in its own chip and does not make every machine offline.
 */
export function offlineNote(machines: readonly Pick<Machine, "name" | "online" | "presenceUnknown" | "lastSeenAt">[], now: number): string | null {
  const offline = machines.filter((machine) => !machine.online && !machine.presenceUnknown);
  if (!offline.length) return null;
  const [machine] = offline;
  if (offline.length > 1 || !machine) return `${offline.length} 台离线`;
  const away = offlineFor(machine, now);
  return away ? `${machine.name} 离线 ${away}` : `${machine.name} 离线`;
}

/** The status bar sits under the main panel, excluding the sidebar. */
export const statusDensity = (width: number) => width >= 960 ? "full" : width >= 720 ? "medium" : "numbers";
/** The breakpoints are upper bounds. Reserve the measured system controls,
 * both 10pt outer and 4pt quota insets and the two gaps around the spacer.
 * Each separator needs two 8pt gaps plus its hairline. */
export function statusSlots(width: number, sizes?: { system: number; readings: number[]; more: number }) {
  const cap = ({ full: 3, medium: 2, numbers: 1 })[statusDensity(width)];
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
export function runtimeRemaining(machine: Machine | null | undefined, runtime: Runtime | undefined, now: number): number | null {
  const row = visibleRuntimes(machine).find(rt => runtimeNames[rt.id] === runtime);
  if (!row || !machine?.online || machine.presenceUnknown) return null;
  if (row.limits.some(limit => limit.limited && limit.remaining === null && runtimeLimitIsCurrent(limit, now))) return null;
  const groupWindows = (row.quotaGroups ?? []).flatMap(group => group.windows.filter(w => isWindowCurrent(w, now)));
  if (groupWindows.some(w => w.limited && w.remaining === null)) return null;
  const groupRem = groupWindows.flatMap(w => w.remaining !== null ? [w.remaining] : []);
  const accountRem = (machine.usage?.accounts ?? [])
    .filter(account => account.runtime === row.id)
    .flatMap(account => account.windows.flatMap(w =>
      w.observedAt <= now && runtimeLimitIsCurrent(w, now) && w.remaining !== null ? [w.remaining] : []));
  const limits = row.limits.flatMap(limit =>
    (limit.observedAt === undefined || limit.observedAt <= now) && runtimeLimitIsCurrent(limit, now) && limit.remaining !== null
      ? [limit.remaining] : []);
  const native = groupRem.length ? [] : (row.nativeUsage ?? []).flatMap(item =>
    item.unit === "%" && item.at <= now && runtimeLimitIsCurrent({ resetAt: item.resetAt ?? null, observedAt: item.at }, now)
      ? [item.value / 100] : []);
  const all = [...groupRem, ...accountRem, ...limits, ...native];
  return all.length ? clampShare(Math.min(...all)) : null;
}

export type StatusReading = {
  runtime: Runtime;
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

export function lowRemaining(row: StatusReading) {
  return !row.stale && isLowRemaining(row.remaining ?? null, !!row.limited);
}

function accountReading(account: StatusAccount, now: number): StatusReading {
  const { runtime, updatedAt, limited, windows, stale = false, spentToday } = account;
  const at = updatedAt ?? 0;
  if (account.billing === "metered") return { runtime, at, stale, value: spentToday || "—", period: "今日" };
  const window = limited ? windows.find(w => w.window === limited.window) :
    windows.reduce<StatusWindow | undefined>((a, b) => !a || (b.used ?? -1) > (a.used ?? -1) ? b : a, undefined);
  const remaining = window?.used == null ? null : clampShare(1 - window.used);
  const reset = limited ? limitedResetAt(limited) : window?.resetAt;
  const period = stale ? "上次" : limited || reset != null ? resetIn(reset ?? null, now) :
    window?.window === "weekly" || window?.lengthMin === 10080 ? "周" : window?.lengthMin === 300 ? "5h" : "";
  return { runtime, at, stale, limited: !!limited, remaining, value: percent(remaining), period };
}

const compactCount = compactNumber;
const shortPeriod = (label: string) => /周|weekly/i.test(label) ? "周" :
  /5h|five_hour/i.test(label) ? "5h" : /今日|今天|today/i.test(label) ? "今日" : "";

type NativeReading = { row: StatusReading & { machine: MachineId }; unit: "%" | "tokens" | "次"; resetAt: number | undefined };

/** The strip picks one reading. The popover keeps each machine's model windows and counters,
 * including when an account window wins the strip. Never repeat its winning native sample. */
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
    // The counter already says 今日输入/今日输出; the unit adds more information than a second 今日.
    const period = resetAt || row.stale ? row.period : unit === "%" ? "" : unit === "tokens" ? "token" : "次";
    add(row.machine, `${unit}:${row.description}`, { ...row, period });
  }
  return [...groups].map(([machine, readings]) => ({ machine, readings: [...readings.values()] }));
}

/** Filter at the presentation boundary. Limit enforcement must keep its original account snapshot.
 * A login on another machine never makes a hidden machine's account visible. */
export function statusReadings(machines: readonly Machine[], all: readonly StatusAccount[], now: number,
  previousLogins?: ReadonlyMap<MachineId, ReadonlySet<string>>) {
  const hosts = machines
    .filter(machine => machine.online && !machine.presenceUnknown)
    .map(machine => ({ machine, runtimes: visibleRuntimes(machine) }));
  const hasDirectQuota = (host: (typeof hosts)[number], runtime: Runtime) => {
    const rt = host.runtimes.find(candidate => runtimeNames[candidate.id] === runtime);
    if (!rt) return false;
    if (hasCurrentQuotaGroups(rt, now)) return true;
    const hasAccountWindows = (host.machine.usage?.accounts ?? []).some(acc =>
      acc.runtime === rt.id && acc.windows.some(w => w.observedAt <= now && runtimeLimitIsCurrent(w, now)));
    if (hasAccountWindows) return true;
    return (rt.nativeUsage ?? []).some(item =>
      item.unit === "%" && item.at <= now + USAGE_CLOCK_SKEW_MS &&
      runtimeLimitIsCurrent({ resetAt: item.resetAt ?? null, observedAt: item.at }, now));
  };
  const accounts = all.flatMap(account => {
    if (!isVisibleRuntimeLabel(account.runtime)) return [];
    const empty = !account.windows.length && !account.limited && !account.spentToday && !account.scheduledContinues?.length;
    // A login alone is not a quota measurement. Only live quota readers can retry
    // a missing window. Native usage and configured sources are collected below.
    if (!runtimeByLabel(account.runtime)?.usage.liveQuota && empty) return [];
    const ids = account.machines.filter(id => hosts.some(h => h.machine.id === id &&
      h.runtimes.some(rt => runtimeNames[rt.id] === account.runtime) &&
      (!empty || !hasDirectQuota(h, account.runtime))));
    return ids.length ? [{ ...account, machines: ids }] : [];
  });
  const rows = new Map<Runtime, StatusReading>();
  const native = new Map<Runtime, NativeReading[]>();
  const fallbacks = new Map<Runtime, StatusReading>();
  // A current limit outranks a token counter, even if the counter was just sampled.
  const priority = (row: StatusReading) => row.stale || row.value === "—" && !row.limited ? 0 :
    row.limited ? 4 : lowRemaining(row) ? 3 : row.remaining != null ? 2 : 1;
  const compare = (a: StatusReading, b: StatusReading) => priority(b) - priority(a) ||
    (lowRemaining(a) && lowRemaining(b) ? (a.remaining ?? 1) - (b.remaining ?? 1) : 0) || b.at - a.at;
  const remember = (row: StatusReading, target = rows) => {
    const old = target.get(row.runtime);
    if (!old || compare(row, old) < 0) target.set(row.runtime, row);
  };
  for (const account of runtimeAccounts(accounts)) remember(accountReading(account, now));

  for (const { machine, runtimes } of hosts) for (const rt of runtimes) {
    const runtime = runtimeNames[rt.id];
    const origin = { runtime, machine: machine.id };
    const history = machine.usage?.extended?.days ?? machine.usage?.history?.days ?? [];
    const days = history.filter(day => day.runtime === rt.id);
    const latest = days.reduce((day, row) => row.day > day ? row.day : day, "");
    if (latest) {
      const tokens = days.filter(row => row.day === latest).reduce((sum, row) => sum + row.input + row.output, 0);
      remember({ ...origin, at: Date.parse(latest), value: compactCount(tokens), period: latest.slice(5), description: "输入与输出" });
    }
    // ReportedUsage.turns interleaves daily totals with a capped breakdown by thread.
    // A thread can tie its day's timestamp and sort first. Only the empty thread covers the whole day.
    const turns = rt.turnUsage ?? [];
    const turn = turns.reduce<(typeof turns)[number] | undefined>((latest, row) =>
      row.thread === "" && (!latest || row.day > latest.day) ? row : latest, undefined);
    if (turn) remember({ ...origin, at: turn.at, value: compactCount(turn.input + turn.output), period: turn.day.slice(5), description: "输入与输出" });
    const context = rt.contextUsage;
    if (context && context.size > 0) {
      remember({ ...origin, at: context.at, value: percent(clampShare(context.used / context.size)), period: "上下文", description: "已用上下文" });
    }
    const hasStructuredGroups = hasCurrentQuotaGroups(rt, now);
    if (hasStructuredGroups) {
      for (const group of rt.quotaGroups ?? []) {
        for (const w of group.windows) {
          if (!isWindowCurrent(w, now)) continue;
          const remaining = w.remaining === null ? null : clampShare(w.remaining);
          const stale = !w.limited && w.observedAt !== undefined && isCached(rt, w.observedAt, now);
          const period = stale ? "上次" : w.notStarted ? "未开始" : w.limited || w.resetAt != null ? resetIn(w.resetAt, now) :
            w.window === "weekly" ? "周" : w.window === "five_hour" ? "5h" : "";
          const description = [group.label, shortWindowLabel(w.window)].filter(Boolean).join(" · ");
          remember({ ...origin, at: w.observedAt ?? 0, stale, limited: w.limited, remaining, value: percent(remaining), period, description });
        }
      }
    } else {
      for (const acc of machine.usage?.accounts ?? []) {
        if (acc.runtime !== rt.id) continue;
        for (const w of acc.windows) {
          if (w.observedAt > now || !runtimeLimitIsCurrent(w, now)) continue;
          const remaining = w.remaining === null ? null : clampShare(w.remaining);
          const stale = !w.limited && isCached(rt, w.observedAt, now);
          const period = stale ? "上次" : w.limited || w.resetAt != null ? resetIn(w.resetAt, now) :
            w.window === "weekly" ? "周" : w.window === "five_hour" ? "5h" : "";
          remember({ ...origin, at: w.observedAt, stale, limited: w.limited, remaining, value: percent(remaining), period, description: shortWindowLabel(w.window) });
        }
      }
      for (const item of rt.nativeUsage ?? []) {
        if (!item.label.trim() || !Number.isFinite(item.value) || item.value < 0 || (item.unit === "%" && item.value > 100) ||
            !Number.isSafeInteger(item.at) || item.at <= 0 || item.at > now + USAGE_CLOCK_SKEW_MS ||
            (item.resetAt != null && !runtimeLimitIsCurrent({ resetAt: item.resetAt }, now))) continue;
        const shared = { ...origin, at: item.at, description: item.label };
        const period = item.resetAt ? resetIn(item.resetAt, now) : shortPeriod(item.label);
        let row: NativeReading["row"];
        if (item.unit === "%") {
          const remaining = clampShare(item.value / 100);
          const stale = item.resetAt == null && staleObservation(item.at, now);
          row = { ...shared, remaining, stale, value: percent(remaining), period: stale ? "上次" : period };
        } else row = { ...shared, value: compactCount(item.value), period: period || (item.unit === "次" ? "次" : "Token") };
        remember(row);
        const samples = native.get(runtime) ?? [];
        samples.push({ row, unit: item.unit, resetAt: item.resetAt });
        native.set(runtime, samples);
      }
    }
    for (const source of machine.machineSettings?.usageSources ?? []) {
      const { at } = source;
      if (!at || (source.runtime !== rt.id && source.runtime !== "all")) continue;
      const { used, limit, tokens, balance, reset } = source.values;
      // HTTP refresh failures retain the previous values. A future reset does not make an old observation fresh.
      const resetAt = reset !== undefined && reset < 1e12 ? reset * 1000 : reset;
      const stale = !!source.error || staleObservation(at, now) ||
        (resetAt !== undefined && !runtimeLimitIsCurrent({ resetAt }, now));
      const target = source.runtime === "all" ? fallbacks : rows;
      const report = (value: string, period: string, remaining?: number) => remember({
        ...origin, at, stale, value, ...(remaining !== undefined && { remaining }),
        ...(stale ? { description: period, period: "上次" } : { period }),
      }, target);
      if (used !== undefined && limit !== undefined && limit > 0) {
        const remaining = clampShare(1 - used / limit);
        report(percent(remaining), "剩余", remaining);
      } else if (tokens !== undefined) report(compactCount(tokens), "Token");
      else if (balance !== undefined) report(sourceBalance(balance), "余额");
      else if (used !== undefined) report(compactCount(used), "已用");
    }
    // An installed, authenticated runtime whose first refresh is pending still has a route to Retry.
    if (!rows.has(runtime) && runtimeByLabel(runtime)?.usage.liveQuota) remember({ ...origin, at: 0, value: "—", period: "" });
  }
  // Keep only the identity of verified runtime rows across an inconclusive probe.
  // Never carry a percentage, account or token counter across an unknown login.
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
      const runtime = runtimeNames[rt.id];
      if (!runtimeByLabel(runtime)?.usage.liveQuota || rt.apiKeyAuth || rt.login === "logged_out" ||
          ("installed" in rt && rt.installed !== true) || machine.machineSettings?.runtimePreferences?.disabled.includes(rt.id)) continue;
      if (rt.login !== "logged_in" && !rt.loginProbeFailed && !previousLogins?.get(machine.id)?.has(rt.id)) continue;
      known.add(rt.id);
      if (!runtimes.includes(rt) && !rows.has(runtime)) {
        remember({ runtime, machine: machine.id, at: 0, value: "—", period: "", recheckLogin: true });
      }
    }
    if (known.size) logins.set(machine.id, known);
  }
  // Keep any current dedicated reading, even one from a later machine.
  for (const [runtime, fallback] of fallbacks) {
    const current = rows.get(runtime);
    if (!current || (current.value === "—" && !current.limited) || (current.stale && !fallback.stale)) rows.set(runtime, fallback);
  }
  // Surface a failed sign-in check for recovery, but ordinary empty quota
  // windows must not displace measured counters from the three visible slots.
  const stripPriority = (row: StatusReading) => row.recheckLogin ? 1.5 : priority(row);
  return {
    accounts, logins, rows: [...rows.values()].sort((a, b) => stripPriority(b) - stripPriority(a) || compare(a, b)),
    details: (runtime: Runtime) => {
      const summary = rows.get(runtime);
      return summary ? machineReadings(summary, native.get(runtime) ?? []) : [];
    },
  };
}
