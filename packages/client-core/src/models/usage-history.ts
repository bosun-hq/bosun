// Totals of the token history that machines publish (protocol §11.5.1). The merge follows apps/client/src/data/usage-history.ts.
import { shiftUsageDay, USAGE_CALENDAR_DAYS, USAGE_CLOCK_SKEW_MS, USAGE_HOUR_MS, USAGE_HOURS, USAGE_RUNTIMES, USAGE_STALE_MS, type UsageRuntime } from "@bosun/identity";
import { estimateCacheSavingsUsd, estimateUsageBucketCosts, estimateUsageBucketUsd, type CostByType } from "@bosun/identity/usage-pricing";
import type { Machine, RuntimeId, RuntimeLabel, UsageBucket, UsageCalendarDay, UsageConsentRequest, UsageFilter, UsageMachineRow, UsageModelRow, UsageRange, UsageSnapshot, UsageTokenCosts } from "../types.ts";
import { isRuntimeSignedIn, RUNTIME_REGISTRY, runtimeMeta, VISIBLE_RUNTIMES } from "./runtime-visibility.ts";

const RANGE_LENGTH: Record<UsageRange | "calendar", number> = { "24h": USAGE_HOURS, "7d": 7, "30d": 30, "90d": 90, calendar: USAGE_CALENDAR_DAYS };

type Selection = Omit<UsageFilter, "range">;

export type UsageHistory = Pick<UsageSnapshot,
  "activeRuntimes" | "totalCostUsd" | "totalTokens" | "tokenSplit" | "tokenCosts" | "buckets" | "models" | "consent" |
  "requests" | "requestsByRuntime" | "fastExtraByRuntime" | "machineRows"> & {
  capabilities: NonNullable<UsageSnapshot["capabilities"]>;
};

interface ModelTokens { model: string; input: number; output: number; cacheRead: number; cacheWrite: number; costUsd?: number | null; costByType?: CostByType }

/** What one machine reports for one runtime in one day or hour, all chosen accounts together. */
interface Slot { tokens: number; requests: number; unpriced: number; costUsd: number; fastExtraUsd?: number; models: ModelTokens[] }

interface Report {
  machine: Machine;
  at: number;
  from: string;
  to: string;
  /** The hours it leaves out are unknown, not zero. */
  incomplete: boolean;
  slots: Map<UsageRuntime, Map<string, Slot>>;
}

const hourKey = (at: number) => new Date(at).toISOString();

/** A machine that does not say what its owner allowed is an older one, which published without asking. */
export function isUsageAllowed(machine: Machine, runtime: string): boolean {
  const consent = machine.usageConsent;
  return !consent || (consent.decided && consent.allowedRuntimes.includes(runtime));
}

/** The list to send so that `runtimes` are read from now on, or no longer. */
export function withUsageAllowed(now: readonly string[], runtimes: readonly RuntimeId[], allowed: boolean): string[] {
  const others = now.filter(id => !runtimes.some(runtime => runtime === id));
  return allowed ? [...others, ...runtimes] : others;
}

/** What each type of token cost in one model row. Older daemons do not say it, so their rows are split by list price. */
function modelCosts(m: ModelTokens): CostByType | null {
  if (m.costUsd === null) return null;
  if (m.costByType) return m.costByType;
  const parts = estimateUsageBucketCosts(m.model, m);
  if (!parts || m.costUsd === undefined) return parts;
  const sum = parts.input + parts.cacheRead + parts.cacheWrite + parts.output;
  return sum > 0 ? scaleCosts(parts, m.costUsd / sum) : null;
}

const scaleCosts = (c: CostByType, by: number): CostByType =>
  ({ input: c.input * by, cacheRead: c.cacheRead * by, cacheWrite: c.cacheWrite * by, output: c.output * by });

const selected = (machines: readonly Machine[], filter: Selection) =>
  machines.filter(m => !filter.machineId || m.id === filter.machineId);

/** The agents whose numbers a machine keeps back until someone allows them. */
export function usageConsentRequests(machines: readonly Machine[], filter: Selection): UsageConsentRequest[] {
  return selected(machines, filter).flatMap(machine => {
    const signedIn = machine.runtimes.filter(isRuntimeSignedIn);
    const rows = signedIn.length ? signedIn : machine.runtimes;
    const runtimes = VISIBLE_RUNTIMES.filter(({ id, label }) =>
      (!filter.runtime || label === filter.runtime) &&
      !isUsageAllowed(machine, id) &&
      !machine.disabledRuntimes?.includes(id) &&
      rows.some(row => row.id === id));
    return runtimes.length ? [{ machineId: machine.id, machineName: machine.name, online: machine.online, runtimes: runtimes.map(r => r.id) }] : [];
  });
}

function readReport(machine: Machine, hourly: boolean, wanted: ReadonlySet<string>, account: string | null, now: number): Report | null {
  const { history, extended, calendar, modelBreakdown } = machine.usage ?? {};
  if (!history || history.at > now + USAGE_CLOCK_SKEW_MS || (hourly && !extended)) return null;
  const slots: Report["slots"] = new Map();
  const rows = hourly ? extended!.hours.map(row => ({ ...row, day: hourKey(row.hour) })) : [...calendar?.days ?? [], ...extended?.days ?? history.days];
  for (const row of rows) {
    if (!wanted.has(row.day) || (account && row.account !== account)) continue;
    const byBucket = slots.get(row.runtime) ?? new Map<string, Slot>();
    slots.set(row.runtime, byBucket);
    const slot = byBucket.get(row.day) ?? { tokens: 0, requests: 0, unpriced: 0, costUsd: 0, models: [] };
    byBucket.set(row.day, slot);
    slot.tokens += row.input + row.output;
    slot.requests += row.requests;
    slot.unpriced += row.unpriced;
    slot.costUsd += row.costUsd;
    if (row.fastExtraUsd !== undefined) slot.fastExtraUsd = (slot.fastExtraUsd ?? 0) + row.fastExtraUsd;
  }
  const models = hourly ? (modelBreakdown?.hours ?? []).map(row => ({ ...row, day: hourKey(row.hour) })) : modelBreakdown?.days ?? [];
  for (const row of models) if (!account || row.account === account) slots.get(row.runtime)?.get(row.day)?.models.push(row);
  return {
    machine, at: history.at, slots,
    from: hourly ? hourKey(extended!.hourFrom) : calendar?.from ?? extended?.from ?? history.from,
    to: hourly ? hourKey(extended!.hourThrough) : history.through,
    incomplete: hourly && extended!.hoursIncomplete === true,
  };
}

/** Which of two reports about the same logs counts for a bucket: the newest one that covers it in full. */
function preferred(a: Report, b: Report, bucket: string, now: number): Report {
  const full = (r: Report) => !r.incomplete && now - r.at < USAGE_STALE_MS && bucket >= r.from && bucket <= r.to;
  if (full(a) !== full(b)) return full(a) ? a : b;
  return b.at > a.at || (b.at === a.at && b.machine.id < a.machine.id) ? b : a;
}

function bucketLabel(key: string, hourly: boolean): string {
  if (hourly) return `${String(new Date(key).getHours()).padStart(2, "0")}:00`;
  return `${Number(key.slice(5, 7))}/${Number(key.slice(8, 10))}`;
}

/** "11 月 20 日", or "11 月 26 日 14:00 – 15:00" for an hour, in the time of this device. */
export function bucketTitle(key: string, hourly: boolean): string {
  if (!hourly) return `${Number(key.slice(5, 7))} 月 ${Number(key.slice(8, 10))} 日`;
  const start = new Date(key);
  const end = new Date(start.getTime() + USAGE_HOUR_MS);
  return `${start.getMonth() + 1} 月 ${start.getDate()} 日 ${bucketLabel(key, true)} – ${bucketLabel(end.toISOString(), true)}`;
}

function scanTime(at: number): string {
  const d = new Date(at);
  const two = (n: number) => String(n).padStart(2, "0");
  return `${d.getMonth() + 1} 月 ${d.getDate()} 日 ${two(d.getHours())}:${two(d.getMinutes())}`;
}

/** Every account that the machines name in their history or quota, in one order for all pages. */
export function usageAccounts(machines: readonly Machine[]): { id: string; label: string }[] {
  const byRuntime = new Map<UsageRuntime, Set<string>>();
  const add = (rt: UsageRuntime, id: string | null) => {
    if (id) byRuntime.set(rt, (byRuntime.get(rt) ?? new Set()).add(id));
  };
  for (const machine of machines) {
    const { history, extended, accounts } = machine.usage ?? {};
    const allowed = (rt: UsageRuntime) => runtimeMeta(rt).visibleInV1 && isUsageAllowed(machine, rt) && !machine.disabledRuntimes?.includes(rt);
    for (const row of extended?.days ?? history?.days ?? []) if (allowed(row.runtime)) add(row.runtime, row.account);
    for (const account of accounts ?? []) if (allowed(account.runtime)) add(account.runtime, account.id);
  }
  const several = byRuntime.size > 1;
  return USAGE_RUNTIMES.flatMap(rt => [...byRuntime.get(rt) ?? []].sort().map((id, i) =>
    ({ id, label: `${several ? `${runtimeMeta(rt).label} · ` : ""}账号 ${i + 1}` })));
}

/** The days of the last year with usage, whatever range the page shows. */
export function usageCalendar(machines: readonly Machine[], filter: Selection, now: number): UsageCalendarDay[] {
  const { buckets } = usageHistory(machines, { ...filter, range: "calendar" }, now);
  const sum = (values: Partial<Record<RuntimeLabel, number>> = {}) => Object.values(values).reduce((a, b) => a + b, 0);
  return buckets.flatMap(bucket => {
    const requests = sum(bucket.byRuntimeRequests);
    return Object.keys(bucket.byRuntimeTokens).length ? [{
      day: bucket.key, tokens: sum(bucket.byRuntimeTokens), requests, costUsd: sum(bucket.byRuntimeCost),
      unpriced: sum(bucket.byRuntimeUnpriced), partial: bucket.missing === true,
    }] : [];
  });
}

/** Whether a machine ever reported usage. */
export const hasUsage = ({ usage }: Machine): boolean =>
  !!(usage?.history?.days.length || usage?.extended?.days.length || usage?.extended?.hours.length || usage?.calendar?.days.length);

export function usageHistory(machines: readonly Machine[], filter: Selection & { range: UsageRange | "calendar" }, now: number): UsageHistory {
  const hourly = filter.range === "24h";
  const relevant = USAGE_RUNTIMES.filter(rt => {
    const meta = runtimeMeta(rt);
    return meta.visibleInV1 && (!filter.runtime || meta.label === filter.runtime);
  });
  const counts = (machine: Machine, rt: UsageRuntime) => isUsageAllowed(machine, rt) && !machine.disabledRuntimes?.includes(rt);
  const scoped = selected(machines, filter).filter(m => relevant.some(rt => counts(m, rt)));

  // A machine can already be a day ahead of this device, so the days end where the reports end.
  const through = scoped.flatMap(m => {
    const history = m.usage?.history;
    return history && history.at <= now + USAGE_CLOCK_SKEW_MS ? [history.through] : [];
  }).sort().at(-1);
  const lastHour = Math.floor(now / USAGE_HOUR_MS) * USAGE_HOUR_MS;
  const length = RANGE_LENGTH[filter.range];
  const keys = hourly
    ? Array.from({ length }, (_, i) => hourKey(lastHour + (i + 1 - length) * USAGE_HOUR_MS))
    : through ? Array.from({ length }, (_, i) => shiftUsageDay(through, i + 1 - length)) : [];
  const wanted = new Set(keys);

  const reports: Report[] = [];
  const missing: Machine[] = [];
  for (const machine of scoped) {
    const report = readReport(machine, hourly, wanted, filter.account ?? null, now);
    if (report) reports.push(report);
    else missing.push(machine);
  }

  const buckets = new Map<string, UsageBucket>(keys.map(key =>
    [key, {
      key, label: bucketLabel(key, hourly), title: bucketTitle(key, hourly),
      byRuntimeCost: {}, byRuntimeTokens: {}, byRuntimeRequests: {}, byRuntimeUnpriced: {},
      ...(!reports.some(r => key >= r.from && key <= r.to) && { missing: true as const }),
    }]));
  const models = new Map<string, UsageModelRow>();
  const split = { cacheRead: 0, cacheWrite: 0, output: 0, uncachedInput: 0, cacheSavingsUsd: 0 };
  const costs: UsageTokenCosts = { uncachedInput: null, cacheRead: null, cacheWrite: null, output: null, other: 0 };
  const requestsByRuntime: Partial<Record<RuntimeLabel, number>> = {};
  const fastExtraByRuntime: Partial<Record<RuntimeLabel, number>> = {};
  const machineRows = new Map<string, UsageMachineRow>();
  const seen = new Set<RuntimeLabel>();
  const used = new Set<Report>();
  const excluded = new Set<string>();
  let savingsKnown = false;
  let totalCostUsd = 0;
  let totalTokens = 0;
  let requests = 0;
  let unpriced = 0;

  const add = (rt: UsageRuntime, key: string, slot: Slot, machine: Machine) => {
    const { label } = runtimeMeta(rt);
    const bucket = buckets.get(key)!;
    seen.add(label);
    // Usage without any price leaves the cost open.
    if (slot.unpriced < slot.requests) bucket.byRuntimeCost[label] = (bucket.byRuntimeCost[label] ?? 0) + slot.costUsd;
    bucket.byRuntimeTokens[label] = (bucket.byRuntimeTokens[label] ?? 0) + slot.tokens;
    const count = (into: Partial<Record<RuntimeLabel, number>> | undefined, n: number) => { if (into) into[label] = (into[label] ?? 0) + n; };
    count(bucket.byRuntimeRequests, slot.requests);
    count(bucket.byRuntimeUnpriced, slot.unpriced);
    count(requestsByRuntime, slot.requests);
    if (slot.fastExtraUsd !== undefined) count(fastExtraByRuntime, slot.fastExtraUsd);
    const onMachine = machineRows.get(machine.id) ?? { machineId: machine.id, name: machine.name, runtimes: [], costUsd: null, tokens: 0, partial: false };
    machineRows.set(machine.id, onMachine);
    if (!onMachine.runtimes.includes(label)) onMachine.runtimes.push(label);
    if (slot.unpriced < slot.requests) onMachine.costUsd = (onMachine.costUsd ?? 0) + slot.costUsd;
    onMachine.tokens += slot.tokens;
    onMachine.partial ||= slot.unpriced > 0;
    totalCostUsd += slot.costUsd;
    totalTokens += slot.tokens;
    requests += slot.requests;
    unpriced += slot.unpriced;
    for (const m of slot.models) {
      const id = `${rt}/${m.model}`;
      const row = models.get(id) ?? { model: m.model, runtime: label, costUsd: null, tokens: 0, shareCost: 0, shareTokens: 0 };
      models.set(id, row);
      // An older daemon does not say what a model cost. The estimate misses long prompts and 1-hour cache writes.
      const cost = m.costUsd === undefined ? estimateUsageBucketUsd(m.model, m) : m.costUsd;
      if (cost !== null) row.costUsd = (row.costUsd ?? 0) + cost;
      row.tokens += m.input + m.output;
      split.cacheRead += m.cacheRead;
      split.cacheWrite += m.cacheWrite;
      split.output += m.output;
      split.uncachedInput += m.input - m.cacheRead - m.cacheWrite;
      const savings = estimateCacheSavingsUsd(m.model, m);
      if (savings !== null) {
        split.cacheSavingsUsd += savings;
        savingsKnown = true;
      }
    }
    // Zeros of requests without a price would look like a known cost.
    if (slot.unpriced >= slot.requests) return;
    const priced = slot.models.flatMap(m => {
      const parts = modelCosts(m);
      return parts ? [{ m, parts }] : [];
    });
    const sum = priced.reduce((s, { parts: p }) => s + p.input + p.cacheRead + p.cacheWrite + p.output, 0);
    // Estimates can together pass the reported cost.
    const fit = sum > slot.costUsd ? slot.costUsd / sum : 1;
    for (const { m, parts } of priced) {
      const p = scaleCosts(parts, fit);
      if (m.input > m.cacheRead + m.cacheWrite) costs.uncachedInput = (costs.uncachedInput ?? 0) + p.input;
      if (m.cacheRead > 0) costs.cacheRead = (costs.cacheRead ?? 0) + p.cacheRead;
      if (m.cacheWrite > 0) costs.cacheWrite = (costs.cacheWrite ?? 0) + p.cacheWrite;
      if (m.output > 0) costs.output = (costs.output ?? 0) + p.output;
    }
  };

  for (const rt of relevant) {
    const bySource = new Map<string, Report[]>();
    const unnamed: Report[] = [];
    for (const report of reports) {
      if (!counts(report.machine, rt)) continue;
      const source = report.machine.usage?.sources?.[rt];
      // One machine alone is shown as it is.
      if (filter.machineId) bySource.set(report.machine.id, [report]);
      else if (source) bySource.set(source, [...(bySource.get(source) ?? []), report]);
      else if (report.slots.get(rt)?.size) unnamed.push(report);
    }
    // Without a source, a report may repeat logs that another one already counts.
    if (bySource.size > 0) for (const report of unnamed) excluded.add(report.machine.name);
    else unnamed.forEach(report => bySource.set(report.machine.id, [report]));

    for (const members of bySource.values()) {
      // An older report about the same logs only fills gaps.
      used.add(members.reduce((a, b) => (b.at > a.at ? b : a)));
      for (const key of keys) {
        const reporting = members.filter(r => r.slots.get(rt)?.has(key));
        if (!reporting.length) continue;
        const winner = reporting.reduce((a, b) => preferred(a, b, key, now));
        add(rt, key, winner.slots.get(rt)!.get(key)!, winner.machine);
      }
    }
  }

  const splitCost = (costs.uncachedInput ?? 0) + (costs.cacheRead ?? 0) + (costs.cacheWrite ?? 0) + (costs.output ?? 0);
  costs.other = Math.max(0, totalCostUsd - splitCost);
  const splitTotal = split.cacheRead + split.cacheWrite + split.output + split.uncachedInput;
  const estimated = [...models.values()].reduce((sum, row) => sum + (row.costUsd ?? 0), 0);
  // Estimates can together pass the reported total.
  const costBase = Math.max(estimated, totalCostUsd);
  for (const row of models.values()) {
    row.shareCost = costBase > 0 ? (row.costUsd ?? 0) / costBase : 0;
    row.shareTokens = totalTokens > 0 ? row.tokens / totalTokens : 0;
  }

  const isOld = (machine: Machine) => !filter.machineId && filter.retired?.has(machine.id) === true;
  const notes = missing.filter(m => !isOld(m)).map(m =>
    m.usageImport === "running" ? `正在读取“${m.name}”的历史用量。`
      : m.usageImport === "failed" ? `读取“${m.name}”的历史用量失败，可以刷新重试。`
        : m.usage?.history ? `“${m.name}”没有按小时的用量。`
          : `“${m.name}”还没有上报历史用量。`);
  for (const { machine } of reports) {
    if (isOld(machine)) continue;
    const days = machine.usage!.extended?.days ?? machine.usage!.history!.days;
    if (machine.usageImport === "failed") notes.push(`读取“${machine.name}”的最新用量失败，可以刷新重试。`);
    else if (!days.some(row => relevant.includes(row.runtime))) notes.push(`在“${machine.name}”上没有找到用量记录。`);
  }
  for (const report of used) {
    const { name } = report.machine;
    if (isOld(report.machine)) continue;
    if (now - report.at >= USAGE_STALE_MS) notes.push(`“${name}”的用量只统计到 ${scanTime(report.at)}。`);
    else if (report.incomplete) notes.push(`“${name}”按小时的用量不完整。`);
    if (!hourly && keys[0]! < report.from) notes.push(`“${name}”只有 ${bucketLabel(report.from, false)} 以后的用量。`);
  }
  if (excluded.size) notes.push(`合计不含旧版机器：${[...excluded].join("、")}，可以单独筛选查看。`);
  const costNotes: string[] = [];
  if (requests > 0 && unpriced === requests) costNotes.push("这些请求用的模型没有价格，费用无法估算。");
  else if (unpriced > 0) costNotes.push(`有 ${unpriced} 次请求没有价格，没有算进费用。`);
  if (splitTotal > 0 && splitTotal < totalTokens) {
    notes.push(`模型和 token 类型只覆盖 ${Math.floor((splitTotal / totalTokens) * 100)}% 的用量，其余没有上报模型。`);
  }

  const consent = usageConsentRequests(machines, filter);
  return {
    activeRuntimes: RUNTIME_REGISTRY.map(r => r.label).filter(label => seen.has(label)),
    totalCostUsd,
    totalTokens,
    tokenSplit: split,
    tokenCosts: costs,
    buckets: reports.length ? [...buckets.values()] : [],
    models: [...models.values()].sort((a, b) => (b.costUsd ?? -1) - (a.costUsd ?? -1) || b.tokens - a.tokens),
    requests,
    requestsByRuntime,
    fastExtraByRuntime,
    machineRows: [...machineRows.values()],
    ...(consent.length ? { consent } : {}),
    capabilities: {
      ranges: ["24h", "7d", "30d", "90d"],
      machineFilter: true,
      historyAvailable: reports.length > 0,
      costAvailable: reports.length > 0 && (requests === 0 || unpriced < requests),
      tokenSplitAvailable: splitTotal > 0,
      cacheWriteAvailable: split.cacheWrite > 0,
      cacheSavingsAvailable: savingsKnown,
      ...(notes.length ? { notes } : {}),
      ...(costNotes.length ? { costNotes } : {}),
    },
  };
}
