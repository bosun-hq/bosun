import { expect, test } from "bun:test";
import { claudeQuotaScopeMatches } from "@bosun/protocol";
import { codexProbeObservations } from "./ratelimits.ts";
import { normalizeClaudeQuota, normalizeClaudeQuotaEvent, normalizeCodexQuota, normalizeCodexResetCredits } from "./runtime-quota-native.ts";

const NOW = Date.parse("2026-11-30T11:05:00+09:00");
const RESET = "2026-11-30T13:40:00+09:00";
const FUTURE = NOW / 1_000 + 1_000;
const LOGIN = { account: { type: "chatgpt", planType: "Pro" } };

test("Codex quota uses verified authorization independently of the measured percentage", () => {
  const codex = { planType: "pro", credits: { hasCredits: true, unlimited: false, balance: "2707.1154370000" },
    primary: { usedPercent: 100, resetsAt: FUTURE, windowDurationMins: 300 }, spendControlReached: false };
  const snapshot = {
    ordinaryUsageAllowed: false, rateLimitsByLimitId: { codex }, rateLimitResetCredits: {
      availableCount: 2, credits: [{ id: "must-not-project", title: "Detail only", expiresAt: FUTURE }],
    },
  };
  expect(normalizeCodexQuota("acct_test", LOGIN, snapshot, NOW)).toEqual({
    account: "acct_test", observedAt: NOW, plan: "pro", ordinaryUsageAllowed: false, spendControlReached: false,
    paidCredits: { hasCredits: true, unlimited: false, balance: "2707.115437" }, resetCreditCount: 2, access: "paid_only",
  });
  expect(codexProbeObservations("acct_test", snapshot, NOW).find(row => row.native === "codex:primary")).toMatchObject({
    status: "rejected", utilization: 1,
  });
  for (const [balance, projected] of [["0.000000", "0"], ["1.1234567", null], ["01", null],
    ["1000000000000", null], ["1e3", null], [0, null]] as const) {
    const view = { ...snapshot, rateLimitsByLimitId: { codex: { ...codex, credits: { ...codex.credits, balance } } } };
    expect(normalizeCodexQuota("acct_test", LOGIN, view, NOW)?.paidCredits?.balance).toBe(projected);
  }
  expect(normalizeCodexQuota("acct_test", LOGIN, { ...snapshot, ordinaryUsageAllowed: true }, NOW)?.access).toBe("ordinary");
  expect(normalizeCodexQuota("acct_test", LOGIN, { ...snapshot, ordinaryUsageAllowed: null }, NOW)?.access).toBe("unknown");
  expect(normalizeCodexQuota("acct_test", LOGIN, { ...snapshot, rateLimitsByLimitId: {
    codex, other: { spendControlReached: true },
  } }, NOW)?.access).toBe("blocked");
  const depleted = { ...snapshot, rateLimits: { limitId: "codex", rateLimitReachedType: "workspace_member_credits_depleted" } };
  expect(normalizeCodexQuota("acct_test", LOGIN, depleted, NOW)?.access).toBe("blocked");
  const conflict = { ...snapshot, rateLimits: { limitId: "codex", credits: { hasCredits: false, unlimited: false, balance: "0" } } };
  expect(normalizeCodexQuota("acct_test", LOGIN, conflict, NOW)?.access).toBe("unknown");
  const unlimited = { ...snapshot, rateLimitsByLimitId: { codex: { ...codex, credits: { hasCredits: false, unlimited: true } } } };
  expect(normalizeCodexQuota("acct_test", LOGIN, unlimited, NOW)).toMatchObject({
    paidCredits: { hasCredits: false, unlimited: true, balance: null }, access: "paid_only",
  });
  expect(normalizeCodexQuota("acct_test", LOGIN, { rateLimitsByLimitId: { codex: { planType: "private" } } }, NOW)?.plan).toBeNull();
});

test("Codex reset-credit results distinguish summary-only, verified expiry, and capped details", () => {
  const credit = (id: string, expiresAt: number | null, title?: string) => ({
    id, status: "available", resetType: "codexRateLimits", expiresAt, title, description: "Never projected",
  });
  const normalize = (availableCount: number, credits?: unknown) => normalizeCodexResetCredits({ rateLimitResetCredits: {
    availableCount, credits,
  } }, NOW);
  expect(normalize(2)).toEqual({ observedAt: NOW, availableCount: 2, earliestExpiryAt: null, credits: null, complete: false });
  expect(normalize(0, [])).toEqual({ observedAt: NOW, availableCount: 0, earliestExpiryAt: null, credits: [], complete: true });
  expect(normalize(2, [credit("two", null, "  Endless  "), credit("one", FUTURE, "Soon"), credit("one", FUTURE, "Soon"),
    credit("expired", NOW / 1_000, "Expired"), { ...credit("used", FUTURE), status: "redeemed" }])).toEqual({
    observedAt: NOW, availableCount: 2, earliestExpiryAt: FUTURE * 1_000, complete: true,
    credits: [{ title: "Soon", expiresAt: FUTURE * 1_000 }, { title: "Endless", expiresAt: null }],
  });
  const long = normalize(20, Array.from({ length: 20 }, (_, i) => credit(`opaque-${i}`, FUTURE + i, "\u0001unsafe")));
  expect(long?.credits).toHaveLength(16);
  expect(long).toMatchObject({ availableCount: 20, earliestExpiryAt: null, complete: false });
  expect(long?.credits?.[0]).toEqual({ title: "unsafe", expiresAt: FUTURE * 1_000 });
  const title = "<b>" + "界".repeat(39);
  expect(normalize(1, [credit("long", FUTURE, "\u202E\u0001" + title + "界")])?.credits?.[0]?.title).toBe(title);
  const broken = normalize(1, [credit("valid", FUTURE), { ...credit("broken", FUTURE), expiresAt: "bad" }]);
  expect(broken).toMatchObject({ availableCount: 1, earliestExpiryAt: null, complete: false });
  expect(normalize(1_000_001, [])).toBeNull();
});

test("Claude keeps structured account and model quotas distinct and validates spend units", () => {
  const snapshot = {
    subscription_type: "max", rate_limits_available: true, rate_limits: {
      five_hour: { utilization: 2, resets_at: RESET }, seven_day: { utilization: 65, resets_at: RESET },
      seven_day_opus: { utilization: 30, resets_at: RESET },
      model_scoped: [{ display_name: "Claude Sonnet 4.6", utilization: 50, resets_at: RESET }],
      limits: [
        { kind: "weekly", scope: { kind: "account" }, percent: 67, resets_at: RESET },
        { kind: "weekly_scoped", scope: { model: { display_name: "Claude Sonnet 4.6" } }, percent: 100, status: "rejected", resets_at: RESET },
        { kind: "weekly_scoped", scope: { model: { display_name: "Unknown catalog model" } }, percent: 30, status: "rejected", resets_at: RESET },
        { kind: "unknown", scope: { kind: "account" }, percent: 99 },
      ],
      spend: { enabled: true, used: { amount_minor: 1_500, currency: "USD", exponent: 2 },
        limit: { amount_minor: 3_000, currency: "USD", exponent: 2 } },
      extra_usage: { is_enabled: true, monthly_limit: 3_000, utilization: 90 },
      cedar_ember: { ignored: true },
    },
  };
  const quota = normalizeClaudeQuota("acct_test", snapshot, NOW);
  expect(quota?.plan).toBe("max");
  expect(quota?.windows).toHaveLength(5);
  expect(quota?.windows[0]).toMatchObject({ kind: "five_hour", resetAt: Date.parse(RESET), remaining: 0.98, blocked: null });
  const weekly = quota?.windows.find(row => row.kind === "weekly" && row.scope.kind === "account");
  expect(weekly?.remaining).toBeCloseTo(0.33);
  const scoped = quota?.windows.find(row => row.scope.kind === "models");
  expect(scoped).toMatchObject({ scope: { kind: "models", models: ["claude-sonnet-4-6"] }, remaining: 0, blocked: true });
  expect(claudeQuotaScopeMatches(scoped!.scope, "claude-sonnet-4-6")).toBe(true);
  expect(claudeQuotaScopeMatches(scoped!.scope, "claude-sonnet-4-5")).toBe(false);
  expect(claudeQuotaScopeMatches(scoped!.scope, "claude-opus-4-6")).toBe(false);
  expect(claudeQuotaScopeMatches(quota!.windows.at(-1)!.scope, "claude-opus-4-6")).toBe(false);
  expect(quota?.extraUsage).toEqual({ enabled: true, spendBlocked: null, usedPercent: 50,
    used: { amountMinor: 1_500, currency: "USD", exponent: 2 }, limit: { amountMinor: 3_000, currency: "USD", exponent: 2 } });
  const mismatched = { ...snapshot, rate_limits: { ...snapshot.rate_limits, spend: {
    ...snapshot.rate_limits.spend, limit: { amount_minor: 3_000, currency: "EUR", exponent: 3 },
  } } };
  expect(normalizeClaudeQuota("acct_test", mismatched, NOW)?.extraUsage)
    .toEqual({ enabled: true, spendBlocked: null, usedPercent: 90, used: null, limit: null });
  const zero = { ...snapshot, rate_limits: { extra_usage: { is_enabled: true, monthly_limit: 0 } } };
  expect(normalizeClaudeQuota("acct_test", zero, NOW)?.extraUsage?.spendBlocked).toBe(true);
  expect(normalizeClaudeQuota("acct_test", { ...snapshot, rate_limits_available: false }, NOW))
    .toMatchObject({ plan: "max", windows: [], extraUsage: null });
  expect(normalizeClaudeQuota("acct_test", { subscription_type: "max", initializationPlan: "pro" }, NOW)).toBeUndefined();
  expect(normalizeClaudeQuotaEvent({ runtime: "claude", account: "acct_test", window: "seven_day_opus", status: "rejected",
    utilization: 1, at: NOW, resetsAt: Date.parse(RESET) })).toMatchObject({ kind: "weekly", scope: { kind: "family", family: "opus" },
    remaining: 0, blocked: true, observedAt: NOW });
});
