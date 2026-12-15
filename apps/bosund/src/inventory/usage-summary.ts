import {
  compareUsageModelBuckets, isUsageModelId, LIMIT_WINDOWS, runtimeLimitIsCurrent, runtimeQuotaAccountAlias, USAGE_ACCOUNTS_PER_RUNTIME,
  USAGE_MODEL_DAY_ROWS, USAGE_MODEL_HOUR_ROWS, type UsageModelBucket, type UsageModelBreakdown,
  USAGE_QUOTA_RUNTIMES, USAGE_RUNTIMES, type UsageRuntime, type UsageSummary, type UsageSummaryAccount, type UsageSummaryDay, type UsageSummaryHour,
} from "@bosun/identity";
import { envelopeBytes } from "@bosun/protocol";
import type { RateLimitState, RuntimeInventory, UsageHourRow, UsageRow } from "./types.ts";
import { CLAUDE } from "../runtimes/claude.ts";
import { CODEX } from "../runtimes/codex.ts";

const localAccount = /^acct_[a-z2-7]{26}$/;

export interface LocalUsageHistory {
  at: number;
  from: string;
  through: string;
  rows: UsageRow[];
  calendar?: { from: string; rows: UsageRow[] };
  /** Token buckets with public attribution verified from the native model label. */
  publicModels?: { days: UsageRow[]; hours: UsageHourRow[] };
  extended?: { from: string; hourFrom: number; hourThrough: number; rows: UsageHourRow[]; hoursIncomplete?: true };
}

function quotaSourceRank(source: RateLimitState["source"]): number {
  if (source === "probe") return 3;
  if (source === "event") return 2;
  if (source === "session_log") return 1;
  return 0;
}

export function summarizeWindows(
  scoped: RateLimitState[],
): UsageSummaryAccount["windows"] {
  return LIMIT_WINDOWS.flatMap(window => {
    const entries = scoped.filter(limit => limit.window === window);
    // A model bucket can share the account window's duration. Use only account-wide balances.
    const accountWide = entries.filter(entry => {
      if (entry.runtime === CLAUDE.id) return entry.native === "five_hour" || entry.native === "seven_day";
      if (entry.runtime === CODEX.id) return /^(codex:)?(primary|secondary)$/.test(entry.native);
      return true;
    });
    // Codex live probes report `codex:primary` / `codex:secondary` while local session logs may report
    // `primary` / `secondary`. Normalize and deduplicate by picking the freshest observation (preferring live probe on tie).
    const dedupedByKey = new Map<string, RateLimitState>();
    for (const entry of accountWide) {
      const key = entry.runtime === CODEX.id ? entry.native.replace(/^codex:/, "") : entry.native;
      const prev = dedupedByKey.get(key);
      if (!prev || entry.at > prev.at || (entry.at === prev.at && quotaSourceRank(entry.source) > quotaSourceRank(prev.source))) {
        dedupedByKey.set(key, entry);
      }
    }
    const deduped = [...dedupedByKey.values()];
    const measured = deduped.length === 1 ? deduped[0] : undefined;
    const limit = measured ?? entries.filter(entry => entry.limited)
      .reduce<RateLimitState | undefined>((latest, next) =>
        !latest || (next.resetAt ?? Infinity) > (latest.resetAt ?? Infinity) ? next : latest, undefined);
    if (!limit) return [];
    const used = measured?.utilization;
    const remaining = typeof used === "number" && used >= 0 && used <= 1 ? 1 - used : null;
    return remaining !== null || limit.limited ? [{
      window, remaining, resetAt: limit.resetAt, observedAt: limit.at, limited: limit.limited,
    }] : [];
  });
}

export function currentWindows(rows: RateLimitState[], now: number): RateLimitState[] {
  return rows.filter(limit => limit.at > 0 && limit.at <= now &&
    runtimeLimitIsCurrent({ resetAt: limit.resetAt, observedAt: limit.at }, now));
}

function rollUp<Row extends UsageRow | UsageHourRow, Start extends string | number>(
  rows: Row[], runtime: UsageRuntime, bucket: (row: Row) => Start, aliases: ReadonlyMap<string, string>, fold: boolean,
) {
  const buckets = new Map<string, Omit<UsageSummaryDay, "day"> & { start: Start }>();
  for (const row of rows) {
    const start = bucket(row);
    const account = fold ? null : aliases.get(row.account) ?? null;
    const key = `${start}/${account ?? ""}`;
    const sum = buckets.get(key) ?? {
      start, runtime, account, input: 0, output: 0, requests: 0, unpriced: 0, costUsd: 0,
    };
    // Cached input is disjoint from uncached input. Reasoning is already in output.
    sum.input += row.input + row.cacheRead + row.cacheWrite;
    sum.output += row.output;
    sum.requests += row.requests;
    sum.unpriced += row.unpricedRequests;
    sum.costUsd += row.costUsd;
    if (row.fastExtraUsd !== undefined) sum.fastExtraUsd = (sum.fastExtraUsd ?? 0) + row.fastExtraUsd;
    buckets.set(key, sum);
  }
  return [...buckets.values()].map(row => {
    if (row.fastExtraUsd !== undefined) row.fastExtraUsd = roundedPremium(row.fastExtraUsd, row.costUsd);
    return row;
  });
}

function roundedPremium(premium: number, cost: number): number {
  const bound = Math.min(premium, cost);
  const nearest = bound.toFixed(6);
  if (Number(nearest) <= bound) return Number(nearest);
  // Decimal units avoid a floating-point subtraction jumping across the cost bound.
  return Number(`${BigInt(nearest.replace(".", "")) - 1n}e-6`);
}

export function withoutUsagePremiums(usage: UsageSummary): UsageSummary {
  const strip = <Row extends UsageSummaryDay | UsageSummaryHour>({ fastExtraUsd: _premium, ...row }: Row) => row;
  const { history, extended } = usage;
  return {
    ...usage,
    ...(history && { history: { ...history, days: history.days.map(strip) } }),
    ...(extended && { extended: { ...extended, days: extended.days.map(strip), hours: extended.hours.map(strip) } }),
  };
}

function rollUpModels<Row extends UsageRow | UsageHourRow, Start extends string | number>(
  rows: Row[], runtime: UsageRuntime, bucket: (row: Row) => Start, aliases: ReadonlyMap<string, string>, fold: boolean,
) {
  const buckets = new Map<string, UsageModelBucket & { start: Start }>();
  for (const row of rows) {
    const { model } = row;
    if (!isUsageModelId(runtime, model) || row.input + row.cacheRead + row.cacheWrite + row.output === 0) continue;
    const start = bucket(row);
    const account = fold ? null : aliases.get(row.account) ?? null;
    const key = `${start}/${account ?? ""}/${model}`;
    const sum = buckets.get(key) ?? { start, runtime, account, model, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    sum.input += row.input + row.cacheRead + row.cacheWrite;
    sum.output += row.output;
    sum.cacheRead += row.cacheRead;
    sum.cacheWrite += row.cacheWrite;
    buckets.set(key, sum);
  }
  return [...buckets.values()];
}

/** The available space is measured after choosing the legacy summary and any extended history. */
export function fitUsageModelBreakdown(
  breakdown: UsageModelBreakdown, availableBytes: number,
): UsageModelBreakdown | undefined {
  // Appending a property to the nonempty usage object uses one comma and the new key and value.
  let remaining = availableBytes - (envelopeBytes({ modelBreakdown: { days: [], hours: [] } }) - 1);
  function prefix<Row extends object>(rows: Row[]): Row[] {
    let length = 0;
    for (const row of rows) {
      const bytes = envelopeBytes(row) + (length ? 1 : 0);
      if (bytes > remaining) break;
      remaining -= bytes;
      length++;
    }
    return rows.slice(0, length);
  }
  const hours = prefix(breakdown.hours);
  const days = hours.length === breakdown.hours.length ? prefix(breakdown.days) : [];
  return hours.length || days.length ? { days, hours } : undefined;
}

/** v1 clients reject a history containing unfamiliar runtime ids. Keep their
 * original buckets intact and send independent native counters alongside. */
export function usageForDiscovery(report: UsageSummary): UsageSummary & { native?: UsageSummary } {
  const { history, extended, calendar, modelBreakdown } = report;
  const native = (row: { runtime: UsageRuntime }) => !USAGE_QUOTA_RUNTIMES.some(rt => rt === row.runtime);
  if (!history || ![history.days, extended?.days, extended?.hours, calendar?.days].some(rows => rows?.some(native))) return report;
  const select = (extra: boolean): UsageSummary => {
    const keep = (row: { runtime: UsageRuntime }) => native(row) === extra;
    return {
      v: 1, accounts: extra ? [] : report.accounts, history: { ...history, days: history.days.filter(keep) },
      ...(extended && { extended: { ...extended, days: extended.days.filter(keep), hours: extended.hours.filter(keep) } }),
      ...(calendar && { calendar: { ...calendar, days: calendar.days.filter(keep) } }),
      ...(modelBreakdown && { modelBreakdown: { days: modelBreakdown.days.filter(keep), hours: modelBreakdown.hours.filter(keep) } }),
    };
  };
  return { ...select(false), native: select(true) };
}

/** Sealed discovery receives only these fields. Raw source rows and account labels stay local. */
export function summarizeUsage(
  history: LocalUsageHistory | undefined, runtimes: RuntimeInventory[], observations: RateLimitState[],
  now: number, key: Uint8Array, foldHistoryAccounts = false, disabled: readonly string[] = [],
): UsageSummary {
  const accounts: UsageSummaryAccount[] = [];
  const days: UsageSummaryDay[] = [];
  const priorDays: UsageSummaryDay[] = [];
  const hours: UsageSummaryHour[] = [];
  const modelDays: UsageModelBreakdown["days"] = [];
  const modelHours: UsageModelBreakdown["hours"] = [];
  let foldedAccounts = false;
  for (const runtime of USAGE_RUNTIMES) {
    const local = runtimes.find(row => row.id === runtime && row.login === "logged_in");
    const active = local?.accounts[0]?.id;
    // Do not republish cached history after the operator disables its source.
    // Live limit accounts must still participate in enforcement.
    const visible = disabled.includes(runtime) ? undefined : history;
    const recent = (visible?.rows ?? []).filter(row => row.runtime === runtime);
    const prior = (visible?.calendar?.rows ?? []).filter(row => row.runtime === runtime);
    const hourly = (visible?.extended?.rows ?? []).filter(row => row.runtime === runtime);
    const observationsForRuntime = currentWindows(observations.filter(row => row.runtime === runtime), now)
      .sort((a, b) => b.at - a.at || a.account.localeCompare(b.account));
    // Native history has no verified account identity or live quota windows.
    const ids = new Set(USAGE_QUOTA_RUNTIMES.some(rt => rt === runtime) ? [
      ...(active ? [active] : []),
      ...observationsForRuntime.map(row => row.account),
      ...[...hourly].reverse().map(row => row.account),
      ...[...recent].reverse().map(row => row.account),
      ...[...prior].reverse().map(row => row.account),
    ].filter(id => localAccount.test(id)) : []);
    foldedAccounts ||= ids.size > USAGE_ACCOUNTS_PER_RUNTIME ||
      foldHistoryAccounts && [...recent, ...hourly, ...prior].some(row => localAccount.test(row.account));
    const aliases = new Map<string, string>();
    for (const id of [...ids].slice(0, USAGE_ACCOUNTS_PER_RUNTIME)) {
      const alias = runtimeQuotaAccountAlias(key, runtime, id);
      aliases.set(id, alias);
      accounts.push({
        runtime, id: alias,
        windows: summarizeWindows(observationsForRuntime.filter(row => row.account === id)),
      });
    }
    days.push(...rollUp(recent, runtime, row => row.day, aliases, foldHistoryAccounts)
      .map(({ start, ...sum }) => ({ day: start, ...sum })));
    priorDays.push(...rollUp(prior, runtime, row => row.day, aliases, foldHistoryAccounts)
      .map(({ start, fastExtraUsd: _premium, ...sum }) => ({ day: start, ...sum })));
    hours.push(...rollUp(hourly, runtime, row => row.hour, aliases, foldHistoryAccounts)
      .map(({ start, ...sum }) => ({ hour: start, ...sum })));
    if (visible?.publicModels) {
      const from = visible.extended?.from ?? visible.from;
      const reportDays = visible.publicModels.days.filter(row => row.runtime === runtime && row.day >= from);
      const reportHours = visible.extended ? visible.publicModels.hours.filter(row => row.runtime === runtime) : [];
      modelDays.push(...rollUpModels(reportDays, runtime, row => row.day, aliases, foldHistoryAccounts)
        .map(({ start, ...sum }) => ({ day: start, ...sum })));
      modelHours.push(...rollUpModels(reportHours, runtime, row => row.hour, aliases, foldHistoryAccounts)
        .map(({ start, ...sum }) => ({ hour: start, ...sum })));
    }
  }
  const extension = history?.extended;
  return {
    v: 1, accounts,
    ...(history?.calendar && extension && { calendar: { from: history.calendar.from, days: priorDays } }),
    ...(history && { history: { at: history.at, from: history.from, through: history.through, foldedAccounts,
      days: days.filter(row => row.day >= history.from) } }),
    ...(extension && { extended: {
      from: extension.from, hourFrom: extension.hourFrom, hourThrough: extension.hourThrough, days, hours,
      ...(extension.hoursIncomplete && { hoursIncomplete: true }),
    } }),
    ...((modelDays.length || modelHours.length) && { modelBreakdown: {
      days: modelDays.sort((a, b) => b.day.localeCompare(a.day) || compareUsageModelBuckets(a, b)).slice(0, USAGE_MODEL_DAY_ROWS),
      hours: modelHours.sort((a, b) => b.hour - a.hour || compareUsageModelBuckets(a, b)).slice(0, USAGE_MODEL_HOUR_ROWS),
    } }),
  };
}
