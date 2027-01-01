// What the usage page shows, from what the machines reported.
import { USAGE_CLOCK_SKEW_MS } from "@bosun/identity";
import type { Machine, QuotaGap, QuotaLimitItem, RuntimeLabel, UsageFilter, UsageSnapshot } from "../types.ts";
import { compactNumber } from "./format.ts";
import { quotaFailures } from "./quota-error.ts";
import { extractRuntimeQuotaGroups, type NormalizedQuotaWindow } from "./quota-view-model.ts";
import { pastClockText } from "./reset-time.ts";
import { isRuntimeSignedIn, RUNTIME_REGISTRY, runtimeById, runtimeMeta } from "./runtime-visibility.ts";
import { isUsageAllowed, usageAccounts, usageHistory } from "./usage-history.ts";

const MINUTE = 60_000;
const WINDOW_MINUTES: Partial<Record<NormalizedQuotaWindow["window"], number>> = { five_hour: 300, weekly: 10_080 };
const WINDOW_NAMES: Partial<Record<NormalizedQuotaWindow["window"], string>> = { five_hour: "5 小时窗口", weekly: "周额度" };

/** What would be left now if the window were used evenly, 0..100. */
function pacePct({ window, resetAt, remaining, notStarted }: NormalizedQuotaWindow, now: number): number | undefined {
  const minutes = WINDOW_MINUTES[window];
  if (!minutes || resetAt === null || remaining === null || notStarted) return undefined;
  return Math.round(Math.min(1, Math.max(0, (resetAt - now) / (minutes * MINUTE))) * 100);
}

const readText = (at: number | null, now: number) => (at === null ? "更新时间未知" : `更新于 ${pastClockText(at, now)}`);

/** Machines that share an account report the same windows. The newest reading of each counts. */
function mergeAccounts(limits: (QuotaLimitItem & { observedAt: number })[]): QuotaLimitItem[] {
  const byId = new Map<string, QuotaLimitItem & { observedAt: number }>();
  for (const limit of limits) {
    const prev = byId.get(limit.id);
    if (!prev) { byId.set(limit.id, limit); continue; }
    const machineName = [...new Set([...prev.machineName.split("、"), limit.machineName])].join("、");
    byId.set(limit.id, { ...(limit.observedAt > prev.observedAt ? limit : prev), machineName });
  }
  return [...byId.values()].map(({ observedAt: _, ...limit }) => limit);
}

/** What the usage addresses of a machine last said. */
function sourceLimits(machine: Machine, filter: UsageFilter, now: number): { limits: QuotaLimitItem[]; notes: string[] } {
  const limits: QuotaLimitItem[] = [];
  const notes: string[] = [];
  for (const source of machine.usageSources ?? []) {
    const label = source.runtime === "all" ? "所有运行时" : runtimeById(source.runtime)?.label;
    if (!label || (filter.runtime && label !== filter.runtime)) continue;
    if (source.error) notes.push(`“${machine.name}”从 ${source.host} 读取用量失败：${source.error}`);
    const { used, limit, reset, balance } = source.values;
    const resetAt = reset === undefined ? undefined : reset < 1e12 ? reset * 1000 : reset;
    const base = {
      machineId: machine.id, machineName: machine.name, runtimeId: runtimeById(source.runtime)?.id ?? "custom" as const, runtime: label,
      ...(source.at !== undefined && { staleText: readText(source.at, now) }),
    };
    const expired = resetAt !== undefined && resetAt <= now;
    if (!expired && used !== undefined && limit !== undefined && limit > 0) {
      const left = Math.max(0, Math.min(1, 1 - used / limit));
      limits.push({
        ...base, id: `${machine.id}:source:${source.id}:used`, windowLabel: source.host, kind: "percent",
        remainingPct: Math.round(left * 100), limited: left === 0, ...(resetAt !== undefined && { resetAt }),
      });
    }
    if (balance !== undefined) {
      limits.push({ ...base, id: `${machine.id}:source:${source.id}:balance`, windowLabel: `${source.host} · 余额`, kind: "balance", balanceUsd: balance });
    }
  }
  return { limits, notes };
}

/** Token counts that an agent or a usage address reports on its own, outside the history. */
export function tokenReadings(machines: readonly Machine[], filter: UsageFilter, now: number): NonNullable<UsageSnapshot["tokenReadings"]> {
  // They do not say which account they belong to.
  if (filter.account) return [];
  const out = new Map<string, NonNullable<UsageSnapshot["tokenReadings"]>[number]>();
  const add = (runtime: string, title: string, lines: { label: string; value: string }[]) => {
    if (!lines.length) return;
    const entry = out.get(runtime) ?? { runtime, blocks: [] };
    out.set(runtime, entry);
    entry.blocks.push({ title, lines });
  };
  for (const machine of machines) {
    for (const rt of machine.runtimes) {
      const meta = runtimeMeta(rt.id);
      if (!meta.visibleInV1 || machine.disabledRuntimes?.includes(rt.id) || !isUsageAllowed(machine, rt.id) || (filter.runtime && meta.label !== filter.runtime)) continue;
      const lines = (rt.nativeUsage ?? []).filter(r => r.unit === "tokens" && r.at <= now + USAGE_CLOCK_SKEW_MS)
        .map(r => ({ label: r.label, value: `${compactNumber(r.value)} token` }));
      if (rt.contextUsage) lines.push({ label: "上下文", value: `${compactNumber(rt.contextUsage.used)} / ${compactNumber(rt.contextUsage.size)}` });
      add(meta.label, machine.name, lines);
    }
    for (const source of machine.usageSources ?? []) {
      const label = source.runtime === "all" ? "所有运行时" : runtimeById(source.runtime)?.label;
      if (label && source.values.tokens !== undefined && (!filter.runtime || filter.runtime === label)) {
        add(label, `${machine.name} · ${source.host}`, [{ label: "token", value: `${compactNumber(source.values.tokens)} token` }]);
      }
    }
  }
  return [...out.values()];
}

export function usageSnapshot(all: readonly Machine[], filter: UsageFilter, now: number): UsageSnapshot {
  const machines = all.filter(m => !filter.machineId || m.id === filter.machineId);
  const history = usageHistory(machines, filter, now);
  const activeRuntimes = new Set<RuntimeLabel>(history.activeRuntimes);
  const accounts = usageAccounts(all);
  const accountLabel = new Map(accounts.map(account => [account.id, account.label.split(" · ").at(-1)!]));
  const limits: (QuotaLimitItem & { observedAt: number })[] = [];
  const limitGaps: QuotaGap[] = [];
  const limitNotes = quotaFailures(machines, now, filter.runtime).map(failure => failure.text);
  const fromSources: QuotaLimitItem[] = [];
  for (const machine of machines) {
    if (!filter.account && machine.online && !machine.presenceUnknown) {
      const sources = sourceLimits(machine, filter, now);
      fromSources.push(...sources.limits);
      limitNotes.push(...sources.notes);
    }
    for (const rt of machine.runtimes) {
      const meta = runtimeMeta(rt.id);
      if (filter.runtime && meta.label !== filter.runtime) continue;
      const usable = isRuntimeSignedIn(rt) && rt.healthy !== false;
      if (usable && isUsageAllowed(machine, rt.id)) activeRuntimes.add(meta.label);
      const windows = usable
        ? extractRuntimeQuotaGroups(machine, rt, now).filter(g => !filter.account || g.accountId === filter.account)
          .flatMap(g => g.windows.filter(w => w.remaining !== null || w.limited).map(w => [g, w] as const))
        : [];
      for (const [group, win] of windows) {
        const name = WINDOW_NAMES[win.window] ?? "用量窗口";
        const { accountId } = group;
        const pace = pacePct(win, now);
        limits.push({
          id: accountId ? `${rt.id}:${accountId}:${win.window}` : `${machine.id}:${rt.id}:${group.label ? `${group.key}:` : ""}${win.window}`,
          machineId: machine.id,
          machineName: machine.name,
          runtimeId: rt.id,
          runtime: meta.label,
          // An account is named beside its bar. Only a group of models has windows of its own.
          windowLabel: group.label && !accountId ? `${group.label} · ${name}` : name,
          kind: "percent",
          remainingPct: win.remaining !== null ? Math.round(win.remaining * 100) : 0,
          limited: win.limited,
          observedAt: win.observedAt ?? 0,
          ...(accountId && { account: accountId, accountLabel: accountLabel.get(accountId) ?? "账号" }),
          ...(pace !== undefined && { pacePct: pace }),
          ...(win.notStarted && { notStarted: true }),
          ...(group.quotaError ? { cached: true } : win.stale && { staleText: readText(win.observedAt, now) }),
          ...(win.resetAt !== null ? { resetAt: win.resetAt } : {}),
        });
      }
      const listed = meta.visibleInV1 && meta.liveQuota && machine.online && !machine.presenceUnknown && !filter.account
        && isUsageAllowed(machine, rt.id) && !machine.disabledRuntimes?.includes(rt.id) && !machine.blockedRuntimes?.includes(rt.id);
      // A failure and a missing sign-in have a line of their own.
      if (listed && !rt.buildState && !windows.length && !rt.quotaError && !rt.quotaNone && !rt.apiKeyAuth && rt.login !== "logged_out") {
        const state = rt.login === "unknown" || rt.healthy === false ? "login_unknown" : "no_figures";
        limitGaps.push({ machineId: machine.id, machineName: machine.name, runtime: meta.label, state });
      }
    }
  }
  const readings = tokenReadings(machines, filter, now);
  const ofClaude = (row: { runtime: string; account?: string | null; id?: string }) => row.runtime === "claude" && (row.account ?? row.id) === filter.account;
  const claudeAccount = filter.account && machines.some(({ usage }) =>
    [...(usage?.extended?.days ?? usage?.history?.days ?? []), ...(usage?.accounts ?? [])].some(ofClaude));
  return {
    ...history,
    range: filter.range,
    ...(limitNotes.length ? { limitNotes } : {}),
    // The logs of Claude Code do not say whether a request was paid with a key.
    ...(claudeAccount ? { accountNote: "Claude Code 用 API 密钥产生的用量，也可能算在这个订阅账号下。对账时请看 Claude Console 的账单。" } : {}),
    ...(limitGaps.length ? { limitGaps } : {}),
    ...(accounts.length ? { accounts } : {}),
    ...(readings.length ? { tokenReadings: readings } : {}),
    // The history does not say how many sessions it covers.
    sessions: 0,
    activeRuntimes: RUNTIME_REGISTRY.map(r => r.label).filter(label => activeRuntimes.has(label)),
    limits: [...mergeAccounts(limits), ...fromSources]
      .sort((a, b) => Number(b.limited ?? false) - Number(a.limited ?? false) || (a.remainingPct ?? 101) - (b.remainingPct ?? 101)),
  };
}
