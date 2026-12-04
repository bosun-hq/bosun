import { expect, test } from "bun:test";
import { accountId } from "../inventory/accounts.ts";
import { resolveBillingBinding, type LocalBillingCredential, type RuntimeBillingEvidence } from "./dispatch.ts";

const account = accountId("claude", "fake user");
const subscription = { mode: "subscription", account, provider: "firstParty", endpoint: "https://api.anthropic.com" } as const;
const local = {
  source: "anthropic_user_settings", provider: "firstParty", endpoint: "https://api.anthropic.com",
  generation: "fixture_generation_1",
} satisfies LocalBillingCredential;
const api = { mode: "api_key", ...local } as const;

test("requires evidence for both the native subscription account and its first-party endpoint", () => {
  const verify = (evidence?: RuntimeBillingEvidence) =>
    resolveBillingBinding("claude", "subscription", "machine", evidence, local, { account });
  expect(verify(subscription)).toEqual({ mode: "subscription", account });
  expect(verify({ ...subscription, endpoint: "https://gateway.example.test" })).toBeUndefined();
  expect(verify({ ...subscription, provider: "bedrock" })).toBeUndefined();
  expect(verify({ ...subscription, account: accountId("claude", "other fixture user") })).toBeUndefined();
  expect(verify(api)).toBeUndefined();
  expect(verify()).toBeUndefined();
});

test("derives a writer-local account only for the independently provisioned route and credential generation", () => {
  const first = resolveBillingBinding("claude", "api_key", "machine", api, local, undefined)!;
  expect(first).toEqual({ mode: "api_key", account: expect.stringMatching(/^acct_[a-z2-7]{26}$/) });
  const saved = { account: null, billing: first };
  expect(resolveBillingBinding("claude", "api_key", "machine", api, local, saved)).toEqual(first);
  expect(resolveBillingBinding("claude", "api_key", "other enrollment", api, local, saved)).toBeUndefined();
  expect(resolveBillingBinding("claude", "api_key", "machine", api, undefined, saved)).toBeUndefined();
  expect(resolveBillingBinding("claude", "api_key", "machine", api, local, { account: first.account })).toBeUndefined();
  expect(resolveBillingBinding("claude", "subscription", "machine", subscription, local, saved)).toBeUndefined();

  const rotated = { ...api, generation: "fixture_generation_2" };
  expect(resolveBillingBinding("claude", "api_key", "machine", rotated, local, undefined)).toBeUndefined();
  expect(resolveBillingBinding("claude", "api_key", "machine", rotated, rotated, saved)).toBeUndefined();
  expect(resolveBillingBinding("claude", "api_key", "machine", rotated, rotated, undefined)?.account).not.toBe(first.account);
});

test("rejects project settings, other providers, and previous sessions with corrupt billing", () => {
  const projectEvidence = { ...api, source: "project_settings" } as unknown as RuntimeBillingEvidence;
  expect(resolveBillingBinding("claude", "api_key", "machine", projectEvidence, local, undefined)).toBeUndefined();
  expect(resolveBillingBinding("claude", "api_key", "machine", { ...api, provider: "other" }, local, undefined)).toBeUndefined();
  expect(resolveBillingBinding("claude", "api_key", "machine", { ...api, endpoint: "https://other.example.test" }, local, undefined)).toBeUndefined();
  const corrupt = { account, billing: { mode: "subscription", account, extra: true } } as const;
  expect(resolveBillingBinding("claude", "subscription", "machine", subscription, local, corrupt)).toBeUndefined();
  expect(resolveBillingBinding("codex", "api_key", "machine", api, local, undefined)).toBeUndefined();
});
