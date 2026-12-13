import { expect, test } from "bun:test";
import { shiftUsageDay, type UsageSummaryDay } from "@bosun/identity";
import { usageHistory } from "../../apps/client/src/data/usage-history";
import { usageHeatmap, type HeatMetric } from "../../apps/client/src/data/usage-heatmap";
import type { Machine } from "../../apps/client/src/data/types";
import type { UsageFilter } from "../../apps/client/src/data/usageModel";

const now = new Date(2024, 2, 4, 12).getTime(); // Monday after leap day, scanner and client in the same zone
const through = "2024-03-04";
const first = shiftUsageDay(through, -364);
const filter = { machineId: null, runtime: null, account: null };
const row = (day: string, changes: Partial<UsageSummaryDay> = {}): UsageSummaryDay => ({
  day, runtime: "codex", account: "one", input: 80, output: 20, costUsd: 1, requests: 2, unpriced: 0, ...changes,
});
const machine = (id: string, days: UsageSummaryDay[], old?: UsageSummaryDay[]): Machine => ({
  id, name: id, online: true, lastSeen: "",
  usage: { v: 1, accounts: [],
    history: { at: now, from: shiftUsageDay(through, -13), through, days, foldedAccounts: false },
    ...(old && {
      extended: { from: shiftUsageDay(through, -89), days, hours: [], hourFrom: 0, hourThrough: 0 },
      calendar: { from: shiftUsageDay(through, -370), days: old },
    }),
  },
});
const machines = [
  machine("mac", [row("2024-02-29"), row(through)], [row(first), row(shiftUsageDay(first, -1))]),
  machine("mini", [row(through, { runtime: "claude", account: "two", unpriced: 2, costUsd: 0 })]),
];
const grid = (metric: HeatMetric, scope: UsageFilter = filter) =>
  usageHeatmap(usageHistory(machines, scope, now, "calendar")!, metric);

test("53 Monday-first weeks handle leap day, year boundaries, partial weeks and legacy coverage", () => {
  const weeks = grid("tokens");
  expect(weeks).toHaveLength(53);
  expect(weeks[0]!.start).toBe(first);
  expect(weeks[0]!.days[0]!.label).toBe(first + " · 100 token · 部分");
  expect(weeks[51]!.days[3]?.day).toBe("2024-02-29");
  expect(weeks[52]!.days[0]?.label).toBe("2024-03-04 · 200 token");
  expect(weeks[52]!.days.slice(1)).toEqual(Array(6).fill(null));
  expect(weeks.flatMap(w => w.days).filter(Boolean)).toHaveLength(3);
  expect(weeks.filter(w => w.month === "1月")).toHaveLength(1);
  expect(usageHistory(machines, filter, now, "90d")!.usage).toHaveLength(3);
});

test("calendar totals scope all three metrics and keep missing days blank", () => {
  const last = (metric: HeatMetric, scope = {} as Partial<UsageFilter>) =>
    grid(metric, { ...filter, ...scope }).at(-1)?.days[0];
  expect(last("requests")?.label).toEndWith("4 次请求");
  expect(last("requests", { runtime: "Codex" })?.label).toEndWith("2 次请求");
  expect(last("tokens", { account: "one" })?.label).toEndWith("100 token");
  expect(last("cost")?.label).toEndWith("US$1.00 · 部分");
  expect(last("cost", { machineId: "mini" })?.label).toEndWith("未定价");
  expect(grid("tokens", { ...filter, account: "missing" })).toEqual([]);
  expect(usageHeatmap(usageHistory([machine("empty", [])], filter, now, "calendar")!, "tokens")).toEqual([]);
  expect(grid("tokens", { ...filter, machineId: "mini" })[0]!.days.every(day => day === null)).toBe(true);
});
