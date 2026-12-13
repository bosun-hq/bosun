import { shiftUsageDay, USAGE_CALENDAR_DAYS, USAGE_CLOCK_SKEW_MS, USAGE_DAYS, USAGE_STALE_MS,
  type UsageModelBucket, type UsageRuntime, type UsageSummaryDay, type UsageSummaryHour } from "@bosun/identity";
import { estimateCacheSavingsUsd, estimateUsageBucketUsd } from "@bosun/identity/usage-pricing";
import { codexProbeFailed, visibleRuntimes } from "../models";
import type { UsageDay } from "./limits";
import { runtimeNames } from "./runtime-labels";
import type { Machine } from "./types";
import { hourKey, lastHours, localDay, rangeLength, type UsageFilter, type UsageRange, type UsageTab } from "./usageModel";
import { LOGIN_PROBE_RUNTIME, RUNTIMES, runtimeByLabel } from "./runtime-registry";

/** Historical providers remain selectable after sign-out. Explicitly disabled runtimes stay hidden. */
export function usageBarRuntimes(machines: readonly Machine[], machineId: string | null, tab: UsageTab) {
  const scoped = machines.filter(machine => !machineId || machineId === machine.id);
  const seen = new Set(scoped.flatMap(machine => {
    const active = visibleRuntimes(machine).map(row => row.id);
    if (codexProbeFailed(machine)) active.push(LOGIN_PROBE_RUNTIME.id);
    if (tab === "limits") return active;
    return [
      ...active,
      ...(machine.usage?.accounts ?? []).map(row => row.runtime),
      ...(machine.usage?.extended?.days ?? machine.usage?.history?.days ?? []).map(row => row.runtime),
      ...(machine.usage?.extended?.hours ?? []).map(row => row.runtime),
      ...(tab === "tokens" ? machine.usage?.calendar?.days ?? [] : []).map(row => row.runtime),
    ].filter(id => !machine.machineSettings?.runtimePreferences?.disabled.includes(id));
  }));
  return RUNTIMES.filter(row => seen.has(row.id)).map(row => ({ id: row.label, label: row.label }));
}

export function usageAccounts(machines: readonly Machine[], filter: UsageFilter, liveOnly = false): string[] {
  const ids = machines.filter(machine => !filter.machineId || machine.id === filter.machineId)
    .flatMap(machine => {
      const active = liveOnly ? visibleRuntimes(machine) : null;
      return (machine.usage?.accounts ?? []).filter(account =>
        (!filter.runtime || runtimeNames[account.runtime] === filter.runtime) &&
        (active ? active.some(rt => rt.id === account.runtime) : !machine.machineSettings?.runtimePreferences?.disabled.includes(account.runtime))
      ).map(account => account.id);
    });
  return [...new Set(ids)].sort();
}

export interface LiveUsageHistory {
  usage: UsageDay[];
  /** Requested bucket keys, including those for which no machine reported data. */
  buckets: string[];
  /** Buckets covered by every machine in the selected scope. */
  days: string[];
  lastScanAt: number;
  stale: boolean;
  partial: boolean;
  foldedAccounts: boolean;
  unpriced: boolean;
  hasPrice: boolean;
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

/** Each verified machine's latest report replaces its old one. The same account on two
 * machines contributes their separate locally observed work, while filters share its alias. */
export function usageHistory(
  machines: readonly Machine[], filter: UsageFilter, now: number, range?: UsageRange | "calendar",
): LiveUsageHistory | null {
  if (runtimeByLabel(filter.runtime)?.usage.noHistory) return null;
  const scoped = machines.filter(machine => !filter.machineId || machine.id === filter.machineId);
  const reports = scoped.flatMap(machine => {
    const history = machine.usage?.history;
    return history && history.at <= now + USAGE_CLOCK_SKEW_MS ? [{ machine, history }] : [];
  });
  if (!reports.length) return null;
  const calendar = range === "calendar";
  const latest = reports.map(({ history }) => history.through).sort().at(-1)!;
  // A reporting machine can already be a day ahead of this device. Keep its observed dates visible.
  const through = calendar && localDay(now) > latest ? localDay(now) : latest;
  const hourly = range === "24h";
  const length = calendar ? USAGE_CALENDAR_DAYS : range ? rangeLength(range) : USAGE_DAYS;
  const buckets = hourly ? lastHours(now) :
    Array.from({ length }, (_, i) => shiftUsageDay(through, i + 1 - length));
  const requested = new Set(buckets);
  const coverage = new Map<string, number>();
  const usage: UsageDay[] = [];
  let partial = reports.length !== scoped.length;
  let unpriced = false;
  let hasPrice = false;
  for (const { machine, history } of reports) {
    const extended = machine.usage?.extended;
    const prior = calendar && extended ? machine.usage?.calendar : undefined;
    const incompleteHours = hourly && (extended?.hoursIncomplete || now - history.at >= USAGE_STALE_MS);
    const incompleteAccount = filter.account && history.foldedAccounts;
    const from = hourly ? extended && hourKey(extended.hourFrom) : prior?.from ?? (range ? extended?.from : undefined) ?? history.from;
    const to = hourly ? extended && hourKey(extended.hourThrough) : history.through;
    for (const bucket of buckets) {
      if (!incompleteHours && !incompleteAccount && from && to && bucket >= from && bucket <= to) {
        coverage.set(bucket, (coverage.get(bucket) ?? 0) + 1);
      }
      else partial = true;
    }
    const rows = hourly ? (extended?.hours ?? []).map(row => ({ ...row, day: hourKey(row.hour) })) :
      (range ? extended?.days : undefined) ?? history.days;
    const totals = mergeUsageBuckets(prior ? [...prior.days, ...rows] : rows);
    const breakdown = calendar ? undefined : machine.usage?.modelBreakdown;
    const modelRows = hourly ? (breakdown?.hours ?? []).map(row => ({ ...row, day: hourKey(row.hour) })) :
      breakdown?.days ?? [];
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
    for (const [key, row] of totals) {
      const runtime = runtimeNames[row.runtime];
      if (machine.machineSettings?.runtimePreferences?.disabled.includes(row.runtime)) continue;
      if (!requested.has(row.day) || (filter.runtime && runtime !== filter.runtime) ||
          (filter.account && row.account !== filter.account)) continue;
      const bucketModels = modelsByBucket.get(key);
      const models = bucketModels && [...bucketModels.values()].map(model => ({
        model: model.model, inputTokens: model.input, outputTokens: model.output,
        estimatedCostUsd: estimateUsageBucketUsd(model.model, model),
        cacheSavingsUsd: estimateCacheSavingsUsd(model.model, model),
        cacheReadTokens: model.cacheRead, cacheWriteTokens: model.cacheWrite,
      }));
      usage.push({ day: row.day, machineId: machine.id, runtime, account: row.account,
        inputTokens: row.input, outputTokens: row.output, costUsd: row.costUsd,
        requests: row.requests, unpriced: row.unpriced,
        ...(row.fastExtraUsd !== undefined && { fastExtraUsd: row.fastExtraUsd }), ...(models && { models }) });
      unpriced ||= row.unpriced > 0;
      hasPrice ||= row.requests > row.unpriced;
    }
  }
  return {
    usage, buckets, days: buckets.filter(bucket => coverage.get(bucket) === scoped.length),
    lastScanAt: Math.max(...reports.map(({ history }) => history.at)),
    stale: reports.some(({ history }) => now - history.at >= USAGE_STALE_MS),
    partial,
    foldedAccounts: reports.some(({ history }) => history.foldedAccounts),
    unpriced, hasPrice,
  };
}
