import { expect, test } from "bun:test";
import { CLIENT_ONLY_OPS, SENSITIVE_OPS } from "@bosun/identity";
import { fixture, TestClient, until } from "../testing/e2e.ts";
import type { DiscoveryInventory } from "./discovery.ts";
import type { QuotaProbeOutcome } from "./runtime-quota-cadence.ts";
import type { RuntimeInventory } from "./types.ts";

const local = "acct_" + "a".repeat(26);

test("quota_refresh is client-only, runs off the serial command chain, coalesces in-flight probes, and preserves rate_limited end-to-end", async () => {
  expect(CLIENT_ONLY_OPS.has("quota_refresh")).toBe(true);
  expect(SENSITIVE_OPS.has("quota_refresh")).toBe(true);

  const f = await fixture({ signedRelay: true, activatedAccountKey: true });
  const peer = new TestClient(f.peer, () => f.relay.port!, f.machine, f.client.list, true);
  let now = Date.now();
  let runtimeChecks = 0;
  let probeCalls = 0;
  let probeGate = Promise.withResolvers<QuotaProbeOutcome>();
  const runtime = (): RuntimeInventory => ({
    id: "codex",
    name: "Codex",
    installed: true,
    path: "/usr/local/bin/codex",
    version: "0.172.0",
    login: "logged_in",
    accounts: [{ id: local, runtime: "codex", plan: "pro", method: "chatgpt" }],
    health: { ok: true, checkedAt: now, failure: null },
  });
  const inventory: DiscoveryInventory = {
    refreshRuntimes: async () => { runtimeChecks++; return [runtime()]; },
    inventory: () => [runtime()],
    rateLimits: () => [],
    quotaSink: () => () => {},
    accountFor: r => (r === "codex" ? local : "unknown"),
    canProbeRuntimeQuota: r => r === "codex",
    runtimeQuota: () => ({
      codex: {
        account: local,
        observedAt: now,
        plan: "pro",
        ordinaryUsageAllowed: true,
        spendControlReached: false,
        paidCredits: null,
        resetCreditCount: null,
        access: "ordinary",
      },
    }),
    refreshRuntimeQuotaDetailed: async () => {
      probeCalls++;
      return probeGate.promise;
    },
  };

  try {
    await f.bosund({ discovery: { name: "Quota refresh e2e", inventory }, now: () => now });
    // Startup background probe begins and blocks on probeGate.
    await until(() => probeCalls === 1, 3_000, "startup quota probe started");

    // Non-client machine device must be rejected with not_client (CLIENT_ONLY_OPS).
    await peer.connect();
    expect(await peer.call({ op: "quota_refresh" })).toMatchObject({
      outcome: "rejected",
      reason: "not_client",
    });

    expect(await peer.call({ op: "runtime_refresh" })).toMatchObject({ outcome: "rejected", reason: "not_client" });
    const before = runtimeChecks;
    expect(await f.client.call({ op: "runtime_refresh" })).toMatchObject({ outcome: "accepted", disposition: "applied" });
    expect(runtimeChecks).toBeGreaterThan(before);

    // Send manual quota_refresh while startup probe is still in-flight: must NOT block subsequent commands on this.chain!
    const refreshId = await f.client.command({ op: "quota_refresh" });
    // Send a second command (machine_status_get) right after quota_refresh; it MUST complete while quota_refresh is still waiting!
    const statusReply = await f.client.call({ op: "machine_status_get", expiresAt: now + 30_000 });
    expect(statusReply).toMatchObject({ outcome: "accepted", disposition: "applied" });
    // Startup probe was coalesced (still only 1 upstream probe call) and quota_refresh has NOT falsely returned applied yet.
    expect(probeCalls).toBe(1);
    expect(f.client.inbox.some(m => m.t === "cmd" && JSON.stringify(m).includes(refreshId))).toBe(false);

    // Resolve the coalesced probe with HTTP 429 -> bosund rejects quota_refresh with "rate_limited".
    probeGate.resolve({ ok: false, rateLimited: true, retryAfterMs: 60_000 });
    const refreshReply = await f.client.result(refreshId);
    expect(refreshReply).toMatchObject({ outcome: "rejected", reason: "rate_limited" });
  } finally {
    probeGate.resolve({ ok: false });
    peer.disconnect();
    await f.cleanup();
  }
});
