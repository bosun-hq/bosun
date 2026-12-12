import { expect, test } from "bun:test";
import { shiftUsageDay, USAGE_HOUR_MS, USAGE_STALE_MS, type UsageSummary } from "@bosun/identity";
import { usageHistory } from "../../apps/client/src/data/usage-history";
import { usageQuota } from "../../apps/client/src/data/usage-quota";
import { detailRows, niceTicks, tokenTypes, totals } from "../../apps/client/src/data/usageModel";
import type { Machine } from "../../apps/client/src/data/types";

test("usage quotas expire with their reset or observation and never aggregate across machines", () => {
  const now = 1_800_000_000_000;
  const filter = { machineId: null, runtime: null };
  const runtime = {
    id: "codex", version: null, login: "logged_in", accountCount: 2, limits: [
      { window: "five_hour", remaining: 0, resetAt: now + 100, limited: true },
      { window: "weekly", remaining: null, resetAt: null, observedAt: now, limited: true },
    ],
  } satisfies NonNullable<Machine["runtimes"]>[number];
  const machines: Machine[] = [
    { id: "a", name: "Machine A", online: true, lastSeen: "", runtimes: [runtime] },
    { id: "b", name: "Machine B", online: false, lastSeen: "", runtimes: [runtime] },
  ];

  const [a, b] = usageQuota(machines, "connected", filter, now);
  expect(a?.runtimes?.[0]).toEqual({ runtime: "Codex", login: "logged_in", accountCount: 2, windows: runtime.limits });
  expect(b).toEqual({ id: "b", name: "Machine B", state: "offline" });
  expect(usageQuota(machines, "connected", filter, now + 100)[0]?.runtimes?.[0]?.windows).toEqual(runtime.limits.slice(1));
  expect(usageQuota(machines, "connected", filter, now + 15 * 60_000)[0]?.runtimes?.[0]?.windows).toEqual([]);
  expect(usageQuota(machines, "connected", { machineId: "a", runtime: "DSH" }, now)).toEqual([
    { id: "a", name: "Machine A", state: "no_runtime" },
  ]);
  expect(usageQuota(machines, "reconnecting", filter, now).map(row => row.state)).toEqual(["presence_unknown", "presence_unknown"]);
});

test("chart ticks are bounded even for subnormal estimated costs", () => {
  expect(niceTicks(Number.MIN_VALUE)).toEqual([0, 1e-9]);
});

test("account filters retain incomplete coverage from other scoped machines", () => {
  const at = Date.parse("2026-11-25T09:00:00Z");
  const id = "use_aaaaaaaaaaaaaaaaaaaaaaaaaa";
  const day = "2026-11-25";
  const accountRow = { day, runtime: "codex", account: id, input: 5, output: 2, requests: 1, unpriced: 0, costUsd: 1 } as const;
  const history = { at, from: "2026-11-12", through: day, days: [accountRow], foldedAccounts: false };
  const own: UsageSummary = { v: 1, accounts: [{ runtime: "codex", id, windows: [] }], history };
  const peer: UsageSummary = { v: 1, accounts: [], history: {
    ...history, foldedAccounts: true, days: [{ ...accountRow, account: null, input: 100 }],
  } };
  const a: Machine = { id: "a", name: "A", online: true, lastSeen: "", usage: own };
  const b: Machine = { id: "b", name: "B", online: true, lastSeen: "", usage: peer };
  const missing: Machine = { id: "missing", name: "Missing", online: false, lastSeen: "" };
  const filter = { machineId: null, runtime: "Codex", account: id };
  expect(usageHistory([a, b], filter, at)).toMatchObject({
    partial: true, foldedAccounts: true, usage: [{ machineId: "a", inputTokens: 5 }],
  });
  expect(usageHistory([a, missing], filter, at)).toMatchObject({ partial: true, foldedAccounts: false });
  expect(usageHistory([a, b, missing], { ...filter, machineId: "a" }, at)).toMatchObject({
    partial: false, foldedAccounts: false, usage: [{ machineId: "a", inputTokens: 5 }],
  });
});

test("past observations remain visible while missing hourly coverage stays unknown", () => {
  const day = "2026-11-25";
  const at = Date.parse(`${day}T09:00:00Z`);
  const { hour, ...counts } = {
    hour: at, runtime: "codex", account: null, input: 5, output: 2, requests: 1, unpriced: 1, costUsd: 0,
  } as const;
  const days = [{ day, ...counts }];
  const usage: UsageSummary = {
    v: 1, accounts: [], history: { at, from: shiftUsageDay(day, -13), through: day, foldedAccounts: false, days },
    extended: { from: shiftUsageDay(day, -89), days, hourFrom: at - 23 * USAGE_HOUR_MS,
      hourThrough: at, hours: [{ hour, ...counts }] },
  };
  const filter = { machineId: null, runtime: null };
  const fresh: Machine = { id: "fresh", name: "Fresh", online: true, lastSeen: "", usage };
  expect(usageHistory([fresh], filter, at, "24h")).toMatchObject({ partial: false, stale: false });
  expect(usageHistory([fresh], filter, at + USAGE_STALE_MS, "24h")).toMatchObject({
    partial: true, stale: true, days: [], usage: [{ inputTokens: 5 }],
  });
  const legacy: Machine = { ...fresh, id: "legacy", usage: { ...usage, extended: { ...usage.extended!, hoursIncomplete: true } } };
  expect(usageHistory([fresh, legacy], filter, at, "24h")).toMatchObject({
    partial: true, stale: false, days: [], usage: [{ inputTokens: 5 }, { inputTokens: 5 }],
  });
  const { extended: _extended, ...olderUsage } = usage;
  const oldWriter = { ...legacy, usage: olderUsage };
  const month = usageHistory([fresh, oldWriter], filter, at, "30d");
  expect(month?.buckets).toHaveLength(30);
  expect(month?.days).toHaveLength(14);
  expect(month?.partial).toBe(true);
});

test("same-account and folded streams attach one model breakdown per machine, day or hour", () => {
  const day = "2026-11-25";
  const at = Date.parse(`${day}T09:00:00Z`);
  for (const account of [null, "use_aaaaaaaaaaaaaaaaaaaaaaaaaa"]) {
    const key = { runtime: "codex", account } as const;
    const streams = [
      { ...key, input: 70, output: 7, requests: 2, costUsd: 1, unpriced: 0, fastExtraUsd: 0.25 },
      { ...key, input: 20, output: 2, requests: 1, costUsd: 0, unpriced: 1 },
      { ...key, input: 10, output: 1, requests: 1, costUsd: 2, unpriced: 0, fastExtraUsd: 0.5 },
    ];
    const models = streams.map(({ input, output }, index) => ({
      ...key, model: index === 2 ? "gpt-5.5" : "gpt-6.2-sol", input, output, cacheRead: input - 2, cacheWrite: 0,
    }));
    const days = streams.map(row => ({ ...row, day }));
    const usage: UsageSummary = {
      v: 1, accounts: account ? [{ id: account, runtime: "codex", windows: [] }] : [],
      history: { at, from: shiftUsageDay(day, -13), through: day, foldedAccounts: !account, days },
      extended: { from: shiftUsageDay(day, -89), days, hourFrom: at - 23 * USAGE_HOUR_MS, hourThrough: at,
        hours: streams.map(row => ({ ...row, hour: at })) },
      modelBreakdown: { days: models.map(row => ({ ...row, day })), hours: models.map(row => ({ ...row, hour: at })) },
    };
    const machines = ["a", "b"].map(id => ({ id, name: id, lastSeen: "", online: true, usage }));
    const filter = { machineId: null, runtime: null, account };
    for (const range of [undefined, "7d", "24h"] as const) {
      const report = usageHistory(machines, filter, at, range)!;
      expect(report.usage.map(row => row.machineId)).toEqual(["a", "b"]);
      for (const row of report.usage) {
        expect(row).toMatchObject({ inputTokens: 100, outputTokens: 10, requests: 4, unpriced: 1, costUsd: 3, fastExtraUsd: 0.75 });
        expect(row.models).toHaveLength(2);
        expect(row.models?.[0]).toMatchObject({ model: "gpt-6.2-sol", inputTokens: 90, outputTokens: 9, cacheReadTokens: 86 });
      }
      const total = totals(report.usage, filter);
      const types = tokenTypes(report.usage, filter, report.buckets)!;
      const read = types.find(row => row.key === "cacheRead")!.tokens;
      const output = types.find(row => row.key === "output")!.tokens;
      const detail = detailRows(report.usage, filter, "model", "tokens", id => id);
      expect(read).toBe(188);
      expect(read).toBeLessThanOrEqual(total.input);
      expect(output).toBeLessThanOrEqual(total.output);
      expect(detail.reduce((sum, row) => sum + row.tokens, 0)).toBeLessThanOrEqual(total.tokens);
      expect(detail.map(row => row.tokens)).toEqual([198, 22]);
    }
  }
});

test("model details use requested buckets and filters without double-counting base or cached tokens", () => {
  const day = "2026-11-25";
  const at = Date.parse(`${day}T09:00:00Z`);
  const id = "use_aaaaaaaaaaaaaaaaaaaaaaaaaa";
  const oldDay = shiftUsageDay(day, -15);
  const codex = { runtime: "codex", account: id, input: 1_600, output: 400, requests: 2, unpriced: 2, costUsd: 0 } as const;
  const claude = { ...codex, runtime: "claude", account: null, input: 800, output: 200 } as const;
  const codexModel = { runtime: "codex", account: id, model: "gpt-6.2-sol", input: 1_200, output: 300, cacheRead: 1_000, cacheWrite: 0 } as const;
  const unknown = { ...codexModel, model: "gpt-5.5", input: 300, output: 100, cacheRead: 0 };
  const claudeModel = { runtime: "claude", account: null, model: "claude-sonnet-5-5", input: 800, output: 200, cacheRead: 500, cacheWrite: 100 } as const;
  const days = [{ day, ...codex }, { day, ...claude }];
  const usage: UsageSummary = {
    v: 1, accounts: [{ id, runtime: "codex", windows: [] }],
    history: { at, from: shiftUsageDay(day, -13), through: day, foldedAccounts: false, days },
    extended: { from: shiftUsageDay(day, -89), days: [{ day: oldDay, ...codex }, ...days],
      hourFrom: at - 23 * USAGE_HOUR_MS, hourThrough: at, hours: [{ hour: at, ...claude }] },
    modelBreakdown: {
      days: [{ day, ...codexModel }, { day, ...claudeModel }, { day, ...unknown }, { day: oldDay, ...codexModel }],
      hours: [{ hour: at, ...claudeModel }],
    },
  };
  const machine: Machine = { id: "a", name: "A", online: true, lastSeen: "", usage };
  const oldWriter: Machine = { id: "b", name: "B", online: true, lastSeen: "", usage: {
    v: 1, accounts: usage.accounts, history: { ...usage.history!, days: [{ day, ...codex }] },
  } };
  const filter = { runtime: null, machineId: null };
  const week = usageHistory([machine, oldWriter], filter, at, "7d")!.usage;
  expect(totals(week, filter).tokens).toBe(5_000);
  const rows = detailRows(week, filter, "model", "tokens", name => name);
  expect(rows).toMatchObject([
    { label: "gpt-6.2-sol", runtimes: ["Codex"], tokens: 1_500, share: 0.3, costBasis: "api-equivalent" },
    { label: "claude-sonnet-5-5", runtimes: ["Claude Code"], tokens: 1_000, share: 0.2, costBasis: "api-equivalent" },
    { label: "gpt-5.5", tokens: 400, share: 0.08, cost: null, costBasis: null },
  ]);
  expect(rows[0]?.cost).toBeCloseTo(0.0035, 12);
  expect(rows[1]?.cost).toBeCloseTo(0.0027, 12);
  // The cost view's 占比 is of the cost: largest cost first, and the model nobody priced has no share.
  const byCost = detailRows(week, filter, "model", "cost", name => name);
  expect(byCost.map(row => row.label)).toEqual(["gpt-6.2-sol", "claude-sonnet-5-5", "gpt-5.5"]);
  expect(byCost[0]?.share).toBeCloseTo(0.0035 / 0.0062, 9);
  expect(byCost[1]?.share).toBeCloseTo(0.0027 / 0.0062, 9);
  expect(byCost[2]?.share).toBeNull();
  expect(detailRows(week, { ...filter, machineId: "b" }, "machine", "cost", name => name)[0]?.share).toBeNull();
  const scoped = { runtime: "Codex" as const, account: id, machineId: "a" };
  const month = usageHistory([machine, oldWriter], scoped, at, "30d")!.usage;
  const monthlyRows = detailRows(month, scoped, "model", "tokens", name => name);
  expect(monthlyRows).toMatchObject([
    { label: "gpt-6.2-sol", tokens: 3_000, share: 0.75 },
    { label: "gpt-5.5", tokens: 400, share: 0.1, cost: null },
  ]);
  expect(monthlyRows[0]?.cost).toBeCloseTo(0.007, 12);
  expect(detailRows(month, scoped, "model", "cost", name => name)).toMatchObject([
    { label: "gpt-6.2-sol", share: 1 }, { label: "gpt-5.5", share: null, cost: null },
  ]);
  const hourly = usageHistory([machine], filter, at, "24h")!.usage;
  expect(detailRows(hourly, filter, "model", "tokens", name => name)).toMatchObject([
    { label: "claude-sonnet-5-5", tokens: 1_000, share: 1, costBasis: "api-equivalent" },
  ]);
});
