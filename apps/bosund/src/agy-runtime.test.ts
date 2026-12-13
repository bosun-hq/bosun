// The Antigravity CLI on the writer (protocol §10.5): a CLI older than the supported minimum is reported but cannot be
// created, switched to or run; a supported one gets creation, switch, settings, the gate (quarantined, rules) and the
// inventory row; and what it never gets (children, default runtime, permission caps, a policy listing).
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { AgyState, openAgyState } from "./adapters/agy/state.ts";
import type { AdapterConfig } from "./adapters/types.ts";
import type { ApprovalPolicyRule } from "./approval-policy.ts";
import type { DiscoveryInventory } from "./inventory/discovery.ts";
import { currentAgyRow } from "./inventory/runtimes-probe.ts";
import type { RuntimeInventory } from "./inventory/types.ts";
import { NATIVE_PROFILE_ENFORCEMENT, setProfileEnforcement } from "./profiles.ts";
import { fixture, until, type Fixture } from "./testing/e2e.ts";
import { RUNTIME_ROWS, ScriptedNative } from "./testing/profile-harness.ts";

const PROFILE = "agy_native_default";
let fx: Fixture | undefined;
afterEach(async () => {
  await fx?.cleanup();
  fx = undefined;
  setProfileEnforcement(NATIVE_PROFILE_ENFORCEMENT);
});

const agyRow = (state: AgyState, extra: Partial<RuntimeInventory> = {}): RuntimeInventory => currentAgyRow({
  id: "agy", name: "Antigravity", installed: true, path: "/usr/local/bin/agy", version: "1.5.25", login: "logged_in", accounts: [],
  health: { ok: true, checkedAt: 0, failure: null },
  models: [{ id: "gemini-4-neon", label: "Neon", default: true, efforts: ["low", "high"], defaultEffort: "high" },
    { id: "gemini-pro-orchestrator", label: "Orchestrator" }],
  ...extra,
}, state, 0);

async function daemon(state: AgyState, extra: Partial<RuntimeInventory> = {}, wrap?: (native: ScriptedNative) => ScriptedNative["open"]) {
  fx = await fixture();
  const native = new ScriptedNative();
  const rows = () => [...RUNTIME_ROWS, agyRow(state, extra)];
  const inventory: DiscoveryInventory = {
    refreshRuntimes: async () => rows(), inventory: rows, rateLimits: () => [], quotaSink: () => () => {}, accountFor: () => "test-account",
  };
  const openAdapter = Object.assign(wrap ? wrap(native) : native.open, { agy: state });
  const started = await fx.bosund({ openAdapter, discovery: { name: "Fixture", inventory } });
  return { native, ...started, fx: fx! };
}

/** The writer gate's refusal for a thread as it stands. */
const gate = (d: Awaited<ReturnType<typeof daemon>>, thread: string) =>
  (d.bosund.threads.get(thread) as unknown as { profileRefusal(): { failure: object } | undefined }).profileRefusal()?.failure;

const tested = () => openAgyState({ cacheDirectory: null });

function createBody(f: Fixture, runtime: string, extra: Record<string, unknown> = {}) {
  const { thread, nonce } = f.newThread();
  return { op: "thread_create", thread, nonce, project: f.project.id, runtime, mode: "approval_required", ...extra };
}

const published = (bosund: unknown) => {
  const publisher = (bosund as { inventory: { body(at: number): { runtimes?: Record<string, unknown>[]; permissionCaps?: object } } }).inventory;
  return publisher.body(Date.now());
};

for (const relays of [true, false]) {
  test(`discovery publishes relaysQuestions ${relays ? "where" : "only where"} the probed row says so${relays ? "" : ": absent otherwise"}`, async () => {
    const d = await daemon(openAgyState({ cacheDirectory: null }), relays ? { relaysQuestions: true } : {});
    await until(() => published(d.bosund).runtimes !== undefined, 3000, "inventory");
    const rows = published(d.bosund).runtimes!.filter(row => "relaysQuestions" in row);
    expect(rows.map(row => [row.id, row.relaysQuestions])).toEqual(relays ? [["agy", true]] : []);
  });
}

describe("with a CLI older than the supported minimum", () => {
  test("an installed CLI is listed as unusable, advertises no profile, and cannot be created or switched to", async () => {
    const state = openAgyState({ cacheDirectory: null });
    const d = await daemon(state, { version: "1.5.20" });
    await until(() => published(d.bosund).runtimes !== undefined, 3000, "inventory");
    const body = published(d.bosund);
    const row = body.runtimes!.find(entry => entry.id === "agy")!;
    expect(row).toMatchObject({ id: "agy", version: "1.5.20", healthy: false, buildState: "outdated" });
    expect(row).not.toHaveProperty("profiles");
    expect(Object.keys(body.permissionCaps ?? {})).not.toContain("agy");
    expect(await d.fx.client.call(createBody(d.fx, "agy", { profile: PROFILE }))).toMatchObject({ outcome: "rejected", reason: "runtime_unavailable" });
    const codex = await d.fx.createThread("codex");
    expect(await d.fx.client.call({ op: "thread_runtime_switch", thread: codex, runtime: "agy", expectedRuntimeEpoch: 0, profile: PROFILE }))
      .toMatchObject({ outcome: "rejected", reason: "runtime_unavailable" });
    expect(d.native.opens.filter(open => open.runtime === "agy")).toEqual([]);
  });
});

describe("with a supported version", () => {
  test("creation needs the signed profile in approval_required; the header records it and the first turn runs", async () => {
    setProfileEnforcement(true);
    const d = await daemon(tested());
    const call = (body: Record<string, unknown>) => d.fx.client.call(body);
    expect(await call(createBody(d.fx, "agy"))).toMatchObject({ reason: "unsupported_setting" });
    expect(await call(createBody(d.fx, "agy", { profile: "dsh_native_default" }))).toMatchObject({ reason: "unsupported_setting" });
    for (const mode of ["read_only", "auto_edit", "full_access"]) {
      expect(await call(createBody(d.fx, "agy", { profile: PROFILE, mode }))).toMatchObject({ outcome: "rejected" });
    }
    expect(await call(createBody(d.fx, "agy", { profile: PROFILE, fast: true }))).toMatchObject({ reason: "unsupported_setting" });
    expect(await call(createBody(d.fx, "agy", { profile: PROFILE, model: "gemini-pro-orchestrator", effort: "low" })))
      .toMatchObject({ reason: "unsupported_setting" });
    expect(await call(createBody(d.fx, "codex", { profile: PROFILE }))).toMatchObject({ reason: "invalid" });
    const signed = createBody(d.fx, "agy", { profile: PROFILE, effort: "low" });
    expect(await call(signed)).toMatchObject({ outcome: "accepted" });
    await d.fx.follow(signed.thread);
    expect(d.store.item(signed.thread, "itm_thread")!.data).toMatchObject({ runtime: "agy", mode: "approval_required",
      profile: { id: PROFILE, runtimeEpoch: 0 } });
    expect(await call({ op: "send", thread: signed.thread, text: "hello", delivery: "new" })).toMatchObject({ outcome: "accepted" });
    expect(d.native.starts.at(-1)?.input.settings).toMatchObject({ model: "gemini-4-neon", effort: "low", fast: false });
    // The profile row is advertised; permission caps still have only their three runtimes.
    const row = published(d.bosund).runtimes!.find(entry => entry.id === "agy")!;
    expect(row.profiles).toEqual([PROFILE]);
    expect(row).not.toHaveProperty("buildState");
    // Settings: model and effort from the catalog, never fast, never a mode change.
    expect(await call({ op: "thread_settings", thread: signed.thread, effort: "high", expectedRuntime: "agy", profile: PROFILE }))
      .toMatchObject({ outcome: "accepted" });
    expect(await call({ op: "thread_settings", thread: signed.thread, effort: "high" })).toMatchObject({ reason: "unsupported_setting" });
    expect(await call({ op: "thread_settings", thread: signed.thread, fast: true, expectedRuntime: "agy", profile: PROFILE }))
      .toMatchObject({ reason: "unsupported_setting" });
    expect(await call({ op: "permission_mode_set", thread: signed.thread, mode: "auto_edit" })).toMatchObject({ reason: "unsupported_setting" });
  });

  test("switching needs the profile; switching away removes it; a local route change can never select agy", async () => {
    setProfileEnforcement(true);
    const d = await daemon(tested());
    const thread = await d.fx.createThread("codex");
    const call = (body: Record<string, unknown>) => d.fx.client.call(body);
    expect(await call({ op: "thread_runtime_switch", thread, runtime: "agy", expectedRuntimeEpoch: 0 })).toMatchObject({ reason: "unsupported_target" });
    expect(await call({ op: "thread_runtime_switch", thread, runtime: "agy", expectedRuntimeEpoch: 0, profile: PROFILE, fast: true }))
      .toMatchObject({ reason: "unsupported_target" });
    expect(await call({ op: "thread_runtime_switch", thread, runtime: "agy", expectedRuntimeEpoch: 0, profile: PROFILE })).toMatchObject({ outcome: "accepted" });
    const toAgy = await d.fx.client.waitFor(thread, body => body.kind === "thread" && body.data.runtimeEpoch === 1, "switch header");
    expect(toAgy.data).toMatchObject({ runtime: "agy", profile: { id: PROFILE, runtimeEpoch: 1 } });
    expect(await call({ op: "thread_runtime_switch", thread, runtime: "codex", expectedRuntimeEpoch: 1 })).toMatchObject({ outcome: "accepted" });
    const away = await d.fx.client.waitFor(thread, body => body.kind === "thread" && body.data.runtimeEpoch === 2, "switch away header");
    expect(away.data).not.toHaveProperty("profile");
    await expect(d.bosund.threads.get(thread)!.configureRuntime("agy", null)).rejects.toMatchObject({ code: "unsupported_target" });
  });

  test("a quarantine stops new turns at the gate and withdraws the profile at once", async () => {
    setProfileEnforcement(true);
    const state = tested();
    const d = await daemon(state);
    const thread = await d.fx.createThread("agy", { profile: PROFILE });
    state.quarantine.quarantine("1.5.25", { name: "run_command", kind: "execute" });
    expect(await d.fx.client.call({ op: "send", thread, text: "after", delivery: "new" })).toMatchObject({ outcome: "rejected", reason: "runtime_unavailable" });
    expect(d.native.starts).toEqual([]);
    expect(gate(d, thread)).toMatchObject({ class: "runtime_unavailable",
      message: "Antigravity 1.5.25 is stopped on this writer because it reported an action that did not match Bosun's answer to its request" });
    const row = published(d.bosund).runtimes!.find(entry => entry.id === "agy")!;
    expect(row).toMatchObject({ healthy: false, buildState: "quarantined" });
    expect(row).not.toHaveProperty("profiles");
  });

  test("an applicable deny or ask rule refuses creation, switch and turns; an allow rule does not", async () => {
    setProfileEnforcement(true);
    const d = await daemon(tested());
    const thread = await d.fx.createThread("agy", { profile: PROFILE });
    const codex = await d.fx.createThread("codex");
    const store = (d.bosund as unknown as { approvalRules: { list(...args: unknown[]): readonly ApprovalPolicyRule[] } }).approvalRules;
    const rule = (effect: ApprovalPolicyRule["effect"]): ApprovalPolicyRule => ({
      id: "rule", effect, tool: "Read", pattern: { kind: "any" } as never, scope: "project", machine: "m", source: { device: "d", at: 0 } });
    const rules = spyOn(store, "list").mockReturnValue([rule("allow")]);
    expect(await d.fx.client.call({ op: "send", thread, text: "allowed", delivery: "new" })).toMatchObject({ outcome: "accepted" });
    rules.mockReturnValue([rule("deny")]);
    expect(await d.fx.client.call(createBody(d.fx, "agy", { profile: PROFILE }))).toMatchObject({ reason: "unsupported_setting" });
    expect(await d.fx.client.call({ op: "thread_runtime_switch", thread: codex, runtime: "agy", expectedRuntimeEpoch: 0, profile: PROFILE }))
      .toMatchObject({ reason: "unsupported_target" });
    expect(await d.fx.client.call({ op: "send", thread, text: "refused", delivery: "new" })).toMatchObject({ outcome: "rejected", reason: "denied" });
    expect(gate(d, thread)).toMatchObject({ class: "permission_error", message: "Antigravity cannot enforce Bosun approval rules" });
  });

  test("a signed-out CLI is not offered and cannot run", async () => {
    setProfileEnforcement(true);
    const d = await daemon(tested(), { login: "logged_out" });
    expect(published(d.bosund).runtimes!.find(entry => entry.id === "agy")).not.toHaveProperty("profiles");
    expect(await d.fx.client.call(createBody(d.fx, "agy", { profile: PROFILE }))).toMatchObject({ reason: "runtime_unavailable" });
  });
});

test("an idle process is released after its timer, a busy one is kept, and a reopen waits for the exit", async () => {
  setProfileEnforcement(true);
  const events: string[] = [];
  const d = await daemon(tested(), {}, native => async (thread, config) => {
    const adapter = await native.open(thread, config);
    events.push("open");
    let closed = false;
    return Object.assign(adapter, {
      idleReleaseMs: 80,
      get isClosed() { return closed; },
      async close() {
        closed = true;
        events.push("closing");
        await Bun.sleep(60);
        events.push("exited");
      },
    });
  });
  d.native.hold = true;
  const thread = await d.fx.createThread("agy", { profile: PROFILE });
  const runtime = d.bosund.threads.get(thread)!;
  expect(await d.fx.client.call({ op: "send", thread, text: "first", delivery: "new" })).toMatchObject({ outcome: "accepted" });
  // A running turn keeps the process through several timer periods.
  await Bun.sleep(250);
  expect(events).toEqual(["open"]);
  d.native.release();
  await until(() => events.includes("exited"), 3000, "idle release");
  expect(runtime.currentAdapter).toBeNull();
  // The next message opens a new process only after the previous one exited.
  d.native.hold = false;
  expect(await d.fx.client.call({ op: "send", thread, text: "second", delivery: "new" })).toMatchObject({ outcome: "accepted" });
  expect(events.slice(0, 4)).toEqual(["open", "closing", "exited", "open"]);
});

test("an unexpectedly closed idleReleaseMs adapter finishes closing before resume or daemon stop", async () => {
  setProfileEnforcement(true);
  const events: string[] = [];
  let forceClosed: (() => void) | undefined;
  let releaseClose: (() => void) | undefined;
  try {
    const d = await daemon(tested(), {}, native => async (thread, config) => {
      const adapter = await native.open(thread, config);
      const generation = events.filter(e => e.startsWith("open")).length + 1;
      events.push(`open:${generation}:resume=${config.resume ? "yes" : "no"}`);
      let closed = false;
      forceClosed = () => { closed = true; };
      Object.assign(adapter, {
        idleReleaseMs: 60_000,
        async close() {
          closed = true;
          events.push(`closing:${generation}`);
          if (generation === 1) {
            await new Promise<void>(resolve => { releaseClose = resolve; });
          }
          events.push(`exited:${generation}`);
        },
      });
      Object.defineProperty(adapter, "isClosed", { get: () => closed, configurable: true });
      return adapter;
    });
    const thread = await d.fx.createThread("agy", { profile: PROFILE });
    expect(await d.fx.client.call({ op: "send", thread, text: "first", delivery: "new" })).toMatchObject({ outcome: "accepted" });
    await d.fx.client.waitFor(thread, r => r.kind === "run" && r.status === "completed", "first run");

    // Simulate unexpected process exit where isClosed flips before close() has finished reaping the child.
    forceClosed!();
    const secondCall = d.fx.client.call({ op: "send", thread, text: "second", delivery: "new" });
    await until(() => events.includes("closing:1"), 3000, "evict triggered close");
    await Bun.sleep(40);
    // The second open must not start while generation 1 is still exiting.
    expect(events).toEqual(["open:1:resume=no", "closing:1"]);
    releaseClose!();
    expect(await secondCall).toMatchObject({ outcome: "accepted" });
    await d.fx.client.waitFor(thread, r => r.kind === "user_message" && r.data.text === "second" && r.status === "completed", "second msg");
    expect(events.slice(0, 4)).toEqual(["open:1:resume=no", "closing:1", "exited:1", "open:2:resume=yes"]);
  } finally {
    releaseClose?.();
  }
});

test("daemon restart with an unanswered agy question cancels it runtime_restarted, resumes natively, and continues without duplicates", async () => {
  setProfileEnforcement(true);
  const { chmodSync, writeFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { openManagedAcpAdapter } = await import("./adapters/managed-acp/adapter.ts");
  const { ManagedAcpState } = await import("./adapters/managed-acp/state.ts");
  const { END, form, listedDialect, LISTED, questionCall, script, send } = await import("./adapters/agy/questions.fixture.ts");

  fx = await fixture({ loopback: true });
  const dialect = listedDialect();
  const state = new ManagedAcpState(dialect, { cacheDirectory: null });
  const bin = join(fx.dir, "fake-agy-restart");
  const fixturePath = join(import.meta.dir, "adapters/agy/fixture.ts");
  writeFileSync(bin, `#!${process.execPath}
Object.assign(globalThis, { agyFixture: { argv: true, version: ${JSON.stringify(LISTED)} } });
await import(${JSON.stringify(fixturePath)});
`);
  chmodSync(bin, 0o700);
  const wireLifecycle: string[] = [];
  const openAdapter = Object.assign(
    async (_thread: unknown, config: AdapterConfig) => openManagedAcpAdapter(dialect, {
      ...config, cwd: fx!.dir, binary: bin, env: process.env, state, discoveredVersion: LISTED,
      observeWire: (dir, msg) => {
        if (dir === "sent" && typeof msg.method === "string") wireLifecycle.push(msg.method);
      },
    }),
    { agy: state },
  );
  const inventory: DiscoveryInventory = {
    inventory: () => [agyRow(state as AgyState, { path: bin, version: LISTED })],
    refreshRuntimes: async () => inventory.inventory(),
    rateLimits: () => [], quotaSink: () => () => {}, accountFor: () => "test-account",
  };

  let running = await fx.bosund({ openAdapter, discovery: { name: "RestartFixture", inventory }, waitForDrain: true });
  const thread = await fx.createThread("agy", { profile: PROFILE });
  const turn1 = await fx.client.call({
    op: "send", thread, delivery: "new",
    text: script(questionCall("q1"), form("e1", "q1"), { hang: true }),
  }, { resultTimeoutMs: 10_000 });
  expect(turn1).toMatchObject({ outcome: "accepted" });
  const card = await fx.client.waitFor(thread, r => r.kind === "question" && r.status === "waiting", "open question", 5_000);

  // Stop bosund while the question card is open, then start a new bosund instance on the same state.db.
  await running.bosund.stop();
  running.store.close();
  running = await fx.bosund({ openAdapter, discovery: { name: "RestartFixture", inventory }, waitForDrain: true });

  await fx.client.waitFor(thread, r => r.item === card.item && r.status === "cancelled", "cancelled question", 5_000);
  expect(fx.client.latest(thread, r => r.item === card.item)?.data.reason).toBe("runtime_restarted");

  // Late answer to the pre-restart card is rejected as stale_question.
  const stale = await fx.client.call({
    op: "answer", thread, item: card.item, request: card.data.request, bind: card.data.bind, origin: "user",
    answer: { q1: { selected: ["A"], other: null, note: null } },
  });
  expect(stale).toMatchObject({ outcome: "rejected", reason: "stale_question" });

  // Plain-text continuation resumes the same native session and creates no duplicate question cards or user messages.
  const turn2 = await fx.client.call({
    op: "send", thread, delivery: "new",
    text: script(send({ method: "session/update", params: { sessionId: "$S", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "resumed ok" } } } }), END),
  }, { resultTimeoutMs: 10_000 });
  expect(turn2).toMatchObject({ outcome: "accepted" });
  await fx.client.waitFor(thread, r => r.kind === "run" && r.run === turn2.run && r.status === "completed", "continuation", 10_000);
  expect(wireLifecycle).toContain("session/resume");
  expect(wireLifecycle.filter(m => m === "session/new")).toHaveLength(1);
  const bodies = fx.client.bodies(thread);
  expect(bodies.some(r => r.run === turn2.run && r.kind === "question")).toBe(false);
  expect(bodies.some(r => r.kind === "notice" && r.data.code === "session_restarted")).toBe(false);
  expect(new Set(bodies.filter(r => r.kind === "user_message").map(r => r.item)).size).toBe(2);
}, 20_000);
