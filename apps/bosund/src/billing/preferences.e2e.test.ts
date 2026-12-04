import { expect, test } from "bun:test";
import { chmodSync } from "node:fs"; // Bun does not expose filesystem permission changes.
import { join } from "node:path";
import { buildCommand, Keyring, openDiscovery } from "@bosun/identity";
import {
  MAX_RUNTIME_BILLING_TTL_MS, RUNTIME_BILLING_SET, type RuntimeBillingMode, type RuntimeBillingRuntime,
} from "@bosun/protocol";
import { bosunPaths, ensureHome } from "../config.ts";
import type { DiscoveryInventory } from "../inventory/discovery.ts";
import { fixture, TestClient, until, type Fixture } from "../testing/e2e.ts";
import type { AdapterFactory } from "../thread.ts";
import { billingFailure, type LocalBillingCredential } from "./dispatch.ts";
import { openClaudeAdapter } from "../adapters/claude/adapter.ts";
import { fakeQueryFn, sdk } from "../adapters/claude/fake-query.ts";
import { openCodexAdapter } from "../adapters/codex/index.ts";
import type { RuntimeBillingAdapterLookup } from "./preferences.ts";

const inventory: DiscoveryInventory = {
  refreshRuntimes: async () => [], inventory: () => [], rateLimits: () => [],
  quotaSink: () => () => {}, accountFor: () => "runtime-billing-fixture",
};
const discovery = { name: "Runtime billing fixture", inventory };
const credential = {
  source: "anthropic_env", provider: "firstParty", endpoint: "https://api.anthropic.com", generation: "fixture_generation_1",
} satisfies LocalBillingCredential;

function billingFactory(state: RuntimeBillingAdapterLookup): AdapterFactory {
  const factory: AdapterFactory = async () => { throw new Error("Unexpected native adapter launch"); };
  factory.runtimeBillingState = state;
  return factory;
}

function readDiscovery(f: Fixture) {
  const keys = new Keyring(f.account);
  keys.add(f.accountMaterial);
  const messages = () => f.client.inbox.filter(message => message.t === "disc" && message.author === f.machine.device);
  f.client.ws!.send(JSON.stringify({ v: 0, t: "discs", account: f.account }));
  const latest = () => {
    const row = messages().at(-1);
    return row && openDiscovery(row, { list: f.client.list, accountKeys: keys }).inventory;
  };
  return { latest, messages };
}

function setter(runtime: RuntimeBillingRuntime, mode: RuntimeBillingMode, ifRevision: number, expiresAt: number) {
  return { op: RUNTIME_BILLING_SET, runtime, mode, ifRevision, expiresAt };
}

function claudeBillingFixture(activeAccount: () => Promise<string | null> = async () => null) {
  let submitted = 0;
  const queries = fakeQueryFn(async query => {
    if (!await query.nextInput()) return;
    submitted++;
    const session = query.options.sessionId ?? query.options.resume!;
    query.emit(sdk.init(session));
    query.emit(sdk.result({ session }));
  });
  const openAdapter: AdapterFactory = async (_info, config) => openClaudeAdapter({
    ...config, query: queries.fn, nativeStateKey: "fixture-local-state", activeAccount,
    attestBilling: async () => ({ mode: "api_key", ...credential }),
  });
  openAdapter.runtimeBillingState = runtime => runtime === "claude" ? {
    localCredential: () => credential, busy: () => false,
  } : undefined;
  return { openAdapter, submitted: () => submitted };
}

const sendTurn = (thread: string) => ({ op: "send", thread, text: "fixture prompt", delivery: "new" });
const rejectedBilling = { outcome: "rejected", reason: "runtime_unavailable" } as const;
const dispatched = { outcome: "accepted", disposition: "dispatched" } as const;

test("a persisted API preference blocks dispatch after the verifier is withdrawn", async () => {
  const f = await fixture({ signedRelay: true });
  try {
    const managed = claudeBillingFixture();
    const first = await f.bosund(managed);
    expect(await f.client.call(setter("claude", "api_key", 0, Date.now() + 10000))).toMatchObject({ outcome: "accepted" });
    await first.bosund.stop();
    first.store.close();

    const legacy = claudeBillingFixture();
    delete legacy.openAdapter.runtimeBillingState;
    await f.bosund(legacy);
    const thread = await f.createThread("claude");
    expect(await f.client.call(sendTurn(thread))).toMatchObject(rejectedBilling);
    expect(legacy.submitted()).toBe(0);
  } finally { await f.cleanup(); }
});

test("an explicit restart stays fresh across daemon recovery until the first attested dispatch", async () => {
  const f = await fixture({ signedRelay: true });
  try {
    const managed = claudeBillingFixture();
    const first = await f.bosund(managed);
    expect(await f.client.call(setter("claude", "api_key", 0, Date.now() + 10000))).toMatchObject({ outcome: "accepted" });
    const thread = await f.createThread("claude");
    expect(await f.client.call({ op: "session_restart", thread })).toMatchObject({ outcome: "accepted", disposition: "applied" });
    expect(first.store.nativeSession(thread, "claude")).toMatchObject({ billingPending: true, turns: 0 });
    expect(managed.submitted()).toBe(0);
    await first.bosund.stop();
    first.store.close();

    const second = await f.bosund(managed);
    expect(await f.client.call(sendTurn(thread))).toMatchObject(dispatched);
    expect(second.store.nativeSession(thread, "claude")?.billing?.mode).toBe("api_key");
    expect(second.store.nativeSession(thread, "claude")?.billingPending).toBeUndefined();
    expect(managed.submitted()).toBe(1);
  } finally { await f.cleanup(); }
});

test("API dispatch and resume use the credential binding when the subscription account changes", async () => {
  const f = await fixture({ signedRelay: true });
  try {
    let subscription = "acct_" + "a".repeat(26);
    let subscriptionReads = 0;
    const managed = claudeBillingFixture(async () => { subscriptionReads++; return subscription; });
    const first = await f.bosund(managed);
    expect(await f.client.call(setter("claude", "api_key", 0, Date.now() + 10000))).toMatchObject({ outcome: "accepted" });
    const thread = await f.createThread("claude");
    const turn = await f.client.call(sendTurn(thread));
    expect(turn).toMatchObject(dispatched);
    await until(() => first.store.item(thread, turn.run!)?.status === "completed");
    const billing = first.store.nativeSession(thread, "claude")?.billing;
    subscription = "acct_" + "b".repeat(26);
    const next = await f.client.call(sendTurn(thread));
    expect(next).toMatchObject(dispatched);
    await until(() => first.store.item(thread, next.run!)?.status === "completed");
    await first.bosund.stop();
    first.store.close();

    subscription = "acct_" + "c".repeat(26);
    const second = await f.bosund(managed);
    expect(await f.client.call(sendTurn(thread))).toMatchObject(dispatched);
    expect(second.store.nativeSession(thread, "claude")?.billing).toEqual(billing);
    expect(managed.submitted()).toBe(3);
    expect(subscriptionReads).toBe(0);
  } finally { await f.cleanup(); }
});

test.each(["warm", "reopened"] as const)("Codex API dispatch attests the credential without reading subscription state (%s)", async phase => {
  const f = await fixture({ signedRelay: true });
  const codexCredential = {
    source: "openai_env", provider: "openai", endpoint: "https://api.openai.com/v1", generation: "fixture_generation_1",
  } satisfies LocalBillingCredential;
  const fakeServer = join(import.meta.dir, "../adapters/codex/fake-app-server.ts");
  let attestationRequests = 0;
  let scenario = "account-warm-churn";
  const openAdapter: AdapterFactory = async (_info, config) => openCodexAdapter({
    ...config, argv: [process.execPath, fakeServer, scenario],
    readQuota: async () => ({ account: null, rateLimits: null }),
    attestBilling: async ({ rpc, cwd }) => {
      await rpc.request("config/read", { cwd, includeLayers: false });
      attestationRequests++;
      return { mode: "api_key", ...codexCredential };
    },
  });
  openAdapter.runtimeBillingState = runtime => runtime === "codex" ? {
    localCredential: () => codexCredential, busy: () => false,
  } : undefined;

  try {
    const first = await f.bosund({ openAdapter });
    let store = first.store;
    expect(await f.client.call(setter("codex", "api_key", 0, Date.now() + 10000))).toMatchObject({ outcome: "accepted" });
    const thread = await f.createThread("codex");
    const turn = await f.client.call(sendTurn(thread));
    expect(turn).toMatchObject(dispatched);
    await until(() => store.item(thread, turn.run!)?.status === "completed");
    const binding = store.nativeSession(thread, "codex")!;
    expect(binding.billing?.mode).toBe("api_key");
    if (phase === "reopened") {
      await first.bosund.stop();
      store.close();
      scenario = "account-resume-churn";
      store = (await f.bosund({ openAdapter })).store;
    }
    expect(await f.client.call(sendTurn(thread))).toMatchObject(dispatched);
    expect(attestationRequests).toBe(2);
    expect(store.nativeSession(thread, "codex")).toMatchObject({ native: binding.native, billing: binding.billing });
  } finally { await f.cleanup(); }
});

test("a thread can retry adapter acquisition once private billing storage is repaired", async () => {
  const f = await fixture({ signedRelay: true });
  try {
    const managed = claudeBillingFixture();
    await f.bosund(managed);
    expect(await f.client.call(setter("claude", "api_key", 0, Date.now() + 10000))).toMatchObject({ outcome: "accepted" });
    const thread = await f.createThread("claude");
    const state = bosunPaths(f.dir).stateDb;
    chmodSync(state, 0o644);
    try {
      expect(await f.client.call(sendTurn(thread))).toMatchObject(rejectedBilling);
      expect(managed.submitted()).toBe(0);
    } finally { chmodSync(state, 0o600); }
    expect(await f.client.call(sendTurn(thread))).toMatchObject(dispatched);
    expect(managed.submitted()).toBe(1);
  } finally { await f.cleanup(); }
});

test("a writer without a billing-capable adapter leaves runtime billing unavailable", async () => {
  const f = await fixture({ signedRelay: true, activatedAccountKey: true });
  try {
    const now = Date.now();
    await f.bosund({ discovery, now: () => now });
    const { latest } = readDiscovery(f);
    await until(() => latest() !== undefined, 3000, "default writer discovery");
    expect(latest()?.runtimeBilling).toBeUndefined();
    expect(await f.client.call(setter("claude", "api_key", 0, now + 1000)))
      .toMatchObject({ outcome: "rejected", reason: "unsupported_op" });
  } finally {
    await f.cleanup();
  }
}, 20_000);

test("signed billing preferences validate the sender and revision and advertise only sealed state", async () => {
  const f = await fixture({ signedRelay: true, activatedAccountKey: true });
  const { client, machine } = f;
  const peer = new TestClient(f.peer, () => f.relay.port!, machine, client.list, true);
  try {
    ensureHome(bosunPaths(f.dir));
    const now = Date.now();
    const claude = { apiKeyAvailable: false, busy: true };
    let keyLookupFailed = false;
    const openAdapter = billingFactory(runtime => runtime === "claude" ? {
      localCredential: () => {
        if (keyLookupFailed) throw new Error("No local key source");
        return claude.apiKeyAvailable ? credential : undefined;
      },
      busy: () => claude.busy,
    } : undefined);
    await f.bosund({ discovery, now: () => now, openAdapter });
    const { latest, messages } = readDiscovery(f);
    await until(() => latest()?.runtimeBilling !== undefined, 3000, "writer billing discovery");
    expect(latest()?.runtimeBilling).toEqual({
      v: 1, claude: { mode: "subscription", revision: 0, apiKeyAvailable: false },
    });
    expect(messages().every(message => !Object.hasOwn(message, "runtimeBilling"))).toBe(true);

    const enable = setter("claude", "api_key", 0, now + 1000);
    await peer.connect();
    expect(await peer.call(enable)).toMatchObject({ outcome: "rejected", reason: "not_client" });
    expect(await client.call({ ...enable, expiresAt: now })).toMatchObject({ outcome: "rejected", reason: "expired" });
    expect(await client.call({ ...enable, expiresAt: now + MAX_RUNTIME_BILLING_TTL_MS + 1 }))
      .toMatchObject({ outcome: "rejected", reason: "invalid" });
    expect(await client.call({ ...enable, extra: true })).toMatchObject({ outcome: "rejected", reason: "invalid" });
    expect(await client.call({ ...enable, ifRevision: 1 })).toMatchObject({ outcome: "rejected", reason: "stale_revision" });
    expect(await client.call(enable)).toMatchObject({ outcome: "rejected", reason: "unavailable" });

    claude.apiKeyAvailable = true;
    expect(await client.call(enable)).toMatchObject({ outcome: "rejected", reason: "busy" });
    await until(() => latest()?.runtimeBilling?.claude?.apiKeyAvailable === true, 3000, "provisioned credential");
    keyLookupFailed = true;
    expect(await client.call(enable)).toMatchObject({ outcome: "rejected", reason: "unavailable" });
    await until(() => latest()?.runtimeBilling?.claude?.apiKeyAvailable === false, 3000, "withdrawn credential availability");
    keyLookupFailed = false;
    claude.busy = false;
    expect(await client.call(enable)).toMatchObject({ outcome: "accepted", disposition: "applied" });
    await until(() => latest()?.runtimeBilling?.claude?.revision === 1, 3000, "API preference");
    expect(latest()?.runtimeBilling?.claude).toEqual({ mode: "api_key", revision: 1, apiKeyAvailable: true });
    expect(await client.call({ ...enable, ifRevision: 1 })).toMatchObject({ outcome: "accepted", disposition: "applied" });
    expect(await client.call(enable)).toMatchObject({ outcome: "rejected", reason: "stale_revision" });

    keyLookupFailed = true;
    const disable = setter("claude", "subscription", 1, now + 1000);
    expect(await client.call(disable)).toMatchObject({ outcome: "accepted", disposition: "applied" });
    await until(() => latest()?.runtimeBilling?.claude?.revision === 2, 3000, "subscription preference");
    expect(latest()?.runtimeBilling?.claude).toEqual({ mode: "subscription", revision: 2, apiKeyAvailable: false });
  } finally {
    peer.disconnect();
    await f.cleanup();
  }
}, 20_000);

test("billing recovers a recorded outcome and keeps corrupt state isolated", async () => {
  const f = await fixture({ signedRelay: true, activatedAccountKey: true });
  const { client, machine } = f;
  try {
    const paths = bosunPaths(f.dir);
    ensureHome(paths);
    let now = Date.now();
    const openAdapter = billingFactory(runtime => ({ localCredential: () => runtime === "claude" ? credential : undefined, busy: () => false }));
    const options = { discovery, now: () => now, openAdapter };
    const first = await f.bosund(options);
    const id = "cmd_billing_fixture_recovery";
    const body = setter("claude", "api_key", 0, now + 1000);
    const command = buildCommand({ list: client.list, from: client.keys, to: machine.device, id, body });
    const recordCommand = first.store.recordCommand;
    first.store.recordCommand = (entry, ...args) => {
      if (entry.id === id) throw new Error("Interrupted before the sealed reply");
      recordCommand.call(first.store, entry, ...args);
    };
    try {
      // Interrupt after the preference and semantic outcome have committed, before the reply is saved.
      await expect(first.bosund.handleCommand({ ...command })).rejects.toThrow("Interrupted before the sealed reply");
      expect(first.store.ledger(client.keys.device, id)).toBeNull();
      expect(first.store.pendingCommand(client.keys.device, id)?.progress).toEqual({
        kind: "final", result: { outcome: "accepted", disposition: "applied" },
      });
    } finally {
      first.store.recordCommand = recordCommand;
    }

    const db = first.store.log.db;
    db.run("PRAGMA ignore_check_constraints = ON");
    db.run("INSERT INTO bosun_runtime_billing (account, machine, runtime, mode, revision) VALUES (?, ?, ?, ?, ?)",
      [f.account, machine.device, "codex", "invalid-mode", 1]);
    db.run("PRAGMA ignore_check_constraints = OFF");
    await first.bosund.stop();
    first.store.close();
    now += 2000;
    const second = await f.bosund(options);
    const { latest } = readDiscovery(f);
    await until(() => {
      const billing = latest()?.runtimeBilling;
      return billing?.claude?.revision === 1 && billing.codex === undefined;
    }, 3000, "recovered preference");
    expect(latest()?.runtimeBilling).toEqual({
      v: 1, claude: { mode: "api_key", revision: 1, apiKeyAvailable: true },
    });
    expect(await client.call(body, { id })).toMatchObject({ outcome: "accepted", disposition: "applied" });
    expect(second.store.ledger(client.keys.device, id)?.outcome).toBe("accepted:applied");
    expect(second.store.pendingCommand(client.keys.device, id)).toBeNull();
    expect(await client.call(setter("codex", "subscription", 0, now + 1000)))
      .toMatchObject({ outcome: "rejected", reason: "unavailable" });

    chmodSync(paths.stateDb, 0o644);
    try {
      expect(await client.call(setter("claude", "subscription", 1, now + 1000)))
        .toMatchObject({ outcome: "rejected", reason: "unavailable" });
    } finally {
      chmodSync(paths.stateDb, 0o600);
    }
    expect(await client.call(setter("claude", "subscription", 1, now + 1000)))
      .toMatchObject({ outcome: "accepted", disposition: "applied" });
    await until(() => latest()?.runtimeBilling?.claude?.revision === 2, 3000, "recovered writer still updates");
  } finally {
    await f.cleanup();
  }
}, 20_000);

test("a live and opening native adapter fence preference changes, and rotation refuses steer, queue and resume", async () => {
  const f = await fixture({ signedRelay: true, activatedAccountKey: true });
  const { client } = f;
  const opening = Promise.withResolvers<void>();
  const finishOpening = Promise.withResolvers<void>();
  const firstPrompt = Promise.withResolvers<void>();
  const finishFirst = Promise.withResolvers<void>();
  const now = Date.now();
  let current = credential;
  let launches = 0;
  let submitted = 0;
  let readStoredBinding: () => void = () => {};
  const queries = fakeQueryFn(async (query, call) => {
    const input = await query.nextInput();
    if (!input) return;
    submitted++;
    readStoredBinding();
    const session = query.options.sessionId ?? query.options.resume!;
    query.emit(sdk.init(session));
    firstPrompt.resolve();
    if (call === 0) await finishFirst.promise;
    query.emit(sdk.result({ session }));
  });
  const openAdapter: AdapterFactory = async (_thread, config) => {
    if (++launches === 1) {
      opening.resolve();
      await finishOpening.promise;
    }
    return openClaudeAdapter({
      ...config, query: queries.fn, nativeStateKey: "fixture-local-state",
      attestBilling: async () => ({ mode: "api_key", ...current }),
    });
  };
  openAdapter.runtimeBillingState = runtime => runtime === "claude" ? {
    localCredential: () => current, busy: () => false,
  } : undefined;

  try {
    ensureHome(bosunPaths(f.dir));
    const options = { discovery, now: () => now, openAdapter };
    const first = await f.bosund(options);
    const { latest } = readDiscovery(f);
    await until(() => latest()?.runtimeBilling?.claude?.apiKeyAvailable === true, 3000, "verified local credential");
    expect(await client.call(setter("claude", "api_key", 0, now + 1000))).toMatchObject({ outcome: "accepted" });

    const thread = await f.createThread("claude");
    let storedAccount: string | undefined;
    let durableAtPrompt = false;
    readStoredBinding = () => {
      const billing = first.store.nativeSession(thread, "claude")?.billing;
      storedAccount = billing?.account;
      durableAtPrompt = billing?.mode === "api_key";
    };
    const send = { op: "send", thread, text: "fixture prompt", delivery: "new" };
    const firstSend = client.call(send);
    await opening.promise;

    // Bypass relay ordering to exercise a concurrent signed command while the
    // native adapter factory is still waiting.
    const disable = setter("claude", "subscription", 1, now + 1000);
    const pendingDisable = buildCommand({ list: client.list, from: client.keys, to: f.machine.device,
      id: "cmd_billing_during_open", body: disable });
    await first.bosund.handleCommand({ ...pendingDisable });
    expect(first.store.ledger(client.keys.device, pendingDisable.id)?.outcome).toBe("rejected:busy");
    finishOpening.resolve();

    const result = await firstSend;
    expect(result).toMatchObject({ outcome: "accepted", disposition: "dispatched" });
    await firstPrompt.promise;
    expect(durableAtPrompt).toBe(true);
    expect(storedAccount).toMatch(/^acct_[a-z2-7]{26}$/);
    expect(await client.call(disable)).toMatchObject({ outcome: "rejected", reason: "busy" });

    expect(await client.call({ ...send, delivery: "queue" })).toMatchObject({ outcome: "accepted", disposition: "queued" });
    current = { ...credential, generation: "fixture_generation_2" };
    expect(await client.call({ ...send, delivery: "steer", expectedRun: result.run }))
      .toMatchObject({ outcome: "rejected", reason: "runtime_unavailable" });
    finishFirst.resolve();
    await until(() => first.store.items(thread, "run").some(row => (row.data.failure as { class?: unknown } | undefined)?.class === "runtime_unavailable"),
      3000, "sealed queued billing failure");
    const failure = first.store.items(thread, "run").find(row => (row.data.failure as { class?: unknown } | undefined)?.class === "runtime_unavailable");
    expect(failure?.data.failure).toEqual(billingFailure);
    expect(submitted).toBe(1);
    expect(queries.calls[0]?.inputs).toHaveLength(1);
    expect(first.store.nativeSession(thread, "claude")?.billing?.account).toBe(storedAccount);

    await first.bosund.stop();
    first.store.close();
    const second = await f.bosund(options);
    const pending = second.store.items(thread, "user_message", "pending")[0];
    expect(pending).toBeDefined();
    expect(await client.call({ op: "queue_edit", thread, queuedItem: pending!.item, cancel: true }))
      .toMatchObject({ outcome: "accepted" });
    const refused = await client.call(send);
    expect(refused).toMatchObject({ outcome: "rejected", reason: "runtime_unavailable" });
    expect(refused.item).toBeUndefined();
    expect(refused.run).toBeUndefined();
    expect(submitted).toBe(1);
    expect(JSON.stringify(second.store.items(thread, "run"))).not.toContain(storedAccount!);
  } finally {
    finishOpening.resolve();
    finishFirst.resolve();
    await f.cleanup();
  }
}, 15_000);
