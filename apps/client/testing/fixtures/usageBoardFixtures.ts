import { shiftUsageDay, USAGE_DAYS, USAGE_EXTENDED_DAYS, USAGE_HOUR_MS, USAGE_HOURS, type RuntimeSummary, type UsageSummary, type UsageSummaryDay } from "@bosun/identity";
import { estimateUsageBucketUsd } from "@bosun/identity/usage-pricing";
import type { UsageDay } from "../../src/data/limits";
import type { Machine } from "../../src/data/types";
import { mergeUsageBuckets } from "../../src/data/usage-history";
import { localDay } from "../../src/data/usageModel";
import { seedUsage, seedUsageHours } from "./limitFixtures";
// Values from Usage-Limits.png for deterministic comparison of the production view.
import type { AccountSnapshot } from "../../src/data/limits";

export function usageBoardAccounts(now: number): AccountSnapshot[] {
  const minute = 60_000;
  const weekly = now + 331 * minute;
  const other = now + (4 * 24 + 7) * 60 * minute;
  return [
    { account: "board-cl-1", label: "账号 1", runtime: "Claude Code", machines: ["mac-mini"], billing: "window", limited: null, windows: [
      { window: "five_hour", lengthMin: 300, used: 0.04, resetAt: now + 221 * minute, recovered: 0.04 },
      { window: "weekly", lengthMin: 10080, used: 0.93, resetAt: weekly, recovered: 0.47 },
      { window: "weekly", model: "Fable", lengthMin: 10080, used: 0.58, resetAt: weekly, recovered: 0.29 },
    ] },
    { account: "board-cl-2", label: "账号 2", runtime: "Claude Code", machines: ["mbp"], billing: "window", limited: null, windows: [
      { window: "weekly", lengthMin: 10080, used: 0.17, resetAt: other, recovered: 0.47 },
      { window: "weekly", model: "Fable", lengthMin: 10080, used: 0, resetAt: other, recovered: 0.29 },
    ] },
    { account: "board-cx", label: "账号 1", runtime: "Codex", machines: ["mac-mini", "mbp", "dev-vm"], billing: "window", limited: null, windows: [
      { window: "weekly", lengthMin: 10080, used: 0.08, resetAt: now + (5 * 24 + 8) * 60 * minute },
    ] },
  ];
}

const runtimeId = (label: string) => label === "Claude Code" ? "claude" : label === "Codex" ? "codex" : undefined;

// Test inputs use the same shape the client receives from sealed discovery.
export function usageBoardMachines(machines: readonly Machine[], now: number): Machine[] {
  const daily = seedUsage(now);
  const hourly = seedUsageHours(now);
  const through = localDay(now);
  const from = shiftUsageDay(through, 1 - USAGE_DAYS);
  const hourThrough = Math.floor(now / USAGE_HOUR_MS) * USAGE_HOUR_MS;
  const hourFrom = hourThrough - (USAGE_HOURS - 1) * USAGE_HOUR_MS;
  const alias = (index: number) => `use_${String.fromCharCode(97 + index).repeat(26)}`;
  const seeds = usageBoardAccounts(now);
  return machines.map(machine => {
    const accounts: UsageSummary["accounts"] = seeds.flatMap((seed, index) => {
      const runtime = runtimeId(seed.runtime);
      if (!runtime || !seed.machines.includes(machine.id)) return [];
      return [{ runtime, id: alias(index), windows: seed.windows.filter(window => !window.model).map(window => ({
        window: window.window, remaining: 1 - window.used, resetAt: window.resetAt,
        limited: window.used >= 1, observedAt: now,
      })) }];
    });
    const runtimes: RuntimeSummary[] = accounts.map(account => ({
      id: account.runtime, login: "logged_in", version: null,
      accountCount: 1, limits: account.windows,
    }));
    const bucket = (row: Omit<UsageDay, "day">): Omit<UsageSummaryDay, "day"> | undefined => {
      const runtime = runtimeId(row.runtime);
      if (row.machineId !== machine.id || !runtime) return;
      return { runtime, account: accounts.find(account => account.runtime === runtime)?.id ?? null,
        input: row.inputTokens, output: row.outputTokens, requests: row.requests, unpriced: row.unpriced,
        costUsd: row.costUsd, ...(row.fastExtraUsd !== undefined && { fastExtraUsd: row.fastExtraUsd }) };
    };
    const days = [...mergeUsageBuckets(daily.flatMap(row => {
      const counts = bucket(row);
      return counts ? [{ day: row.day, ...counts }] : [];
    })).values()];
    const hours = [...mergeUsageBuckets(hourly.flatMap(row => {
      const counts = bucket(row);
      return counts ? [{ hour: row.at, ...counts }] : [];
    })).values()];
    // Each bucket is split over two models of its runtime with most input read from the cache. Claude's are both priced;
    // of Codex's, only the first is (codex-auto-review has no price).
    const split = (row: Pick<UsageSummaryDay, "runtime" | "account" | "input" | "output" | "costUsd">) => {
      if (row.runtime !== "claude" && row.runtime !== "codex") return [];
      const [main, other] = row.runtime === "claude" ? ["claude-opus-5-5", "claude-fable-5-2"] : ["gpt-6-astra", "codex-auto-review"];
      const part = (model: string, input: number, output: number) => ({
        runtime: row.runtime, account: row.account, model, input, output,
        cacheRead: Math.round(input * 0.85), cacheWrite: row.runtime === "claude" ? Math.round(input * 0.03) : 0,
      });
      // Preserve the seeded total and token counts. Assign only the share the actual
      // Codex price covers to its priced model, and the remaining tokens to the unpriced model.
      const full = row.runtime === "codex" ? estimateUsageBucketUsd(main, part(main, row.input, row.output)) : null;
      const share = full ? Math.min(1, row.costUsd / full) : 0.7;
      const input = Math.round(row.input * share);
      const output = Math.round(row.output * share);
      return [part(main, input, output), part(other, row.input - input, row.output - output)];
    };
    return { ...machine, runtimes, usage: {
      v: 1, accounts, history: { at: now, from, through, foldedAccounts: false, days: days.filter(row => row.day >= from) },
      extended: { from: shiftUsageDay(through, 1 - USAGE_EXTENDED_DAYS), days, hourFrom, hourThrough, hours },
      modelBreakdown: {
        days: days.flatMap(row => split(row).map(model => ({ ...model, day: row.day }))),
        hours: hours.flatMap(row => split(row).map(model => ({ ...model, hour: row.hour }))),
      },
    } };
  });
}
