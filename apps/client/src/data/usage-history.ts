import { isUsageLogSourceId, runtimeLimitIsCurrent, shiftUsageDay, USAGE_CALENDAR_DAYS, USAGE_CLOCK_SKEW_MS, USAGE_DAYS, USAGE_STALE_MS,
  type UsageModelBucket, type UsageRuntime, type UsageSummary, type UsageSummaryDay, type UsageSummaryHour } from "@bosun/identity";
import { estimateCacheSavingsUsd, estimateUsageBucketUsd } from "@bosun/identity/usage-pricing";
import { codexProbeFailed, usageQuotaRuntimes, visibleRuntimes } from "../models";
import type { UsageDay } from "./limits";
import { runtimeNames } from "./runtime-labels";
import type { Machine, Runtime } from "./types";
import { hourKey, lastHours, localDay, rangeLength, type UsageFilter, type UsageRange, type UsageTab } from "./usageModel";
import { isVisibleRuntime, isVisibleRuntimeLabel, LOGIN_PROBE_RUNTIME, runtimeByLabel, VISIBLE_RUNTIMES } from "./runtime-registry";

/** Historical providers remain selectable after sign-out. Explicitly disabled runtimes stay hidden. */
export function usageBarRuntimes(
  machines: readonly Machine[],
  machineId: string | null,
  tab: UsageTab,
  verifiedLogins?: ReadonlyMap<string, ReadonlySet<string>>,
) {
  const scoped = machines.filter(machine => !machineId || machineId === machine.id);
  const seen = new Set(scoped.flatMap(machine => {
    const active = usageQuotaRuntimes(machine, verifiedLogins).map(row => row.id);
    if (codexProbeFailed(machine)) active.push(LOGIN_PROBE_RUNTIME.id);
    if (tab === "limits") return active;
    return [
      ...active,
      ...(machine.usage?.accounts ?? []).map(row => row.runtime),
      ...(machine.usage?.extended?.days ?? machine.usage?.history?.days ?? []).map(row => row.runtime),
      ...(machine.usage?.extended?.hours ?? []).map(row => row.runtime),
      ...(tab === "tokens" ? machine.usage?.calendar?.days ?? [] : []).map(row => row.runtime),
    ].filter(id => isVisibleRuntime(id) && !machine.machineSettings?.runtimePreferences?.disabled.includes(id));
  }));
  return VISIBLE_RUNTIMES.filter(row => seen.has(row.id)).map(row => ({ id: row.label, label: row.label }));
}

export interface UsageAccountsOptions {
  liveOnly?: boolean;
  now?: number;
  range?: UsageRange | "calendar";
}

function hasCurrentQuotaWindow(
  windows: readonly { observedAt?: number; resetAt: number | null }[],
  now: number,
): boolean {
  return windows.some(w =>
    (w.observedAt === undefined || (Number.isFinite(w.observedAt) && w.observedAt <= now + USAGE_CLOCK_SKEW_MS)) &&
    runtimeLimitIsCurrent(w, now),
  );
}

/**
 * Canonical account IDs present in the active `(provider, machine, date range)` scope.
 * - On live quota surfaces (`liveOnly: true`), only accounts with current non-expired quota windows
 *   on online logged-in enabled runtimes appear (empty/historical aliases are excluded).
 * - On history surfaces (`liveOnly: false`), only accounts with actual reconciled usage rows in
 *   the chosen date range appear (empty 30d aliases vanish while real older identities in 90d/calendar
 *   remain preserved).
 */
export function usageAccounts(
  machines: readonly Machine[],
  filter: UsageFilter,
  liveOrOptions: boolean | UsageAccountsOptions = false,
): string[] {
  const opts: UsageAccountsOptions = typeof liveOrOptions === "boolean"
    ? { liveOnly: liveOrOptions }
    : liveOrOptions;
  const liveOnly = opts.liveOnly === true;
  const scoped = machines.filter(machine => !filter.machineId || machine.id === filter.machineId);

  const rankIds = (ids: Iterable<string>, nowForRank: number | undefined): string[] => {
    const list = [...new Set(ids)];
    if (nowForRank === undefined || nowForRank <= 0) return list.sort();
    const numbers = canonicalAccountNumbers(machines, {
      now: nowForRank,
      ...(opts.range !== undefined && { range: opts.range }),
      machineId: filter.machineId,
      runtime: filter.runtime,
      tab: liveOnly ? "limits" : "cost",
    });
    const rtIndex = new Map<Runtime, number>(VISIBLE_RUNTIMES.map((r, i) => [r.label, i]));
    return list.sort((a, b) => {
      const na = numbers.get(a);
      const nb = numbers.get(b);
      if (na && nb) {
        const ra = rtIndex.get(na.runtime) ?? 99;
        const rb = rtIndex.get(nb.runtime) ?? 99;
        if (ra !== rb) return ra - rb;
        if (na.n !== nb.n) return na.n - nb.n;
      } else if (na || nb) {
        return na ? -1 : 1;
      }
      return a.localeCompare(b);
    });
  };

  if (liveOnly) {
    const ids = new Set<string>();
    for (const machine of scoped) {
      if (!machine.online || machine.presenceUnknown) continue;
      const loggedIn = new Set(
        visibleRuntimes(machine)
          .filter(rt => isVisibleRuntime(rt.id) && rt.login === "logged_in")
          .map(rt => rt.id),
      );
      for (const account of machine.usage?.accounts ?? []) {
        if (!isVisibleRuntime(account.runtime) || !loggedIn.has(account.runtime)) continue;
        if (filter.runtime && runtimeNames[account.runtime] !== filter.runtime) continue;
        const ok = opts.now !== undefined
          ? hasCurrentQuotaWindow(account.windows, opts.now)
          : account.windows.length > 0;
        if (ok) ids.add(account.id);
      }
    }
    return rankIds(ids, opts.now);
  }

  const effectiveNow = opts.now ?? Math.max(
    0,
    ...scoped.map(m => m.usage?.history?.at ?? 0),
  );
  if (effectiveNow > 0) {
    const report = usageHistory(
      machines,
      { machineId: filter.machineId, runtime: filter.runtime },
      effectiveNow,
      opts.range,
    );
    if (report) {
      const ids = new Set<string>();
      for (const row of report.usage) {
        if (row.account) ids.add(row.account);
      }
      return rankIds(ids, effectiveNow);
    }
    // Scoped machines have history metadata or none at all; never surface dead/empty aliases
    // when no usage rows exist in the selected range.
    if (scoped.some(m => m.usage?.history)) return [];
  }

  // Fallback only when no machine carries a history snapshot (e.g. quota-only fixtures).
  const ids = scoped.flatMap(machine =>
    (machine.usage?.accounts ?? []).filter(account =>
      isVisibleRuntime(account.runtime) &&
      (!filter.runtime || runtimeNames[account.runtime] === filter.runtime) &&
      !machine.machineSettings?.runtimePreferences?.disabled.includes(account.runtime) &&
      account.windows.length > 0,
    ).map(account => account.id),
  );
  return rankIds(ids, opts.now);
}

export interface CanonicalAccountNumberOptions {
  now: number;
  range?: UsageRange | "calendar";
  machineId?: string | null;
  runtime?: string | null;
  tab?: UsageTab;
}

/**
 * Single canonical account-numbering facet shared across StatusBar, Usage Limits, and Usage History.
 * Live accounts with current quota windows are numbered `1..K` first (sorted by canonical ID),
 * followed by preserved real older identities with historical rows (`K+1..N`), so the active
 * account keeps the exact same number across Status, Limits, 24h, 7d, 30d, and 90d while empty/dead
 * aliases never steal ordinals or appear.
 */
export function canonicalAccountNumbers(
  machines: readonly Machine[],
  options: CanonicalAccountNumberOptions,
): Map<string, { runtime: Runtime; n: number }> {
  const liveByRuntime = new Map<Runtime, Set<string>>();
  for (const machine of machines) {
    if (!machine.online || machine.presenceUnknown) continue;
    const loggedIn = new Set(
      visibleRuntimes(machine)
        .filter(rt => isVisibleRuntime(rt.id) && rt.login === "logged_in")
        .map(rt => rt.id),
    );
    for (const account of machine.usage?.accounts ?? []) {
      if (!isVisibleRuntime(account.runtime) || !loggedIn.has(account.runtime)) continue;
      if (!hasCurrentQuotaWindow(account.windows, options.now)) continue;
      const runtime = runtimeNames[account.runtime];
      if (options.runtime && runtime !== options.runtime) continue;
      const set = liveByRuntime.get(runtime) ?? new Set<string>();
      set.add(account.id);
      liveByRuntime.set(runtime, set);
    }
  }

  const historyByRuntime = new Map<Runtime, Set<string>>();
  const calendarByRuntime = new Map<Runtime, Set<string>>();
  const collectFromHistory = (
    target: Map<Runtime, Set<string>>,
    machineId: string | null,
    range: UsageRange | "calendar",
  ) => {
    const report = usageHistory(
      machines,
      { machineId, runtime: options.runtime ?? null },
      options.now,
      range,
    );
    if (!report) return;
    for (const row of report.usage) {
      if (!row.account) continue;
      const set = target.get(row.runtime) ?? new Set<string>();
      set.add(row.account);
      target.set(row.runtime, set);
    }
  };
  collectFromHistory(historyByRuntime, null, "90d");
  if (options.machineId) {
    collectFromHistory(historyByRuntime, options.machineId, "90d");
  }
  if (machines.some(m => m.usage?.calendar?.days.length)) {
    collectFromHistory(calendarByRuntime, null, "calendar");
    if (options.machineId) {
      collectFromHistory(calendarByRuntime, options.machineId, "calendar");
    }
  }

  const runtimes = new Set<Runtime>([
    ...liveByRuntime.keys(),
    ...historyByRuntime.keys(),
    ...calendarByRuntime.keys(),
  ]);
  const numbers = new Map<string, { runtime: Runtime; n: number }>();
  for (const runtime of runtimes) {
    const liveIds = [...(liveByRuntime.get(runtime) ?? [])].sort();
    const seen = new Set(liveIds);
    const ninetyDayIds = [...(historyByRuntime.get(runtime) ?? [])]
      .filter(id => !seen.has(id))
      .sort();
    for (const id of ninetyDayIds) seen.add(id);
    const calendarOnlyIds = [...(calendarByRuntime.get(runtime) ?? [])]
      .filter(id => !seen.has(id))
      .sort();
    [...liveIds, ...ninetyDayIds, ...calendarOnlyIds].forEach((id, index) => {
      numbers.set(id, { runtime, n: index + 1 });
    });
  }
  return numbers;
}

export function canonicalAccountLabels(
  machines: readonly Machine[],
  options: CanonicalAccountNumberOptions,
  visibleIds?: readonly string[],
): (id: string) => string {
  const numbers = canonicalAccountNumbers(machines, options);
  const scopeRuntimes = visibleIds
    ? new Set(visibleIds.map(id => numbers.get(id)?.runtime).filter((r): r is Runtime => r !== undefined))
    : new Set([...numbers.values()].map(entry => entry.runtime));
  const several = !options.runtime && scopeRuntimes.size > 1;
  return id => {
    const entry = numbers.get(id);
    return entry ? `${several ? `${entry.runtime} · ` : ""}账号 ${entry.n}` : "账号";
  };
}

export interface LiveUsageHistory {
  usage: UsageDay[];
  /** Requested bucket keys, including those for which no machine reported data. */
  buckets: string[];
  /** Buckets covered by every machine/source in the selected scope. */
  days: string[];
  lastScanAt: number;
  stale: boolean;
  partial: boolean;
  foldedAccounts: boolean;
  unpriced: boolean;
  hasPrice: boolean;
  /** Machines whose history lacked authenticated per-source identity (`usage.sources`) and were
   * excluded from confirmed multi-machine totals (still inspectable via single-machine filter). */
  unresolvedLegacyMachines?: { id: string; name: string }[];
}

function modelBucket(day: string | number, runtime: UsageRuntime, account: string | null): string {
  return `${day}/${runtime}/${account ?? ""}`;
}

/** Several local streams can share an account alias, including the null bucket for folded accounts.
 * Copy the first row so merging never changes the machine's last report. */
export function mergeUsageBuckets<T extends UsageSummaryDay | UsageSummaryHour>(rows: readonly T[]): Map<string, T> {
  const buckets = new Map<string, T>();
  for (const row of rows) {
    const key = modelBucket("day" in row ? row.day : row.hour, row.runtime, row.account);
    const sum = buckets.get(key);
    if (!sum) {
      buckets.set(key, { ...row });
      continue;
    }
    sum.input += row.input;
    sum.output += row.output;
    sum.requests += row.requests;
    sum.unpriced += row.unpriced;
    sum.costUsd += row.costUsd;
    if (row.fastExtraUsd !== undefined) sum.fastExtraUsd = (sum.fastExtraUsd ?? 0) + row.fastExtraUsd;
  }
  return buckets;
}

type PreparedMachineReport = {
  machine: Machine;
  history: NonNullable<UsageSummary["history"]>;
  hoursIncompleteFlag: boolean;
  incompleteHours: boolean;
  incompleteAccount: boolean;
  from: string | undefined;
  to: string | undefined;
  totals: Map<string, UsageSummaryDay>;
  modelsByBucket: Map<string, Map<string, UsageModelBucket>>;
  byRuntimeBucket: Map<UsageRuntime, Map<string, { rows: { key: string; row: UsageSummaryDay }[]; requests: number; tokens: number }>>;
  anyRowsByRuntime: Set<UsageRuntime>;
};

function runtimeSourceId(machine: Machine, runtime: UsageRuntime): string | undefined {
  const raw = machine.usage?.sources?.[runtime];
  return isUsageLogSourceId(raw) ? raw : undefined;
}

function prepareMachineReport(
  machine: Machine,
  history: NonNullable<UsageSummary["history"]>,
  filter: UsageFilter,
  now: number,
  range: UsageRange | "calendar" | undefined,
  requested: ReadonlySet<string>,
): PreparedMachineReport {
  const calendar = range === "calendar";
  const hourly = range === "24h";
  const extended = machine.usage?.extended;
  const prior = calendar && extended ? machine.usage?.calendar : undefined;
  const hoursIncompleteFlag = hourly && !!extended?.hoursIncomplete;
  const incompleteHours = hourly && (hoursIncompleteFlag || now - history.at >= USAGE_STALE_MS);
  const incompleteAccount = !!filter.account && history.foldedAccounts;
  const from = hourly ? extended && hourKey(extended.hourFrom) : prior?.from ?? (range ? extended?.from : undefined) ?? history.from;
  const to = hourly ? extended && hourKey(extended.hourThrough) : history.through;

  const rows: UsageSummaryDay[] = hourly
    ? (extended?.hours ?? []).map(row => ({ ...row, day: hourKey(row.hour) }))
    : (range ? extended?.days : undefined) ?? history.days;
  const totals = mergeUsageBuckets(prior ? [...prior.days, ...rows] : rows);

  const breakdown = calendar ? undefined : machine.usage?.modelBreakdown;
  const modelRows = hourly
    ? (breakdown?.hours ?? []).map(row => ({ ...row, day: hourKey(row.hour) }))
    : breakdown?.days ?? [];
  const modelsByBucket = new Map<string, Map<string, UsageModelBucket>>();
  for (const row of modelRows) {
    const key = modelBucket(row.day, row.runtime, row.account);
    if (!totals.has(key)) continue;
    const models = modelsByBucket.get(key) ?? new Map<string, UsageModelBucket>();
    const sum = models.get(row.model);
    if (sum) {
      sum.input += row.input;
      sum.output += row.output;
      sum.cacheRead += row.cacheRead;
      sum.cacheWrite += row.cacheWrite;
    } else models.set(row.model, { ...row });
    modelsByBucket.set(key, models);
  }

  const anyRowsByRuntime = new Set<UsageRuntime>();
  for (const row of [
    ...history.days,
    ...(extended?.days ?? []),
    ...(extended?.hours ?? []),
    ...(machine.usage?.calendar?.days ?? []),
  ]) {
    if (isVisibleRuntime(row.runtime) && !machine.machineSettings?.runtimePreferences?.disabled.includes(row.runtime) && row.requests > 0) {
      anyRowsByRuntime.add(row.runtime);
    }
  }

  const byRuntimeBucket: PreparedMachineReport["byRuntimeBucket"] = new Map();
  for (const [key, row] of totals) {
    if (!isVisibleRuntime(row.runtime)) continue;
    if (machine.machineSettings?.runtimePreferences?.disabled.includes(row.runtime)) continue;
    if (!requested.has(row.day)) continue;
    let bucketMap = byRuntimeBucket.get(row.runtime);
    if (!bucketMap) {
      bucketMap = new Map();
      byRuntimeBucket.set(row.runtime, bucketMap);
    }
    let slot = bucketMap.get(row.day);
    if (!slot) {
      slot = { rows: [], requests: 0, tokens: 0 };
      bucketMap.set(row.day, slot);
    }
    slot.rows.push({ key, row });
    slot.requests += row.requests;
    slot.tokens += row.input + row.output;
  }

  return {
    machine,
    history,
    hoursIncompleteFlag,
    incompleteHours,
    incompleteAccount,
    from,
    to,
    totals,
    modelsByBucket,
    byRuntimeBucket,
    anyRowsByRuntime,
  };
}

function coversBucket(entry: PreparedMachineReport, bucket: string): boolean {
  return !entry.incompleteHours && !entry.incompleteAccount &&
    !!entry.from && !!entry.to && bucket >= entry.from && bucket <= entry.to;
}

function coversBucketSpan(entry: PreparedMachineReport, bucket: string): boolean {
  return !entry.hoursIncompleteFlag && !entry.incompleteAccount &&
    !!entry.from && !!entry.to && bucket >= entry.from && bucket <= entry.to;
}

function compareBucketWinner(
  a: { entry: PreparedMachineReport; requests: number; tokens: number },
  b: { entry: PreparedMachineReport; requests: number; tokens: number },
  bucket: string,
): number {
  // Prefer the newest complete authoritative report covering this bucket so a newer complete
  // scan that corrects down an inflated older count (e.g. 200 -> 100) wins immediately; fall back
  // to older/incomplete data only when no newer complete covering report exists.
  const aComplete = coversBucket(a.entry, bucket);
  const bComplete = coversBucket(b.entry, bucket);
  if (aComplete !== bComplete) return aComplete ? -1 : 1;
  const aSpan = coversBucketSpan(a.entry, bucket);
  const bSpan = coversBucketSpan(b.entry, bucket);
  if (aSpan !== bSpan) return aSpan ? -1 : 1;
  if (a.entry.history.at !== b.entry.history.at) return b.entry.history.at - a.entry.history.at;
  if (a.entry.machine.online !== b.entry.machine.online) return a.entry.machine.online ? -1 : 1;
  if (a.requests !== b.requests) return b.requests - a.requests;
  if (a.tokens !== b.tokens) return b.tokens - a.tokens;
  return a.entry.machine.id.localeCompare(b.entry.machine.id);
}

/**
 * Aggregates usage history across the selected scope:
 * - Single-machine view (`filter.machineId !== null`) retains that machine's full historical view.
 * - Multi-machine view (`filter.machineId === null`) uses authenticated per-source identity
 *   (`usage.sources[runtime]`) to reconcile ONLY overlapping buckets within the same physical
 *   source while preserving uncovered valid history from every report.
 * - Distinct authenticated sources NEVER collapse (even on the same host under the same account).
 * - When authenticated sources exist for a runtime, unresolved legacy writers lacking
 *   `usage.sources[runtime]` are excluded from confirmed multi-machine totals and returned in
 *   `unresolvedLegacyMachines` so the UI labels them transparently. When no authenticated source
 *   exists for a runtime, legacy writers are never heuristically merged by hostname, path, or counts.
 */
export function usageHistory(
  machines: readonly Machine[], filter: UsageFilter, now: number, range?: UsageRange | "calendar",
): LiveUsageHistory | null {
  if (filter.runtime && (!isVisibleRuntimeLabel(filter.runtime) || runtimeByLabel(filter.runtime)?.usage.noHistory)) return null;
  const scoped = machines.filter(machine => !filter.machineId || machine.id === filter.machineId);
  const rawReports = scoped.flatMap(machine => {
    const history = machine.usage?.history;
    return history && history.at <= now + USAGE_CLOCK_SKEW_MS ? [{ machine, history }] : [];
  });
  if (!rawReports.length) return null;

  const calendar = range === "calendar";
  const latest = rawReports.map(({ history }) => history.through).sort().at(-1)!;
  // A reporting machine can already be a day ahead of this device. Keep its observed dates visible.
  const through = calendar && localDay(now) > latest ? localDay(now) : latest;
  const hourly = range === "24h";
  const length = calendar ? USAGE_CALENDAR_DAYS : range ? rangeLength(range) : USAGE_DAYS;
  const buckets = hourly ? lastHours(now) :
    Array.from({ length }, (_, i) => shiftUsageDay(through, i + 1 - length));
  const requested = new Set(buckets);

  const prepared = rawReports.map(({ machine, history }) =>
    prepareMachineReport(machine, history, filter, now, range, requested),
  );

  const relevantRuntimes: UsageRuntime[] = filter.runtime
    ? [runtimeByLabel(filter.runtime)!.id as UsageRuntime]
    : VISIBLE_RUNTIMES.map(r => r.id as UsageRuntime);

  const excludedRuntimesByMachine = new Map<string, Set<UsageRuntime>>();
  const unresolvedLegacyById = new Map<string, { id: string; name: string }>();
  const usage: UsageDay[] = [];
  let unpriced = false;
  let hasPrice = false;

  const pushRows = (entry: PreparedMachineReport, rows: readonly { key: string; row: UsageSummaryDay }[]) => {
    for (const { key, row } of rows) {
      if (filter.account && row.account !== filter.account) continue;
      const runtime = runtimeNames[row.runtime];
      const bucketModels = entry.modelsByBucket.get(key);
      const models = bucketModels && [...bucketModels.values()].map(model => ({
        model: model.model, inputTokens: model.input, outputTokens: model.output,
        estimatedCostUsd: estimateUsageBucketUsd(model.model, model),
        cacheSavingsUsd: estimateCacheSavingsUsd(model.model, model),
        cacheReadTokens: model.cacheRead, cacheWriteTokens: model.cacheWrite,
      }));
      usage.push({
        day: row.day, machineId: entry.machine.id, runtime, account: row.account,
        inputTokens: row.input, outputTokens: row.output, costUsd: row.costUsd,
        requests: row.requests, unpriced: row.unpriced,
        ...(row.fastExtraUsd !== undefined && { fastExtraUsd: row.fastExtraUsd }),
        ...(models && { models }),
      });
      unpriced ||= row.unpriced > 0;
      hasPrice ||= row.requests > row.unpriced;
    }
  };

  if (filter.machineId) {
    // Single-machine view: preserve complete per-device history without exclusion.
    for (const entry of prepared) {
      for (const rt of relevantRuntimes) {
        const bucketMap = entry.byRuntimeBucket.get(rt);
        if (!bucketMap) continue;
        for (const bucket of buckets) {
          const slot = bucketMap.get(bucket);
          if (slot) pushRows(entry, slot.rows);
        }
      }
    }
  } else {
    // Multi-machine view: authenticated per-source bucket reconciliation + honest legacy exclusion.
    for (const rt of relevantRuntimes) {
      const authBySource = new Map<string, PreparedMachineReport[]>();
      const legacyEntries: PreparedMachineReport[] = [];

      for (const entry of prepared) {
        if (entry.machine.machineSettings?.runtimePreferences?.disabled.includes(rt)) continue;
        const src = runtimeSourceId(entry.machine, rt);
        if (src) {
          const group = authBySource.get(src) ?? [];
          group.push(entry);
          authBySource.set(src, group);
        } else if (entry.anyRowsByRuntime.has(rt)) {
          legacyEntries.push(entry);
        }
      }

      if (authBySource.size > 0 && legacyEntries.length > 0) {
        for (const legacy of legacyEntries) {
          const set = excludedRuntimesByMachine.get(legacy.machine.id) ?? new Set<UsageRuntime>();
          set.add(rt);
          excludedRuntimesByMachine.set(legacy.machine.id, set);
          if ((legacy.byRuntimeBucket.get(rt)?.size ?? 0) > 0) {
            unresolvedLegacyById.set(legacy.machine.id, { id: legacy.machine.id, name: legacy.machine.name });
          }
        }
      }

      // Emit authenticated sources: reconcile overlapping buckets ONLY; preserve uncovered buckets.
      for (const members of authBySource.values()) {
        if (members.length === 1) {
          const only = members[0]!;
          const bucketMap = only.byRuntimeBucket.get(rt);
          if (!bucketMap) continue;
          for (const bucket of buckets) {
            const slot = bucketMap.get(bucket);
            if (slot) pushRows(only, slot.rows);
          }
          continue;
        }
        for (const bucket of buckets) {
          const contenders: { entry: PreparedMachineReport; rows: { key: string; row: UsageSummaryDay }[]; requests: number; tokens: number }[] = [];
          for (const member of members) {
            const slot = member.byRuntimeBucket.get(rt)?.get(bucket);
            if (slot && slot.rows.length > 0) {
              contenders.push({ entry: member, rows: slot.rows, requests: slot.requests, tokens: slot.tokens });
            }
          }
          if (!contenders.length) continue;
          contenders.sort((a, b) => compareBucketWinner(a, b, bucket));
          const winner = contenders[0]!;
          pushRows(winner.entry, winner.rows);
        }
      }

      // When NO authenticated writer exists for this runtime, emit legacy writers independently
      // (NEVER infer sameness from sshHost, homeDirectory, machine names, or counter patterns).
      if (authBySource.size === 0) {
        for (const legacy of legacyEntries) {
          const bucketMap = legacy.byRuntimeBucket.get(rt);
          if (!bucketMap) continue;
          for (const bucket of buckets) {
            const slot = bucketMap.get(bucket);
            if (slot) pushRows(legacy, slot.rows);
          }
        }
      }
    }
  }

  // Determine which prepared reports were completely excluded as unresolved legacy provenance
  // across the active runtime scope so they don't falsely poison confirmed freshness/coverage.
  const fullyExcludedLegacy = new Set<string>();
  if (!filter.machineId) {
    for (const entry of prepared) {
      const excluded = excludedRuntimesByMachine.get(entry.machine.id);
      if (!excluded?.size) continue;
      const activeRelevant = relevantRuntimes.filter(rt => entry.anyRowsByRuntime.has(rt));
      if (activeRelevant.length > 0 && activeRelevant.every(rt => excluded.has(rt))) {
        fullyExcludedLegacy.add(entry.machine.id);
      }
    }
  }

  const activePrepared = prepared.filter(entry => !fullyExcludedLegacy.has(entry.machine.id));

  // Group active writers that share verified authenticated source IDs across their relevant runtimes
  // into unified coverage/freshness units so an older same-source snapshot does not mask a fresh
  // report covering the remaining window.
  const unitGroups: PreparedMachineReport[][] = [];
  if (filter.machineId) {
    for (const entry of activePrepared) unitGroups.push([entry]);
  } else {
    const groupBySignature = new Map<string, PreparedMachineReport[]>();
    for (const entry of activePrepared) {
      const sigParts = relevantRuntimes
        .filter(rt => !entry.machine.machineSettings?.runtimePreferences?.disabled.includes(rt))
        .map(rt => {
          const src = runtimeSourceId(entry.machine, rt);
          return src ? `${rt}:${src}` : null;
        })
        .filter((s): s is string => s !== null);
      const sig = sigParts.length > 0 ? sigParts.join("|") : `machine:${entry.machine.id}`;
      const list = groupBySignature.get(sig) ?? [];
      list.push(entry);
      groupBySignature.set(sig, list);
    }
    unitGroups.push(...groupBySignature.values());
  }

  const missingScopedMachines = scoped.filter(m => !rawReports.some(r => r.machine.id === m.id)).length;
  const expectedUnitCount = unitGroups.length + missingScopedMachines;
  const coverage = new Map<string, number>();
  let partial = missingScopedMachines > 0;

  for (const group of unitGroups) {
    for (const bucket of buckets) {
      if (group.some(member => coversBucket(member, bucket))) {
        coverage.set(bucket, (coverage.get(bucket) ?? 0) + 1);
      } else {
        partial = true;
      }
    }
  }

  const unresolvedLegacyMachines = [...unresolvedLegacyById.values()]
    .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));

  const lastScanAt = activePrepared.length
    ? Math.max(...activePrepared.map(e => e.history.at))
    : Math.max(...prepared.map(e => e.history.at));

  const stale = unitGroups.some(group => Math.max(...group.map(m => m.history.at)) <= now - USAGE_STALE_MS);

  return {
    usage,
    buckets,
    days: expectedUnitCount > 0 ? buckets.filter(bucket => coverage.get(bucket) === expectedUnitCount) : [],
    lastScanAt,
    stale,
    partial,
    foldedAccounts: activePrepared.some(e => e.history.foldedAccounts),
    unpriced,
    hasPrice,
    ...(unresolvedLegacyMachines.length > 0 && { unresolvedLegacyMachines }),
  };
}
