// Optional, encrypted usage projection in a signed machine discovery record (§11.5).
import { isPublicClaudeModelId } from "@bosun/protocol";
import type { CostByType } from "./usage-pricing.ts";
import { LIMIT_WINDOWS, type RuntimeLimitSummary } from "./runtime-inventory.ts";

export const USAGE_QUOTA_RUNTIMES = ["claude", "codex"] as const;
export const USAGE_RUNTIMES = [...USAGE_QUOTA_RUNTIMES, "agy", "opencode", "grok", "dsh", "devin"] as const;
export type UsageRuntime = typeof USAGE_RUNTIMES[number];
export const USAGE_DAYS = 14;
export const USAGE_EXTENDED_DAYS = 90;
export const USAGE_CALENDAR_WEEKS = 53;
export const USAGE_CALENDAR_DAYS = USAGE_CALENDAR_WEEKS * 7;
export const USAGE_HOURS = 24;
export const USAGE_HOUR_MS = 3_600_000;
export const USAGE_ACCOUNTS_PER_RUNTIME = 16;
export const USAGE_MODEL_DAY_ROWS = 1_024;
export const USAGE_MODEL_HOUR_ROWS = 256;
export const USAGE_STALE_MS = 30 * 60_000;
export const USAGE_CLOCK_SKEW_MS = 5 * 60_000;

interface UsageSummaryBucket {
  runtime: UsageRuntime;
  account: string | null;
  input: number;
  output: number;
  requests: number;
  unpriced: number;
  costUsd: number;
  fastExtraUsd?: number;
}

export interface UsageSummaryDay extends UsageSummaryBucket {
  day: string;
}

export interface UsageSummaryHour extends UsageSummaryBucket {
  hour: number;
}

export interface UsageModelBucket {
  runtime: UsageRuntime;
  account: string | null;
  model: string;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  /** The row's part of the cost of its bucket, null without a price. Older writers leave it out. */
  costUsd?: number | null;
  /** The parts of `costUsd`. Left out by older writers, and where they are not known for all of it. */
  costByType?: CostByType;
}

export interface UsageModelBreakdown {
  days: (UsageModelBucket & { day: string })[];
  hours: (UsageModelBucket & { hour: number })[];
}

export interface UsageSummaryExtension {
  from: string;
  days: UsageSummaryDay[];
  hourFrom: number;
  hourThrough: number;
  hours: UsageSummaryHour[];
  hoursIncomplete?: true;
}

export interface UsageSummaryAccount {
  runtime: UsageRuntime;
  id: string;
  windows: (RuntimeLimitSummary & { observedAt: number })[];
}

export interface UsageSummary {
  v: 1;
  accounts: UsageSummaryAccount[];
  /** Account-key-scoped physical log-source identifiers (`logsrc_*`) per runtime. */
  sources?: Partial<Record<UsageRuntime, string>>;
  history?: {
    at: number;
    from: string;
    through: string;
    foldedAccounts: boolean;
    days: UsageSummaryDay[];
  };
  extended?: UsageSummaryExtension;
  /** Earlier complete days only, ending just before extended.from. */
  calendar?: { from: string; days: UsageSummaryDay[] };
  modelBreakdown?: UsageModelBreakdown;
}

const CODEX_MODEL_ID = /^(gpt-[0-9]{1,4}(\.[0-9]{1,4}){0,2}(-(codex(-(mini|spark|max))?|mini|nano|pro|astra|sol|terra|luna))?|o[0-9]{1,4}(-(mini|pro))?|codex-mini|codex-auto-review)$/;
/** The public model names that these agents run. */
const MODEL_ID: Partial<Record<UsageRuntime, RegExp>> = {
  agy: /^(?:gemini|claude|gpt)-[a-z0-9]+(?:[._-][a-z0-9]+)*$/,
  grok: /^grok-[a-z0-9]+(?:[._-][a-z0-9]+)*$/,
  dsh: /^deepseek-[a-z0-9]+(?:[._-][a-z0-9]+)*$/,
  devin: /^(?:swe|gemini|claude|gpt|grok|deepseek|kimi|glm)-[a-z0-9]+(?:[._-][a-z0-9]+)*$/,
};

export function isUsageModelId(runtime: UsageRuntime, value: unknown): value is string {
  if (typeof value !== "string" || value.length > 96) return false;
  if (runtime === "claude") return isPublicClaudeModelId(value);
  // Custom deployments can contain private names. Native history may publish
  // only recognized public catalog labels. Other models still count in totals.
  const publicNames = MODEL_ID[runtime];
  if (publicNames) return publicNames.test(value);
  if (runtime === "opencode") return ["deepseek-v4.1-flash-free", "minimaxai/minimax-m3.1-flash",
    "muse-ember-1.1-free"].includes(value);
  const match = CODEX_MODEL_ID.exec(value);
  return match?.[0] === value;
}

function ascii(a: string, b: string): number {
  return a < b ? -1 : a === b ? 0 : 1;
}

export function compareUsageModelBuckets(a: UsageModelBucket, b: UsageModelBucket): number {
  return b.input - a.input || b.output - a.output || ascii(a.runtime, b.runtime) ||
    ascii(a.account ?? "", b.account ?? "") || ascii(a.model, b.model);
}

export function shiftUsageDay(day: string, offset: number): string {
  const date = new Date(`${day}T00:00:00.000Z`);
  date.setUTCDate(date.getUTCDate() + offset);
  return date.toISOString().slice(0, 10);
}

function validDay(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const stamp = Date.parse(`${value}T00:00:00.000Z`);
  return Number.isFinite(stamp) && new Date(stamp).toISOString().slice(0, 10) === value;
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

function count(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function timestamp(value: unknown): value is number {
  return count(value) && value > 0 && value <= 8.64e15;
}

function knownRuntime(value: unknown): value is UsageRuntime {
  return USAGE_RUNTIMES.some(runtime => runtime === value);
}

function alias(value: unknown): value is string {
  return typeof value === "string" && /^use_[a-z2-7]{26}$/.test(value);
}

export function isUsageLogSourceId(value: unknown): value is string {
  return typeof value === "string" && /^logsrc_[a-z2-7]{26}$/.test(value);
}

function readSources(value: unknown): Partial<Record<UsageRuntime, string>> | undefined {
  if (value === undefined) return undefined;
  const raw = object(value);
  if (!raw) return undefined;
  const out: Partial<Record<UsageRuntime, string>> = {};
  for (const [runtime, id] of Object.entries(raw)) {
    if (!knownRuntime(runtime) || !isUsageLogSourceId(id)) return undefined;
    out[runtime] = id;
  }
  return Object.keys(out).length ? out : undefined;
}

function readBuckets<Key extends "day" | "hour", Start extends string | number>(
  input: unknown, key: Key, maxBuckets: number, readStart: (value: unknown) => value is Start,
  ids: ReadonlyMap<string, UsageRuntime>,
): (UsageSummaryBucket & Record<Key, Start>)[] | null {
  if (!Array.isArray(input) || input.length > maxBuckets * USAGE_RUNTIMES.length * (USAGE_ACCOUNTS_PER_RUNTIME + 1)) return null;
  const rows: (UsageSummaryBucket & Record<Key, Start>)[] = [];
  const seen = new Set<string>();
  for (const entry of input) {
    const row = object(entry);
    if (!row) return null;
    const start = row[key];
    const { runtime, account, input, output, requests, unpriced, costUsd } = row;
    if (!readStart(start) || !knownRuntime(runtime) ||
        !(account === null || alias(account) && ids.get(account) === runtime) ||
        !count(input) || !count(output) || !count(requests) || requests === 0 || !count(unpriced) ||
        unpriced > requests || typeof costUsd !== "number" || !Number.isFinite(costUsd) ||
        costUsd < 0 || costUsd > 1e12 || unpriced === requests && costUsd !== 0) return null;
    const identity = `${start}/${runtime}/${account ?? ""}`;
    if (seen.has(identity)) return null;
    seen.add(identity);
    const { fastExtraUsd } = row;
    const validPremium = typeof fastExtraUsd === "number" && Number.isFinite(fastExtraUsd) &&
      fastExtraUsd >= 0 && fastExtraUsd <= costUsd && unpriced < requests;
    rows.push({ ...{ [key]: start } as Record<Key, Start>, runtime, account, input, output, requests, unpriced, costUsd,
      ...(validPremium && { fastExtraUsd }) });
  }
  return rows;
}

function readExtension(
  value: unknown, history: NonNullable<UsageSummary["history"]>, ids: ReadonlyMap<string, UsageRuntime>,
): UsageSummaryExtension | undefined {
  const extension = object(value);
  if (!extension) return undefined;
  const { from, hourFrom, hourThrough, hoursIncomplete } = extension;
  const expectedHourThrough = Math.floor(history.at / USAGE_HOUR_MS) * USAGE_HOUR_MS;
  if (!validDay(from) || from !== shiftUsageDay(history.through, 1 - USAGE_EXTENDED_DAYS) ||
      !Number.isSafeInteger(hourThrough) || hourThrough !== expectedHourThrough ||
      !Number.isSafeInteger(hourFrom) || hourFrom !== expectedHourThrough - (USAGE_HOURS - 1) * USAGE_HOUR_MS ||
      (hoursIncomplete !== undefined && hoursIncomplete !== true)) return undefined;
  const days = readBuckets(extension.days, "day", USAGE_EXTENDED_DAYS,
    (day): day is string => validDay(day) && day >= from && day <= history.through, ids);
  const hours = readBuckets(extension.hours, "hour", USAGE_HOURS,
    (hour): hour is number => typeof hour === "number" && hour % USAGE_HOUR_MS === 0 &&
      hour >= hourFrom && hour <= hourThrough, ids);
  if (!days || !hours) return undefined;
  const identity = (row: UsageSummaryDay) => `${row.day}/${row.runtime}/${row.account ?? ""}`;
  const base = ({ fastExtraUsd: _premium, ...row }: UsageSummaryDay) => JSON.stringify(row);
  const legacyDays = new Map(history.days.map(row => [identity(row), row]));
  const disagreements: [UsageSummaryDay, UsageSummaryDay][] = [];
  for (const row of days) {
    if (row.day < history.from) continue;
    const key = identity(row);
    const original = legacyDays.get(key);
    if (!original || base(original) !== base(row)) return undefined;
    if (original.fastExtraUsd !== row.fastExtraUsd) disagreements.push([original, row]);
    legacyDays.delete(key);
  }
  if (legacyDays.size) return undefined;
  for (const [original, row] of disagreements) {
    delete original.fastExtraUsd;
    delete row.fastExtraUsd;
  }
  return { from, days, hourFrom, hourThrough, hours, ...(hoursIncomplete && { hoursIncomplete }) };
}

const isUsd = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1e12;

/** The parts of a row's cost, or undefined when they are broken or do not add up to it. */
function readCostByType(value: unknown, costUsd: number): CostByType | undefined {
  const { input, cacheRead, cacheWrite, output } = object(value) ?? {};
  if (!isUsd(input) || !isUsd(cacheRead) || !isUsd(cacheWrite) || !isUsd(output)) return undefined;
  // Every number is rounded to six decimals.
  if (Math.abs(input + cacheRead + cacheWrite + output - costUsd) > 1e-5) return undefined;
  return { input, cacheRead, cacheWrite, output };
}

function readModelBuckets<Key extends "day" | "hour", Start extends string | number>(
  input: unknown, key: Key, limit: number, totals: readonly (UsageSummaryBucket & Record<Key, Start>)[],
): (UsageModelBucket & Record<Key, Start>)[] | undefined {
  if (!Array.isArray(input) || input.length > limit) return undefined;
  const remaining = new Map(totals.map(row => [
    `${row[key]}/${row.runtime}/${row.account ?? ""}`, { input: row.input, output: row.output },
  ]));
  const seen = new Set<string>();
  const outputRows: (UsageModelBucket & Record<Key, Start>)[] = [];
  let prior: (UsageModelBucket & Record<Key, Start>) | undefined;
  for (const entry of input) {
    const row = object(entry);
    if (!row) return undefined;
    const start = row[key];
    const { runtime, account, model, input, output, cacheRead, cacheWrite } = row;
    if ((key === "day" ? !validDay(start) : !count(start)) || !knownRuntime(runtime) ||
        !(account === null || alias(account)) || !isUsageModelId(runtime, model) ||
        !count(input) || !count(output) || !count(cacheRead) || !count(cacheWrite) ||
        (input === 0 && output === 0) || cacheRead + cacheWrite > input) return undefined;
    const bucket = `${start}/${runtime}/${account ?? ""}`;
    const id = `${bucket}/${model}`;
    const balance = remaining.get(bucket);
    if (!balance || seen.has(id) || input > balance.input || output > balance.output) return undefined;
    seen.add(id);
    balance.input -= input;
    balance.output -= output;
    const { costUsd } = row;
    const validCost = costUsd === null || isUsd(costUsd);
    const costByType = isUsd(costUsd) ? readCostByType(row.costByType, costUsd) : undefined;
    const parsed = {
      ...{ [key]: start } as Record<Key, Start>, runtime, account, model, input, output, cacheRead, cacheWrite,
      ...(validCost && { costUsd }), ...(costByType && { costByType }),
    };
    if (prior && (parsed[key] > prior[key] || (parsed[key] === prior[key] && compareUsageModelBuckets(prior, parsed) >= 0))) return undefined;
    outputRows.push(parsed);
    prior = parsed;
  }
  return outputRows;
}

/** Call after discovery signature, key, role and sequence verification. */
export function readUsageSummary(value: unknown, publishedAt: number): UsageSummary | null {
  const report = readReport(value, publishedAt);
  // A reader that does not know a runtime drops the whole part, so the runtimes added later have a part of their own.
  for (const part of ["native", "more"]) if (report) addPart(report, object(value)?.[part], publishedAt);
  return report;
}

/** Adds the rows of a part without quota runtimes to the report, or nothing if the part does not fit to it. */
function addPart(report: UsageSummary, native: unknown, publishedAt: number): void {
  if (!report.history || !native) return;
  const extra = readReport(native, publishedAt);
  if (!extra?.history || extra.accounts.length || extra.history.at !== report.history.at ||
      extra.history.through !== report.history.through || !!extra.extended !== !!report.extended) return;
  const legacy = (row: { runtime: UsageRuntime }) => USAGE_QUOTA_RUNTIMES.some(rt => rt === row.runtime);
  const buckets = (part: UsageSummary) => [part.history?.days, part.extended?.days, part.extended?.hours, part.calendar?.days];
  const there = new Set(buckets(report).flatMap(rows => rows?.map(row => row.runtime) ?? []));
  if (buckets(extra).some(rows => rows?.some(row => legacy(row) || there.has(row.runtime)))) return;
  report.history.days.push(...extra.history.days);
  if (report.extended && extra.extended) {
    report.extended.days.push(...extra.extended.days);
    report.extended.hours.push(...extra.extended.hours);
  }
  if (report.calendar && extra.calendar) report.calendar.days.push(...extra.calendar.days);
  if (extra.modelBreakdown) {
    const models = report.modelBreakdown ?? { days: [], hours: [] };
    report.modelBreakdown = {
      days: [...models.days, ...extra.modelBreakdown.days]
        .sort((a, b) => b.day.localeCompare(a.day) || compareUsageModelBuckets(a, b)).slice(0, USAGE_MODEL_DAY_ROWS),
      hours: [...models.hours, ...extra.modelBreakdown.hours]
        .sort((a, b) => b.hour - a.hour || compareUsageModelBuckets(a, b)).slice(0, USAGE_MODEL_HOUR_ROWS),
    };
  }
  if (extra.sources) {
    const nativeSources = Object.entries(extra.sources).filter(
      ([rt]) => !USAGE_QUOTA_RUNTIMES.some(quotaRt => quotaRt === rt),
    );
    if (nativeSources.length) {
      report.sources = {
        ...report.sources,
        ...Object.fromEntries(nativeSources),
      };
    }
  }
}

function readReport(value: unknown, publishedAt: number): UsageSummary | null {
  const body = object(value);
  if (body?.v !== 1 || !timestamp(publishedAt) || !Array.isArray(body.accounts) ||
      body.accounts.length > USAGE_QUOTA_RUNTIMES.length * USAGE_ACCOUNTS_PER_RUNTIME) return null;
  const accounts: UsageSummaryAccount[] = [];
  const ids = new Map<string, UsageRuntime>();
  const byRuntime = new Map<UsageRuntime, number>();
  for (const entry of body.accounts) {
    const row = object(entry);
    if (!row || !knownRuntime(row.runtime) || !USAGE_QUOTA_RUNTIMES.some(rt => rt === row.runtime) || !alias(row.id) || ids.has(row.id) ||
        !Array.isArray(row.windows) || row.windows.length > LIMIT_WINDOWS.length) return null;
    const size = (byRuntime.get(row.runtime) ?? 0) + 1;
    if (size > USAGE_ACCOUNTS_PER_RUNTIME) return null;
    byRuntime.set(row.runtime, size);
    ids.set(row.id, row.runtime);
    const windows: UsageSummaryAccount["windows"] = [];
    for (const item of row.windows) {
      const w = object(item);
      if (!w) return null;
      const { window, remaining, resetAt, observedAt, limited } = w;
      const kind = LIMIT_WINDOWS.find(k => k === window);
      if (!kind || windows.some(prior => prior.window === kind) ||
          !(remaining === null || typeof remaining === "number" && remaining >= 0 && remaining <= 1) ||
          !(resetAt === null || timestamp(resetAt)) || typeof limited !== "boolean" ||
          !timestamp(observedAt) || observedAt > publishedAt + USAGE_CLOCK_SKEW_MS ||
          remaining === null && !limited) return null;
      windows.push({ window: kind, remaining, resetAt, observedAt, limited });
    }
    accounts.push({ runtime: row.runtime, id: row.id, windows });
  }

  const sources = readSources(body.sources);
  if (body.history === undefined) return { v: 1, accounts, ...(sources && { sources }) };
  const history = object(body.history);
  if (!history) return null;
  const { at, from, through, foldedAccounts, days } = history;
  if (!timestamp(at) || at > publishedAt + USAGE_CLOCK_SKEW_MS || !validDay(from) || !validDay(through) ||
      shiftUsageDay(through, 1 - USAGE_DAYS) !== from || typeof foldedAccounts !== "boolean") return null;
  // The store's day is pinned to a local zone and can differ from UTC by one date.
  const dayMs = 86_400_000;
  const utcMidnight = Math.floor(at / dayMs) * dayMs;
  if (Math.abs(Date.parse(`${through}T00:00:00.000Z`) - utcMidnight) > dayMs) return null;

  const rows = readBuckets(days, "day", USAGE_DAYS,
    (day): day is string => validDay(day) && day >= from && day <= through, ids);
  if (!rows) return null;
  const legacy = { at, from, through, foldedAccounts, days: rows };
  const extended = readExtension(body.extended, legacy, ids);
  const calendar = extended && object(body.calendar);
  const earliest = shiftUsageDay(through, 1 - USAGE_CALENDAR_DAYS);
  const prior = extended && calendar?.from === earliest && readBuckets(calendar.days, "day",
    USAGE_CALENDAR_DAYS - USAGE_EXTENDED_DAYS,
    (day): day is string => validDay(day) && day >= earliest && day < extended.from, ids);
  const models = object(body.modelBreakdown);
  const daysByModel = models && readModelBuckets<"day", string>(models.days, "day", USAGE_MODEL_DAY_ROWS, extended?.days ?? rows);
  const hoursByModel = models && readModelBuckets<"hour", number>(models.hours, "hour", USAGE_MODEL_HOUR_ROWS, extended?.hours ?? []);
  return {
    v: 1, accounts, ...(sources && { sources }), history: legacy, ...(extended && { extended }),
    ...(prior && { calendar: { from: earliest, days: prior } }),
    ...(daysByModel && hoursByModel && { modelBreakdown: { days: daysByModel, hours: hoursByModel } }),
  };
}
