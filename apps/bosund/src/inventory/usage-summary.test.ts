import { expect, test } from "bun:test";
import { readUsageSummary, shiftUsageDay, USAGE_ACCOUNTS_PER_RUNTIME, USAGE_HOUR_MS, USAGE_MODEL_DAY_ROWS } from "@bosun/identity";
import { envelopeBytes } from "@bosun/protocol";
import { accountId } from "./accounts.ts";
import { fitUsageModelBreakdown, summarizeUsage, summarizeWindows } from "./usage-summary.ts";
import type { RateLimitState, UsageRow } from "./types.ts";

const at = Date.parse("2026-11-25T09:00:00Z");
const from = "2026-11-12";
const through = "2026-11-25";
const key = new Uint8Array(32).fill(1);
const account = accountId("claude", "synthetic-account");
const row: UsageRow = {
  day: through, runtime: "claude", account, model: "claude-sonnet-4-6", project: "/private-fixture/project",
  input: 11, cacheRead: 13, cacheWrite: 17, output: 19, reasoning: 7, requests: 1, costUsd: 0.25, unpricedRequests: 0,
};

test("disabling an imported runtime hides its cached daily and model buckets", () => {
  const local = { at, from, through, rows: [row], publicModels: { days: [row], hours: [] } };
  const visible = summarizeUsage(local, [], [], at, key);
  expect(visible.history?.days).toHaveLength(1);
  const hidden = summarizeUsage(local, [], [], at, key, false, ["claude"]);
  expect(hidden.history?.days).toEqual([]);
  expect(JSON.stringify(hidden)).not.toContain(row.model);
});

test("calendar extends daily coverage without duplicating recent buckets or exposing local labels", () => {
  const start = shiftUsageDay(through, -370);
  const recent = shiftUsageDay(through, -89);
  const local = {
    at, from, through, rows: [row], publicModels: { days: [row], hours: [] },
    extended: { from: recent, hourFrom: at - 23 * USAGE_HOUR_MS, hourThrough: at, rows: [] },
    calendar: { from: start, rows: [
      { ...row, day: start, fastExtraUsd: 0.1 }, { ...row, day: start }, { ...row, day: shiftUsageDay(recent, -1) },
    ] },
  };
  const report = summarizeUsage(local, [], [], at, key);
  const days = report.calendar!.days;
  expect(readUsageSummary(report, at)).toEqual(report);
  expect(days).toHaveLength(2);
  expect(days[0]).toEqual({ day: start, runtime: "claude", account: report.accounts[0]!.id,
    input: 82, output: 38, requests: 2, unpriced: 0, costUsd: 0.5 });
  expect(report.extended?.days).toHaveLength(1);
  expect(summarizeUsage(local, [], [], at, key, true).calendar!.days[0]!.account).toBeNull();
  const { calendar: _, ...base } = report;
  for (const calendar of [
    { from: recent, days }, { from: start, days: [...days, days[0]] },
    ...[{ day: recent }, { day: shiftUsageDay(start, -1) }, { costUsd: -1 }, { requests: 0 }, { account: "private" }]
      .map(fields => ({ from: start, days: [{ ...days[0], ...fields }] })),
  ]) expect(readUsageSummary({ ...report, calendar }, at)).toEqual(base);
  expect(readUsageSummary({ ...report, extended: undefined }, at)?.calendar).toBeUndefined();
});

test("usage keeps distinct account aliases and counts cache input once in totals and model buckets", () => {
  const other = accountId("claude", "other-fixture-account");
  const rows = [
    row, { ...row, project: "/second-fixture" }, { ...row, account: other },
    { ...row, account: "unknown", unpricedRequests: 1, costUsd: 0 },
  ];
  const report = summarizeUsage({ at, from, through, rows, publicModels: { days: rows, hours: [] } }, [], [], at, key);
  const alias = summarizeUsage({ at, from, through, rows: [row] }, [], [], at, key).accounts[0]!.id;
  expect(report.accounts).toHaveLength(2);
  expect(report.history?.days).toContainEqual({
    day: through, runtime: "claude", account: alias,
    input: 82, output: 38, requests: 2, unpriced: 0, costUsd: 0.5,
  });
  expect(report.modelBreakdown?.days).toContainEqual({
    day: through, runtime: "claude", account: alias, model: row.model,
    input: 82, output: 38, cacheRead: 26, cacheWrite: 34,
  });
  expect(report.history?.days).toContainEqual({
    day: through, runtime: "claude", account: null,
    input: 41, output: 19, requests: 1, unpriced: 1, costUsd: 0,
  });
  expect(readUsageSummary(report, at)).toEqual(report);
  expect(JSON.stringify(report)).not.toMatch(/private-fixture|second-fixture|acct_/);
  expect(summarizeUsage({ at, from, through, rows }, [], [], at, new Uint8Array(32)).accounts)
    .not.toContainEqual(report.accounts[0]!);
});

test("overflow retains total usage and readers reject duplicated or misattributed rows", () => {
  const rows = Array.from({ length: USAGE_ACCOUNTS_PER_RUNTIME + 3 }, (_, i) => ({
    ...row, account: accountId("claude", `fixture-${i}`),
  }));
  const report = summarizeUsage({ at, from, through, rows }, [], [], at, key);
  const history = report.history!;
  expect(report.accounts).toHaveLength(USAGE_ACCOUNTS_PER_RUNTIME);
  expect(history.foldedAccounts).toBe(true);
  expect(history.days.find(day => day.account === null)?.requests).toBe(3);
  expect(history.days.reduce((sum, day) => sum + day.input, 0)).toBe(41 * rows.length);
  expect(readUsageSummary(report, at)).toEqual(report);
  expect(readUsageSummary({ ...report, history: { ...history, days: [...history.days, history.days[0]] } }, at)).toBeNull();
  expect(readUsageSummary({ ...report, history: { ...history, days: [{ ...history.days.find(day => day.account !== null), runtime: "codex" }] } }, at)).toBeNull();
  expect(readUsageSummary({ ...report, history: { ...history, from: "2026-02-31" } }, at)).toBeNull();
});

test("folds only observed premiums and drops conflicting optional overlap values without losing history", () => {
  const measured = { ...row, fastExtraUsd: 0.0000029 };
  const { day: _day, ...hourCounts } = measured;
  const report = summarizeUsage({
    at, from, through, rows: [measured, { ...row, account: "unknown" }],
    extended: { from: shiftUsageDay(through, -89), hourFrom: at - 23 * USAGE_HOUR_MS, hourThrough: at,
      rows: [{ ...hourCounts, hour: at, thread: null }] },
  }, [], [], at, key, true);
  expect(report.history!.days[0]).toMatchObject({ account: null, fastExtraUsd: 0.000002, costUsd: 0.5 });
  expect(readUsageSummary(report, at)).toEqual(report);
  let extended = report.extended!;
  for (const fastExtraUsd of [0.11, undefined, -1, 0.51, Number.NaN]) {
    extended = { ...extended, days: [{ ...extended.days[0]!, fastExtraUsd }] } as typeof extended;
    const parsed = readUsageSummary({ ...report, extended }, at)!;
    expect(parsed.extended!.days[0]!.fastExtraUsd).toBeUndefined();
    expect(parsed.history!.days[0]!.fastExtraUsd).toBeUndefined();
    expect(parsed.extended!.hours[0]!.fastExtraUsd).toBe(0.000002);
  }
  const invalidBase = { ...report, history: { ...report.history!,
    days: [{ ...report.history!.days[0]!, unpriced: 2, costUsd: 0, fastExtraUsd: 0 }] } };
  expect(readUsageSummary(invalidBase, at)!.history!.days[0]!.fastExtraUsd).toBeUndefined();
});

test("extended hours and days preserve the legacy slice and malformed extensions leave it readable", () => {
  const old = shiftUsageDay(through, -42);
  const hourFrom = at - 23 * USAGE_HOUR_MS;
  const { day: _day, ...counts } = row;
  const rows = [row, { ...row, day: old }];
  const hours = [{ ...counts, hour: at, thread: "native-fixture" }];
  const local = { at, from, through, rows, publicModels: { days: rows, hours }, extended: {
    from: shiftUsageDay(through, -89), hourFrom, hourThrough: at, rows: hours,
  } };
  const report = summarizeUsage(local, [], [], at, key);
  const extension = report.extended!;
  expect(readUsageSummary(report, at)).toEqual(report);
  expect(report.history?.days.map(bucket => bucket.day)).toEqual([through]);
  expect(extension.days.map(bucket => bucket.day)).toEqual([through, old]);
  expect(extension.hours).toEqual([{
    hour: at, runtime: "claude", account: report.accounts[0]!.id, input: 41, output: 19,
    requests: 1, unpriced: 0, costUsd: 0.25,
  }]);
  const { extended: _extension, modelBreakdown: _modelBreakdown, ...legacy } = report;
  const badExtensions = [
    { ...extension, hourFrom: hourFrom + 1 },
    { ...extension, from: shiftUsageDay(through, -88) },
    { ...extension, hours: [...extension.hours, ...extension.hours] },
    { ...extension, hours: [{ ...extension.hours[0], hour: at + USAGE_HOUR_MS }] },
    { ...extension, days: [extension.days[1]] },
  ];
  for (const extended of badExtensions) expect(readUsageSummary({ ...report, extended }, at)).toEqual(legacy);
  const folded = summarizeUsage(local, [], [], at, key, true);
  expect(folded.history?.foldedAccounts).toBe(true);
  expect(folded.extended?.hours[0]).toMatchObject({ input: 41, account: null });
  expect(folded.modelBreakdown?.hours[0]).toMatchObject({ input: 41, cacheWrite: 17, account: null, model: row.model });
  expect(folded.accounts).toEqual(report.accounts);
  expect(readUsageSummary(folded, at)).toEqual(folded);
});

test("malformed model rows leave original data intact, and unknown models stay in totals", () => {
  const codex: UsageRow = {
    ...row, runtime: "codex", account: "unknown", model: "gpt-5.5", input: 200, cacheRead: 1_000,
    cacheWrite: 50, output: 100,
  };
  const rows = [codex, { ...codex, model: "unknown" }, { ...codex, model: "ft:gpt-5.5:private-name" }];
  const report = summarizeUsage({ at, from, through, rows, publicModels: { days: [codex], hours: [] } }, [], [], at, key);
  const { modelBreakdown, ...summary } = report;
  const bucket = modelBreakdown!.days[0]!;
  expect(summary.history?.days[0]?.input).toBe(3_750);
  expect(modelBreakdown).toEqual({ days: [{
    day: through, runtime: "codex", account: null, model: "gpt-5.5", input: 1_250, output: 100,
    cacheRead: 1_000, cacheWrite: 50,
  }], hours: [] });
  for (const days of [
    [bucket, bucket],
    [bucket, { ...bucket, model: "gpt-5.4", input: 2_501 }],
    [{ ...bucket, cacheRead: bucket.input + 1 }],
    [{ ...bucket, day: shiftUsageDay(through, -1) }],
    [{ ...bucket, model: "/fixture/private-model" }],
    [{ ...bucket, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }],
    [{ ...bucket, input: 1_200, model: "gpt-5.4" }, bucket],
  ]) expect(readUsageSummary({ ...summary, modelBreakdown: { days, hours: [] } }, at)).toEqual(summary);
  expect(readUsageSummary(report, at)).toEqual(report);
});

test("model caps and budget keep deterministic prefixes without shrinking base history", () => {
  const rows = Array.from({ length: USAGE_MODEL_DAY_ROWS + 1 }, (_, i) => ({
    ...row, model: `claude-opus-${i}`, input: i,
  }));
  const { day: _day, ...counts } = row;
  const hours = [{ ...counts, hour: at, thread: null }, { ...counts, hour: at - USAGE_HOUR_MS, thread: null }];
  const report = summarizeUsage({ at, from, through, rows, publicModels: { days: rows, hours }, extended: {
    from: shiftUsageDay(through, -89), hourFrom: at - 23 * USAGE_HOUR_MS, hourThrough: at, rows: hours,
  } }, [], [], at, key);
  const { modelBreakdown, ...base } = report;
  const breakdown = modelBreakdown!;
  expect(breakdown.days).toHaveLength(USAGE_MODEL_DAY_ROWS);
  expect(breakdown.days[0]?.model).toBe(`claude-opus-${USAGE_MODEL_DAY_ROWS}`);
  expect(breakdown.days.at(-1)?.model).toBe("claude-opus-1");
  expect(readUsageSummary(report, at)).toEqual(report);
  const oneDay = { days: breakdown.days.slice(0, 1), hours: breakdown.hours };
  const available = envelopeBytes({ ...base, modelBreakdown: oneDay }) - envelopeBytes(base);
  expect(fitUsageModelBreakdown(breakdown, available)).toEqual(oneDay);
  expect(fitUsageModelBreakdown(breakdown, available - 1)).toEqual({ days: [], hours: breakdown.hours });
  const oneHour = { days: [], hours: breakdown.hours.slice(0, 1) };
  const hourBudget = envelopeBytes({ ...base, modelBreakdown: oneHour }) - envelopeBytes(base);
  expect(fitUsageModelBreakdown(breakdown, hourBudget)).toEqual(oneHour);
  expect(fitUsageModelBreakdown(breakdown, hourBudget - 1)).toBeUndefined();
});

test("quota windows prefer account-wide balances over model-specific limits", () => {
  const standard: RateLimitState = {
    runtime: "codex", account, native: "codex:primary", window: "weekly", status: "allowed",
    utilization: 0.25, limited: false, source: "probe", resetAt: at + 60_000, windowMinutes: 10_080, at,
  };
  const model = { ...standard, native: "model:primary", utilization: 0.75 };
  expect(summarizeWindows([standard, model])).toEqual([
    { window: "weekly", remaining: 0.75, resetAt: standard.resetAt, limited: false, observedAt: at },
  ]);
  expect(summarizeWindows([model])).toEqual([]);
  expect(summarizeWindows([{ ...model, limited: true }])[0]).toMatchObject({ remaining: null, limited: true });
});

test("summarizeWindows deduplicates codex:primary with primary and codex:secondary with secondary", () => {
  const probePrimary: RateLimitState = {
    runtime: "codex", account, native: "codex:primary", window: "five_hour", status: "allowed",
    utilization: 0.30, limited: false, source: "probe", resetAt: at + 3_600_000, windowMinutes: 300, at,
  };
  const logPrimary: RateLimitState = {
    runtime: "codex", account, native: "primary", window: "five_hour", status: "allowed",
    utilization: 0.50, limited: false, source: "session_log", resetAt: at + 3_600_000, windowMinutes: 300, at: at - 1_000,
  };
  // Fresher probe wins over older log.
  expect(summarizeWindows([probePrimary, logPrimary])).toEqual([
    { window: "five_hour", remaining: 0.70, resetAt: probePrimary.resetAt, limited: false, observedAt: at },
  ]);
  // On timestamp tie, live probe wins over session_log.
  expect(summarizeWindows([{ ...logPrimary, at }, probePrimary])).toEqual([
    { window: "five_hour", remaining: 0.70, resetAt: probePrimary.resetAt, limited: false, observedAt: at },
  ]);
  // Fresher session_log wins over older probe.
  const newerLog = { ...logPrimary, at: at + 5_000, utilization: 0.60 };
  expect(summarizeWindows([probePrimary, newerLog])).toEqual([
    { window: "five_hour", remaining: 0.40, resetAt: newerLog.resetAt, limited: false, observedAt: at + 5_000 },
  ]);
  // Secondary also deduplicates cleanly alongside primary.
  const probeSecondary: RateLimitState = {
    runtime: "codex", account, native: "codex:secondary", window: "weekly", status: "allowed",
    utilization: 0.20, limited: false, source: "probe", resetAt: at + 86_400_000, windowMinutes: 10_080, at,
  };
  const logSecondary: RateLimitState = {
    runtime: "codex", account, native: "secondary", window: "weekly", status: "allowed",
    utilization: 0.40, limited: false, source: "session_log", resetAt: at + 86_400_000, windowMinutes: 10_080, at,
  };
  expect(summarizeWindows([probePrimary, logPrimary, logSecondary, probeSecondary])).toEqual([
    { window: "five_hour", remaining: 0.70, resetAt: probePrimary.resetAt, limited: false, observedAt: at },
    { window: "weekly", remaining: 0.80, resetAt: probeSecondary.resetAt, limited: false, observedAt: at },
  ]);
});
