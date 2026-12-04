import { expect, test } from "bun:test";
import { parseCommandResult } from "./envelopes.ts";
import {
  claudeQuotaScopeMatches, CODEX_RESET_CREDIT_DETAILS, CODEX_RESET_CREDIT_DETAILS_TTL_MS,
  CODEX_RESET_CREDIT_RESULT_FRESHNESS_MS, parseCodexResetCreditDetailsCommand, readCodexResetCreditDetails,
  readCodexResetCreditDetailsResult, readRuntimeQuota, RUNTIME_QUOTA_CLOCK_SKEW_MS, RUNTIME_QUOTA_FRESHNESS_MS,
  type ClaudeQuotaWindow, type ClaudeRuntimeQuota, type CodexResetCreditDetailsCommand, type CodexRuntimeQuota,
} from "./runtime-quota.ts";

const account = "use_" + "a".repeat(26);
const observedAt = Date.parse("2026-11-30T11:05:00+09:00");
const resetAt = Date.parse("2026-11-30T13:40:00+09:00");
const codex: CodexRuntimeQuota = {
  account, observedAt, plan: "pro", ordinaryUsageAllowed: false, spendControlReached: false,
  paidCredits: { hasCredits: true, unlimited: false, balance: "0.5" }, resetCreditCount: 2, access: "paid_only",
};
const paidWindow: ClaudeQuotaWindow = {
  id: "qw_" + "b".repeat(26), kind: "weekly", scope: { kind: "models", models: ["claude-opus-4-6"] },
  remaining: 0, resetAt: null, blocked: true,
};
const claude: ClaudeRuntimeQuota = {
  account: "use_" + "c".repeat(26), observedAt, plan: "max",
  windows: [
    { id: "qw_" + "a".repeat(26), kind: "five_hour", scope: { kind: "account" }, remaining: 0.98, resetAt, blocked: false },
    paidWindow,
  ],
  extraUsage: {
    enabled: true, spendBlocked: true, usedPercent: null, used: null,
    limit: { amountMinor: 0, currency: "USD", exponent: 2 },
  },
};

test("encrypted quota validation preserves other runtime rows after invalid data", () => {
  const valid = { v: 1 as const, claude, codex };
  expect(readRuntimeQuota(valid, observedAt)).toEqual(valid);
  for (const invalidCodex of [
    { ...codex, plan: 123 },
    { ...codex, resetCreditCount: 1_000_001 },
    { ...codex, account: "acct_" + "a".repeat(26) },
    { ...codex, paidCredits: { ...codex.paidCredits, balance: "01.50" } },
    { ...codex, paidCredits: { ...codex.paidCredits, balance: "1e3" } },
    { ...codex, paidCredits: { ...codex.paidCredits, description: "provider response" } },
    { ...codex, spendControlReached: true },
    { ...codex, ordinaryUsageAllowed: null },
    { ...codex, observedAt: observedAt + RUNTIME_QUOTA_CLOCK_SKEW_MS + 1 },
  ]) {
    expect(readRuntimeQuota({ ...valid, codex: invalidCodex }, observedAt)).toEqual({ v: 1, claude });
  }
  expect(readRuntimeQuota({ ...valid, payload: "x".repeat(24 * 1024) }, observedAt)).toBeUndefined();
  expect(readRuntimeQuota({ ...valid, v: 2 }, observedAt)).toBeUndefined();
});

test("unrecognized advisory strings preserve otherwise valid runtime and window data", () => {
  const future = { ...paidWindow, id: "qw_" + "c".repeat(26), kind: "future_window",
    scope: { kind: "future_scope", models: ["ignored"] } };
  const parsed = readRuntimeQuota({
    v: 1, codex: { ...codex, access: "future_access", plan: "custom-organization" },
    claude: { ...claude, windows: [future, ...claude.windows] },
  }, observedAt);
  expect(parsed?.codex).toEqual({ ...codex, access: "unknown", plan: null });
  expect(parsed?.claude?.windows).toEqual([...claude.windows, { ...future, kind: "other", scope: { kind: "unresolved" } }]);
});

test("quota readers apply observation and window expirations independently", () => {
  const claudeNearReset = { ...claude, windows: [{ ...claude.windows[0]!, resetAt: observedAt + 1 }, paidWindow] };
  const valid = { v: 1, claude: claudeNearReset, codex };
  expect(readRuntimeQuota(valid, observedAt, observedAt + 1)?.claude?.windows).toEqual([paidWindow]);
  expect(readRuntimeQuota(valid, observedAt, observedAt + RUNTIME_QUOTA_FRESHNESS_MS)).toBeUndefined();
  expect(readRuntimeQuota(valid, observedAt, observedAt - RUNTIME_QUOTA_CLOCK_SKEW_MS - 1)).toBeUndefined();
});

test("Claude scope is exact, closed, and cannot block an unrelated model", () => {
  expect(claudeQuotaScopeMatches(paidWindow.scope, "claude-opus-4-6")).toBe(true);
  expect(claudeQuotaScopeMatches(paidWindow.scope, "claude-opus-4-60")).toBe(false);
  expect(claudeQuotaScopeMatches(paidWindow.scope, "claude-sonnet-4-6")).toBe(false);
  expect(claudeQuotaScopeMatches(paidWindow.scope, null)).toBe(false);
  expect(claudeQuotaScopeMatches({ kind: "family", family: "sonnet" }, "claude-sonnet-4-6")).toBe(true);
  expect(claudeQuotaScopeMatches({ kind: "family", family: "sonnet" }, "my-claude-sonnet-4-6")).toBe(false);
  expect(claudeQuotaScopeMatches({ kind: "unresolved" }, "claude-opus-4-6")).toBe(false);
  for (const windows of [
    [paidWindow, claude.windows[0]],
    [paidWindow, paidWindow],
    [paidWindow, { ...paidWindow, id: "qw_" + "c".repeat(26), scope: { kind: "account", models: ["claude-opus-4-6"] } }],
    [{ ...paidWindow, scope: { kind: "models", models: ["private-model", "claude-opus-4-6"] } }],
    [{ ...paidWindow, scope: { kind: "models", models: ["claude-opus-4-6", "claude-opus-4-6"] } }],
    [{ ...paidWindow, remaining: null, blocked: null, resetAt: null }],
  ]) {
    expect(readRuntimeQuota({ v: 1, codex, claude: { ...claude, windows } }, observedAt)).toEqual({ v: 1, codex });
  }
});

test("private details distinguish empty, count-only, complete and partial native snapshots", () => {
  const expiresAt = observedAt + 3_600_000;
  const rows = [{ title: null, expiresAt }, { title: "Reset fixture", expiresAt: null }];
  const full = { account, observedAt, availableCount: 2, earliestExpiryAt: expiresAt, credits: rows, complete: true };
  expect(readCodexResetCreditDetails(full)).toEqual(full);
  const count = { ...full, credits: null, earliestExpiryAt: null, complete: false };
  expect(readCodexResetCreditDetails(count)).toEqual(count);
  const partial = { ...count, credits: rows.slice(0, 1) };
  expect(readCodexResetCreditDetails(partial)).toEqual(partial);
  const empty = { ...count, availableCount: 0, credits: [], complete: true };
  expect(readCodexResetCreditDetails(empty)).toEqual(empty);
  const completeNoExpiry = { ...empty, availableCount: 1, credits: [{ title: null, expiresAt: null }] };
  expect(readCodexResetCreditDetails(completeNoExpiry)).toEqual(completeNoExpiry);
  const duplicateProjection = { ...full, credits: [rows[0]!, rows[0]!] };
  expect(readCodexResetCreditDetails(duplicateProjection)).toEqual(duplicateProjection);
  for (const invalid of [
    { ...full, credits: [...rows].reverse() },
    { ...full, credits: [{ ...rows[0], expiresAt: observedAt }, rows[1]] },
    { ...full, credits: [{ ...rows[0], id: "native-detail-id" }, rows[1]] },
    { ...full, credits: [{ ...rows[0], title: "😀".repeat(31) }, rows[1]] },
    { ...full, availableCount: 3 },
    { ...full, earliestExpiryAt: expiresAt + 1 },
    { ...partial, earliestExpiryAt: expiresAt },
    { ...count, complete: true },
    { ...partial, credits: Array.from({ length: 17 }, () => rows[0]) },
  ]) expect(readCodexResetCreditDetails(invalid)).toBeUndefined();
});

test("commands use the bounded deadline and replies require the closed private result", () => {
  const body: CodexResetCreditDetailsCommand & { ckpt: object } = {
    op: CODEX_RESET_CREDIT_DETAILS, ckpt: {}, account, expiresAt: observedAt + CODEX_RESET_CREDIT_DETAILS_TTL_MS,
  };
  expect(parseCodexResetCreditDetailsCommand(body, observedAt)).toEqual({ op: body.op, account, expiresAt: body.expiresAt });
  expect(() => parseCodexResetCreditDetailsCommand(body, body.expiresAt)).toThrow(expect.objectContaining({ code: "expired" }));
  expect(() => parseCodexResetCreditDetailsCommand(body, observedAt - 1)).toThrow(expect.objectContaining({ code: "invalid" }));
  expect(() => parseCodexResetCreditDetailsCommand({ ...body, thread: "thread" }, observedAt)).toThrow();

  const codexResetCredits = { account, observedAt, availableCount: 2, credits: null, earliestExpiryAt: null, complete: false };
  const result = { op: "command_result", replyTo: "fixture", outcome: "accepted", disposition: "applied",
    at: observedAt, ckpt: {}, codexResetCredits };
  expect(parseCommandResult(result).codexResetCredits).toEqual(codexResetCredits);
  expect(readCodexResetCreditDetailsResult(result, { replyTo: "fixture", account, now: observedAt })).toEqual(codexResetCredits);
  expect(readCodexResetCreditDetailsResult(result, { replyTo: "else", account, now: observedAt })).toBeUndefined();
  expect(readCodexResetCreditDetailsResult(result, { replyTo: "fixture", account: claude.account, now: observedAt })).toBeUndefined();
  expect(readCodexResetCreditDetailsResult(result, { replyTo: "fixture", account,
    now: observedAt + CODEX_RESET_CREDIT_RESULT_FRESHNESS_MS })).toBeUndefined();
  for (const invalid of [{ ...result, thread: "thread" }, { ...result, disposition: "dispatched" },
    { ...result, outcome: "rejected", reason: "invalid" }, { ...result, at: observedAt - 1 }]) {
    expect(() => parseCommandResult(invalid)).toThrow();
  }
  // Other command results keep their existing shape.
  expect(parseCommandResult({ op: "command_result", replyTo: "old", outcome: "accepted", disposition: "applied", at: 1 }))
    .toEqual({ op: "command_result", replyTo: "old", outcome: "accepted", disposition: "applied", at: 1 });
});
