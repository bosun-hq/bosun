import { expect, test } from "bun:test";
import { readUsageSummary, shiftUsageDay, USAGE_HOUR_MS, type UsageModelBucket, type UsageSummary } from "@bosun/identity";
import { estimateUsageBucketUsd } from "@bosun/identity/usage-pricing";
import { usageBoardMachines } from "../../apps/client/testing/fixtures/usageBoardFixtures";
import { usageHistory } from "../../apps/client/src/data/usage-history";
import type { UsageFilter } from "../../apps/client/src/data/usageModel";
import { tilesFor } from "../../apps/client/src/data/usageView";
import type { Machine } from "../../apps/client/src/data/types";

const day = "2026-11-28";
const hour = Date.parse(`${day}T11:00:00Z`);
const earlier = shiftUsageDay(day, -8);
const account = "use_aaaaaaaaaaaaaaaaaaaaaaaaaa";
const all = { machineId: null, runtime: null, account: null };

function machine(id: string, models: (UsageModelBucket & { day: string })[]): Machine {
  const days = models.map(({ day, runtime, account, input, output }) => ({
    day, runtime, account, input, output, requests: 2, unpriced: 0, costUsd: 2,
  }));
  const hours = days.filter((r) => r.day === day).map(({ day: _, ...r }) => ({ ...r, hour }));
  const usage: UsageSummary = {
    v: 1,
    accounts: [{ runtime: "codex", id: account, windows: [] }],
    history: { at: hour, from: shiftUsageDay(day, -13), through: day, foldedAccounts: false, days },
    extended: { from: shiftUsageDay(day, -89), days, hourFrom: hour - 23 * USAGE_HOUR_MS, hourThrough: hour, hours },
    modelBreakdown: {
      days: models,
      hours: models.filter((r) => r.day === day).map(({ day: _, ...r }) => ({ ...r, hour })),
    },
  };
  return { id, name: id, online: true, lastSeen: "刚刚", usage: readUsageSummary(usage, hour)! };
}

const machines = [
  machine("mini", [{ day, runtime: "claude", account: null, model: "claude-opus-5-5",
    input: 2_000_000, output: 50_000, cacheRead: 1_000_000, cacheWrite: 500_000 }]),
  machine("vm", [
    { day, runtime: "codex", account, model: "gpt-6.2-sol",
      input: 2_000_000, output: 100_000, cacheRead: 1_000_000, cacheWrite: 100_000 },
    { day: earlier, runtime: "codex", account, model: "gpt-6.2-sol",
      input: 200_000, output: 20_000, cacheRead: 0, cacheWrite: 200_000 },
  ]),
  machine("unpriced", [{ day, runtime: "codex", account: null, model: "gpt-5.5",
    input: 1_000_000, output: 50_000, cacheRead: 1_000_000, cacheWrite: 0 }]),
];

test("cache savings subtracts write premiums and respects the range and all filters", () => {
  const report = usageHistory(machines, all, hour, "7d")!;
  const tile = (filter: UsageFilter = all, history = report) =>
    tilesFor("cost", history, filter).find((t) => t.id === "cache-saved")!;
  expect(tile()).toMatchObject({
    // Claude: 3.8 - 0.50. Codex: 1.9 - 0.05. The unpriced model contributes nothing.
    value: "US$5.15", empty: false, tooltip: expect.stringContaining("未定价模型"),
  });
  expect(tile({ ...all, machineId: "mini" }).value).toBe("US$3.30");
  expect(tile({ ...all, runtime: "Codex" }).value).toBe("US$1.85");
  expect(tile({ ...all, account }).value).toBe("US$1.85");
  expect(tile({ ...all, machineId: "unpriced" })).toMatchObject({ value: "—", empty: true });
  expect(tile(all, usageHistory(machines, all, hour, "24h")!).value).toBe("US$5.15");
  const longer = usageHistory(machines, all, hour, "30d")!;
  expect(tile(all, longer).value).toBe("US$5.05");
  expect(tile(all, { ...longer, buckets: [earlier] }).value).toBe("−US$0.10");
  expect(tilesFor("tokens", report, all).map((t) => t.id)).toEqual(["tokens"]);
});

test("equal cache discounts and premiums display zero", () => {
  const report = usageHistory([machine("balanced", [{
    day, runtime: "claude", account: null, model: "claude-haiku-5-5",
    input: 100, output: 10, cacheRead: 5, cacheWrite: 18,
  }])], all, hour, "7d")!;
  expect(tilesFor("cost", report, all).find((t) => t.id === "cache-saved")?.value).toBe("US$0.00");
});

test("cache counts above the inclusive input never subtract uncached cost", () => {
  expect(estimateUsageBucketUsd("gpt-6-astra", { input: 1, output: 0, cacheRead: 2000000, cacheWrite: 0 })).toBe(2);
});

test("the board's Codex day and hour totals agree with the priced model to the cent", () => {
  const machines = usageBoardMachines(["mac-mini", "mbp", "dev-vm"].map(id => ({
    id, name: id, online: true, lastSeen: "",
  })), hour);
  for (const range of ["90d", "24h"] as const) {
    const report = usageHistory(machines, { ...all, runtime: "Codex" }, hour, range)!;
    expect(report.usage.length).toBeGreaterThan(0);
    for (const row of report.usage) {
      const model = row.models!.find(entry => entry.model === "gpt-6-astra")!;
      expect(model.estimatedCostUsd).toBeCloseTo(row.costUsd, 2);
      expect(row.models!.reduce((sum, entry) => sum + entry.inputTokens, 0)).toBe(row.inputTokens);
      expect(row.models!.reduce((sum, entry) => sum + entry.outputTokens, 0)).toBe(row.outputTokens);
    }
  }
});
