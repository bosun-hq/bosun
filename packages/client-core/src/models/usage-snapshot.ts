// What the usage page shows, from what the machines reported.
import type { Machine, RuntimeLabel, UsageFilter, UsageSnapshot } from "../types.ts";
import { quotaFailures } from "./quota-error.ts";
import { extractRuntimeQuotaGroups } from "./quota-view-model.ts";
import { isRuntimeSignedIn, RUNTIME_REGISTRY, runtimeMeta } from "./runtime-visibility.ts";
import { isUsageAllowed, usageHistory } from "./usage-history.ts";

export function usageSnapshot(all: readonly Machine[], filter: UsageFilter, now: number): UsageSnapshot {
  const machines = all.filter(m => !filter.machineId || m.id === filter.machineId);
  const history = usageHistory(machines, filter, now);
  const activeRuntimes = new Set<RuntimeLabel>(history.activeRuntimes);
  const limits: UsageSnapshot["limits"] = [];
  for (const machine of machines) {
    for (const rt of machine.runtimes) {
      if (!isRuntimeSignedIn(rt) || rt.healthy === false) continue;
      const meta = runtimeMeta(rt.id);
      if (filter.runtime && meta.label !== filter.runtime) continue;
      if (isUsageAllowed(machine, rt.id)) activeRuntimes.add(meta.label);
      const groups = extractRuntimeQuotaGroups(machine, rt, now);
      for (const [group, win] of groups.flatMap(g => g.windows.map(w => [g, w] as const))) {
        if (win.remaining === null && !win.limited) continue;
        const name = win.window === "five_hour" ? "5 小时窗口" : win.window === "weekly" ? "周额度" : "用量窗口";
        limits.push({
          id: `${machine.id}:${rt.id}:${group.label ? `${group.key}:` : ""}${win.window}`,
          machineId: machine.id,
          machineName: machine.name,
          runtimeId: rt.id,
          runtime: meta.label,
          windowLabel: group.label ? `${group.label} · ${name}` : name,
          kind: "percent",
          remainingPct: win.remaining != null ? Math.round(win.remaining * 100) : 0,
          limited: win.limited,
          ...(group.quotaError ? { cached: true } : {}),
          ...(win.resetAt !== null ? { resetAt: win.resetAt } : {}),
        });
      }
    }
  }
  const limitNotes = quotaFailures(machines, now, filter.runtime).map(failure => failure.text);
  return {
    ...history,
    range: filter.range,
    ...(limitNotes.length ? { limitNotes } : {}),
    // The history does not say how many sessions it covers.
    sessions: 0,
    activeRuntimes: RUNTIME_REGISTRY.map(r => r.label).filter(label => activeRuntimes.has(label)),
    limits: limits.sort((a, b) => Number(b.limited) - Number(a.limited) || (a.remainingPct ?? 100) - (b.remainingPct ?? 100)),
  };
}
