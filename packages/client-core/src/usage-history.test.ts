import { describe, expect, test } from "bun:test";
import { readUsageSummary, shiftUsageDay, USAGE_HOUR_MS, type UsageRuntime, type UsageSummary } from "@bosun/identity";
import { roundToTotal } from "./models/format.ts";
import { usageAccounts, usageCalendar, usageConsentRequests, usageHistory } from "./models/usage-history.ts";
import { usageHeatmap } from "./models/usage-heatmap.ts";
import { usageSnapshot } from "./models/usage-snapshot.ts";
import type { Machine, UsageFilter } from "./types.ts";

const DAY = "2026-12-25";
const NOW = Date.parse(`${DAY}T12:10:00Z`);
const SOURCE_A = `logsrc_${"a".repeat(26)}`;
const SOURCE_B = `logsrc_${"b".repeat(26)}`;
const ALL: UsageFilter = { range: "7d", machineId: null, runtime: null };

type Count = { input: number; output: number; costUsd?: number; unpriced?: number; runtime?: UsageRuntime; account?: string | null; day?: string };

function report(rows: Count[], opts: { source?: string; at?: number; models?: object[]; legacyOnly?: boolean; hoursIncomplete?: true } = {}): UsageSummary {
  const at = opts.at ?? NOW;
  const hour = Math.floor(at / USAGE_HOUR_MS) * USAGE_HOUR_MS;
  const full = rows.map(r => ({
    day: r.day ?? DAY, runtime: r.runtime ?? "codex", account: r.account ?? null, input: r.input, output: r.output,
    requests: 2, unpriced: r.unpriced ?? 0, costUsd: r.costUsd ?? 1,
  }));
  const recent = full.filter(r => r.day >= shiftUsageDay(DAY, -13));
  const read = readUsageSummary({
    v: 1,
    accounts: rows.flatMap(r => (r.account ? [{ runtime: r.runtime ?? "codex", id: r.account, windows: [] }] : [])),
    ...(opts.source ? { sources: { codex: opts.source } } : {}),
    history: { at, from: shiftUsageDay(DAY, -13), through: DAY, foldedAccounts: false, days: recent },
    ...(opts.legacyOnly ? {} : {
      extended: {
        from: shiftUsageDay(DAY, -89), days: full, hourFrom: hour - 23 * USAGE_HOUR_MS, hourThrough: hour,
        hours: full.filter(r => r.day === DAY).map(({ day: _day, ...r }) => ({ ...r, hour })),
        ...(opts.hoursIncomplete ? { hoursIncomplete: true } : {}),
      },
    }),
    ...(opts.models ? { modelBreakdown: { days: opts.models, hours: [] } } : {}),
  }, at);
  if (!read?.history || (!opts.legacyOnly && !read.extended)) throw new Error("invalid fixture");
  return read;
}

function machine(id: string, over: Partial<Machine> = {}): Machine {
  return {
    id, name: id, os: "macOS", online: true, lastSeen: "", projects: [],
    runtimes: [{ id: "codex", version: "0.177.4", login: "logged_in", accountCount: 1, limits: [] }],
    usageConsent: { decided: true, allowedRuntimes: ["codex", "claude"], revision: 1 },
    ...over,
  };
}

describe("usage history of the machines", () => {
  test("adds machines up and follows the range, machine and agent filters", () => {
    const machines = [
      machine("mac", { usage: report([
        { input: 1000, output: 100, costUsd: 2 },
        { input: 50, output: 5, runtime: "claude", costUsd: 1 },
        { input: 400, output: 0, day: shiftUsageDay(DAY, -20), costUsd: 4 },
      ], { source: SOURCE_A }) }),
      machine("box", { usage: report([{ input: 10, output: 1, costUsd: 0.5 }], { source: SOURCE_B }) }),
    ];
    const week = usageHistory(machines, ALL, NOW);
    expect([week.totalTokens, week.totalCostUsd, week.buckets.length]).toEqual([1166, 3.5, 7]);
    expect(week.activeRuntimes).toEqual(["Claude Code", "Codex"]);
    expect(week.buckets.at(-1)).toMatchObject({ label: "12/25", byRuntimeTokens: { Codex: 1111, "Claude Code": 55 } });
    expect(usageHistory(machines, { ...ALL, range: "30d" }, NOW).totalTokens).toBe(1566);
    expect(usageHistory(machines, { ...ALL, machineId: "box" }, NOW).totalTokens).toBe(11);
    expect(usageHistory(machines, { ...ALL, runtime: "Claude Code" }, NOW).totalTokens).toBe(55);
    const day = usageHistory(machines, { ...ALL, range: "24h" }, NOW);
    expect([day.buckets.length, day.totalTokens, day.buckets.at(-1)!.byRuntimeTokens.Codex]).toEqual([24, 1166, 1111]);
  });

  test("adds the accounts of one machine", () => {
    const usage = report([{ input: 10, output: 0, account: `use_${"a".repeat(26)}` }, { input: 5, output: 0, account: `use_${"b".repeat(26)}` }, { input: 1, output: 0 }]);
    expect(usageHistory([machine("mac", { usage })], ALL, NOW).totalTokens).toBe(16);
  });

  test("filters by one account, on every machine that uses it", () => {
    const [a, b] = [`use_${"a".repeat(26)}`, `use_${"b".repeat(26)}`];
    const machines = [
      machine("mac", { usage: report([{ input: 10, output: 0, account: a }, { input: 5, output: 0, account: b }], { source: SOURCE_A }) }),
      machine("box", { usage: report([{ input: 3, output: 0, account: a }], { source: SOURCE_B }) }),
    ];
    expect(usageAccounts(machines)).toEqual([{ id: a, label: "账号 1" }, { id: b, label: "账号 2" }]);
    const only = usageHistory(machines, { ...ALL, account: a }, NOW);
    expect(only.totalTokens).toBe(13);
    expect(only.machineRows?.map(row => [row.machineId, row.tokens])).toEqual([["mac", 10], ["box", 3]]);
  });

  test("says that the account of a subscription may hold what a key of Claude Code used", () => {
    const [a, b] = [`use_${"a".repeat(26)}`, `use_${"b".repeat(26)}`];
    const usage = report([{ input: 10, output: 0, account: a, runtime: "claude" }, { input: 5, output: 0, account: b }]);
    const note = (account: string | null) => usageSnapshot([machine("mac", { usage })], { ...ALL, account }, NOW).accountNote;
    expect(note(a)).toContain("Claude Console");
    expect([note(b), note(null)]).toEqual([undefined, undefined]);
  });

  test("draws a year of days, with levels by rank", () => {
    const machines = [machine("mac", { usage: report([1, 2, 3, 1_000_000].map((input, i) => ({ input, output: 0, day: shiftUsageDay(DAY, -i * 20) }))) })];
    const days = usageCalendar(machines, { machineId: null, runtime: null }, NOW).filter(day => day.tokens > 0);
    expect(days.map(day => day.tokens)).toEqual([1_000_000, 3, 2, 1]);
    const weeks = usageHeatmap(days, DAY, "tokens");
    expect(weeks).toHaveLength(53);
    const drawn = weeks.flatMap(week => week.days).filter(day => day !== null);
    // One huge day does not make the others look alike.
    expect(drawn.map(day => day.level)).toEqual([4, 3, 2, 1]);
    expect(drawn.at(-1)).toMatchObject({ day: DAY, label: `${DAY} · 1 token` });
    // The 25th is a Friday, so the last week ends two days after it.
    expect(weeks.at(-1)!.start).toBe("2026-12-21");
    expect(usageHeatmap([], DAY, "tokens")).toEqual([]);
  });

  test("the calendar also holds the complete days before the last 90", () => {
    const usage = report([{ input: 5, output: 1 }], { source: SOURCE_A });
    const day = shiftUsageDay(DAY, -200);
    usage.calendar = { from: shiftUsageDay(DAY, -370), days: [{ day, runtime: "codex", account: null, input: 7, output: 2, requests: 1, unpriced: 0, costUsd: 0.5 }] };
    const machines = [machine("mac", { usage })];
    const days = usageCalendar(machines, { machineId: null, runtime: null }, NOW).filter(entry => entry.tokens > 0);
    expect(days).toMatchObject([{ day, tokens: 9, requests: 1, costUsd: 0.5, partial: false }, { day: DAY, tokens: 6 }]);
    expect(usageHistory(machines, { ...ALL, range: "90d" }, NOW).totalTokens).toBe(6);
  });

  test("names the machines whose quota is missing, and why", () => {
    const rt = machine("x").runtimes[0]!;
    const gaps = (over: Partial<Machine>) => usageSnapshot([machine("mac", over)], ALL, NOW).limitGaps?.map(gap => gap.state);
    expect(gaps({})).toEqual(["no_figures"]);
    expect(gaps({ runtimes: [{ ...rt, login: "unknown" }] })).toEqual(["login_unknown"]);
    expect(gaps({ online: false })).toBeUndefined();
    expect(gaps({ runtimes: [{ ...rt, login: "logged_out" }] })).toBeUndefined();
    expect(gaps({ disabledRuntimes: ["codex"] })).toBeUndefined();
    expect(gaps({ usageConsent: { decided: true, allowedRuntimes: [], revision: 1 } })).toBeUndefined();
  });

  test("counts the same logs once, by the newest report, and keeps days only the older one has", () => {
    const early = shiftUsageDay(DAY, -3);
    const old = machine("old", { online: false, usage: report([{ input: 200, output: 0 }, { input: 7, output: 0, day: early }], { source: SOURCE_A, at: NOW - 3 * USAGE_HOUR_MS }) });
    const fresh = machine("new", { usage: report([{ input: 100, output: 0 }], { source: SOURCE_A }) });
    for (const machines of [[old, fresh], [fresh, old]]) {
      const all = usageHistory(machines, ALL, NOW);
      expect(all.totalTokens).toBe(107);
      expect(all.capabilities.notes).toBeUndefined();
    }
    expect(usageHistory([old, fresh], { ...ALL, machineId: "old" }, NOW).totalTokens).toBe(207);
  });

  test("leaves a report without a source out of the sum when another one names its source", () => {
    const named = machine("named", { usage: report([{ input: 100, output: 0 }], { source: SOURCE_A }) });
    const legacy = machine("legacy", { usage: report([{ input: 90, output: 0 }]) });
    const all = usageHistory([named, legacy], ALL, NOW);
    expect(all.totalTokens).toBe(100);
    expect(all.capabilities.notes?.join()).toContain("legacy");
    expect(usageHistory([legacy, machine("other", { usage: legacy.usage! })], ALL, NOW).totalTokens).toBe(180);
  });

  test("splits tokens and prices models, and says how much that covers", () => {
    const row = { day: DAY, runtime: "codex", account: null, model: "gpt-6-astra", input: 800, output: 100, cacheRead: 600, cacheWrite: 0 };
    const all = usageHistory([machine("mac", { usage: report([{ input: 1000, output: 200 }], { models: [row] }) })], ALL, NOW);
    expect(all.tokenSplit).toMatchObject({ cacheRead: 600, uncachedInput: 200, output: 100 });
    expect(all.models).toMatchObject([{ model: "gpt-6-astra", runtime: "Codex", tokens: 900, shareTokens: 0.75 }]);
    expect(all.models[0]!.costUsd).toBeGreaterThan(0);
    expect(all.capabilities).toMatchObject({ tokenSplitAvailable: true, cacheWriteAvailable: false, cacheSavingsAvailable: true });
    expect(all.capabilities.notes?.join()).toContain("75%");
  });

  test("shows what the daemon says a model cost, so that the rows add up to the total", () => {
    const row = { day: DAY, runtime: "codex", account: null, input: 500, output: 50, cacheRead: 0, cacheWrite: 0 };
    const rows = (...costs: unknown[]) => ["gpt-6.2-sol", "gpt-6.1-sol", "gpt-6-luna"].map((model, i) =>
      ({ ...row, model, input: 500 - i, ...(costs[i] === undefined ? {} : { costUsd: costs[i] }) }));
    const show = (models: object[]) => usageHistory([machine("mac", { usage: report([{ input: 1500, output: 150, costUsd: 7, unpriced: 1 }], { models }) })], ALL, NOW).models;
    // A daemon with an older price list leaves out what this client could price.
    expect(show(rows(5, 2, null)).map(m => [m.model, m.costUsd])).toEqual([["gpt-6.2-sol", 5], ["gpt-6.1-sol", 2], ["gpt-6-luna", null]]);
    // An older daemon says nothing, and a broken number does not hide the row.
    for (const m of show(rows(undefined, -1, "2"))) expect(m.costUsd).toBeGreaterThan(0);
  });

  test("splits the cost by token type, and the parts add up to the total", () => {
    const row = { day: DAY, runtime: "codex", account: null, model: "gpt-6.2-sol", input: 1000, output: 100, cacheRead: 600, cacheWrite: 0 };
    const costs = (models: object[], count: Partial<Count> = {}) => {
      const all = usageHistory([machine("mac", { usage: report([{ input: 3000, output: 300, costUsd: 9, ...count }], { models }) })], ALL, NOW);
      const c = all.tokenCosts!;
      const sum = (c.uncachedInput ?? 0) + (c.cacheRead ?? 0) + (c.cacheWrite ?? 0) + (c.output ?? 0) + c.other;
      expect(sum).toBeCloseTo(all.totalCostUsd, 9);
      return c;
    };
    // What the daemon says wins over the list price. No cache was written, so that has no cost.
    const said = { ...row, costUsd: 5, costByType: { input: 1, cacheRead: 0.5, cacheWrite: 0, output: 3.5 } };
    expect(costs([said])).toEqual({ uncachedInput: 1, cacheRead: 0.5, cacheWrite: null, output: 3.5, other: 4 });
    // An older daemon only says what the model cost. List prices: 400 * 2, 600 * 0.1 and 100 * 10.
    const old = costs([{ ...row, costUsd: 1.86 }]);
    expect(old.uncachedInput).toBeCloseTo(0.8, 9);
    expect(old.cacheRead).toBeCloseTo(0.06, 9);
    expect(old.output).toBeCloseTo(1, 9);
    // Parts that do not add up are dropped, not the row.
    expect(costs([{ ...said, costUsd: 1.86 }])).toEqual(old);
    // A model without a price has no cost by type, and one that only the daemon can price has no parts.
    const unknown = { uncachedInput: null, cacheRead: null, cacheWrite: null, output: null };
    expect(costs([{ ...row, costUsd: null }], { costUsd: 0, unpriced: 2 })).toEqual({ ...unknown, other: 0 });
    expect(costs([{ ...row, model: "gpt-9-sol", costUsd: 5 }])).toEqual({ ...unknown, other: 9 });
    // Estimates can together pass the reported total.
    expect(costs([row], { costUsd: 0.000001 }).output).toBeLessThan(0.000001);
  });

  test("rounds parts to cents that add up to the shown total", () => {
    expect(roundToTotal([1.165, 1.165, 1.17], 3.5)).toEqual([1.17, 1.16, 1.17]);
    expect(roundToTotal([0.333, 0.333, 0.334], 1)).toEqual([0.33, 0.33, 0.34]);
    expect(roundToTotal([0.003, 0.29], 0.293)).toEqual([0, 0.29]);
    expect(roundToTotal([], 0)).toEqual([]);
  });

  test("leaves the cost open where nothing has a price", () => {
    const usage = report([
      { input: 10, output: 0, costUsd: 0, unpriced: 2 },
      { input: 10, output: 0, costUsd: 3, unpriced: 1, runtime: "claude" },
    ]);
    const all = usageHistory([machine("mac", { usage })], ALL, NOW);
    expect(all.buckets.at(-1)).toMatchObject({ byRuntimeTokens: { Codex: 10, "Claude Code": 10 }, byRuntimeCost: { "Claude Code": 3 } });
    expect(all.buckets.at(-1)!.byRuntimeCost).not.toHaveProperty("Codex");
    expect(all.capabilities).toMatchObject({ costAvailable: true, costNotes: ["有 3 次请求没有价格，没有算进费用。"] });
  });

  test("does not turn missing prices or missing history into zeros", () => {
    const free = usageHistory([machine("mac", { usage: report([{ input: 10, output: 0, costUsd: 0, unpriced: 2 }]) })], ALL, NOW);
    expect(free.capabilities).toMatchObject({ historyAvailable: true, costAvailable: false, tokenSplitAvailable: false });
    const none = usageHistory([machine("mac"), machine("busy", { usageImport: "running" })], ALL, NOW);
    expect(none.capabilities).toMatchObject({ historyAvailable: false, costAvailable: false });
    expect(none.buckets).toEqual([]);
    expect(none.capabilities.notes).toEqual(["“mac”还没有上报历史用量。", "正在读取“busy”的历史用量。"]);
  });

  test("says why the numbers of a machine that reported are zero or may be low", () => {
    const usage = report([], { source: SOURCE_A });
    expect(usageHistory([machine("mac", { usage })], ALL, NOW).capabilities.notes).toEqual(["在“mac”上没有找到用量记录。"]);
    // One that was replaced is only named when the person picks it.
    const both = [machine("mac", { usage }), machine("gone", { usage }), machine("never")];
    const retired = new Set(["gone", "never"]);
    expect(usageHistory(both, { ...ALL, retired }, NOW).capabilities.notes).toEqual(["在“mac”上没有找到用量记录。"]);
    expect(usageHistory(both, { ...ALL, retired, machineId: "gone" }, NOW).capabilities.notes).toEqual(["在“gone”上没有找到用量记录。"]);
    const failed = usageHistory([machine("mac", { usage: report([{ input: 5, output: 5 }]), usageImport: "failed" })], ALL, NOW);
    expect([failed.totalTokens, failed.capabilities.notes]).toEqual([10, ["读取“mac”的最新用量失败，可以刷新重试。"]]);
  });

  test("says when a report is old, short, partial or from the future", () => {
    const notes = (usage: UsageSummary, filter = ALL) => usageHistory([machine("mac", { usage })], filter, NOW).capabilities.notes?.join() ?? "";
    const rows = [{ input: 1, output: 1 }];
    expect(notes(report(rows, { at: NOW - USAGE_HOUR_MS }))).toContain("只统计到");
    expect(notes(report(rows, { legacyOnly: true }), { ...ALL, range: "30d" })).toContain("只有 12/12 以后");
    expect(notes(report(rows, { legacyOnly: true }), { ...ALL, range: "24h" })).toContain("没有按小时的用量");
    expect(notes(report(rows, { hoursIncomplete: true }), { ...ALL, range: "24h" })).toContain("不完整");
    const ahead = usageHistory([machine("mac", { usage: report(rows, { at: NOW + USAGE_HOUR_MS }) })], ALL, NOW);
    expect(ahead.capabilities.historyAvailable).toBe(false);
  });

  test("asks for the agents a machine keeps back, and shows nothing of them", () => {
    const undecided = machine("mac", { usage: report([{ input: 9, output: 9 }]), usageConsent: { decided: false, allowedRuntimes: [], revision: 0 } });
    const all = usageHistory([undecided], ALL, NOW);
    expect([all.totalTokens, all.capabilities.historyAvailable, all.capabilities.notes]).toEqual([0, false, undefined]);
    expect(all.consent).toEqual([{ machineId: "mac", machineName: "mac", online: true, runtimes: ["codex"] }]);
    expect(usageConsentRequests([undecided], { ...ALL, runtime: "Claude Code" })).toEqual([]);
    const { usageConsent: _consent, ...older } = undecided;
    expect(usageHistory([older], ALL, NOW)).toMatchObject({ totalTokens: 18 });
    expect(usageConsentRequests([older], ALL)).toEqual([]);
  });
});
