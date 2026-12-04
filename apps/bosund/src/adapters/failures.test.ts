import { expect, test } from "bun:test";
import { parseFailure } from "@bosun/protocol";
import { failureFromAssistantError, failureFromResult } from "./claude/map.ts";
import { sdk } from "./claude/fake-query.ts";
import { classify } from "./codex/records.ts";
import { codexLimitFailure, codexQuotaProbe } from "./codex/limits.ts";
import { httpFailure, retryAfter } from "./failures.ts";

test("failure classes expose retryability and fixed messages", () => {
  for (const [code, cls, retryable] of [
    ["serverOverloaded", "provider_error", true], ["httpConnectionFailed", "transport_error", true],
    ["unauthorized", "permission_error", false], ["badRequest", "validation_error", false],
    ["futureVariant", "unknown", false], ["usageLimitExceeded", "usage_limit", true],
  ] as const) {
    const failure = classify({ codexErrorInfo: code, message: "private native text" });
    expect(parseFailure(failure)).toMatchObject({ class: cls, retryable });
    expect(failure.message).not.toContain("private native text");
  }
  expect(httpFailure(403)).toMatchObject({ class: "permission_error", retryable: false });
  expect(httpFailure(422)).toMatchObject({ class: "validation_error", retryable: false });
  expect(httpFailure(503)).toMatchObject({ class: "provider_error", retryable: true });
});

test("Claude only extracts the account-limit reset after identifying an error as a limit", () => {
  const now = Date.UTC(2026, 10, 25, 12);
  const result = sdk.result({ isError: true, text: "You've hit your limit · resets 6pm (UTC) (private data)" });
  if (result.type !== "result") throw new Error("Expected a result fixture");
  expect(failureFromResult(result, undefined, "acct_claude", now)).toEqual({
    class: "usage_limit", account: "acct_claude", window: { kind: "unknown" },
    retryable: true, message: "Runtime usage limit reached", resetAt: Date.UTC(2026, 10, 25, 18),
  });
  expect(failureFromAssistantError("rate_limit", "HTTP 429; resets in 20 minutes", undefined, "acct_claude", now))
    .toMatchObject({ class: "usage_limit", window: { kind: "unknown" }, resetAt: null });
});

test("Retry-After supports delta seconds and HTTP dates", () => {
  const now = Date.UTC(2026, 10, 25, 12);
  expect(retryAfter("120", now)).toBe(now + 120_000);
  expect(retryAfter("Wed, 25 Nov 2026 12:02:00 GMT", now)).toBe(now + 120_000);
  expect(retryAfter(undefined, now)).toBeNull();
  expect(retryAfter("-1", now)).toBeNull();
});

test("Codex quota uses the matching keyed bucket and latest required reset", () => {
  const account = { userId: "fixture", workspaceRouting: { chatgptAccountId: "workspace" }, account: { type: "chatgpt" } };
  const limits = {
    accountId: "workspace", ordinaryUsageAllowed: true,
    rateLimits: { limitId: "codex", primary: { usedPercent: 100, resetsAt: 9000, windowDurationMins: 300 } },
    rateLimitsByLimitId: {
      codex: { primary: { usedPercent: 100, resetsAt: 1000, windowDurationMins: 300 },
        secondary: { usedPercent: 100, resetsAt: 2000, windowDurationMins: 10_080 } },
    },
  };
  const response = { account, rateLimits: limits };
  expect(codexLimitFailure(response, "codex", 500)).toMatchObject({
    resetAt: 2_000_000, window: { kind: "weekly", slot: "secondary", bucket: "codex" }, account: expect.stringMatching(/^acct_/),
  });
  expect(codexLimitFailure(response, undefined, 500)).toMatchObject({ window: { bucket: "codex" }, resetAt: 2_000_000 });
  const ambiguous = { ...response, rateLimits: { ...limits, rateLimitsByLimitId: {
    ...limits.rateLimitsByLimitId, other: limits.rateLimitsByLimitId.codex,
  } } };
  expect(codexLimitFailure(ambiguous, undefined, 500)).toMatchObject({ window: { kind: "unknown" }, resetAt: null });
  expect(codexQuotaProbe(response, { kind: "weekly", bucket: "codex" }, 500).quota).toEqual({ state: "limited", resetAt: 2_000_000 });
  expect(codexQuotaProbe(response, { kind: "weekly", bucket: "codex" }, 3_000_000).quota).toEqual({ state: "available" });
  expect(codexQuotaProbe(response, { kind: "weekly", bucket: "different" }, 500).quota).toEqual({ state: "unknown" });
  const mismatched = { ...response, rateLimits: { ...limits, accountId: "another-account" } };
  expect(codexQuotaProbe(mismatched, { kind: "weekly", bucket: "codex" }, 500).quota).toEqual({ state: "unknown" });
  expect(codexLimitFailure(mismatched, "codex", 500)).toMatchObject({ resetAt: null, window: { kind: "unknown" } });
  const spend = { ...response, rateLimits: { ...limits, rateLimitsByLimitId: {
    ...limits.rateLimitsByLimitId, other: { spendControlReached: true },
  } } };
  expect(codexQuotaProbe(spend, { kind: "weekly", bucket: "codex" }, 3_000_000).quota)
    .toEqual({ state: "limited", resetAt: null });
  expect(codexLimitFailure(spend, "codex", 500)).toMatchObject({ resetAt: null, window: { kind: "unknown" } });

  const recordedAt = Date.parse("2026-11-30T10:51:37+09:00");
  const recordedReset = Date.parse("2026-12-04T00:38:00+09:00");
  const recordedPrimary = {
    account,
    rateLimits: {
      accountId: "workspace",
      ordinaryUsageAllowed: false,
      rateLimits: {
        limitId: "codex",
        primary: { usedPercent: 100, windowDurationMins: 10_080, resetsAt: recordedReset / 1_000 },
      },
    },
  };
  expect(codexLimitFailure(recordedPrimary, "codex", recordedAt)).toMatchObject({
    class: "usage_limit", retryable: true, resetAt: recordedReset,
    window: { kind: "weekly", minutes: 10_080, bucket: "codex", slot: "primary" },
  });
  expect(codexQuotaProbe(recordedPrimary, { kind: "weekly", bucket: "codex" }, recordedAt).quota)
    .toEqual({ state: "limited", resetAt: recordedReset });

  const accountBlock = { account, rateLimits: { accountId: "workspace", ordinaryUsageAllowed: false } };
  expect(codexLimitFailure(accountBlock, undefined, recordedAt)).toMatchObject({
    class: "usage_limit", retryable: true, resetAt: null, window: { kind: "unknown" },
  });
  expect(codexQuotaProbe(accountBlock, { kind: "weekly", bucket: "codex" }, recordedAt).quota)
    .toEqual({ state: "limited", resetAt: null });
});
