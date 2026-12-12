import { shiftUsageDay, USAGE_CLOCK_SKEW_MS, USAGE_DAYS, USAGE_STALE_MS, type UsageRuntime } from "@bosun/identity";
import { estimateCacheSavingsUsd, estimateUsageBucketUsd } from "@bosun/identity/usage-pricing";
import type { UsageDay } from "./limits";
import { runtimeNames } from "./runtime-labels";
import type { Machine } from "./types";
import { hourKey, lastHours, rangeLength, type UsageFilter, type UsageRange } from "./usageModel";
import { runtimeByLabel } from "./runtime-registry";

export function usageAccounts(machines: readonly Machine[], filter: UsageFilter): string[] {
  const ids = machines.filter(machine => !filter.machineId || machine.id === filter.machineId)
    .flatMap(machine => (machine.usage?.accounts ?? []).filter(account =>
      !machine.machineSettings?.runtimePreferences?.disabled.includes(account.runtime) && (!filter.runtime || runtimeNames[account.runtime] === filter.runtime)).map(account => account.id));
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

function modelBucket(day: string, runtime: UsageRuntime, account: string | null): string {
  return `${day}/${runtime}/${account ?? ""}`;
}

/** Each verified machine's latest report replaces its old one. The same account on two
 * machines contributes their separate locally observed work, while filters share its alias. */
export function usageHistory(
  machines: readonly Machine[], filter: UsageFilter, now: number, range?: UsageRange,
): LiveUsageHistory | null {
  if (runtimeByLabel(filter.runtime)?.usage.noHistory) return null;
  const scoped = machines.filter(machine => !filter.machineId || machine.id === filter.machineId);
  const reports = scoped.flatMap(machine => {
    const history = machine.usage?.history;
    return history && history.at <= now + USAGE_CLOCK_SKEW_MS ? [{ machine, history }] : [];
  });
  const through = reports.map(({ history }) => history.through).sort().at(-1);
  if (!through) return null;
  const hourly = range === "24h";
  const length = range ? rangeLength(range) : USAGE_DAYS;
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
    const incompleteHours = hourly && (extended?.hoursIncomplete || now - history.at >= USAGE_STALE_MS);
    const incompleteAccount = filter.account && history.foldedAccounts;
    const from = hourly ? extended && hourKey(extended.hourFrom) : (range ? extended?.from : undefined) ?? history.from;
    const to = hourly ? extended && hourKey(extended.hourThrough) : history.through;
    for (const bucket of buckets) {
      if (!incompleteHours && !incompleteAccount && from && to && bucket >= from && bucket <= to) {
        coverage.set(bucket, (coverage.get(bucket) ?? 0) + 1);
      }
      else partial = true;
    }
    const rows = hourly ? (extended?.hours ?? []).map(row => ({ ...row, day: hourKey(row.hour) })) :
      (range ? extended?.days : undefined) ?? history.days;
    const breakdown = machine.usage?.modelBreakdown;
    const modelRows = hourly ? (breakdown?.hours ?? []).map(row => ({ ...row, day: hourKey(row.hour) })) :
      breakdown?.days ?? [];
    const modelsByBucket = new Map<string, NonNullable<UsageDay["models"]>>();
    for (const row of modelRows) {
      const key = modelBucket(row.day, row.runtime, row.account);
      const models = modelsByBucket.get(key) ?? [];
      models.push({
        model: row.model, inputTokens: row.input, outputTokens: row.output,
        estimatedCostUsd: estimateUsageBucketUsd(row.model, row),
        cacheSavingsUsd: estimateCacheSavingsUsd(row.model, row),
        cacheReadTokens: row.cacheRead, cacheWriteTokens: row.cacheWrite,
      });
      modelsByBucket.set(key, models);
    }
    for (const row of rows) {
      const runtime = runtimeNames[row.runtime];
      if (machine.machineSettings?.runtimePreferences?.disabled.includes(row.runtime)) continue;
      if (!requested.has(row.day) || (filter.runtime && runtime !== filter.runtime) ||
          (filter.account && row.account !== filter.account)) continue;
      const models = modelsByBucket.get(modelBucket(row.day, row.runtime, row.account));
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
