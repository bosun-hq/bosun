// Single source-of-truth quota normalization and view-model ported verbatim from
// `apps/client/src/data/quota-view-model.ts` (origin/main b57ea271).
// Pure TypeScript (no UI imports, no runtime id/label literals — all metadata comes from runtime-visibility.ts).
import {
  runtimeLimitIsCurrent,
  USAGE_CLOCK_SKEW_MS,
  USAGE_STALE_MS,
  type RuntimeLimitSummary,
  type RuntimeQuotaError,
  type RuntimeQuotaGroup,
  type RuntimeQuotaWindow,
  type RuntimeSummary,
} from "@bosun/identity";
import { formatLimitReset } from "./limit-reset.ts";
import { cachedQuotaText, QUOTA_ERROR_TEXT, quotaErrorStep } from "./quota-error-text.ts";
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
import type { ConnectionState, Machine, MachineId, RuntimeLabel, ThreadId } from "../types.ts";

/** Remaining-share warning threshold unified across every quota surface (<= 15% remaining or limited). */
export const LOW_REMAINING = 0.15;
/** Floating-point epsilon so `1 - 0.85` (0.15000000000000002) matches `LOW_REMAINING` consistently. */
const LOW_EPSILON = 1e-9;

export type QuotaWindowKind = RuntimeLimitSummary["window"];

export interface NormalizedQuotaWindow {
  window: QuotaWindowKind;
  shortLabel: string;
  remaining: number | null;
  percentText: string;
  limited: boolean;
  low: boolean;
  notStarted: boolean;
  resetAt: number | null;
  resetShortText: string;
  resetFullText: string;
  observedAt: number | null;
  stale: boolean;
}

export interface NormalizedQuotaGroup {
  key: string;
  /** Group heading (e.g. model group name or account number). Omit for a single unnamed default group. */
  label?: string;
  machineId?: MachineId;
  machineName?: string;
  accountId?: string;
  windows: NormalizedQuotaWindow[];
  limited: boolean;
  limitedNote?: string;
  staleNote?: string;
  /** The last reading failed, so these windows are the ones before it. */
  quotaError?: RuntimeQuotaError;
  scheduledContinues?: { threadId: ThreadId; title: string; resumeAt: number }[];
  emptyState?: "missing" | "recheck_login";
  /** Why it is missing, as far as the machine tells. */
  emptyReason?: string;
}

export interface PopoverRuntimeSection {
  runtime: RuntimeLabel;
  title: string;
  /** Semantic CSS bar/dot color variable for this runtime, falling back to `var(--primary)`. */
  brandColor: string;
  groups: NormalizedQuotaGroup[];
  /** Freshest observation timestamp across all windows in this section, or null when none. */
  updatedAt: number | null;
  /** Minimum priority across groups: -1 for limited, remaining (0..1) when measured, Infinity when unknown. */
  priority: number;
}

export interface PopoverQuotaView {
  sections: PopoverRuntimeSection[];
  /** Machine name when all displayed data comes from a single machine; null otherwise. */
  sharedMachineName: string | null;
  /** True when multiple machines contribute displayed sections. */
  multiMachine: boolean;
}

/** Minimal account snapshot shape accepted as optional fallback (e.g. demo/probe fixtures or scheduled continues). */
export interface PopoverFallbackAccount {
  account: string;
  runtime: RuntimeLabel;
  label: string;
  machines: MachineId[];
  billing: "window" | "metered";
  windows: {
    window: QuotaWindowKind;
    used: number | null;
    resetAt: number | null;
    observedAt?: number;
    lengthMin: number;
  }[];
  limited: { window: QuotaWindowKind; resetAt: number | null; displayResetAt?: number | null } | null;
  updatedAt: number | null;
  stale?: boolean;
  scheduledContinues?: { threadId: ThreadId; title: string; resumeAt: number }[];
}

export interface PopoverQuotaOptions {
  /** Pre-projected / fixture accounts used only when live machine quota has no structured groups for that machine+runtime. */
  accounts?: readonly PopoverFallbackAccount[];
  /** Machine ids per runtime whose login probe failed and can be retried. */
  recheckMachines?: ReadonlyMap<RuntimeLabel, readonly MachineId[]>;
  /** Optional custom machine display name resolver. */
  machineName?: (id: MachineId) => string;
}

const WINDOW_RANK: Record<QuotaWindowKind, number> = {
  five_hour: 0,
  primary: 1,
  weekly: 2,
  secondary: 3,
  unknown: 4,
};

export function clampRemaining(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

export function isLowRemaining(remaining: number | null, limited = false): boolean {
  return limited || (remaining !== null && remaining <= LOW_REMAINING + LOW_EPSILON);
}

export function shortWindowLabel(window: QuotaWindowKind): string {
  switch (window) {
    case "five_hour": return "5小时";
    case "weekly": return "每周";
    case "primary": return "主窗口";
    case "secondary": return "副窗口";
    default: return "当前";
  }
}

export function formatRemainingPercent(remaining: number | null): string {
  if (remaining === null || !Number.isFinite(remaining)) return "--";
  return `${Math.round(clampRemaining(remaining) * 100)}%`;
}

/** Compact countdown for popover rows: "未开始", "3h24m 重置", "6d15h 重置", "45m 重置", or "". */
export function formatResetShort(resetAt: number | null, now: number, notStarted = false): string {
  if (notStarted) return "未开始";
  if (resetAt === null || !Number.isFinite(resetAt) || !Number.isFinite(now)) return "";
  const ms = resetAt - now;
  if (ms <= 0) return "";
  const totalMinutes = Math.max(1, Math.ceil(ms / 60_000));
  if (totalMinutes < 60) return `${totalMinutes}m 重置`;
  const hours = Math.floor(totalMinutes / 60);
  if (hours < 24) {
    const mins = totalMinutes % 60;
    return mins ? `${hours}h${mins}m 重置` : `${hours}h 重置`;
  }
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  return remHours ? `${days}d${remHours}h 重置` : `${days}d 重置`;
}

export function formatResetFull(resetAt: number | null, now: number, notStarted = false): string {
  if (notStarted) return "未开始";
  if (resetAt === null || !Number.isFinite(resetAt) || !Number.isFinite(now) || resetAt <= now) return "";
  const formatted = formatLimitReset(resetAt, now);
  return formatted.date ? `${formatted.countdown} · ${formatted.date}` : formatted.countdown;
}

export function isWindowCurrent(
  window: Pick<RuntimeLimitSummary, "resetAt" | "observedAt">,
  now: number,
): boolean {
  if (
    window.observedAt !== undefined &&
    (!Number.isFinite(window.observedAt) || window.observedAt > now + USAGE_CLOCK_SKEW_MS)
  ) {
    return false;
  }
  return runtimeLimitIsCurrent(window, now);
}

export function isObservationStale(observedAt: number | null | undefined, now: number): boolean {
  if (observedAt == null || !Number.isFinite(observedAt) || !Number.isFinite(now)) return true;
  const age = now - observedAt;
  return age > USAGE_STALE_MS || age < -USAGE_CLOCK_SKEW_MS;
}

export function normalizeQuotaWindow(window: RuntimeQuotaWindow, now: number): NormalizedQuotaWindow {
  const remaining = window.remaining !== null && Number.isFinite(window.remaining)
    ? clampRemaining(window.remaining)
    : null;
  const observedAt = window.observedAt !== undefined && Number.isFinite(window.observedAt)
    ? window.observedAt
    : null;
  const resetAt = window.resetAt !== null && Number.isFinite(window.resetAt)
    ? window.resetAt
    : null;
  const notStarted = window.notStarted === true;
  const limited = window.limited === true;
  const low = isLowRemaining(remaining, limited);
  const stale = isObservationStale(observedAt, now);
  return {
    window: window.window,
    shortLabel: shortWindowLabel(window.window),
    remaining,
    percentText: formatRemainingPercent(remaining),
    limited,
    low,
    notStarted,
    resetAt,
    resetShortText: formatResetShort(resetAt, now, notStarted),
    resetFullText: formatResetFull(resetAt, now, notStarted),
    observedAt,
    stale,
  };
}

export function sortNormalizedWindows(windows: readonly NormalizedQuotaWindow[]): NormalizedQuotaWindow[] {
  return [...windows].sort((a, b) => WINDOW_RANK[a.window] - WINDOW_RANK[b.window]);
}

function preferNormalizedWindow(
  prev: NormalizedQuotaWindow | undefined,
  next: NormalizedQuotaWindow,
): boolean {
  if (!prev) return true;
  const nextAt = next.observedAt ?? 0;
  const prevAt = prev.observedAt ?? 0;
  if (nextAt !== prevAt) return nextAt > prevAt;
  if ((next.remaining !== null) !== (prev.remaining !== null)) return next.remaining !== null;
  if (next.limited !== prev.limited) return next.limited;
  if ((next.resetAt !== null) !== (prev.resetAt !== null)) return next.resetAt !== null;
  if (next.remaining !== null && prev.remaining !== null && next.remaining !== prev.remaining) {
    return next.remaining < prev.remaining;
  }
  return false;
}

function computeStaleNote(windows: readonly NormalizedQuotaWindow[], now: number): string | undefined {
  if (!windows.length) return undefined;
  const times = windows.map(w => w.observedAt);
  const oldest = times.some(t => t == null) ? null : Math.min(...(times as number[]));
  if (isObservationStale(oldest, now) || windows.some(w => w.remaining === null)) {
    return oldest == null ? "更新时间未知" : `更新于 ${pastClockText(oldest, now)}`;
  }
  return undefined;
}

/** Marks windows from before a failed reading as cached. */
function afterFailure<T extends NormalizedQuotaGroup>(group: T, error: RuntimeQuotaError | undefined, now: number): T {
  const times = group.windows.flatMap(w => w.observedAt ?? []);
  if (!error || times.some(at => at > error.at)) return group;
  return {
    ...group,
    windows: group.windows.map(w => ({ ...w, stale: true })),
    quotaError: error,
    staleNote: cachedQuotaText(error, times.length ? Math.min(...times) : null, now),
  };
}

function windowPriority(w: Pick<NormalizedQuotaWindow, "remaining" | "limited">): number {
  return w.limited ? -1 : w.remaining ?? Infinity;
}

function groupPriority(group: Pick<NormalizedQuotaGroup, "windows" | "limited">): number {
  if (group.limited) return -1;
  return group.windows.reduce((min, w) => Math.min(min, windowPriority(w)), Infinity);
}

function inferWindowKind(text: string): QuotaWindowKind {
  const trimmed = text.trim();
  if (/^(?:5\s*h|five_hour|5\s*小时)$/i.test(trimmed) || /(?:^|[\s·(（])(?:5\s*h|five_hour|5\s*小时)(?:$|[\s·)）])/i.test(trimmed)) {
    return "five_hour";
  }
  if (/^(?:weekly|每周|周|7\s*d)$/i.test(trimmed) || /(?:weekly|每周|周)/i.test(trimmed)) {
    return "weekly";
  }
  if (/^(?:primary|主窗口)$/i.test(trimmed)) return "primary";
  if (/^(?:secondary|副窗口|次窗口)$/i.test(trimmed)) return "secondary";
  return "unknown";
}

/**
 * Backward-compatible parser for older daemons that report percentage quota via `runtime.nativeUsage`.
 * Only accepts `unit === "%"`, skips expired/invalid samples, and NEVER includes raw `tokens` or `次` counters.
 */
export function parseNativeUsageQuotaGroups(
  nativeUsage: RuntimeSummary["nativeUsage"],
  now: number,
): RuntimeQuotaGroup[] {
  if (!nativeUsage?.length) return [];
  const grouped = new Map<string, { label?: string; windows: Map<QuotaWindowKind, RuntimeQuotaWindow> }>();
  for (const item of nativeUsage) {
    if (item.unit !== "%") continue;
    const rawLabel = item.label.trim();
    if (!rawLabel) continue;
    if (!Number.isFinite(item.value) || item.value < 0 || item.value > 100) continue;
    if (!Number.isSafeInteger(item.at) || item.at <= 0 || item.at > now + USAGE_CLOCK_SKEW_MS) continue;
    const resetAt = item.resetAt !== undefined && Number.isSafeInteger(item.resetAt) && item.resetAt > 0 ? item.resetAt : null;
    if (!runtimeLimitIsCurrent({ resetAt, observedAt: item.at }, now)) continue;

    const split = /^(.*?)\s*·\s*(.+?)(?:\s*剩余)?$/.exec(rawLabel);
    let groupLabel: string | undefined;
    let windowKind: QuotaWindowKind;
    if (split) {
      groupLabel = split[1]!.trim() || undefined;
      windowKind = inferWindowKind(split[2]!);
    } else {
      const stripped = rawLabel.replace(/\s*剩余$/, "").trim();
      const inferred = inferWindowKind(stripped);
      if (inferred !== "unknown" && /^(?:5\s*h|five_hour|5\s*小时|weekly|每周|周|7\s*d|primary|主窗口|secondary|副窗口|次窗口)$/i.test(stripped)) {
        windowKind = inferred;
      } else {
        groupLabel = stripped || undefined;
        windowKind = inferred;
      }
    }

    const key = groupLabel ? groupLabel.toLowerCase() : "default";
    const entry = grouped.get(key) ?? { ...(groupLabel && { label: groupLabel }), windows: new Map<QuotaWindowKind, RuntimeQuotaWindow>() };
    const prev = entry.windows.get(windowKind);
    if (!prev || item.at >= (prev.observedAt ?? 0)) {
      const remaining = clampRemaining(item.value / 100);
      entry.windows.set(windowKind, {
        window: windowKind,
        remaining,
        resetAt,
        observedAt: item.at,
        limited: remaining === 0,
      });
    }
    grouped.set(key, entry);
  }

  return [...grouped.entries()].map(([key, entry]) => ({
    key,
    ...(entry.label && { label: entry.label }),
    windows: [...entry.windows.values()].sort((a, b) => WINDOW_RANK[a.window] - WINDOW_RANK[b.window]),
  })).filter(group => group.windows.length > 0);
}

/** True when a runtime carries at least one current non-expired structured quota group window. */
export function hasCurrentQuotaGroups(runtime: Pick<RuntimeSummary, "login" | "quotaGroups">, now: number): boolean {
  if (runtime.login === "logged_out" || !runtime.quotaGroups?.length) return false;
  return runtime.quotaGroups.some(group => group.windows.some(w => isWindowCurrent(w, now)));
}

/** Deterministic live account numbering (`1..K` per visible runtime sorted by canonical account ID). */
function canonicalLiveAccountNumbers(
  machines: readonly Machine[],
  now: number,
): Map<string, { runtime: RuntimeLabel; n: number }> {
  const byRuntime = new Map<RuntimeLabel, Set<string>>();
  for (const machine of machines) {
    if (!machine.online || machine.presenceUnknown) continue;
    const loggedIn = new Set(
      visibleMachineRuntimes(machine)
        .filter(rt => isVisibleRuntime(rt.id) && rt.login === "logged_in")
        .map(rt => rt.id),
    );
    for (const account of machine.usage?.accounts ?? []) {
      if (!isVisibleRuntime(account.runtime) || !loggedIn.has(account.runtime)) continue;
      if (!account.windows.some(w => isWindowCurrent(w, now))) continue;
      const meta = runtimeById(account.runtime);
      if (!meta) continue;
      const set = byRuntime.get(meta.label) ?? new Set<string>();
      set.add(account.id);
      byRuntime.set(meta.label, set);
    }
  }
  const out = new Map<string, { runtime: RuntimeLabel; n: number }>();
  for (const [runtime, ids] of byRuntime) {
    const sorted = [...ids].sort((a, b) => a.localeCompare(b));
    sorted.forEach((id, idx) => {
      out.set(id, { runtime, n: idx + 1 });
    });
  }
  return out;
}

/**
 * Extracts normalized, current (non-expired) quota groups for a single runtime on a machine.
 * Priority:
 *   1. Structured `runtime.quotaGroups`
 *   2. `machine.usage?.accounts` windows for this runtime
 *   3. `runtime.limits` (active account windows)
 *   4. Percentage-only (`unit === "%"`) entries in `runtime.nativeUsage` (backward compat; never tokens/次)
 */
export function extractRuntimeQuotaGroups(
  machine: Pick<Machine, "id" | "name" | "online" | "presenceUnknown" | "disabledRuntimes" | "blockedRuntimes" | "usage">,
  runtime: RuntimeSummary,
  now: number,
  accountNumberById?: ReadonlyMap<string, { n: number }>,
): NormalizedQuotaGroup[] {
  return currentQuotaGroups(machine, runtime, now, accountNumberById).map(group => afterFailure(group, runtime.quotaError, now));
}

function currentQuotaGroups(
  machine: Pick<Machine, "id" | "name" | "online" | "presenceUnknown" | "disabledRuntimes" | "blockedRuntimes" | "usage">,
  runtime: RuntimeSummary,
  now: number,
  accountNumberById?: ReadonlyMap<string, { n: number }>,
): NormalizedQuotaGroup[] {
  if (!machine.online || machine.presenceUnknown) return [];
  if (!isVisibleRuntime(runtime.id)) return [];
  if (machine.disabledRuntimes?.includes(runtime.id) || machine.blockedRuntimes?.includes(runtime.id)) return [];
  if (runtime.login !== "logged_in") return [];

  // 1. Structured quotaGroups
  if (runtime.quotaGroups?.length) {
    const groups = runtime.quotaGroups.flatMap<NormalizedQuotaGroup>(group => {
      const windows = sortNormalizedWindows(
        group.windows.filter(w => isWindowCurrent(w, now)).map(w => normalizeQuotaWindow(w, now)),
      );
      if (!windows.length) return [];
      const staleNote = computeStaleNote(windows, now);
      return [{
        key: `${machine.id}:${group.key}`,
        ...(group.label && { label: group.label }),
        machineId: machine.id,
        machineName: machine.name,
        windows,
        limited: windows.some(w => w.limited),
        ...(staleNote && { staleNote }),
      }];
    });
    if (groups.length > 0) return groups;
  }

  // 2. Machine usage.accounts windows for this runtime
  const accounts = (machine.usage?.accounts ?? [])
    .filter(account => account.runtime === runtime.id)
    .flatMap(account => {
      const windows = sortNormalizedWindows(
        account.windows.filter(w => isWindowCurrent(w, now)).map(w => normalizeQuotaWindow(w, now)),
      );
      return windows.length > 0 ? [{ id: account.id, windows }] : [];
    })
    .sort((a, b) => a.id.localeCompare(b.id));

  if (accounts.length > 0) {
    const multiple = accounts.length > 1;
    return accounts.map((account, index) => {
      const n = accountNumberById?.get(account.id)?.n ?? index + 1;
      const staleNote = computeStaleNote(account.windows, now);
      return {
        key: `account:${account.id}`,
        ...(multiple && { label: `账号 ${n}` }),
        machineId: machine.id,
        machineName: machine.name,
        accountId: account.id,
        windows: account.windows,
        limited: account.windows.some(w => w.limited),
        ...(staleNote && { staleNote }),
      };
    });
  }

  // 3. Active-account runtime.limits
  const limitWindows = sortNormalizedWindows(
    runtime.limits.filter(w => isWindowCurrent(w, now)).map(w => normalizeQuotaWindow(w, now)),
  );
  if (limitWindows.length > 0) {
    const staleNote = computeStaleNote(limitWindows, now);
    return [{
      key: `${machine.id}:default`,
      machineId: machine.id,
      machineName: machine.name,
      windows: limitWindows,
      limited: limitWindows.some(w => w.limited),
      ...(staleNote && { staleNote }),
    }];
  }

  // 4. Backward-compatible nativeUsage percentage fallback (never tokens or 次)
  const nativeGroups = parseNativeUsageQuotaGroups(runtime.nativeUsage, now);
  if (nativeGroups.length > 0) {
    return nativeGroups.map(group => {
      const windows = sortNormalizedWindows(group.windows.map(w => normalizeQuotaWindow(w, now)));
      const staleNote = computeStaleNote(windows, now);
      return {
        key: `${machine.id}:native:${group.key}`,
        ...(group.label && { label: group.label }),
        machineId: machine.id,
        machineName: machine.name,
        windows,
        limited: windows.some(w => w.limited),
        ...(staleNote && { staleNote }),
      };
    });
  }

  return [];
}

function normalizeFallbackAccount(
  account: PopoverFallbackAccount,
  machineIds: readonly MachineId[],
  resolveMachine: (id: MachineId) => string,
  now: number,
): NormalizedQuotaGroup {
  const windows = sortNormalizedWindows(
    account.windows
      .filter(w => {
        if (w.resetAt !== null && w.resetAt <= now) return false;
        return w.used !== null || w.resetAt !== null || w.observedAt !== undefined;
      })
      .map(w => {
        const remaining = w.used === null ? null : clampRemaining(1 - w.used);
        const limited = !!account.limited && account.limited.window === w.window;
        const observedAt = w.observedAt ?? account.updatedAt ?? undefined;
        return normalizeQuotaWindow({
          window: w.window,
          remaining,
          resetAt: w.resetAt,
          ...(observedAt !== undefined && { observedAt }),
          limited,
        }, now);
      }),
  );

  const limited = !!account.limited;
  let limitedNote: string | undefined;
  if (account.limited) {
    const at = account.limited.displayResetAt !== undefined && account.limited.displayResetAt !== null
      ? account.limited.displayResetAt
      : account.limited.resetAt;
    const covered = at !== null && windows.some(w => w.resetAt === at && w.resetShortText.length > 0);
    limitedNote = covered ? "已达上限" : `已达上限 · ${at === null ? "重置时间未知" : `${resetText(at, now)} 重置`}`;
  }

  let staleNote: string | undefined;
  if (windows.length > 0) {
    const times = windows.map(w => w.observedAt);
    const oldest = times.some(t => t == null) ? null : Math.min(...(times as number[]));
    if (isObservationStale(oldest, now) || windows.some(w => w.remaining === null)) {
      staleNote = oldest == null ? "更新时间未知" : `更新于 ${pastClockText(oldest, now)}`;
    }
  }

  const label = account.label && account.label !== "当前账号" ? account.label : undefined;
  const machineName = machineIds.map(resolveMachine).join("、");
  return {
    key: `account:${account.account}`,
    ...(label && { label }),
    ...(machineIds.length === 1 && machineIds[0] ? { machineId: machineIds[0] } : {}),
    ...(machineName && { machineName }),
    accountId: account.account,
    windows,
    limited,
    ...(limitedNote && { limitedNote }),
    ...(staleNote && { staleNote }),
    ...(account.scheduledContinues?.length && { scheduledContinues: account.scheduledContinues }),
    ...(!windows.length && !limited && { emptyState: "missing" as const }),
  };
}

/**
 * Builds the unified StatusBar quota popover view-model across all online visible runtimes.
 * - Filters out hidden runtimes, disabled runtimes, offline machines, and presenceUnknown machines.
 * - Deduplicates ghost "暂未获取额度" rows when a runtime already has valid quota groups.
 * - Orders urgent runtimes (limited or <= 15% remaining) first, then stable VISIBLE_RUNTIMES order.
 * - Orders windows consistently (`five_hour` before `weekly`) inside every group.
 */
export function buildPopoverQuotaView(
  machines: readonly Machine[],
  connection: ConnectionState,
  now: number,
  options?: PopoverQuotaOptions,
): PopoverQuotaView {
  const resolveMachine = (id: MachineId) =>
    options?.machineName?.(id) ?? machines.find(m => m.id === id)?.name ?? id;

  const onlineMachines = machines.filter(m => m.online && !m.presenceUnknown);
  const onlineById = new Map(onlineMachines.map(m => [m.id, m]));
  const accountNumbers = canonicalLiveAccountNumbers(machines, now);

  const byRuntime = new Map<RuntimeLabel, {
    groups: NormalizedQuotaGroup[];
    accountGroups: Map<string, { group: NormalizedQuotaGroup; machineIds: Set<MachineId> }>;
    machinesWithData: Set<MachineId>;
    missingMachines: Set<MachineId>;
    recheckMachines: Set<MachineId>;
    updatedAt: number | null;
  }>();

  const slotOf = (runtime: RuntimeLabel) => {
    let slot = byRuntime.get(runtime);
    if (!slot) {
      slot = {
        groups: [],
        accountGroups: new Map(),
        machinesWithData: new Set(),
        missingMachines: new Set(),
        recheckMachines: new Set(),
        updatedAt: null,
      };
      byRuntime.set(runtime, slot);
    }
    return slot;
  };

  const noteUpdated = (slot: ReturnType<typeof slotOf>, at: number | null | undefined) => {
    if (at == null || !Number.isFinite(at) || at <= 0) return;
    if (slot.updatedAt === null || at > slot.updatedAt) slot.updatedAt = at;
  };

  const allMachinesWithOutput = new Set<MachineId>();

  if (connection === "connected") {
    for (const machine of onlineMachines) {
      const runtimes = visibleMachineRuntimes(machine);
      for (const rt of runtimes) {
        if (!isVisibleRuntime(rt.id)) continue;
        const meta = runtimeById(rt.id);
        if (!meta) continue;
        const runtime = meta.label;
        // A window without any number says nothing: the reason stands there instead.
        const extracted = extractRuntimeQuotaGroups(machine, rt, now, accountNumbers)
          .filter(group => group.limited || group.windows.some(w => w.remaining !== null || w.resetAt !== null));
        if (extracted.length > 0) {
          const slot = slotOf(runtime);
          slot.machinesWithData.add(machine.id);
          allMachinesWithOutput.add(machine.id);
          for (const group of extracted) {
            for (const w of group.windows) noteUpdated(slot, w.observedAt);
            if (group.accountId) {
              const existing = slot.accountGroups.get(group.accountId);
              if (existing) {
                existing.machineIds.add(machine.id);
                const merged = new Map(existing.group.windows.map(w => [w.window, w]));
                for (const w of group.windows) {
                  const prev = merged.get(w.window);
                  if (preferNormalizedWindow(prev, w)) merged.set(w.window, w);
                }
                const windows = sortNormalizedWindows([...merged.values()]);
                const staleNote = computeStaleNote(windows, now);
                const { staleNote: _prevStaleNote, quotaError: prevError, ...prevRest } = existing.group;
                existing.group = afterFailure<NormalizedQuotaGroup>({
                  ...prevRest,
                  windows,
                  limited: windows.some(w => w.limited),
                  ...(staleNote && { staleNote }),
                }, prevError && group.quotaError, now);
              } else {
                slot.accountGroups.set(group.accountId, { group, machineIds: new Set([machine.id]) });
              }
            } else {
              slot.groups.push(group);
            }
          }
        } else if (meta.liveQuota && isUsageAllowed(machine, rt.id)) {
          const slot = slotOf(runtime);
          slot.missingMachines.add(machine.id);
        }
      }
    }
  }

  for (const account of options?.accounts ?? []) {
    if (!isVisibleRuntimeLabel(account.runtime)) continue;
    if (account.billing === "metered") continue;
    const validMachines = account.machines.filter(id => {
      const m = onlineById.get(id);
      if (!m) return false;
      const rtId = runtimeByLabel(account.runtime)?.id;
      if (!rtId) return false;
      if (m.disabledRuntimes?.includes(rtId) || m.blockedRuntimes?.includes(rtId)) return false;
      return visibleMachineRuntimes(m).some(rt => rt.id === rtId);
    });
    if (!validMachines.length) continue;

    const slot = slotOf(account.runtime);
    const uncoveredMachines = validMachines.filter(id => !slot.machinesWithData.has(id));
    if (!uncoveredMachines.length) {
      if (account.scheduledContinues?.length) {
        const target = slot.groups[0] ?? [...slot.accountGroups.values()][0]?.group;
        if (target) {
          target.scheduledContinues = [...(target.scheduledContinues ?? []), ...account.scheduledContinues];
        }
      }
      continue;
    }

    const normalized = normalizeFallbackAccount(account, uncoveredMachines, resolveMachine, now);
    if (normalized.windows.length === 0 && !normalized.limited && !normalized.scheduledContinues?.length) {
      if (slot.machinesWithData.size === 0) {
        for (const id of uncoveredMachines) slot.missingMachines.add(id);
      }
      continue;
    }

    for (const id of uncoveredMachines) {
      slot.machinesWithData.add(id);
      slot.missingMachines.delete(id);
      allMachinesWithOutput.add(id);
    }
    noteUpdated(slot, account.updatedAt);
    for (const w of normalized.windows) noteUpdated(slot, w.observedAt);
    slot.groups.push(normalized);
  }

  for (const [runtime, ids] of options?.recheckMachines ?? []) {
    if (!isVisibleRuntimeLabel(runtime)) continue;
    for (const id of ids) {
      if (!onlineById.has(id)) continue;
      const slot = slotOf(runtime);
      if (!slot.machinesWithData.has(id)) {
        slot.recheckMachines.add(id);
        slot.missingMachines.delete(id);
        allMachinesWithOutput.add(id);
      }
    }
  }

  const registryIndex = new Map<RuntimeLabel, number>(VISIBLE_RUNTIMES.map((rt, idx) => [rt.label, idx]));
  const sections: PopoverRuntimeSection[] = [];

  for (const rtSpec of VISIBLE_RUNTIMES) {
    const slot = byRuntime.get(rtSpec.label);
    if (!slot) continue;

    const mergedAccounts = [...slot.accountGroups.entries()]
      .sort(([a], [b]) =>
        (accountNumbers.get(a)?.n ?? Number.MAX_SAFE_INTEGER) - (accountNumbers.get(b)?.n ?? Number.MAX_SAFE_INTEGER) ||
        a.localeCompare(b),
      )
      .map(([accountId, entry], index, arr): NormalizedQuotaGroup => {
        const machineIds = [...entry.machineIds];
        const uniqueNames = [...new Set(machineIds.map(resolveMachine))];
        const machineName = uniqueNames.join("、");
        const n = accountNumbers.get(accountId)?.n ?? index + 1;
        const { label: _prevLabel, machineId: _prevMachineId, ...rest } = entry.group;
        return {
          ...rest,
          ...(arr.length > 1 && { label: `账号 ${n}` }),
          ...(machineIds.length === 1 && machineIds[0] ? { machineId: machineIds[0] } : {}),
          machineName,
        };
      });

    const groups: NormalizedQuotaGroup[] = [...slot.groups, ...mergedAccounts];

    for (const machineId of slot.recheckMachines) {
      groups.push({
        key: `${machineId}:recheck`,
        machineId,
        machineName: resolveMachine(machineId),
        windows: [],
        limited: false,
        emptyState: "recheck_login",
      });
    }

    if (groups.length === 0 && slot.missingMachines.size > 0) {
      for (const machineId of slot.missingMachines) {
        allMachinesWithOutput.add(machineId);
        groups.push({
          key: `${machineId}:missing`,
          machineId,
          machineName: resolveMachine(machineId),
          windows: [],
          limited: false,
          emptyState: "missing",
          ...missingReason(onlineById.get(machineId), rtSpec.id),
        });
      }
    }

    if (!groups.length) continue;

    const priority = groups.reduce((min, g) => Math.min(min, groupPriority(g)), Infinity);
    sections.push({
      runtime: rtSpec.label,
      title: rtSpec.usageTitle,
      brandColor: rtSpec.colorVar || "var(--primary)",
      groups,
      updatedAt: slot.updatedAt,
      priority,
    });
  }

  sections.sort((a, b) => {
    const aUrgent = a.priority <= LOW_REMAINING + LOW_EPSILON;
    const bUrgent = b.priority <= LOW_REMAINING + LOW_EPSILON;
    if (aUrgent !== bUrgent) return aUrgent ? -1 : 1;
    if (aUrgent && bUrgent && a.priority !== b.priority) return a.priority - b.priority;
    return (registryIndex.get(a.runtime) ?? 99) - (registryIndex.get(b.runtime) ?? 99);
  });

  const multiMachine = allMachinesWithOutput.size > 1;
  const sharedMachineName = allMachinesWithOutput.size === 1
    ? resolveMachine([...allMachinesWithOutput][0]!)
    : null;

  return { sections, sharedMachineName, multiMachine };
}

function missingReason(machine: Machine | undefined, id: string): { emptyReason?: string } {
  const runtime = machine?.runtimes?.find(row => row.id === id);
  if (runtime?.quotaNone || runtime?.apiKeyAuth) return { emptyReason: "当前登录方式没有套餐额度" };
  if (!runtime?.quotaError) return {};
  const { reason } = runtime.quotaError;
  const step = quotaErrorStep(reason, runtimeById(id)?.label ?? id);
  return { emptyReason: `没有读到额度：${QUOTA_ERROR_TEXT[reason]}${step && `。${step}`}` };
}

/** Deterministic digest of current observed quota timestamps/values for auto-clearing transient refresh errors. */
export function quotaObservationDigest(machines: readonly Machine[], now: number): string {
  const parts: string[] = [];
  for (const m of machines) {
    if (!m.online || m.presenceUnknown) continue;
    for (const rt of visibleMachineRuntimes(m)) {
      for (const g of rt.quotaGroups ?? []) {
        for (const w of g.windows) {
          if (isWindowCurrent(w, now)) {
            parts.push(`${m.id}:${rt.id}:g:${g.key}:${w.window}:${w.observedAt ?? 0}:${w.remaining ?? "n"}:${w.limited ? 1 : 0}`);
          }
        }
      }
      for (const w of rt.limits) {
        if (isWindowCurrent(w, now)) {
          parts.push(`${m.id}:${rt.id}:l:${w.window}:${w.observedAt ?? 0}:${w.remaining ?? "n"}:${w.limited ? 1 : 0}`);
        }
      }
    }
    for (const acc of m.usage?.accounts ?? []) {
      for (const w of acc.windows) {
        if (isWindowCurrent(w, now)) {
          parts.push(`${m.id}:${acc.runtime}:a:${acc.id}:${w.window}:${w.observedAt}:${w.remaining ?? "n"}:${w.limited ? 1 : 0}`);
        }
      }
    }
  }
  return parts.sort().join("|");
}
