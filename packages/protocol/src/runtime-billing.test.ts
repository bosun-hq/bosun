import { canonicalBytes } from "@bosun/crypto";
import { expect, test } from "bun:test";
import { b64u } from "./b64.ts";
import { parseRuntimeBillingSet, readRuntimeBilling, RUNTIME_BILLING_SET } from "./runtime-billing.ts";

test("runtime billing commands have a closed shape with a safe revision and deadline", () => {
  const body = {
    op: RUNTIME_BILLING_SET, ckpt: {}, runtime: "claude", mode: "api_key", ifRevision: 0, expiresAt: 1_000,
  };
  expect(parseRuntimeBillingSet(body)).toEqual({
    runtime: "claude", mode: "api_key", ifRevision: 0, expiresAt: 1_000,
  });
  // The writer classifies structurally valid elapsed deadlines as expired.
  expect(parseRuntimeBillingSet({ ...body, runtime: "codex", mode: "subscription", expiresAt: -1 })).toEqual({
    runtime: "codex", mode: "subscription", ifRevision: 0, expiresAt: -1,
  });
  const { ckpt: _checkpoint, ...missingCheckpoint } = body;
  for (const invalid of [
    missingCheckpoint,
    { ...body, op: "other" },
    { ...body, runtime: "dsh" },
    { ...body, mode: "auto" },
    { ...body, ifRevision: -1 },
    { ...body, ifRevision: Number.MAX_SAFE_INTEGER + 1 },
    { ...body, expiresAt: 1.5 },
    { ...body, expiresAt: "1000" },
    { ...body, expiresAt: Number.MAX_SAFE_INTEGER + 1 },
    { ...body, credential: "fixture" },
  ]) {
    expect(() => parseRuntimeBillingSet(invalid)).toThrow("Invalid runtime billing command");
  }
});

test("a malformed runtime preference does not hide a valid sibling", () => {
  const claude = { mode: "subscription", revision: 0, apiKeyAvailable: true } as const;
  const codex = { mode: "api_key", revision: 3, apiKeyAvailable: false } as const;
  expect(readRuntimeBilling({ v: 1, claude, codex, dsh: codex })).toEqual({ v: 1, claude, codex });
  for (const invalid of [
    null,
    { ...claude, mode: "auto" },
    { ...claude, revision: -1 },
    { ...claude, revision: Number.MAX_SAFE_INTEGER + 1 },
    { ...claude, apiKeyAvailable: "true" },
    { ...claude, path: "/fixture" },
    { mode: "subscription", revision: 0 },
  ]) {
    expect(readRuntimeBilling({ v: 1, claude: invalid, codex })).toEqual({ v: 1, codex });
    expect(readRuntimeBilling({ v: 1, claude, codex: invalid })).toEqual({ v: 1, claude });
  }
  expect(readRuntimeBilling({ v: 2, claude, codex })).toBeUndefined();
  expect(readRuntimeBilling({ claude })).toBeUndefined();
  expect(readRuntimeBilling({ v: 1, dsh: codex })).toBeUndefined();
});

test("a maximal valid billing snapshot meets the discovery extension budget", () => {
  const entry = { mode: "subscription", revision: Number.MAX_SAFE_INTEGER, apiKeyAvailable: false } as const;
  const runtimeBilling = readRuntimeBilling({ v: 1, claude: entry, codex: entry });
  expect(runtimeBilling).toEqual({ v: 1, claude: entry, codex: entry });
  const base = { name: "writer", at: 0 };
  const before = canonicalBytes(base).length;
  const after = canonicalBytes({ ...base, runtimeBilling }).length;
  expect(after - before).toBeLessThan(200);
  // Sealing adds a fixed 16-byte authentication tag before base64url encoding.
  expect(b64u(new Uint8Array(after + 16)).length - b64u(new Uint8Array(before + 16)).length).toBeLessThan(270);
});
