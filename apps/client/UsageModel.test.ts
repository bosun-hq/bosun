// The usage numbers (#53) at the model level: one filter and one date slice drive every figure, and
// missing detail stays missing rather than becoming zero.
//   nsh test UsageModel.test.ts
import { expect, test } from "nsh/test";
import { limitClockStart, seedUsage, seedUsageHours } from "./testing/fixtures/limitFixtures";
import { usageBoardMachines } from "./testing/fixtures/usageBoardFixtures";
import { usageHistory } from "./src/data/usage-history";
import type { UsageDay } from "./src/data/limits";
import { allDays, byRuntime, bucketTitle, daysEnding, detailRows, hourKey, isHourKey, lastHours, perDay, rangeDays, rangeText, tickLabel, tokenTypes, totals, compact } from "./src/data/usageModel";

const all = { machineId: null, runtime: null };
const close = (a: number, b: number) => expect(Math.abs(a - b) < 1e-6).toBe(true);

test("a range keeps the last reported days, and its columns reconcile with its totals", () => {
  const usage = seedUsage(limitClockStart());
  const days = rangeDays(allDays(usage), "7d");
  expect(days.length).toBe(7);
  expect(rangeDays(allDays(usage), "24h")).toEqual(days.slice(-1));
  expect(rangeDays([], "30d")).toEqual([]);
  const slice = usage.filter(d => days.includes(d.day));
  const columns = perDay(slice, all, "cost", days);
  expect(columns.length).toBe(7);
  close(columns.reduce((sum, row) => sum + row.total, 0), totals(slice, all, days).cost);
});

test("machine and day detail reconcile with filtered totals and retain unpriced requests", () => {
  const usage = seedUsage(limitClockStart());
  const filter = { machineId: "dev-vm", runtime: null };
  const measured = totals(usage, filter);
  for (const mode of ["machine", "day"] as const) {
    const rows = detailRows(usage, filter, mode, "cost", id => id);
    close(rows.reduce((sum, row) => sum + (row.cost ?? 0), 0), measured.cost);
    expect(rows.reduce((sum, row) => sum + row.tokens, 0)).toBe(measured.tokens);
    expect(rows.some(row => row.unpriced > 0)).toBe(true);
  }
  expect(byRuntime(usage, filter, "cost").filter(row => row.value > 0).map(row => row.key)).toEqual(["Claude Code", "Codex", "DSH"]);
  const unpriced: UsageDay[] = [{ day: "2026-11-25", machineId: "m", runtime: "Codex", account: null,
    inputTokens: 100, outputTokens: 25, costUsd: 0, requests: 1, unpriced: 1 }];
  expect(detailRows(unpriced, all, "day", "cost", id => id)[0]).toMatchObject({ tokens: 125, cost: null, unpriced: 1 });
});

test("24 小时 is 24 local hourly buckets, the other ranges are calendar days, and every figure reconciles", () => {
  const now = limitClockStart();
  const hours = lastHours(now);
  expect(hours.length).toBe(24);
  expect(new Set(hours).size).toBe(24);
  expect(hours.every(isHourKey)).toBe(true);
  const start = Date.parse(hours.at(-1)!);
  expect(start <= now && now - start < 3_600_000).toBe(true);
  const rows = seedUsageHours(now).map(({ at, ...row }) => ({ ...row, day: hourKey(at) }));
  expect(rows.length > 0).toBe(true);
  expect(rows.every(row => hours.includes(row.day))).toBe(true);
  const columns = perDay(rows, all, "cost", hours);
  expect(columns.length).toBe(24);
  close(columns.reduce((sum, row) => sum + row.total, 0), totals(rows, all, hours).cost);
  expect(columns.filter(row => row.total > 0).length > 1).toBe(true);
  // Titles and the range line are the user's local clock: "11 月 26 日 14:00 – 15:00", never UTC.
  expect(bucketTitle(hours.at(-1)!)).toMatch(/^\d+ 月 \d+ 日 \d\d:\d\d – \d\d:\d\d$/);
  expect(rangeText(hours)).toMatch(/^\d+ 月 \d+ 日 \d\d:\d\d – \d+ 月 \d+ 日 \d\d:\d\d$/);
  expect(rangeText(hours)).not.toContain("UTC");
  // Days: the N calendar days ending at the last reported one, oldest first.
  const days = daysEnding("2026-03-02", 7);
  expect(days).toEqual(["2026-02-24", "2026-02-25", "2026-02-26", "2026-02-27", "2026-02-28", "2026-03-01", "2026-03-02"]);
  expect(daysEnding("2026-11-26", 90).length).toBe(90);
});

test("the board's merged daily and hourly aliases reconcile down to the last token", () => {
  const now = limitClockStart();
  const machines = usageBoardMachines(["mac-mini", "mbp", "dev-vm"].map(id => ({ id, name: id, lastSeen: "", online: true })), now);
  for (const machine of machines) {
    const { days, hours } = machine.usage!.extended!;
    expect(new Set(days.map(r => [r.day, r.runtime, r.account].join("/"))).size).toBe(days.length);
    expect(new Set(hours.map(r => [r.hour, r.runtime, r.account].join("/"))).size).toBe(hours.length);
  }
  for (const range of ["24h", "7d", "30d", "90d"] as const) {
    const { usage, buckets } = usageHistory(machines, all, now, range)!;
    const total = totals(usage, all);
    const types = tokenTypes(usage, all, buckets)!;
    expect(total.tokens).toBeGreaterThan(0);
    expect(types.find(row => row.key === "cacheRead")!.tokens).toBeLessThanOrEqual(total.input);
    expect(types.find(row => row.key === "output")!.tokens).toBe(total.output);
    expect(detailRows(usage, all, "model", "tokens", id => id).reduce((sum, row) => sum + row.tokens, 0)).toBe(total.tokens);
    for (const row of usage) {
      expect(row.models!.reduce((sum, m) => sum + m.inputTokens, 0)).toBe(row.inputTokens);
      expect(row.models!.reduce((sum, m) => sum + m.outputTokens, 0)).toBe(row.outputTokens);
    }
  }
});

test("axis ticks group thousands and model detail has no rows", () => {
  expect(["cost", "cost", "cost"].map((m, i) => tickLabel([500, 2500, 12000][i]!, m as "cost"))).toEqual(["500", "2,500", "12,000"]);
  expect(detailRows(seedUsage(Date.now()), all, "model", "cost", id => id)).toEqual([]);
});

test("figures read the same in a tile, a list and an axis: one compact rule", () => {
  expect([0, 7, 512, 999, 999.6, 1500, 840_000, 999_999, 12_900_000, 35_500_000_000].map(compact))
    .toEqual(["0", "7", "512", "999", "1k", "1.5k", "840k", "1M", "12.9M", "35.5B"]);
});
