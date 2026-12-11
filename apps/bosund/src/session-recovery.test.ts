import { buildCommand } from "@bosun/identity";
import { commandDigest, userMessageItemId } from "@bosun/protocol";
import { afterEach, expect, test } from "bun:test";
import { NativeSessionMissing, type AdapterConfig, type SessionFailure, type StartRunInput } from "./adapters/types.ts";
import type { DiscoveryInventory } from "./inventory/discovery.ts";
import type { RuntimeInventory } from "./inventory/types.ts";
import { fixture, TestClient, until, type Fixture } from "./testing/e2e.ts";
import { compareWorkspaces, workspaceHeader, type HandoffWorkspace } from "./handoff-workspace.ts";
import type { AdapterFactory } from "./thread.ts";

let fx: Fixture | undefined;
afterEach(async () => { await fx?.cleanup(); fx = undefined; });

class Native {
  opens: { runtime: string; config: AdapterConfig; native: string }[] = [];
  starts: { input: StartRunInput; native: string }[] = [];
  reject: SessionFailure | undefined;
  injections: { native: string; text: string }[] = [];
  injection: "accepted" | "unsupported" | "uncertain" | undefined;
  hold = false;
  confirmed = false;
  refuse = false;
  maxTurns = Infinity;
  tokenScale = 4;
  failModel: string | undefined;
  missingSession: string | undefined;
  modelLockedSession: string | undefined;
  rejectAmbiguousOn: string | undefined;

  open: AdapterFactory = async (thread, config) => {
    const runtime = thread.runtime as "claude" | "codex" | "dsh";
    const native = config.resume ?? runtime + "-" + this.opens.length;
    this.opens.push({ runtime, config, native });
    if (config.resume && config.resume === this.missingSession) throw new NativeSessionMissing();
    config.sink.nativeThread?.(native);
    let active: string | null = null;
    return {
      runtime, runtimeGen: config.runtimeGen, nativeThreadId: native,
      steerSemantics: "same_turn", get activeRunId() { return active; },
      activeAccount: async () => "test-account", nativeStateKey: "isolated-test-state",
      confirmsMessage: async () => this.confirmed,
      ...(runtime === "codex" && this.injection && { injectHandoff: async (text: string) => {
        this.injections.push({ native, text });
        return this.injection!;
      } }),
      estimateInputTokens: (text) => Math.ceil(text.length / this.tokenScale),
      rolloverReason: turns => turns >= this.maxTurns ? "session_size" : undefined,
      startRun: async input => {
        this.starts.push({ input, native });
        if (this.failModel && input.settings?.model === this.failModel && native === this.modelLockedSession) {
          return { ok: false, code: "runtime_error", sessionFailure: "model_changed" };
        }
        if (this.reject && this.starts.length > 1 && (this.refuse || native === this.starts[0]!.native)) {
          return { ok: false, code: "runtime_error", sessionFailure: this.reject };
        }
        if (native === this.rejectAmbiguousOn) {
          return { ok: false, code: "runtime_error", ambiguousResumeRejection: true,
            failure: { class: "validation_error", retryable: false, message: "Rejected the model" } };
        }
        const { message, run } = input;
        const ts = config.now!();
        active = run;
        config.sink.record({ kind: "user_message", item: message.item, run, ts, status: "completed",
          data: { text: message.text, from: message.from, origin: message.origin, delivery: input.delivery } });
        if (runtime === "claude") config.sink.nativeMessageAccepted?.(run, message.item);
        config.sink.record({ kind: "run", item: run, run, ts, status: "running", data: { trigger: input.trigger } });
        config.sink.record({ kind: "assistant_message", item: run + "_reply", run, ts, status: "completed",
          data: { text: "Reply to " + message.text } });
        if (this.hold) return { ok: true, done: new Promise(() => {}) };
        config.sink.record({ kind: "run", item: run, run, ts, status: "completed", data: { trigger: input.trigger } });
        active = null;
        return { ok: true, done: Promise.resolve({ run, status: "completed" }) };
      },
      async close() { active = null; },
      async steer() { return { ok: false, code: "stale_run" }; },
      async interrupt() { return { ok: false, code: "stale_run" }; },
      async resolveApproval() { return { ok: false, code: "unknown_request" }; },
      async answer() { return { ok: false, code: "stale_question" }; },
    };
  };
}

async function setup({ emptyTargetCatalog = false, codexLogin = "logged_in" as RuntimeInventory["login"] } = {}) {
  const fixtureState = fx = await fixture();
  const native = new Native();
  const runtimes: RuntimeInventory[] = [{
    id: "codex", name: "Codex", installed: true, path: null, version: null, login: codexLogin, accounts: [],
    health: { ok: true, checkedAt: 0, failure: null },
    models: [{ id: "model-one", label: "One", default: true }, { id: "model-two", label: "Two" }],
  }, {
    id: "claude", name: "Claude", installed: true, path: null, version: null, login: "logged_in", accounts: [],
    health: { ok: true, checkedAt: 0, failure: null },
    ...(!emptyTargetCatalog && {
      models: [{ id: "other-model", label: "Other", default: true, efforts: ["low"], defaultEffort: "low" }],
    }),
  }];
  const inventory: DiscoveryInventory = {
    refreshRuntimes: async () => runtimes, inventory: () => runtimes, rateLimits: () => [],
    quotaSink: () => () => {}, accountFor: () => "test-account",
  };
  const start = () => fixtureState.bosund({ openAdapter: native.open, discovery: { name: "Fixture", inventory } });
  const first = await start();
  const { thread, nonce } = fixtureState.newThread();
  const create = { op: "thread_create", thread, nonce, project: fixtureState.project.id, runtime: "codex", model: "model-one" };
  expect(await fixtureState.client.call(create)).toMatchObject({ outcome: "accepted" });
  await fixtureState.follow(thread);
  const send = (text: string) => fixtureState.client.call({ op: "send", thread, text, delivery: "new" });
  const runtime = first.bosund.threads.get(thread)!;
  const notices = (store = first.store) => store.items(thread, "notice").filter(row => row.data.code === "session_restarted");
  const reboot = async () => {
    await first.bosund.stop();
    first.store.close();
    return start();
  };
  return { ...first, thread, create, send, runtime, native, notices, reboot, client: fixtureState.client, fixtureState };
}

// Codex's API-key login reads `unknown`. Dispatch stops only on `logged_out`, so such a row still takes turns, both on
// its own thread and as the target of a signed runtime switch.
test.each(["unknown", "logged_out"] as const)("dispatch to a Codex row whose login is %s", async codexLogin => {
  const t = await setup({ codexLogin });
  const dispatched = { outcome: "accepted", disposition: "dispatched" };
  expect(await t.send("On Codex")).toMatchObject(dispatched);
  const switchTo = (runtime: string, expectedRuntimeEpoch: number) =>
    t.client.call({ op: "thread_runtime_switch", thread: t.thread, runtime, expectedRuntimeEpoch });
  expect(await switchTo("claude", 0)).toMatchObject({ outcome: "accepted" });
  if (codexLogin === "logged_out") {
    expect(await switchTo("codex", 1)).toMatchObject({ outcome: "rejected", reason: "runtime_unavailable" });
    return;
  }
  expect(await switchTo("codex", 1)).toMatchObject({ outcome: "accepted" });
  expect(await t.send("Back on Codex")).toMatchObject(dispatched);
});

test("Codex → Claude → Codex resumes the original session with only the verified delta", async () => {
  const t = await setup();
  await t.send("Original context");
  await t.runtime.configureRuntime("claude", "other-model");
  await t.send("Claude-era text");
  expect(t.native.opens.at(-1)?.config.model).toBe("other-model");
  expect(await t.client.call(t.create)).toMatchObject({ outcome: "accepted" });
  const full = t.native.starts.at(-1)?.input.recoveredContext;
  expect(full).toContain("Original context");
  await t.runtime.configureRuntime("codex", "model-one");
  await t.send("Return prompt");
  expect(t.native.opens.at(-1)?.config.resume).toBe(t.native.opens[0]!.native);
  const delta = t.native.starts.at(-1)?.input.recoveredContext;
  expect(delta).toBe("Conversation context:\nUser: Claude-era text\nAssistant: Reply to Claude-era text\n");
  expect(Math.ceil(delta!.length / 4)).toBeLessThan(Math.ceil(full!.length / 4));
  expect(t.notices()).toHaveLength(0);
});

test("an unverifiable cursor falls back to redacted context", async () => {
  const t = await setup();
  await t.send("Original password=fixture-secret");
  await t.runtime.configureRuntime("claude", null);
  await t.send("Later context");
  const binding = t.store.nativeSession(t.thread, "codex")!;
  t.store.setNativeSession(t.thread, "codex", { ...binding, position: { ...binding.position!, hash: "invalid" } });
  await t.runtime.configureRuntime("codex", "model-one");
  await t.send("Return prompt");
  const context = t.native.starts.at(-1)?.input.recoveredContext;
  expect(context).toContain("Original [redacted]");
  expect(context).toContain("Later context");
  expect(context).not.toContain("fixture-secret");
});

test("rolls over before a known turn limit", async () => {
  const t = await setup();
  await t.send("First turn");
  t.native.maxTurns = 1;
  await t.send("After limit");
  expect(t.native.starts[1]?.native).not.toBe(t.native.starts[0]?.native);
  expect(t.notices().map(n => n.data.reason)).toEqual(["session_size"]);
});

test("a signed model change rolls over only after the original native session rejects it", async () => {
  const t = await setup();
  await t.send("First turn");
  t.native.failModel = "model-two";
  t.native.modelLockedSession = t.native.starts.at(-1)?.native;
  const patch = { op: "thread_settings", thread: t.thread, model: "model-two" };
  const id = "signed-model-change";
  expect(await t.client.call(patch, { id })).toMatchObject({ outcome: "accepted", disposition: "applied" });
  expect(await t.client.call(patch, { id })).toMatchObject({ outcome: "accepted", disposition: "applied" });
  const result = await t.send("After model change");
  expect(result).toMatchObject({ outcome: "accepted", disposition: "dispatched" });
  const [rejected, retried] = t.native.starts.slice(-2);
  expect(rejected?.native).toBe(t.native.modelLockedSession);
  expect(retried?.native).not.toBe(rejected?.native);
  expect(retried?.input).toMatchObject({ run: rejected?.input.run, message: { item: result.item }, settings: rejected?.input.settings });
  expect(retried?.input.recoveredContext).toContain("First turn");
  expect(t.store.items(t.thread, "user_message").filter(body => body.item === result.item)).toHaveLength(1);
  expect(t.store.items(t.thread, "notice").filter(body => body.data.code === "settings_changed")).toHaveLength(1);
  expect(t.native.opens.at(-1)?.config).toMatchObject({ model: "model-two" });
  expect(t.native.opens.at(-1)?.config.resume).toBeUndefined();
  expect(t.notices().map(n => n.data.reason)).toEqual(["model_changed"]);
});

test("repeated definitive rejection offers one signed restart and does not resend the user turn", async () => {
  const t = await setup();
  await t.send("First turn");
  t.native.reject = "resume_failed";
  t.native.refuse = true;
  const refused = await t.send("Try once more");
  expect(t.native.starts).toHaveLength(3);
  expect(t.native.starts[1]?.input).toMatchObject({ run: t.native.starts[2]!.input.run, message: { item: refused.item } });
  expect(t.store.item(t.thread, refused.item!)?.data.dispatch).toMatchObject({ action: "session_restart" });
  const command = { op: "session_restart", thread: t.thread };
  const peer = new TestClient(t.fixtureState.peer, () => t.fixtureState.relay.port!, t.fixtureState.machine, t.client.list);
  await peer.connect();
  try { expect(await peer.call(command)).toMatchObject({ outcome: "rejected", reason: "not_client" }); }
  finally { peer.disconnect(); }
  const id = await t.client.command(command);
  const result = await t.client.result(id);
  expect(result).toMatchObject({ outcome: "accepted", disposition: "applied" });
  await t.client.command(command, { id });
  expect(await t.client.result(id)).toEqual(result);
  expect(t.notices()).toHaveLength(1);
  expect(t.notices()[0]?.data.reason).toBe("user_requested");
  expect(t.native.starts).toHaveLength(3);
  expect(t.store.item(t.thread, refused.item!)?.data.dispatch).not.toHaveProperty("action");
});

for (const state of ["reserved", "confirmed", "unknown"] as const) {
  test("crash recovery reconciles replacement state " + state + " without duplicating delivery", async () => {
    const t = await setup();
    await t.send("First turn");
    const id = "crashed-send";
    const from = t.client.keys.device;
    const item = userMessageItemId({ id, from, to: t.fixtureState.machine.device });
    const run = "crashed-run";
    const command = { op: "send", thread: t.thread, text: "Retained turn", delivery: "new" };
    t.native.confirmed = state === "confirmed";
    t.runtime.writer.atomic(() => {
      const seed = { kind: "user_message", item, ts: Date.now(), status: "running",
        data: { text: command.text, from, origin: "user", delivery: "new",
          queue: { position: 1 }, dispatch: { state: "dispatching", run } } } as const;
      t.runtime.writer.write(seed);
      t.store.recordProgress(from, id, commandDigest(command), t.thread, {
        kind: "handoff", seed, accepted: { outcome: "accepted", disposition: "dispatched", item, run },
      }, Date.now());
      t.store.setSessionReplacement(t.thread, {
        generation: "original-replacement", runtime: "codex", reason: "resume_failed", native: "replacement-before-crash",
        account: "test-account", state: "isolated-test-state", turn: { item, run, attempted: state !== "reserved" },
        settings: { model: "model-one", effort: null, fast: false },
      });
    }, true);
    const second = await t.reboot();
    await until(() => second.store.item(t.thread, item)?.status === (state === "unknown" ? "waiting" : "completed"));
    expect(t.native.starts).toHaveLength(state === "reserved" ? 2 : 1);
    if (state === "reserved") expect(t.native.starts.at(-1)?.input).toMatchObject({
      run, message: { item }, settings: { model: "model-one", effort: null, fast: false },
    });
    const result = await t.client.call(command, { id });
    if (state === "unknown") expect(result).toMatchObject({ outcome: "indeterminate", reason: "delivery_unknown", item, run });
    else expect(result).toMatchObject({ outcome: "accepted", disposition: state === "reserved" ? "queued" : "dispatched", item, run });
    expect(await t.client.call(command, { id })).toEqual(result);
    expect(t.native.starts).toHaveLength(state === "reserved" ? 2 : 1);
    expect(t.notices(second.store)).toHaveLength(state === "unknown" ? 0 : 1);
    if (state === "unknown") {
      expect(await t.client.call({ op: "session_restart", thread: t.thread }))
        .toMatchObject({ outcome: "indeterminate", reason: "delivery_unknown" });
    }
  });
}

test("returning to a missing native session uses a redacted full excerpt", async () => {
  const t = await setup();
  await t.send('Start with {"token": "sample credential"}');
  const oldCodex = t.native.opens[0]!.native;
  await t.runtime.configureRuntime("claude", null);
  const earlier = await t.send("Earlier Claude context mentioning sample-approval-bind");
  t.runtime.writer.write({
    kind: "approval_request", item: "approval-redaction", run: earlier.run!, ts: Date.now(), status: "waiting",
    data: { bind: "sample-approval-bind", description: "Review workspace changes" },
  });
  await t.send("Ordinary context");
  const secretTurn = await t.send("Opaque secret material");
  t.runtime.writer.write({
    kind: "secret_request", item: "secret-redaction", run: secretTurn.run!, ts: Date.now(), status: "completed",
    data: { bind: "secret-bind", sealed: "sealed-secret-payload" },
  });
  await t.runtime.configureRuntime("codex", "model-one");
  t.native.missingSession = oldCodex;
  await t.send("Return to Codex");
  expect(t.native.opens.slice(-2).map(entry => entry.config.resume)).toEqual([oldCodex, undefined]);
  const context = t.native.starts.at(-1)!.input.recoveredContext!;
  expect(context).toContain("Ordinary context");
  expect(context).toContain("Review workspace changes");
  expect(context).toContain("[redacted]");
  for (const value of ["sample credential", "sample-approval-bind", "Opaque secret material", "secret-bind", "sealed-secret-payload"]) {
    expect(context).not.toContain(value);
  }
  expect(t.notices().map(row => row.data.reason)).toEqual(["resume_failed"]);
});

test("an over-budget delta uses a bounded excerpt and still resumes the saved session", async () => {
  const t = await setup();
  await t.send("Original context");
  await t.runtime.configureRuntime("claude", null);
  await t.send("Important later context");
  await t.send("large era ".repeat(2500));
  await t.runtime.configureRuntime("codex", "model-one");
  t.native.tokenScale = 1;
  await t.send("Return prompt");
  const context = t.native.starts.at(-1)!.input.recoveredContext!;
  expect(t.native.opens.at(-1)?.config.resume).toBe(t.native.opens[0]?.native);
  expect(context.length).toBeLessThanOrEqual(16_000);
  expect(context).toContain("Original context");
  expect(context).toContain("Important later context");
});

test("manual restart rejects an active turn and replays a durable idle restart reservation", async () => {
  const t = await setup();
  await t.send("First turn");
  t.native.hold = true;
  await t.send("Running turn");
  const restart = { op: "session_restart", thread: t.thread };
  expect(await t.client.call(restart)).toMatchObject({ outcome: "rejected", reason: "busy" });
  t.native.hold = false;

  // Model the interruption after persisting the verified command and before opening its replacement.
  const progress = { kind: "handoff", accepted: { outcome: "accepted", disposition: "applied" },
    restart: "manual-generation" } as const;
  const id = "manual-command";
  t.runtime.writer.atomic(() => {
    t.store.recordProgress(t.client.keys.device, id, "digest", t.thread, progress, Date.now());
    t.store.setSessionReplacement(t.thread, { generation: progress.restart, runtime: "codex",
      reason: "user_requested", manual: { sender: t.client.keys.device, id } });
  }, true);
  const second = await t.reboot();
  await until(() => t.notices(second.store).length === 1);
  expect(second.store.pendingCommand(t.client.keys.device, id)?.progress)
    .toEqual({ kind: "final", result: progress.accepted });
  expect(second.store.sessionReplacement(t.thread)).toBeNull();
  expect(t.native.starts).toHaveLength(2);
});

test("an ambiguous model rejection needs a repeated pre-turn failure and a healthy comparable session", async () => {
  const t = await setup();
  await t.send("Original turn");
  const other = await t.fixtureState.createThread("codex", { model: "model-one" });
  await t.client.call({ op: "send", thread: other, text: "Comparable healthy turn", delivery: "new" });
  t.native.rejectAmbiguousOn = t.native.opens[0]!.native;
  const refused = await t.send("Ambiguous turn");
  expect(t.native.starts).toHaveLength(3);
  expect(t.notices()).toHaveLength(0);
  expect(t.store.item(t.thread, refused.item!)?.data.dispatch).not.toHaveProperty("action");
  await t.client.call({ op: "queue_edit", thread: t.thread, queuedItem: refused.item, retry: true });
  await until(() => t.notices().length === 1);
  expect(t.native.starts).toHaveLength(5);
  const retry = t.native.starts.slice(-2).map(({ input }) => [input.run, input.message.item]);
  expect(retry[0]).toEqual(retry[1]);
  expect(t.store.item(t.thread, refused.item!)?.status).toBe("completed");
  expect(t.notices()[0]?.data.reason).toBe("resume_failed");
});

const switchBody = (thread: string, runtime: string, expectedRuntimeEpoch: number) =>
  ({ op: "thread_runtime_switch", thread, runtime, expectedRuntimeEpoch });

test("signed switch validates the closed body, role, target catalog and old epoch", async () => {
  const t = await setup();
  const cmd = switchBody(t.thread, "claude", 0);
  const peer = new TestClient(t.fixtureState.peer, () => t.fixtureState.relay.port!, t.fixtureState.machine, t.client.list);
  await peer.connect();
  try {
    expect(await peer.call(cmd)).toMatchObject({ outcome: "rejected", reason: "not_client" });
  } finally {
    peer.disconnect();
  }
  expect(await t.client.call({ ...cmd, to: "other-writer" })).toMatchObject({ reason: "invalid" });
  expect(await t.client.call({ ...cmd, expectedRuntimeEpoch: -1 })).toMatchObject({ reason: "invalid" });
  expect(await t.client.call({ ...cmd, model: null })).toMatchObject({ reason: "invalid" });
  expect(await t.client.call({ ...cmd, effort: "not-a-catalog-effort" })).toMatchObject({ reason: "unsupported_target" });
  expect(await t.client.call({ ...cmd, model: "model-one" })).toMatchObject({ reason: "unsupported_target" });
  expect(await t.client.call({ ...cmd, fast: true })).toMatchObject({ reason: "unsupported_target" });
  expect(await t.client.call({ ...cmd, runtime: "unrecognized" })).toMatchObject({ reason: "unsupported_target" });
  // DSH needs its signed profile before availability is considered.
  expect(await t.client.call({ ...cmd, runtime: "dsh" })).toMatchObject({ reason: "unsupported_target" });
  expect(await t.client.call({ ...cmd, runtime: "dsh", profile: "dsh_native_default" })).toMatchObject({ reason: "runtime_unavailable" });
  expect(await t.client.call({ ...cmd, runtime: "codex" })).toMatchObject({ reason: "same_runtime" });
  expect(await t.client.call({ ...cmd, expectedRuntimeEpoch: 1 })).toMatchObject({ reason: "stale_runtime" });
  expect(await t.client.call({ ...cmd, thread: "thr_unknown" })).toMatchObject({ reason: "unknown_thread" });
  expect(t.store.thread(t.thread)?.runtime).toBe("codex");
  expect(t.native.starts).toHaveLength(0);
});

test("replay after restart leaves one authenticated switch and never dispatches", async () => {
  const t = await setup();
  const before = t.store.item(t.thread, "itm_thread")!;
  const cmd = switchBody(t.thread, "claude", 0);
  const id = "runtime-switch-replay";
  expect(await t.client.call(cmd, { id })).toMatchObject({ outcome: "accepted", disposition: "applied", thread: t.thread });
  const header = await t.client.waitFor(t.thread, item => item.kind === "thread" && item.data.runtimeEpoch === 1, "runtime switch");
  expect(header.data).toEqual({ ...before.data, runtime: "claude", runtimeEpoch: 1, model: "other-model", effort: "low", fast: false });
  const saved = t.store.ledger(t.client.keys.device, id);
  expect(saved).toMatchObject({ outcome: "accepted:applied", result: expect.any(String) });
  const restarted = await t.reboot();
  // Exercise a command redelivered to the writer. An acknowledged relay id is already tombstoned.
  const replay = buildCommand({ list: t.client.list, from: t.client.keys, to: t.fixtureState.machine.device, id, body: cmd });
  await restarted.bosund.handleCommand({ ...replay });
  expect(restarted.store.ledger(t.client.keys.device, id)).toMatchObject({ outcome: "accepted:applied", result: saved!.result });
  expect(restarted.store.item(t.thread, "itm_thread")).toEqual(header);
  expect(restarted.store.thread(t.thread)).toMatchObject({ runtime: "claude", project: t.fixtureState.project.id });
  expect(t.client.bodies(t.thread).filter(item => item.kind === "thread")).toHaveLength(2);
  expect(t.native.starts).toHaveLength(0);
  expect(await t.client.call(cmd)).toMatchObject({ reason: "stale_runtime" });
  expect(await t.client.call({ op: "thread_settings", thread: t.thread, effort: "low" })).toMatchObject({ outcome: "accepted" });
  expect(restarted.store.item(t.thread, "itm_thread")?.data.runtimeEpoch).toBe(1);
});

test("a signed runtime switch can omit the model when the target catalog is missing", async () => {
  const t = await setup({ emptyTargetCatalog: true });
  expect(await t.client.call(switchBody(t.thread, "claude", 0))).toMatchObject({ outcome: "accepted", disposition: "applied" });
  const header = await t.client.waitFor(t.thread, item => item.kind === "thread" && item.data.runtimeEpoch === 1, "default runtime switch");
  expect(header.data).toMatchObject({ runtime: "claude", model: null, effort: null, fast: false });
  expect(t.native.starts).toHaveLength(0);
});

test("imported history stays read-only after the daemon restarts", async () => {
  const t = await setup();
  const header = t.store.item(t.thread, "itm_thread")!;
  t.runtime.writer.write({ ...header, data: { ...header.data, importedFrom: { source: "t3" } } });
  const restarted = await t.reboot();
  expect(restarted.bosund.threads.has(t.thread)).toBe(false);
  expect(await t.client.call(switchBody(t.thread, "claude", 0))).toMatchObject({ outcome: "rejected", reason: "read_only_thread" });
});

test("busy dispatch and unresolved delivery preserve the runtime selection", async () => {
  const t = await setup();
  t.native.hold = true;
  await t.send("Active turn");
  const command = switchBody(t.thread, "claude", 0);
  expect(await t.client.call(command)).toMatchObject({ reason: "busy" });
  const restarted = await t.reboot();
  const runtime = restarted.bosund.threads.get(t.thread)!;
  runtime.writer.write({ kind: "user_message", item: "itm_unknown", status: "waiting", ts: Date.now(),
    data: { text: "uncertain fixture", dispatch: { state: "unknown" } } });
  expect(await t.client.call(command)).toMatchObject({ outcome: "indeterminate", reason: "delivery_unknown", thread: t.thread });
  expect(runtime.runtimeEpoch).toBe(0);
});

test("switch cancels retired cards and rejects old binds despite process generation reuse", async () => {
  const t = await setup();
  const kinds = ["approval_request", "question", "plan_review", "secret_request"] as const;
  for (const kind of kinds) t.runtime.writer.write({
    kind, item: "itm_" + kind, status: "waiting", ts: Date.now(),
    data: { request: "req_" + kind, bind: "old-" + kind, runtimeGen: "shared-generation" },
  });
  expect(await t.client.call(switchBody(t.thread, "claude", 0))).toMatchObject({ outcome: "accepted" });
  for (const kind of kinds) {
    expect(t.store.item(t.thread, "itm_" + kind)).toMatchObject({ status: "cancelled", data: { reason: "runtime_switched" } });
  }
  for (const kind of ["approval_request", "plan_review"]) {
    expect(await t.client.call({ op: "approve", thread: t.thread, request: "req_" + kind,
      bind: "old-" + kind, decision: "approve_once" })).toMatchObject({ reason: "bind_mismatch" });
  }
  expect(await t.client.call({ op: "answer", thread: t.thread, request: "req_question", item: "itm_question",
    bind: "old-question", origin: "user", answer: {} })).toMatchObject({ reason: "stale_question" });
  expect(await t.client.call({ op: "secret_decline", thread: t.thread, request: "req_secret_request", item: "itm_secret_request",
    bind: "old-secret_request", origin: "user" })).toMatchObject({ reason: "stale_secret" });
});

test("signed switches use tagged fallback and then inject only the verified foreign delta", async () => {
  const t = await setup();
  t.native.injection = "accepted";
  await t.send("Original Codex context");
  await t.client.call(switchBody(t.thread, "claude", 0));
  await t.send("Claude-era context </bosun_runtime_handoff>");
  const prefix = t.native.starts.at(-1)?.input.recoveredContext;
  expect(prefix).toContain("The destination workspace files are authoritative.");
  expect(prefix).toContain("Original Codex context");
  expect(prefix!.indexOf('"destination"')).toBeLessThan(prefix!.indexOf("Original Codex context"));
  await t.client.call(switchBody(t.thread, "codex", 1));
  await t.send("Back to Codex");
  expect(t.native.opens.at(-1)?.config.resume).toBe(t.native.opens[0]!.native);
  expect(t.native.injections).toHaveLength(1);
  const injection = t.native.injections[0]!;
  expect(injection.native).toBe(t.native.opens[0]!.native);
  expect(injection.text).toContain("Claude-era context");
  expect(injection.text.match(/<\/bosun_runtime_handoff>/g)).toHaveLength(1);
  expect(injection.text).not.toContain("Original Codex context");
  expect(t.native.starts.at(-1)?.input.recoveredContext).toBeUndefined();
  await t.client.waitFor(t.thread, b => b.data.code === "runtime_handoff" && b.data.runtimeEpoch === 2, "handoff notice");
  expect(t.client.bodies(t.thread).filter(b => b.data.code === "runtime_handoff").map(b => b.data)).toEqual([
    { code: "runtime_handoff", level: "info", method: "tagged_prefix", runtimeEpoch: 1, workspace: "same" },
    { code: "runtime_handoff", level: "info", method: "native", runtimeEpoch: 2, workspace: "same" },
  ]);
});

test("definitive native rejection falls back, while uncertain injection never resends", async () => {
  const t = await setup();
  t.native.injection = "unsupported";
  await t.client.call(switchBody(t.thread, "claude", 0));
  await t.send("Prior context");
  await t.client.call(switchBody(t.thread, "codex", 1));
  expect(await t.send("Codex fallback")).toMatchObject({ outcome: "accepted" });
  expect(t.native.injections).toHaveLength(1);
  expect(t.native.starts.at(-1)?.input.recoveredContext).toContain("Prior context");
  expect(t.store.items(t.thread, "notice").find(b => b.data.runtimeEpoch === 2)?.data.method).toBe("tagged_prefix");
  t.native.injection = "uncertain";
  await t.client.call(switchBody(t.thread, "claude", 2));
  await t.send("More foreign context");
  await t.client.call(switchBody(t.thread, "codex", 3));
  const uncertain = await t.send("Potentially delivered handoff");
  expect(uncertain).toMatchObject({ outcome: "indeterminate", reason: "delivery_unknown" });
  expect(t.native.starts).toHaveLength(3);
  expect(t.native.injections).toHaveLength(2);
  expect(t.store.items(t.thread, "notice").some(b => b.data.runtimeEpoch === 4)).toBe(false);
  expect(await t.client.call(switchBody(t.thread, "claude", 4))).toMatchObject({ outcome: "indeterminate" });
  const restarted = await t.reboot();
  expect(restarted.store.nativeSession(t.thread, "codex")?.handoffUncertain).toBe(true);
  expect(await t.client.call({ op: "queue_edit", thread: t.thread, queuedItem: uncertain.item, retry: true })).toMatchObject({ outcome: "accepted" });
  expect(t.native.injections).toHaveLength(2);
  expect(t.native.starts).toHaveLength(3);
});

test("workspace header warns on cross-machine mismatch or unverifiable equivalence", () => {
  const source: HandoffWorkspace = {
    machine: "source", project: "project", workspace: "local-binding", branch: "main",
    head: "one", detached: false, status: { changed: 0, untracked: 0 }, diff: "no tracked changes",
  };
  const target = { ...source, machine: "target", head: "two", branch: null, detached: true };
  expect(compareWorkspaces(source, target)).toBe("different");
  expect(workspaceHeader(source, target, "different", text => text)).toContain("Cross-machine workspaces differ.");
  expect(workspaceHeader(source, target, "different", text => text)).toContain('"branch":"detached"');
  const missing = { ...target, head: null };
  expect(compareWorkspaces(source, missing)).toBe("unknown");
  expect(workspaceHeader(source, missing, "unknown", text => text)).toContain('"head":"unavailable"');
  expect(compareWorkspaces(source, { ...source, machine: "target" })).toBe("same");
});
