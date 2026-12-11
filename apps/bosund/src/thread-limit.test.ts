import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, renameSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDevice, Keyring, openCommand } from "@bosun/identity";
import { stageAccountSetting, type AccountSettingEnvelope } from "@bosun/identity/account-settings";
import { LIMIT_ITEM, LIMIT_RESUME_TEXT, commandDigest, parseLimitRecord } from "@bosun/protocol";
import { codexQuotaProbe } from "./adapters/codex/limits.ts";
import { usageLimit } from "./adapters/failures.ts";
import { FakeRuntimeAdapter } from "./adapters/fake.ts";
import {
  NativeSessionMissing, type AdapterConfig, type QuotaProbe, type RunOutcome, type RuntimeAdapter,
  type StartRunInput, type StartRunResult,
} from "./adapters/types.ts";
import { fixture, relayUrl, TestClient, until, type Fixture } from "./testing/e2e.ts";
import { SqliteEventLog } from "./eventlog.ts";
import type { IdentityProvider } from "./identity.ts";
import { DaemonStore } from "./store.ts";
import { ThreadLimit, type LimitClock, type LimitRuntimeState } from "./thread-limit.ts";
import { ThreadWriter } from "./writer.ts";
import { NATIVE_PROFILE_ENFORCEMENT, setProfileEnforcement } from "./profiles.ts";
import type { AdapterFactory } from "./thread.ts";

class Clock implements LimitClock {
  private time = 1_800_000_000_000;
  draws = 0;
  private timers = new Map<symbol, { at: number; tick: () => void }>();
  now = () => this.time;
  random = () => { this.draws++; return 0.5; };
  setTimer(delay: number, tick: () => void) {
    const key = Symbol();
    this.timers.set(key, { at: this.time + delay, tick });
    return () => { this.timers.delete(key); };
  }
  jumpTo(time: number) {
    this.time = time;
    for (const [key, timer] of [...this.timers]) {
      if (timer.at > time || !this.timers.delete(key)) continue;
      timer.tick();
    }
  }
}

type Attempt = "complete" | "lost" | "refused" | "limited" | "hold";
const route = { provider: "fixture", model: "test-model", mode: "read_only" } as const;
const account = "acct_fixture";
let f: Fixture | undefined;
afterEach(async () => { await f?.cleanup(); f = undefined; });

class Native {
  runtime: RuntimeAdapter["runtime"] = "codex";
  probe: QuotaProbe = { account, quota: { state: "available" } };
  probeGate: Promise<QuotaProbe> | undefined;
  probes = 0;
  next: Attempt = "complete";
  history = new Map<string, "complete" | "hold" | "limited">();
  starts: StartRunInput[] = [];
  opens: AdapterConfig[] = [];
  finish: (() => void) | undefined;
  missing = false;
  rejectSession = false;
  resetAt: number | null;

  constructor(resetAt: number | null) { this.resetAt = resetAt; }

  open: AdapterFactory = async (_thread, config) => {
    this.opens.push(config);
    if (this.missing && config.resume) throw new NativeSessionMissing();
    const session = config.resume ?? (this.missing ? "replacement" : "native-session");
    config.sink.nativeThread?.(session);
    let active: string | null = null;
    const emit = (input: StartRunInput, status: "running" | RunOutcome["status"], failure?: RunOutcome["failure"]) => {
      config.sink.record({
        kind: "run", item: input.run, run: input.run, status, ts: config.now!(),
        native: { provider: this.runtime, thread: session, turn: "native-" + input.message.item },
        data: { trigger: input.trigger, ...(input.resumes && { resumes: input.resumes }), ...(failure && { failure }) },
      });
    };
    const start = (input: StartRunInput, attempt: Attempt): StartRunResult => {
      if (attempt === "lost") return { ok: false, code: "runtime_error",
        failure: { class: "transport_error", retryable: false, message: "handoff lost" } };
      if (attempt === "refused") return { ok: false, code: "runtime_error" };
      active = input.run;
      if (!input.resumes) config.sink.record({
        item: input.message.item, kind: "user_message", run: input.run, status: "completed", ts: config.now!(),
        data: { text: input.message.text, delivery: input.delivery, origin: input.message.origin },
      });
      emit(input, "running");
      const { promise: done, resolve } = Promise.withResolvers<RunOutcome>();
      this.finish = () => {
        active = null;
        const status = attempt === "limited" ? "failed" : "completed";
        const failure = attempt === "limited" ? usageLimit(account, { kind: "five_hour", bucket: "codex" }, this.resetAt) : undefined;
        emit(input, status, failure);
        resolve({ run: input.run, status, ...(failure && { failure }) });
      };
      if (attempt !== "hold") this.finish();
      return { ok: true, done };
    };
    return {
      runtime: this.runtime, route, runtimeGen: config.runtimeGen, steerSemantics: "same_turn",
      nativeThreadId: session, get activeRunId() { return active; },
      checkLimit: async () => { this.probes++; return this.probeGate ?? this.probe; },
      startRun: async input => {
        this.starts.push(input);
        if (this.rejectSession && session === "native-session") {
          return { ok: false, code: "runtime_error", sessionFailure: "session_size" };
        }
        return start(input, input.resumes ? this.next : input.message.text === "hit limit" ? "limited" : "complete");
      },
      adoptContinue: async input => {
        const proof = this.history.get(input.message.item);
        if (!proof) return null;
        const adopted = start(input, proof);
        return adopted.ok ? adopted : null;
      },
      async close() {},
      async steer() { return { ok: false, code: "stale_run" }; },
      async interrupt() { return { ok: false, code: "stale_run" }; },
      async resolveApproval() { return { ok: false, code: "unknown_request" }; },
      async answer() { return { ok: false, code: "stale_question" }; },
    };
  };
}

/** `discovery`: advertise the runtimes, as a runtime switch needs its target installed. */
async function setup(nativeRuntime: RuntimeAdapter["runtime"] = "codex", reset = true, scratch = false, extra: Record<string, unknown> = {},
  discovery?: NonNullable<Parameters<Fixture["bosund"]>[0]>["discovery"]) {
  const clock = new Clock();
  const native = new Native(reset ? clock.now() + 1_000 : null);
  native.runtime = nativeRuntime;
  const fx = f = await fixture({ signedRelay: scratch });
  const start = () => fx.bosund({ openAdapter: native.open, limitClock: clock, ...(discovery && { discovery }) });
  const first = await start();
  const thread = await fx.createThread(nativeRuntime, { ...(scratch && { project: null }), ...extra });
  const send = (text: string) => fx.client.call({ op: "send", thread, text, delivery: "new" });
  const paused = await send("hit limit");
  const state = (store = first.store) => parseLimitRecord(store.item(thread, LIMIT_ITEM));
  const command = () => ({ op: "limit_resume", thread, run: paused.run!, pauseId: state().data.pauseId, enabled: true, origin: "user" });
  const req = command();
  const resume = (fields: Record<string, unknown> = {}) => fx.client.call({ ...req, ...fields });
  const restart = async () => {
    await first.bosund.stop();
    first.store.close();
    return start();
  };
  return { fx, first, start, restart, native, thread, clock, paused, send, state, req, resume };
}

test.skipIf(process.platform !== "darwin" && process.platform !== "linux")(
  "signed manual resume refuses an over-budget or replaced scratch directory without a provider turn", async () => {
    const t = await setup("codex", true, true);
    const { store } = t.first;
    const directory = store.thread(t.thread)!.cwd;
    const file = join(directory, "sparse");
    const before = t.native.starts.length;
    writeFileSync(file, "");
    truncateSync(file, 1_073_741_824);
    expect(await t.resume({ now: true })).toMatchObject({ outcome: "rejected", reason: "unavailable" });
    expect(t.native.starts).toHaveLength(before);
    expect(t.state()?.status).toBe("waiting");
    expect(store.limitRuntime(t.thread)?.handoff).toBeUndefined();

    truncateSync(file, 0);
    renameSync(directory, directory + "-retained");
    mkdirSync(directory, { mode: 0o700 });
    const probes = t.native.probes;
    expect(await t.resume({ now: true })).toMatchObject({ outcome: "rejected", reason: "unavailable" });
    expect(t.native.probes).toBe(probes);
    expect(t.native.starts).toHaveLength(before);
  },
);

test("signed pause operations force FIFO queue and continue on the saved session without a user message", async () => {
  const t = await setup();
  const original = t.state();
  expect(original).toMatchObject({ run: t.paused.run, status: "waiting", data: { autoResume: false, postponed: 0 } });
  expect(await t.resume({ pauseId: "stale" })).toMatchObject({ reason: "not_limited" });
  expect(await t.resume({ now: true, enabled: false })).toMatchObject({ reason: "invalid" });
  expect(await t.resume({ attempt: "attempt_1" })).toMatchObject({ reason: "invalid" });
  const peer = new TestClient(t.fx.peer, () => t.fx.relay.port!, t.fx.machine, t.fx.client.list);
  await peer.connect();
  expect(await peer.call(t.req)).toMatchObject({ reason: "not_client" });
  peer.disconnect();
  expect(await t.fx.client.call({ op: "send", thread: t.thread, text: "steer", delivery: "steer", expectedRun: t.paused.run }))
    .toMatchObject({ reason: "limited" });
  const q1 = await t.send("queued A");
  const q2 = await t.send("queued B");
  expect(t.first.store.item(t.thread, q1.item!)?.data.delivery).toBe("queue");
  expect(q2.disposition).toBe("queued");
  expect(await t.fx.client.call({ op: "queue_edit", thread: t.thread, queuedItem: q1.item, promote: true, expectedRun: t.paused.run }))
    .toMatchObject({ reason: "limited" });
  t.native.next = "hold";
  const continued = await t.resume({ now: true });
  expect(continued).toMatchObject({ outcome: "accepted", disposition: "dispatched" });
  expect(t.state().status).toBe("completed");
  expect(t.native.starts[1]).toMatchObject({ run: continued.run, trigger: "limit_resume", resumes: t.paused.run, message: { text: LIMIT_RESUME_TEXT } });
  expect(t.first.store.items(t.thread, "user_message")).toHaveLength(3);
  expect(t.native.starts).toHaveLength(2);
  t.native.finish!();
  await until(() => t.native.starts.length === 4);
  expect(t.native.starts.slice(2).map(x => x.message.text)).toEqual(["queued A", "queued B"]);
  expect(t.native.opens).toHaveLength(1);
});

test("a persisted past schedule probes after restart and keeps the same jitter, route, and native session", async () => {
  const t = await setup();
  expect(await t.resume()).toMatchObject({ disposition: "applied" });
  const plan = t.state().data.resumeAt!;
  expect(plan).toBe(t.native.resetAt! + 45_000);
  await t.first.bosund.stop();
  t.first.store.close();
  t.clock.jumpTo(plan + 1);
  const second = await t.start();
  expect(t.clock.draws).toBe(1);
  expect(t.native.probes).toBe(0);
  t.clock.jumpTo(plan + 1);
  await until(() => t.state(second.store).status === "completed");
  expect(t.native.probes).toBe(1);
  expect(t.native.opens.at(-1)).toMatchObject({ resume: "native-session", continuationRoute: route, model: route.model });
});

test("offline disable wins over a due schedule after mailbox drain", async () => {
  const t = await setup();
  await t.resume();
  const plan = t.state().data.resumeAt!;
  await t.first.bosund.stop();
  t.first.store.close();
  const disable = await t.fx.client.command({ ...t.req, enabled: false });
  t.clock.jumpTo(plan + 5);
  const second = await t.start();
  expect(await t.fx.client.result(disable)).toMatchObject({ disposition: "applied" });
  t.clock.jumpTo(plan + 10);
  expect(t.state(second.store).data).toMatchObject({ autoResume: false, resumeAt: null });
  expect(t.native.probes).toBe(0);
});

test("limited and unknown Codex probes postpone at most three times and preserve paused queue", async () => {
  const t = await setup();
  await t.resume();
  for (let n = 1; n <= 4; n++) {
    const scheduled = t.state().data.resumeAt!;
    t.native.probe = n === 1 ? { account, quota: { state: "limited", resetAt: scheduled + 60_000 } }
      : { account, quota: { state: "unknown" } };
    t.clock.jumpTo(scheduled);
    await until(() => n < 4 ? t.state().data.postponed === n : !t.state().data.autoResume);
    if (n === 2) expect(t.state().data.resumeAt).toBe(scheduled + 300_000);
  }
  expect(t.state().data).toMatchObject({ postponed: 3, resumeAt: null });
  expect(t.native.starts).toHaveLength(1);
  expect(t.first.store.items(t.thread, "notice").map(n => n.data.code)).toEqual([
    "usage_limited", "limit_postponed", "limit_postponed", "limit_postponed", "limit_resume_stopped",
  ]);
});

test("a confirmed Codex spend-control block stops the due continue even with available ordinary windows", async () => {
  const t = await setup();
  await t.resume();
  const scheduled = t.state().data.resumeAt!;
  const probe = codexQuotaProbe({
    account: { account: { type: "chatgpt" }, userId: "fixture", workspaceRouting: { chatgptAccountId: "workspace" } },
    rateLimits: { ordinaryUsageAllowed: true, rateLimitsByLimitId: {
      codex: { primary: { usedPercent: 0, windowDurationMins: 300, resetsAt: (scheduled + 3_600_000) / 1000 } },
      other: { spendControlReached: true },
    } },
  }, t.state().data.window, scheduled);
  // The harness uses a fixed account alias for this paused thread.
  t.native.probe = { ...probe, account };
  t.clock.jumpTo(scheduled);
  await until(() => !t.state().data.autoResume);
  expect(t.native.starts).toHaveLength(1);
  expect(t.state().data).toMatchObject({ autoResume: false, resumeAt: null, resetAt: null });
  expect(t.first.store.items(t.thread, "notice").at(-1)?.data.code).toBe("limit_resume_stopped");
});

test("unknown manual Codex probe replays the original result without probing again", async () => {
  const t = await setup();
  await t.resume();
  const original = t.state().data;
  t.native.probe = { account, quota: { state: "unknown" } };
  const command = { ...t.req, now: true };
  const id = await t.fx.client.command(command);
  expect(await t.fx.client.result(id)).toMatchObject({ reason: "probe_unknown" });
  t.native.probe = { account, quota: { state: "available" } };
  await t.fx.client.command(command, { id });
  await until(() => t.fx.relay.store.pending(t.fx.machine.device, Date.now()).length === 0);
  expect(t.state().data).toEqual(original);
  expect(t.native.probes).toBe(1);
  expect(t.native.starts).toHaveLength(1);
});

test("no reset, account switch and definitive refusal have private results and preserve the pause", async () => {
  const t = await setup("codex", false);
  expect(await t.resume()).toMatchObject({ reason: "no_reset_time" });
  t.native.probe = { account: "acct_other", quota: { state: "available" } };
  expect(await t.resume({ now: true })).toMatchObject({ reason: "runtime_unavailable" });
  t.native.probe = { account, quota: { state: "available" } };
  t.native.next = "refused";
  const before = t.state();
  expect(await t.resume({ now: true })).toMatchObject({ reason: "runtime_error" });
  expect(t.state()).toEqual(before);
});

for (const runtime of ["claude", "dsh"] as const) {
  test(`${runtime} tries once per due schedule and publishes a new pause on another cutoff`, async () => {
    const t = await setup(runtime);
    t.native.probe = { account, quota: { state: "unknown" } };
    await t.resume();
    const scheduled = t.state().data.resumeAt!;
    t.native.resetAt = scheduled + 120_000;
    t.native.next = "limited";
    t.clock.jumpTo(scheduled);
    await until(() => t.state().data.pauseId !== t.req.pauseId);
    expect(t.state().data).toMatchObject({ postponed: 1, autoResume: true, resumeAt: t.native.resetAt + 45_000 });
    expect(t.native.starts).toHaveLength(2);
    expect(await t.resume({ enabled: false })).toMatchObject({ reason: "not_limited" });
  });
}

test("a lost handoff stops automatic sends, then later adopts matching native history without changing the replay", async () => {
  const t = await setup();
  t.native.next = "lost";
  const request = { ...t.req, now: true };
  const reply = await t.fx.client.call(request);
  expect(reply).toMatchObject({ outcome: "indeterminate", reason: "delivery_unknown" });
  expect(t.state().data.dispatch).toEqual({ state: "unknown", run: reply.run! });
  expect(await t.resume()).toMatchObject({ reason: "dispatch_unknown" });
  t.clock.jumpTo(t.clock.now() + 60_000);
  await until(() => t.native.probes >= 2);
  expect(t.native.starts).toHaveLength(2);
  t.native.history.set(t.native.starts[1]!.message.item, "complete");
  const adopted = await t.resume({ now: true });
  expect(adopted).toMatchObject({ disposition: "applied", run: reply.run });
  expect(t.native.starts).toHaveLength(2);
  await t.fx.client.command(request, { id: reply.id });
  expect(t.first.store.ledger(t.fx.client.keys.device, reply.id)?.outcome).toBe("indeterminate:delivery_unknown");
});

test("a crash after native acceptance recovers the original run and pending signed command without another send", async () => {
  const t = await setup();
  const operation = { ...t.req, now: true };
  const requestId = "cmd_interrupted";
  const run = "run_confirmed";
  const input: StartRunInput = {
    run, trigger: "limit_resume", resumes: t.paused.run!, delivery: "new",
    message: { item: crypto.randomUUID(), text: LIMIT_RESUME_TEXT, origin: "agent", from: t.thread },
  };
  const from = t.fx.client.keys.device;
  t.first.store.atomic(() => {
    const saved = t.first.store.limitRuntime(t.thread)!;
    t.first.store.setLimitRuntime(t.thread, { ...saved, handoff: { input, pauseId: t.req.pauseId, command: { from, id: requestId } } });
    t.first.store.recordProgress(from, requestId, commandDigest(operation), t.thread, {
      kind: "handoff", accepted: { outcome: "accepted", disposition: "dispatched", run }, limit: { pauseId: t.req.pauseId, run },
    }, t.clock.now());
  });
  t.native.history.set(input.message.item, "hold");
  const second = await t.restart();
  // The restart fixture waits for device-list sync. Native reconciliation follows it.
  await until(() => t.state(second.store).status === "completed", 3000, "adopted native run");
  expect(t.native.starts).toHaveLength(1);
  await t.fx.client.command(operation, { id: requestId });
  expect(await t.fx.client.result(requestId)).toMatchObject({ disposition: "dispatched", run });
  expect((await t.fx.client.call({ op: "send", thread: t.thread, text: "queued after adoption", delivery: "queue" }))
    .disposition).toBe("queued");
  expect(t.native.starts).toHaveLength(1);
  t.native.finish!();
  await until(() => t.native.starts.length === 2);
});

test("a missing session never gets replaced for a pause, but ordinary messages recover verified context", async () => {
  const t = await setup();
  await t.resume();
  t.native.missing = true;
  const second = await t.restart();
  t.clock.jumpTo(t.state(second.store).data.resumeAt!);
  await until(() => !t.state(second.store).data.autoResume);
  expect(t.state(second.store).status).toBe("waiting");
  expect(second.store.items(t.thread, "error").at(-1)?.data.code).toBe("runtime_unavailable");
  expect(t.native.opens.at(-1)?.resume).toBe("native-session");
  const ordinary = await t.fx.createThread("codex");
  await t.fx.client.call({ op: "send", thread: ordinary, text: "earlier context", delivery: "new" });
  await second.bosund.stop();
  second.store.close();
  const third = await t.start();
  await t.fx.client.call({ op: "send", thread: ordinary, text: "new request", delivery: "new" });
  expect(t.native.starts.at(-1)?.recoveredContext).toContain("earlier context");
  expect(third.store.items(ordinary, "notice").at(-1)).toMatchObject({
    item: expect.stringMatching(/^itm_[a-z2-7]{26}$/),
    data: { code: "session_restarted", reason: "resume_failed" },
  });
  expect(third.store.thread(ordinary)?.nativeThread).toBe("replacement");
});

test("a disable during an asynchronous due probe is busy and leaves the schedule as it was", async () => {
  const t = await setup();
  await t.resume();
  const delayed = Promise.withResolvers<QuotaProbe>();
  t.native.probeGate = delayed.promise;
  t.clock.jumpTo(t.state().data.resumeAt!);
  await until(() => t.native.probes === 1);
  const before = t.state().data;
  expect(await t.resume({ now: true })).toMatchObject({ reason: "busy" });
  expect(await t.resume({ enabled: false })).toMatchObject({ reason: "busy" });
  expect(t.state().data).toEqual(before);
  delayed.resolve(t.native.probe);
  await t.first.bosund.threads.get(t.thread)!.settleLimit();
  expect(t.native.starts).toHaveLength(2);
});

test("a manual limited probe updates the reset and schedule without using a postponement", async () => {
  const t = await setup();
  const resetAt = t.clock.now() + 500_000;
  t.native.probe = { account, quota: { state: "limited", resetAt } };
  expect(await t.resume({ now: true })).toMatchObject({ disposition: "applied" });
  expect(t.state().data).toMatchObject({ autoResume: true, resetAt, resumeAt: resetAt + 45_000, postponed: 0 });
  expect(t.native.starts).toHaveLength(1);
});

test("a signed manual continue received while bosund is offline waits for the mailbox barrier", async () => {
  const t = await setup();
  await t.first.bosund.stop();
  t.first.store.close();
  const id = await t.fx.client.command({ ...t.req, now: true });
  expect(t.native.starts).toHaveLength(1);
  const second = await t.start();
  expect(await t.fx.client.result(id)).toMatchObject({ disposition: "dispatched" });
  expect(t.state(second.store).status).toBe("completed");
  expect(t.native.starts).toHaveLength(2);
});

test("a rewritten child pause reaches the offline parent through the signed task mailbox", async () => {
  const fx = f = await fixture({ signedRelay: true });
  const clock = new Clock();
  clock.jumpTo(Date.now());
  const native = new Native(clock.now() + 1_000);
  const startTarget = () => fx.bosund({
    machine: fx.peer, openAdapter: native.open, limitClock: clock,
    taskMcp: {
      targets: () => [], cap: () => "read_only",
      admit: () => ({ state: "accepted", cap: "read_only" }),
    },
  });
  let binding: NonNullable<AdapterConfig["taskMcp"]> | undefined;
  const startParent = () => fx.bosund({
    taskMcp: {
      targets: () => [{
        device: fx.peer.device, name: "target", online: true, lastSeen: 1,
        projects: [{ id: fx.project.id, name: "fixture" }],
        runtimes: [{ id: "codex", loggedIn: true, models: [], limited: false }], policy: "accept",
      }],
      cap: () => "auto",
    },
    openAdapter: async (_info, config) => {
      binding = config.taskMcp;
      return Object.assign(await FakeRuntimeAdapter.open(config), {
        route: { provider: "claude", model: null, mode: "full_access" as const },
      });
    },
  });
  const targetClient = new TestClient(fx.client.keys, () => fx.relay.port!, fx.peer, fx.client.list, true);
  try {
    const target = await startTarget();
    await targetClient.connect();
    const parent = await startParent();
    const thread = await fx.createThread("claude", { mode: "auto" });
    expect(await fx.client.call({ op: "send", thread, text: "hold parent", delivery: "new" }))
      .toMatchObject({ outcome: "accepted" });
    const spawned = await binding!.call("spawn_task", {
      target: fx.peer.device, project: fx.project.id, runtime: "codex", text: "hit limit",
    }, 1, new AbortController().signal);
    const response = JSON.parse(spawned.content[0]!.text) as { state: string; task: string; attempt: string };
    expect(response.state).toBe("requested");
    const { task, attempt } = response;
    expect(task).toBeString();
    expect(attempt).toBeString();
    await until(() => target.bosund.subtasks.journal.target(attempt)?.state === "pending_policy", 3000, "task policy");
    const row = target.bosund.subtasks.journal.target(attempt)!;
    expect(await targetClient.call({
      op: "task_decide", task, attempt, request: row.policyOffer!.data.request,
      spawnDigest: row.policyOffer!.data.spawnDigest, decision: "accept",
    })).toMatchObject({ outcome: "accepted" });
    const paused = await fx.client.waitFor(thread, item => item.item === task && item.data.state === "paused", "parent paused card");
    const child = row.childThread!;
    const limit = parseLimitRecord(target.store.item(child, LIMIT_ITEM));
    expect(paused).toMatchObject({ status: "waiting", data: { attempt, reason: "usage_limit", limit: limit.data } });
    expect(limit.data).toMatchObject({ attempt, autoResume: false, resumeAt: null });
    const status = await binding!.call("task_status", { tasks: [task] }, 2, new AbortController().signal);
    expect(status.content[0]!.text).toContain('"state":"paused"');
    expect(parent.store.items(thread, "notice").some(item => item.data.code === "task_result_delivered")).toBe(false);
    await parent.bosund.stop();
    parent.store.close();

    expect(await targetClient.call({
      op: "limit_resume", thread: child, attempt, pauseId: limit.data.pauseId, enabled: true, origin: "user",
    })).toMatchObject({ outcome: "accepted", disposition: "applied" });
    const updated = parseLimitRecord(target.store.item(child, LIMIT_ITEM));
    expect(updated.data).toMatchObject({ pauseId: limit.data.pauseId, autoResume: true, resumeAt: native.resetAt! + 45_000 });
    const pendingPaused = () => fx.relay.store.pending(fx.machine.device, Date.now(), fx.account).flatMap(({ envelope }) => {
      const opened = openCommand(JSON.parse(envelope), { list: fx.client.list, me: fx.machine });
      return opened.sender.device === fx.peer.device && opened.body.op === "task_ack" && opened.body.state === "paused" &&
        opened.body.attempt === attempt ? [opened.body] : [];
    });
    await until(() => pendingPaused().length === 1, 3000, "updated signed pause queued for offline parent");
    const queued = pendingPaused()[0]!;
    expect(queued).toMatchObject({ task, attempt, state: "paused", reason: "usage_limit", limit: updated.data });

    await target.bosund.stop();
    target.store.close();
    const drains = () => fx.logs.filter(line => line.startsWith("mailbox drained")).length;
    const beforeRestart = drains();
    const restartedTarget = await startTarget();
    await until(() => drains() > beforeRestart, 3000, "restarted target mailbox drained");
    expect(pendingPaused()).toEqual([queued]);
    const restartedParent = await startParent();
    await until(() => Bun.deepEquals(restartedParent.store.item(thread, task)?.data.limit, updated.data),
      3000, "restarted parent applied the same pause");
    expect(restartedParent.store.item(thread, task)?.data).toMatchObject({ state: "paused", limit: updated.data });
    expect(restartedTarget.bosund.subtasks.journal.target(attempt)?.outcome?.limit).toEqual(updated.data);
    expect(native.starts).toHaveLength(1);

    native.next = "limited";
    expect(await targetClient.call({
      op: "limit_resume", thread: child, attempt, pauseId: updated.data.pauseId, enabled: true, now: true, origin: "user",
    })).toMatchObject({ outcome: "accepted", disposition: "dispatched" });
    const limitedAgain = parseLimitRecord(restartedTarget.store.item(child, LIMIT_ITEM));
    expect(limitedAgain.data.pauseId).not.toBe(updated.data.pauseId);
    await until(() => Bun.deepEquals(restartedParent.store.item(thread, task)?.data.limit, limitedAgain.data),
      3000, "an immediately limited continuation is mirrored as a new pause");
    expect(native.starts).toHaveLength(2);
  } finally {
    targetClient.disconnect();
  }
});

test("a definite native rejection rolls over and sends the original turn once to the replacement", async () => {
  const t = await setup();
  const thread = await t.fx.createThread("codex");
  await t.fx.client.call({ op: "send", thread, text: "prior turn", delivery: "new" });
  t.native.rejectSession = true;
  t.native.missing = true;
  const result = await t.fx.client.call({ op: "send", thread, text: "next turn", delivery: "new" });
  expect(result.disposition).toBe("dispatched");
  const [rejected, retried] = t.native.starts.slice(-2);
  expect(retried?.message.item).toBe(rejected?.message.item);
  expect(retried?.run).toBe(rejected?.run);
  expect(retried?.recoveredContext).toContain("prior turn");
  expect(t.first.store.items(thread, "notice").at(-1)?.data.reason).toBe("session_size");
});

test("signed D3 catch-up arms new pauses within 12 hours and preserves existing schedules", async () => {
  const fx = f = await fixture({ signedRelay: true, activatedAccountKey: true });
  const { client } = fx;
  const clock = new Clock();
  const keys = new Keyring(fx.account);
  keys.add(fx.accountMaterial);
  let stored: AccountSettingEnvelope | undefined;
  const setMode = async (value: string, n: number) => {
    const envelope = await stageAccountSetting({ list: client.list, accountKeys: keys }, {
      async update(_, stage) { return stored = stage(stored); },
    }, client.keys, "settings.chat.usageLimit.onLimit", { value, hlc: { wall: clock.now(), n, dev: client.keys.device } });
    client.ws!.send(JSON.stringify(envelope));
    await until(() => client.inbox.some(m => m.t === "acct_stored" && m.rev === envelope.rev), 3000, "settings stored");
  };
  await setMode("auto", 0);

  const horizon = 12 * 60 * 60_000;
  const native = new Native(clock.now() + horizon);
  const { store } = await fx.bosund({ openAdapter: native.open, limitClock: clock });
  const hitLimit = async () => {
    const thread = await fx.createThread("codex");
    await client.call({ op: "send", thread, text: "hit limit", delivery: "new" });
    await until(() => !!store.item(thread, LIMIT_ITEM), 3000, "usage-limit pause");
    return thread;
  };
  const state = (thread: string) => parseLimitRecord(store.item(thread, LIMIT_ITEM)).data;
  const first = await hitLimit();
  expect(state(first)).toMatchObject({ autoResume: true, resumeAt: clock.now() + horizon + 45_000, postponed: 0 });
  native.resetAt = clock.now() + horizon + 1;
  expect(state(await hitLimit())).toMatchObject({ autoResume: false, resumeAt: null, postponed: 0 });
  await setMode("ask", 1);
  native.resetAt = clock.now() + 1000;
  expect(state(await hitLimit())).toMatchObject({ autoResume: false, resumeAt: null, postponed: 0 });
  expect(state(first).autoResume).toBe(true);
  expect(clock.draws).toBe(1);
});

test("a continue the profile gate refuses keeps the gate's failure on a run and its command reason", async () => {
  setProfileEnforcement(true);
  try {
    const t = await setup("dsh", true, false, { profile: "dsh_native_default" });
    const runtime = t.first.bosund.threads.get(t.thread)!;
    // An earlier writer's header write leaves the thread without an authorized profile.
    const unauthorize = () => {
      const header = t.first.store.item(t.thread, "itm_thread")!;
      runtime.writer.write({ ...header, data: { ...header.data, profile: "dsh_native_default" } });
    };
    const gated = () => t.first.store.items(t.thread, "run", "failed")
      .filter(run => (run.data.failure as { class?: string } | undefined)?.class === "permission_error");
    const starts = t.native.starts.length;

    // Refused at the final submission, after the adapter opened and the limit probe passed.
    t.native.probeGate = (async () => { unauthorize(); return t.native.probe; })();
    expect(await t.resume({ now: true })).toMatchObject({ outcome: "rejected", reason: "denied" });
    expect(gated()).toHaveLength(1);
    expect(gated()[0]!.data.failure).toMatchObject({ message: "This thread has no authorized execution profile" });
    expect(t.state()?.status).toBe("waiting");
    expect(t.first.store.limitRuntime(t.thread)?.handoff).toBeUndefined();

    // Refused before the adapter is reused.
    t.native.probeGate = undefined;
    expect(await t.resume({ now: true })).toMatchObject({ outcome: "rejected", reason: "denied" });
    expect(gated()).toHaveLength(2);
    expect(t.native.starts).toHaveLength(starts);
    expect(t.state()?.status).toBe("waiting");
  } finally {
    setProfileEnforcement(NATIVE_PROFILE_ENFORCEMENT);
  }
});

function childPause(status: "waiting" | "completed" = "waiting") {
  const dir = mkdtempSync(join(tmpdir(), "bosun-limit-cancel-"));
  const store = new DaemonStore(new SqliteEventLog(join(dir, "state.db")));
  const threadKey = { id: "k1", key: crypto.getRandomValues(new Uint8Array(32)) };
  const identity = { machine: createDevice("machine"), threadKey: () => threadKey } as unknown as IdentityProvider;
  const thread = "thr_child_pause";
  store.createThread({ thread, runtime: "codex", project: null, cwd: dir, model: null, mode: "read_only" }, 1);
  const writer = new ThreadWriter(thread, store, identity, () => {});
  const clock = new Clock();
  const data = {
    attempt: "tsk_1.a1", pauseId: "pause_1", account, window: { kind: "five_hour" }, resetAt: clock.now() + 60_000,
    autoResume: status === "waiting", resumeAt: status === "waiting" ? clock.now() + 60_000 : null, postponed: 0,
  } as const;
  writer.write({ item: LIMIT_ITEM, kind: "limit", run: "run_child", status, ts: clock.now(), data: { ...data } });
  store.setLimitRuntime(thread, { session: "native-session", route });
  const notices = () => store.items(thread, "notice").length;
  const timers: number[] = [];
  const stop = { requested: true, completed: 0 };
  const limit = new ThreadLimit({
    info: { thread, runtime: "codex", project: null, cwd: dir, model: null, mode: "read_only", nativeThread: null, createdAt: 1 },
    store, writer, clock: { ...clock, now: clock.now, random: clock.random, setTimer: (delay, tick) => { timers.push(delay); return clock.setTimer(delay, tick); } },
    canDispatch: () => true, attempt: () => data.attempt,
    open: async () => { throw new Error("unexpected open"); }, track: () => {}, log: () => {},
    stop: {
      dispatchOpen: () => false, requested: () => stop.requested, recovered: () => true, released: () => {},
      complete: () => { stop.requested = false; stop.completed++; },
      activeRun: () => null, interrupt: () => {}, halt: async () => {}, finalize: () => true,
    },
  });
  const record = () => store.item(thread, LIMIT_ITEM);
  const completes = async () => {
    limit.requestStop(data.attempt);
    await until(() => !stop.requested);
    await limit.settled();
  };
  const close = () => { limit.close(); store.close(); rmSync(dir, { recursive: true, force: true }); };
  return { store, thread, limit, data, record, notices, timers, stop, completes, close };
}

test("cancelling a waiting child pause writes it cancelled and drops the schedule and saved runtime", async () => {
  const t = childPause();
  try {
    const before = t.notices();
    await t.completes();
    const after = parseLimitRecord(t.record());
    expect(after.status).toBe("cancelled");
    expect(after.data).toMatchObject({ pauseId: t.data.pauseId, attempt: t.data.attempt, autoResume: false, resumeAt: null });
    expect(t.store.limitRuntime(t.thread)).toBeNull();
    expect(t.notices()).toBe(before);
    expect(t.store.items(t.thread, "notice").some(item => item.data.code === "limit_resumed")).toBe(false);
    expect(t.timers).toEqual([]);
    expect(t.limit.waiting).toBe(false);
    // A repeated effect after a restart finds nothing waiting and changes nothing.
    const written = JSON.stringify(t.record());
    t.stop.requested = true;
    await t.completes();
    expect(JSON.stringify(t.record())).toBe(written);
    expect(t.stop.completed).toBe(2);
  } finally { t.close(); }
});

test("cancelling a pause whose continue already completed leaves the record intact", async () => {
  const t = childPause("completed");
  try {
    const before = JSON.stringify(t.record());
    await t.completes();
    expect(JSON.stringify(t.record())).toBe(before);
    expect(parseLimitRecord(t.record()).status).toBe("completed");
  } finally { t.close(); }
});

test("the owner runs its operations one after another and stays busy until the queue drains", async () => {
  const t = childPause();
  try {
    const order: string[] = [];
    const first = Promise.withResolvers<void>();
    const second = Promise.withResolvers<void>();
    const one = t.limit.settleMissingWorktree(async () => { order.push("one starts"); await first.promise; order.push("one ends"); });
    const two = t.limit.settleMissingWorktree(async () => { order.push("two starts"); await second.promise; order.push("two ends"); });
    t.limit.requestStop(t.data.attempt);
    await Bun.sleep(5);
    expect(order).toEqual(["one starts"]);
    expect(t.stop.completed).toBe(0);
    first.resolve();
    await one;
    expect(t.limit.resuming).toBe(true);
    second.resolve();
    await two;
    await until(() => t.stop.completed === 1 && !t.limit.resuming);
    await t.limit.settled();
    expect(order).toEqual(["one starts", "one ends", "two starts", "two ends"]);
  } finally { t.close(); }
});

test("a client cancel of a paused child on another machine ends the card cancelled and the pause record cancelled", async () => {
  const fx = f = await fixture({ signedRelay: true });
  const clock = new Clock();
  clock.jumpTo(Date.now());
  const native = new Native(clock.now() + 1_000);
  const target = await fx.bosund({
    machine: fx.peer, openAdapter: native.open, limitClock: clock,
    taskMcp: { targets: () => [], cap: () => "read_only", admit: () => ({ state: "accepted", cap: "read_only" }) },
  });
  let binding: NonNullable<AdapterConfig["taskMcp"]> | undefined;
  const parent = await fx.bosund({
    taskMcp: {
      targets: () => [{
        device: fx.peer.device, name: "target", online: true, lastSeen: 1, taskOrchestrationV1: true,
        projects: [{ id: fx.project.id, name: "fixture" }],
        runtimes: [{ id: "codex", loggedIn: true, models: [], limited: false }], policy: "accept",
      }],
      cap: () => "auto",
    },
    openAdapter: async (_info, config) => {
      binding = config.taskMcp;
      return Object.assign(await FakeRuntimeAdapter.open(config), {
        route: { provider: "claude", model: null, mode: "full_access" as const },
      });
    },
  });
  const thread = await fx.createThread("claude", { mode: "auto" });
  expect(await fx.client.call({ op: "send", thread, text: "hold parent", delivery: "new" })).toMatchObject({ outcome: "accepted" });
  const spawned = await binding!.call("spawn_task", {
    target: fx.peer.device, project: fx.project.id, runtime: "codex", text: "hit limit",
  }, 1, new AbortController().signal);
  const { task, attempt } = JSON.parse(spawned.content[0]!.text) as { task: string; attempt: string };
  await until(() => target.bosund.subtasks.journal.target(attempt)?.state === "pending_policy", 3000, "task policy");
  const row = target.bosund.subtasks.journal.target(attempt)!;
  const targetClient = new TestClient(fx.client.keys, () => fx.relay.port!, fx.peer, fx.client.list, true);
  await targetClient.connect();
  try {
    expect(await targetClient.call({
      op: "task_decide", task, attempt, request: row.policyOffer!.data.request,
      spawnDigest: row.policyOffer!.data.spawnDigest, decision: "accept",
    })).toMatchObject({ outcome: "accepted" });
    await fx.client.waitFor(thread, item => item.item === task && item.data.state === "paused", "parent paused card");
    const child = row.childThread!;
    const pause = parseLimitRecord(target.store.item(child, LIMIT_ITEM));
    expect(pause.status).toBe("waiting");

    // The client's signed cancel for the exact paused attempt, to the parent writer (§8.1a).
    const cancel = await fx.client.call({ op: "task_cancel", thread, task, attempt, origin: "user" });
    expect(cancel).toMatchObject({ outcome: "accepted" });
    expect(parent.store.item(thread, task)?.data.state).toMatch(/^(cancelling|cancelled)$/);
    expect(parent.bosund.subtasks.parent(task)?.state).toMatch(/^(cancelling|cancelled)$/);

    await until(() => target.bosund.subtasks.journal.target(attempt)?.state === "cancelled", 3000, "target journaled the cancel");
    await until(() => parseLimitRecord(target.store.item(child, LIMIT_ITEM)).status === "cancelled", 3000, "pause record cancelled");
    const cancelled = parseLimitRecord(target.store.item(child, LIMIT_ITEM));
    expect(cancelled.data).toMatchObject({ pauseId: pause.data.pauseId, attempt, autoResume: false, resumeAt: null });
    expect(target.store.limitRuntime(child)).toBeNull();
    await fx.client.waitFor(thread, item => item.item === task && item.data.state === "cancelled", "parent card cancelled");
    expect(parent.bosund.subtasks.parent(task)).toMatchObject({ state: "cancelled", proof: "target_ack" });
    await until(() => parent.store.items(thread, "user_message").some(item => item.data.taskResultAttempt === attempt),
      3000, "parent agent told of the cancel");
    expect(parent.store.items(thread, "user_message").filter(item => item.data.taskResultAttempt === attempt)).toHaveLength(1);
    // No continue was ever started for the cancelled pause.
    clock.jumpTo(native.resetAt! + 120_000);
    expect(native.starts).toHaveLength(1);
  } finally {
    targetClient.disconnect();
  }
});

test("不再续跑 ends the pause on a paused thread and drains its queue on the same runtime", async () => {
  const t = await setup();
  const queued = await t.send("queued A");
  expect(await t.resume({ enabled: false, end: true, run: "run_other" })).toMatchObject({ reason: "not_limited" });
  expect(await t.resume({ enabled: true, end: true })).toMatchObject({ reason: "invalid" });
  const ended = await t.resume({ enabled: false, end: true });
  expect(ended).toMatchObject({ outcome: "accepted", disposition: "applied" });
  expect(t.state()).toMatchObject({ status: "cancelled", data: { autoResume: false, resumeAt: null } });
  expect(t.first.store.limitRuntime(t.thread)).toBeNull();
  expect(t.first.store.items(t.thread, "notice").some(item => item.data.code === "limit_ended" && item.data.reason === "user")).toBe(true);
  await until(() => t.native.starts.some(input => input.message.item === queued.item), 3000, "queued message drained");
  expect(t.native.starts.filter(input => input.resumes)).toHaveLength(0);
  expect(await t.resume({ enabled: false, end: true })).toMatchObject({ reason: "not_limited" });
});

test("while a continue is being prepared, a schedule edit and ending the pause are busy and write nothing", async () => {
  const t = await setup();
  await t.resume();
  const delayed = Promise.withResolvers<QuotaProbe>();
  t.native.probeGate = delayed.promise;
  t.clock.jumpTo(t.state().data.resumeAt!);
  await until(() => t.native.probes === 1);
  const before = t.state().data;
  expect(await t.resume()).toMatchObject({ reason: "busy" });
  expect(await t.resume({ enabled: false, end: true })).toMatchObject({ reason: "busy" });
  expect(t.state().data).toEqual(before);
  delayed.resolve(t.native.probe);
  await t.first.bosund.threads.get(t.thread)!.settleLimit();
  expect(t.state().status).toBe("completed");
});

test("换个运行时 at a pause switches, ends the pause and drains the queue on the new runtime", async () => {
  const runtimes = (["codex", "claude"] as const).map(id => ({
    id, installed: true, login: "logged_in" as const, health: { ok: true }, version: "1.0.0", accountCount: 1, models: [],
  }));
  const inventory = {
    refreshRuntimes: async () => runtimes, inventory: () => runtimes, rateLimits: () => [], quotaSink: () => () => {},
    accountFor: () => account,
  };
  const t = await setup("codex", true, false, {}, { name: "Fixture", inventory } as never);
  const queued = await t.send("queued A");
  const pauseId = t.state().data.pauseId;
  const switchTo = (fields: Record<string, unknown>) => t.fx.client.call({
    op: "thread_runtime_switch", thread: t.thread, expectedRuntimeEpoch: 0, runtime: "claude", ...fields,
  });
  // Without the pause's id a held limit stays busy, and another pause's id ends nothing.
  expect(await switchTo({})).toMatchObject({ outcome: "rejected", reason: "busy" });
  expect(await switchTo({ pauseId: "pause_other" })).toMatchObject({ outcome: "rejected", reason: "not_limited" });
  expect(t.state().status).toBe("waiting");
  expect(await switchTo({ pauseId })).toMatchObject({ outcome: "accepted", disposition: "applied" });
  expect(t.state()).toMatchObject({ status: "cancelled", data: { autoResume: false, resumeAt: null } });
  expect(t.first.store.thread(t.thread)?.runtime).toBe("claude");
  expect(t.first.store.limitRuntime(t.thread)).toBeNull();
  expect(t.first.store.items(t.thread, "notice").some(item =>
    item.data.code === "limit_ended" && item.data.reason === "runtime_switched" && item.data.runtime === "claude")).toBe(true);
  await until(() => t.native.starts.some(input => input.message.item === queued.item), 3000, "queued message drained");
});

const inventoryOf = (ids: readonly ("codex" | "claude")[]) => {
  const runtimes = ids.map(id => ({
    id, installed: true, login: "logged_in" as const, health: { ok: true }, version: "1.0.0", accountCount: 1, models: [],
  }));
  return { name: "Fixture", inventory: {
    refreshRuntimes: async () => runtimes, inventory: () => runtimes, rateLimits: () => [], quotaSink: () => () => {},
    accountFor: () => account,
  } } as never;
};

/** A paused thread that can switch to Claude, with its switch held at the workspace read. */
async function switching() {
  const t = await setup("codex", true, false, {}, inventoryOf(["codex", "claude"]));
  // Auto-continue on, so that the pause has a schedule and an armed timer.
  await t.resume();
  const pauseId = t.state().data.pauseId;
  const switchTo = (fields: Record<string, unknown> = {}) => t.fx.client.call({
    op: "thread_runtime_switch", thread: t.thread, expectedRuntimeEpoch: 0, runtime: "claude", pauseId, ...fields,
  });
  const runtime = t.first.bosund.threads.get(t.thread)! as unknown as {
    describeWorkspace(target: unknown): Promise<unknown>; limit: ThreadLimit;
  };
  const describe = runtime.describeWorkspace.bind(runtime);
  const hold = { entered: 0, gate: undefined as Promise<void> | undefined, fault: undefined as Error | undefined };
  runtime.describeWorkspace = async target => {
    hold.entered++;
    await hold.gate;
    if (hold.fault) throw hold.fault;
    return describe(target);
  };
  // The daemon applies client commands one at a time, so what a held operation refuses is asked of the owner directly.
  const edit = async (fields: Record<string, unknown>) => {
    try {
      await runtime.limit.apply({ ...t.req, ...fields } as never, { persist: () => {} } as never);
      return "applied";
    } catch (error) {
      return (error as { code?: string }).code;
    }
  };
  return { ...t, pauseId, switchTo, hold, edit };
}

test("while a switch is prepared, the timer, a continue, ending and every schedule edit are held off", async () => {
  const t = await switching();
  const gate = Promise.withResolvers<void>();
  t.hold.gate = gate.promise;
  const starts = t.native.starts.length;
  const switched = t.switchTo();
  await until(() => t.hold.entered === 1, 3000, "switch preparing");
  const before = t.state().data;
  for (const fields of [{ now: true }, { enabled: false, end: true }, { enabled: false }, { enabled: true }]) {
    expect([fields, await t.edit(fields)]).toEqual([fields, "busy"]);
  }
  // The due time passes while the switch holds the pause.
  t.clock.jumpTo(before.resumeAt! + 60_000);
  await Bun.sleep(50);
  expect(t.state().data).toEqual(before);
  expect(t.native.starts).toHaveLength(starts);
  gate.resolve();
  expect(await switched).toMatchObject({ disposition: "applied" });
  expect(t.state().status).toBe("cancelled");
  // Nothing is armed for the ended pause.
  t.clock.jumpTo(before.resumeAt! + 3_600_000);
  await Bun.sleep(50);
  expect(t.native.starts).toHaveLength(starts);
});

for (const refusal of ["a message that started being handed over", "a failed workspace read"] as const) {
  test(`after ${refusal} during the read, the pause still waits and its timer runs again`, async () => {
    const t = await switching();
    const gate = Promise.withResolvers<void>();
    t.hold.gate = gate.promise;
    const switched = t.switchTo();
    await until(() => t.hold.entered === 1, 3000, "switch preparing");
    const { writer } = t.first.bosund.threads.get(t.thread)!;
    const message = { item: "itm_running", kind: "user_message" as const, ts: t.clock.now(),
      data: { text: "in flight", delivery: "new", origin: "user" } };
    if (refusal === "a failed workspace read") t.hold.fault = new Error("read failed");
    else writer.write({ ...message, status: "running" });
    gate.resolve();
    expect(await switched).toMatchObject(refusal === "a failed workspace read"
      ? { outcome: "rejected", reason: "internal_error" } : { outcome: "indeterminate", reason: "delivery_unknown" });
    expect(t.state().status).toBe("waiting");
    expect(t.first.store.thread(t.thread)?.runtime).toBe("codex");
    if (refusal !== "a failed workspace read") writer.write({ ...message, status: "completed" });
    t.clock.jumpTo(t.state().data.resumeAt!);
    await until(() => t.native.starts.some(input => input.resumes), 3000, "timer re-armed");
  });
}

test("a message still being handed over makes a switch at the pause unknown", async () => {
  const t = await switching();
  const runtime = t.first.bosund.threads.get(t.thread)!;
  runtime.writer.write({ item: "itm_running", kind: "user_message", status: "running", ts: t.clock.now(),
    data: { text: "in flight", delivery: "new", origin: "user" } });
  const before = t.state().data;
  expect(await t.switchTo()).toMatchObject({ outcome: "indeterminate", reason: "delivery_unknown" });
  expect(t.state().data).toEqual(before);
});

test("an unknown delivery refuses ending and switching, and its reconciliation holds off schedule edits", async () => {
  const t = await switching();
  t.native.next = "lost";
  expect(await t.resume({ now: true })).toMatchObject({ outcome: "indeterminate" });
  const before = t.state().data;
  expect(await t.resume({ enabled: false, end: true })).toMatchObject({ reason: "dispatch_unknown" });
  expect(await t.switchTo()).toMatchObject({ outcome: "indeterminate", reason: "delivery_unknown" });
  expect(await t.resume({ enabled: true })).toMatchObject({ reason: "dispatch_unknown" });
  expect(t.state().data).toEqual(before);

  const history = Promise.withResolvers<void>();
  let reading = 0;
  const adapter = t.first.bosund.threads.get(t.thread)!.currentAdapter!;
  const adopt = adapter.adoptContinue!.bind(adapter);
  adapter.adoptContinue = async (input, turn) => {
    reading++;
    await history.promise;
    return adopt(input, turn);
  };
  const manual = t.resume({ now: true });
  await until(() => reading === 1, 3000, "reconciling");
  const saved = t.first.store.limitRuntime(t.thread);
  expect(await t.edit({ enabled: false })).toBe("busy");
  expect(await t.edit({ enabled: true })).toBe("busy");
  expect(t.state().data).toEqual(before);
  expect(t.first.store.limitRuntime(t.thread)).toEqual(saved);
  history.resolve();
  await manual;
});

test("a schedule edit during a timer's continue is busy, and its replay says so again", async () => {
  const t = await setup();
  await t.resume();
  const probe = Promise.withResolvers<QuotaProbe>();
  t.native.probeGate = probe.promise;
  t.clock.jumpTo(t.state().data.resumeAt!);
  await until(() => t.native.probes === 1, 3000, "continue in progress");
  const before = t.state().data;
  const saved = t.first.store.limitRuntime(t.thread);
  const disable = { ...t.req, enabled: false };
  const busy = await t.fx.client.call(disable);
  expect(busy).toMatchObject({ reason: "busy" });
  // A reschedule and an enable are the same edit.
  expect(await t.resume({ enabled: true })).toMatchObject({ reason: "busy" });
  expect(t.state().data).toEqual(before);
  expect(t.first.store.limitRuntime(t.thread)).toEqual(saved);
  probe.resolve(t.native.probe);
  await t.first.bosund.threads.get(t.thread)!.settleLimit();
  await t.fx.client.command(disable, { id: busy.id });
  expect(t.first.store.ledger(t.fx.client.keys.device, busy.id)?.outcome).toBe("rejected:busy");
});

test("ending a pause needs no native session and opens no runtime", async () => {
  const t = await setup();
  const restarted = await t.restart();
  t.native.missing = true;
  const opens = t.native.opens.length;
  expect(await t.resume({ enabled: false, end: true })).toMatchObject({ disposition: "applied" });
  expect(restarted.store.item(t.thread, LIMIT_ITEM)).toMatchObject({ status: "cancelled" });
  expect(t.native.opens).toHaveLength(opens);
});

test("ending a pause is busy while the thread runs something else", async () => {
  const t = await switching();
  const runtime = t.first.bosund.threads.get(t.thread)! as unknown as { locked: string | null };
  runtime.locked = "itm_other";
  const before = t.state().data;
  expect(await t.resume({ enabled: false, end: true })).toMatchObject({ reason: "busy" });
  expect(await t.switchTo()).toMatchObject({ reason: "busy" });
  expect(t.state().data).toEqual(before);
  runtime.locked = null;
});

test("with the switch off, ending and switching at a pause are unsupported and nothing changes", async () => {
  setProfileEnforcement(false);
  try {
    const t = await setup("codex", true, false, {}, inventoryOf(["codex", "claude"]));
    const before = t.state().data;
    expect(await t.resume({ enabled: false, end: true })).toMatchObject({ reason: "unsupported_op" });
    expect(await t.fx.client.call({ op: "thread_runtime_switch", thread: t.thread, expectedRuntimeEpoch: 0,
      runtime: "claude", pauseId: before.pauseId })).toMatchObject({ reason: "unsupported_op" });
    expect(t.state().data).toEqual(before);
    expect(t.state().status).toBe("waiting");
  } finally {
    await f?.cleanup();
    f = undefined;
    setProfileEnforcement(NATIVE_PROFILE_ENFORCEMENT);
  }
});
