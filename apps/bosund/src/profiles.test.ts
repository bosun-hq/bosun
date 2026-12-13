// Native execution profiles on the writer: admission, the recorded legacy exception, adoption, the settings fence,
// the gate at every handoff and the operator setting. Each behaviour is checked with enforcement on, and where
// enforcement changes an outcome, the same input is checked with it off.
import { canonicalBytes, ed25519Sign, sealBox, sha256 } from "@bosun/crypto";
import { b64u, type RecordBody } from "@bosun/protocol";
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { NATIVE_PROFILE_ENFORCEMENT, profileMachine, advertisedProfiles, setProfileEnforcement } from "./profiles.ts";
import { RUNTIME_ROWS, profileHarness, type ProfileHarness } from "./testing/profile-harness.ts";
import type { RelayMessage } from "./relay-client.ts";
import { until } from "./testing/e2e.ts";

let h: ProfileHarness | undefined;
afterEach(async () => {
  await h?.fx.cleanup();
  h = undefined;
  setProfileEnforcement(NATIVE_PROFILE_ENFORCEMENT);
});

const PROFILE = "dsh_native_default";
type Daemon = Awaited<ReturnType<ProfileHarness["start"]>>;

async function stop(daemon: Daemon) {
  await daemon.bosund.stop();
  daemon.store.close();
}

function createBody(harness: ProfileHarness, runtime: string, extra: Record<string, unknown> = {}) {
  const { thread, nonce } = harness.fx.newThread();
  return { op: "thread_create", thread, nonce, project: harness.fx.project.id, runtime, ...extra };
}

async function create(harness: ProfileHarness, runtime: string, extra: Record<string, unknown> = {}) {
  const body = createBody(harness, runtime, extra);
  const result = await harness.fx.client.call(body);
  expect(result).toMatchObject({ outcome: "accepted" });
  await harness.fx.follow(body.thread);
  return { body, thread: body.thread };
}

const header = (daemon: Daemon, thread: string) => daemon.store.item(thread, "itm_thread")!;
const send = (harness: ProfileHarness, thread: string, text: string, extra: Record<string, unknown> = {}) =>
  harness.fx.client.call({ op: "send", thread, text, delivery: "new", ...extra });
const switchBody = (thread: string, runtime: string, expectedRuntimeEpoch: number, extra: Record<string, unknown> = {}) =>
  ({ op: "thread_runtime_switch", thread, runtime, expectedRuntimeEpoch, ...extra });
const adoption = (thread: string, extra: Record<string, unknown> = {}) =>
  ({ op: "thread_settings", thread, expectedRuntime: "dsh", expectedRuntimeEpoch: 0, profile: PROFILE, ...extra });
const exceptions = (daemon: Daemon) => {
  const db = daemon.store.log.db;
  if (!db.query("SELECT 1 FROM sqlite_schema WHERE name = 'dsh_legacy_exception'").get()) return [];
  return db.query<{ thread: string; runtime_epoch: number; source: string }, []>(
    "SELECT thread, runtime_epoch, source FROM dsh_legacy_exception ORDER BY thread").all();
};

/** Create DSH threads the way an earlier writer did, then start a profile-enforcing writer on the same state. */
async function upgraded(count = 1, options: { signedRelay?: boolean } = {}) {
  h = await profileHarness(options);
  setProfileEnforcement(false);
  const before = await h.start();
  const threads: string[] = [];
  for (let i = 0; i < count; i++) threads.push((await create(h, "dsh")).thread);
  await stop(before);
  setProfileEnforcement(true);
  return { harness: h, threads, daemon: await h.start() };
}

describe.each([false, true])("admission with enforcement %p", enforced => {
  test("thread_create", async () => {
    h = await profileHarness();
    setProfileEnforcement(enforced);
    const daemon = await h.start();
    const call = (runtime: string, extra: Record<string, unknown> = {}) => h!.fx.client.call(createBody(h!, runtime, extra));
    // An earlier client's DSH create carries no profile.
    expect(await call("dsh")).toMatchObject(enforced ? { outcome: "rejected", reason: "unsupported_setting" } : { outcome: "accepted" });
    expect(await call("dsh", { profile: "agy_native_default" }))
      .toMatchObject(enforced ? { reason: "unsupported_setting" } : { outcome: "accepted" });
    expect(await call("dsh", { profile: PROFILE, mode: "read_only" }))
      .toMatchObject(enforced ? { reason: "unsupported_setting" } : { outcome: "accepted" });
    expect(await call("codex", { profile: PROFILE })).toMatchObject(enforced ? { reason: "invalid" } : { outcome: "accepted" });
    expect(await call("codex")).toMatchObject({ outcome: "accepted" });
    const signed = createBody(h, "dsh", { profile: PROFILE });
    expect(await h.fx.client.call(signed)).toMatchObject({ outcome: "accepted" });
    const data = header(daemon, signed.thread).data;
    if (enforced) expect(data.profile).toEqual({ id: PROFILE, runtimeEpoch: 0 });
    else expect(data).not.toHaveProperty("profile");
  });

  test("thread_runtime_switch", async () => {
    h = await profileHarness();
    setProfileEnforcement(enforced);
    const daemon = await h.start();
    const { thread } = await create(h, "codex");
    const call = (body: Record<string, unknown>) => h!.fx.client.call(body);
    expect(await call(switchBody(thread, "dsh", 1, { profile: PROFILE }))).toMatchObject({ reason: enforced ? "stale_runtime" : "invalid" });
    expect(await call(switchBody(thread, "dsh", 0))).toMatchObject(enforced ? { reason: "unsupported_target" } : { outcome: "accepted" });
    if (!enforced) {
      expect(await call(switchBody(thread, "codex", 1, { profile: PROFILE }))).toMatchObject({ reason: "invalid" });
      expect(header(daemon, thread).data).not.toHaveProperty("profile");
      return;
    }
    expect(await call(switchBody(thread, "dsh", 0, { profile: "agy_native_default" }))).toMatchObject({ reason: "unsupported_target" });
    expect(await call(switchBody(thread, "claude", 0, { profile: PROFILE }))).toMatchObject({ reason: "invalid" });
    expect(await call(switchBody(thread, "dsh", 0, { profile: PROFILE }))).toMatchObject({ outcome: "accepted" });
    // The profile is set in the same header record that changes the runtime, bound to the new epoch.
    const toDsh = await h.fx.client.waitFor(thread, b => b.kind === "thread" && b.data.runtimeEpoch === 1, "switch header");
    expect(toDsh.data).toMatchObject({ runtime: "dsh", profile: { id: PROFILE, runtimeEpoch: 1 } });
    expect(await call(switchBody(thread, "codex", 1, { profile: PROFILE }))).toMatchObject({ reason: "invalid" });
    expect(await call(switchBody(thread, "codex", 1))).toMatchObject({ outcome: "accepted" });
    const toCodex = await h.fx.client.waitFor(thread, b => b.kind === "thread" && b.data.runtimeEpoch === 2, "switch away header");
    expect(toCodex.data.runtime).toBe("codex");
    expect(toCodex.data).not.toHaveProperty("profile");
  });

  test("a fixed-mode runtime narrows the signed thread and cannot restore elevated access on return", async () => {
    h = await profileHarness({ signedRelay: true });
    setProfileEnforcement(enforced);
    const daemon = await h.start({ openAdapter: Object.assign(h.native.open, {
      permissionModeCap: (runtime: string) => runtime === "codex" ? "full_access" : undefined,
    }) });
    for (const mode of ["auto_edit", "full_access"]) {
      const { thread } = await create(h, "codex");
      const call = (body: Record<string, unknown>) => h!.fx.client.call(body);
      expect(await call({ op: "permission_mode_set", thread, mode })).toMatchObject({ outcome: "accepted" });
      expect(header(daemon, thread).data.mode).toBe(mode);
      for (const req of [switchBody(thread, "dsh", 0, enforced ? { profile: PROFILE } : {}), switchBody(thread, "codex", 1)]) {
        expect(await call(req)).toMatchObject({ outcome: "accepted" });
        expect(daemon.store.thread(thread)?.mode).toBe("approval_required");
        const signed = await h.fx.client.waitFor(thread, b => b.kind === "thread" && b.data.runtimeEpoch === req.expectedRuntimeEpoch + 1, "runtime switch");
        expect(signed.data.mode).toBe("approval_required");
      }
    }
  });

  test("thread_settings", async () => {
    h = await profileHarness();
    setProfileEnforcement(enforced);
    await h.start();
    const codex = (await create(h, "codex")).thread;
    const call = (body: Record<string, unknown>) => h!.fx.client.call(body);
    expect(await call({ op: "thread_settings", thread: codex, model: "model-two", expectedRuntime: "codex" }))
      .toMatchObject(enforced ? { outcome: "accepted" } : { reason: "invalid" });
    expect(await call({ op: "thread_settings", thread: codex, model: "model-one", expectedRuntime: "dsh" }))
      .toMatchObject({ reason: enforced ? "stale_runtime" : "invalid" });
    expect(await call({ op: "thread_settings", thread: codex, model: "model-one", expectedRuntimeEpoch: 3 }))
      .toMatchObject({ reason: enforced ? "stale_runtime" : "invalid" });
    expect(await call({ op: "thread_settings", thread: codex, profile: PROFILE })).toMatchObject({ reason: "invalid" });
    // Profile-free settings stay compatible.
    expect(await call({ op: "thread_settings", thread: codex, model: "model-one" })).toMatchObject({ outcome: "accepted" });
    if (!enforced) return;
    const dsh = (await create(h, "dsh", { profile: PROFILE })).thread;
    // An earlier client names neither the runtime nor the profile: refused on a profile thread, including a reset.
    expect(await call({ op: "thread_settings", thread: dsh, model: null })).toMatchObject({ reason: "unsupported_setting" });
    expect(await call({ op: "thread_settings", thread: dsh, model: null, expectedRuntime: "dsh" })).toMatchObject({ reason: "unsupported_setting" });
    expect(await call({ op: "thread_settings", thread: dsh, model: null, profile: PROFILE })).toMatchObject({ reason: "unsupported_setting" });
    expect(await call({ op: "thread_settings", thread: dsh, model: null, expectedRuntime: "dsh", profile: "agy_native_default" }))
      .toMatchObject({ reason: "unsupported_setting" });
    expect(await call({ op: "thread_settings", thread: dsh, model: null, expectedRuntime: "dsh", profile: PROFILE }))
      .toMatchObject({ outcome: "accepted" });
    expect(await call({ op: "permission_mode_set", thread: dsh, mode: "auto_edit" })).toMatchObject({ outcome: "rejected", reason: "unsupported_setting" });
  });
});

test("a machine signature cannot authorize a profile on project thread creation", async () => {
  h = await profileHarness({ signedRelay: true });
  setProfileEnforcement(true);
  const daemon = await h.start();
  const body = createBody(h, "dsh", { profile: PROFILE });
  const envelope = daemon.identity.buildCommand(h.fx.machine.device, "cmd_machine_profile_create", body);
  const opened = daemon.identity.authenticateCommand(envelope);
  expect(() => daemon.bosund["authorizeCommand"](opened)).toThrow(expect.objectContaining({ code: "not_client" }));
  setProfileEnforcement(false);
  expect(() => daemon.bosund["authorizeCommand"](opened)).not.toThrow();
});

test("scratch creation carries the profile only while enforced", async () => {
  if (process.platform !== "darwin" && process.platform !== "linux") return;
  for (const enforced of [false, true]) {
    h = await profileHarness({ signedRelay: true });
    setProfileEnforcement(enforced);
    const daemon = await h.start();
    const signed = createBody(h, "dsh", { project: null, profile: PROFILE });
    expect(await h.fx.client.call(signed)).toMatchObject(enforced ? { outcome: "accepted" } : { reason: "invalid" });
    expect(await h.fx.client.call(createBody(h, "dsh", { project: null })))
      .toMatchObject(enforced ? { reason: "unsupported_setting" } : { outcome: "accepted" });
    if (enforced) expect(header(daemon, signed.thread).data.profile).toEqual({ id: PROFILE, runtimeEpoch: 0 });
    await h.fx.cleanup();
    h = undefined;
  }
});

describe("create replay", () => {
  test("compares the signed intent, not the current header, and runs before admission", async () => {
    h = await profileHarness();
    setProfileEnforcement(true);
    const daemon = await h.start();
    const { body, thread } = await create(h, "dsh", { profile: PROFILE });
    const call = (extra: Record<string, unknown>, id?: string) => h!.fx.client.call({ ...body, ...extra }, id ? { id } : {});
    expect(await call({})).toMatchObject({ outcome: "accepted", thread });
    expect(await call({ profile: "agy_native_default" })).toMatchObject({ reason: "thread_exists" });
    const { profile: _profile, ...unprofiled } = body as Record<string, unknown>;
    expect(await h.fx.client.call(unprofiled)).toMatchObject({ reason: "thread_exists" });
    expect(await h.fx.client.call(switchBody(thread, "codex", 0))).toMatchObject({ outcome: "accepted" });
    expect(await call({})).toMatchObject({ outcome: "accepted", thread });
    expect(await call({ runtime: "codex" })).toMatchObject({ reason: "thread_exists" });
    await stop(daemon);
    // The operator disables profiles: the same intent still replays, a new creation does not.
    await h.start({ nativeProfiles: false });
    expect(await call({})).toMatchObject({ outcome: "accepted", thread });
    expect(await h.fx.client.call(createBody(h, "dsh", { profile: PROFILE }))).toMatchObject({ reason: "runtime_unavailable" });
  });

  test("a thread committed before profiles were recorded replays only without a profile, also after adoption", async () => {
    h = await profileHarness();
    setProfileEnforcement(false);
    const before = await h.start();
    const { body, thread } = await create(h, "dsh");
    await stop(before);
    setProfileEnforcement(true);
    await h.start();
    expect(await h.fx.client.call(body)).toMatchObject({ outcome: "accepted", thread });
    expect(await h.fx.client.call({ ...body, profile: PROFILE })).toMatchObject({ reason: "thread_exists" });
    expect(await h.fx.client.call(adoption(thread))).toMatchObject({ outcome: "accepted" });
    expect(await h.fx.client.call(body)).toMatchObject({ outcome: "accepted", thread });
    expect(await h.fx.client.call({ ...body, profile: PROFILE })).toMatchObject({ reason: "thread_exists" });
  });
});

describe("legacy exception", () => {
  test("is recorded once, for profile-absent DSH headers only, and keeps the thread running", async () => {
    const { harness, threads: [legacy], daemon } = await upgraded();
    expect(exceptions(daemon)).toEqual([{ thread: legacy!, runtime_epoch: 0, source: "thread" }]);
    expect(await send(harness, legacy!, "after upgrade")).toMatchObject({ outcome: "accepted", disposition: "dispatched" });
    await stop(daemon);
    // A thread an earlier writer creates after a downgrade gains no exception at the next upgrade.
    setProfileEnforcement(false);
    const downgraded = await harness.start();
    const late = (await create(harness, "dsh")).thread;
    await stop(downgraded);
    setProfileEnforcement(true);
    const again = await harness.start();
    expect(exceptions(again)).toEqual([{ thread: legacy!, runtime_epoch: 0, source: "thread" }]);
    const starts = harness.native.starts.length;
    expect(await send(harness, late, "held")).toMatchObject({ outcome: "rejected", reason: "denied" });
    expect(harness.native.starts).toHaveLength(starts);
    // Adoption repairs it.
    expect(await harness.fx.client.call(adoption(late))).toMatchObject({ outcome: "accepted", disposition: "applied" });
    expect(header(again, late).data.profile).toEqual({ id: PROFILE, runtimeEpoch: 0 });
    expect(await send(harness, late, "adopted")).toMatchObject({ outcome: "accepted", disposition: "dispatched" });
  });

  test("a malformed or stale profile is an authorization failure, never an exception", async () => {
    h = await profileHarness();
    setProfileEnforcement(false);
    const before = await h.start();
    const malformed = (await create(h, "dsh")).thread;
    const stale = (await create(h, "dsh")).thread;
    const runtime = before.bosund.threads.get(malformed)!;
    runtime.writer.write({ ...header(before, malformed), data: { ...header(before, malformed).data, profile: PROFILE } });
    const other = before.bosund.threads.get(stale)!;
    other.writer.write({ ...header(before, stale), data: { ...header(before, stale).data, profile: { id: PROFILE, runtimeEpoch: 4 } } });
    await stop(before);
    setProfileEnforcement(true);
    const daemon = await h.start();
    expect(exceptions(daemon)).toEqual([]);
    expect(await send(h, malformed, "x")).toMatchObject({ reason: "denied" });
    expect(await send(h, stale, "x")).toMatchObject({ reason: "denied" });
    expect(h.native.starts).toHaveLength(0);
    expect(await h.fx.client.call(adoption(malformed))).toMatchObject({ outcome: "accepted" });
    expect(await send(h, malformed, "repaired")).toMatchObject({ outcome: "accepted" });
  });

  test("a switch away and back voids it", async () => {
    h = await profileHarness();
    setProfileEnforcement(false);
    const before = await h.start();
    const { thread } = await create(h, "dsh");
    await stop(before);
    setProfileEnforcement(true);
    let daemon = await h.start();
    expect(exceptions(daemon)).toHaveLength(1);
    await stop(daemon);
    // An earlier writer switches away and back: the epoch moves on, so the recorded exception no longer applies.
    setProfileEnforcement(false);
    daemon = await h.start();
    expect(await h.fx.client.call(switchBody(thread, "codex", 0))).toMatchObject({ outcome: "accepted" });
    expect(await h.fx.client.call(switchBody(thread, "dsh", 1))).toMatchObject({ outcome: "accepted" });
    await stop(daemon);
    setProfileEnforcement(true);
    daemon = await h.start();
    expect(await send(h, thread, "x")).toMatchObject({ reason: "denied" });
    // An enforcing writer's own switch removes the exception in the switch's write.
    const fresh = await upgradedThread(daemon);
    expect(await h.fx.client.call(switchBody(fresh, "claude", 0))).toMatchObject({ outcome: "accepted" });
    expect(exceptions(daemon).some(row => row.thread === fresh)).toBe(false);
  });

  async function upgradedThread(daemon: Daemon): Promise<string> {
    // Record an exception for a thread directly, as the first start of an enforcing writer would.
    const { thread } = await create(h!, "codex");
    daemon.store.log.db.query("INSERT INTO dsh_legacy_exception VALUES (?, 0, 'thread')").run(thread);
    return thread;
  }

  test("a durable preparation converts with its thread and is removed when abandoned", async () => {
    h = await profileHarness();
    setProfileEnforcement(false);
    let daemon = await h.start();
    const now = Date.now();
    const prepared = (thread: string) => ({ thread, nonce: "n" + thread.slice(-6), runtime: "dsh", project: h!.fx.project.id,
      cwd: h!.fx.dir, model: null, mode: "approval_required" as const, createdAt: now });
    const kept = h.fx.newThread().thread;
    const abandoned = h.fx.newThread().thread;
    daemon.store.prepareThread(prepared(kept));
    daemon.store.prepareThread(prepared(abandoned));
    await stop(daemon);
    setProfileEnforcement(true);
    daemon = await h.start();
    const profiles = daemon.store.profiles!;
    expect(exceptions(daemon).map(row => [row.thread === kept ? "kept" : "abandoned", row.source]).sort())
      .toEqual([["abandoned", "prepare"], ["kept", "prepare"]]);
    expect(profiles.exceptionHolds(kept, { runtime: "dsh" })).toBe(false);
    daemon.store.rejectThreadPrepare(daemon.store.preparedThread(abandoned)!, "unavailable");
    expect(profiles.preparedException(abandoned)).toBe(false);
    daemon.store.atomic(() => profiles.convertPrepared(kept));
    expect(profiles.exceptionHolds(kept, { runtime: "dsh" })).toBe(true);
    expect(profiles.exceptionHolds(kept, { runtime: "dsh", runtimeEpoch: 1 })).toBe(false);
    expect(profiles.exceptionHolds(kept, { runtime: "dsh", profile: { id: PROFILE, runtimeEpoch: 3 } })).toBe(false);
  });
});

test("a signed DSH create prepared before upgrade completes after restart with its original exception", async () => {
  h = await profileHarness({ signedRelay: true });
  const { fx } = h;
  setProfileEnforcement(false);
  const first = await h.start();
  const body = createBody(h, "dsh");
  const receiver = first.bosund as unknown as { onMessage(msg: RelayMessage): void };
  const receive = receiver.onMessage.bind(receiver);
  let dropped = false;
  const fault = spyOn(receiver, "onMessage").mockImplementation(msg => {
    if (msg.t === "granted" && msg.scope === body.thread && msg.to === fx.machine.device) dropped = true;
    else receive(msg);
  });
  const id = await fx.client.command(body);
  await until(() => dropped, 3000, "self-grant accepted with ACK lost");
  expect(first.store.preparedThread(body.thread)).toMatchObject({ nonce: body.nonce, runtime: "dsh" });
  expect(first.store.thread(body.thread)).toBeNull();
  await stop(first);
  fault.mockRestore();

  setProfileEnforcement(true);
  const restarted = await h.start();
  expect(await fx.client.result(id)).toMatchObject({ outcome: "accepted", thread: body.thread });
  expect(restarted.store.preparedThread(body.thread)).toBeNull();
  expect(header(restarted, body.thread).data).not.toHaveProperty("profile");
  expect(exceptions(restarted)).toEqual([{ thread: body.thread, runtime_epoch: 0, source: "thread" }]);
  await fx.follow(body.thread);
  expect(await send(h, body.thread, "Continue")).toMatchObject({ outcome: "accepted", disposition: "dispatched" });
});

describe("adoption", () => {
  test("precedence: stale runtime, then a different profile, then the operator setting", async () => {
    const { harness, threads: [thread], daemon } = await upgraded();
    const call = (body: Record<string, unknown>) => harness.fx.client.call(body);
    expect(await call(adoption(thread!, { expectedRuntimeEpoch: 1, profile: "agy_native_default" }))).toMatchObject({ reason: "stale_runtime" });
    expect(await call(adoption(thread!, { expectedRuntime: "codex", profile: "agy_native_default" }))).toMatchObject({ reason: "stale_runtime" });
    expect(await call(adoption(thread!, { profile: "agy_native_default" }))).toMatchObject({ reason: "unsupported_setting" });
    // A settings save never doubles as adoption.
    expect(await call(adoption(thread!, { model: null }))).toMatchObject({ reason: "unsupported_setting" });
    const { expectedRuntimeEpoch: _epoch, ...noEpoch } = adoption(thread!);
    expect(await call(noEpoch)).toMatchObject({ reason: "unsupported_setting" });
    await stop(daemon);
    const disabled = await harness.start({ nativeProfiles: false });
    expect(await call(adoption(thread!, { expectedRuntimeEpoch: 1 }))).toMatchObject({ reason: "stale_runtime" });
    expect(await call(adoption(thread!, { profile: "agy_native_default" }))).toMatchObject({ reason: "unsupported_setting" });
    expect(await call(adoption(thread!))).toMatchObject({ reason: "runtime_unavailable" });
    expect(header(disabled, thread!).data).not.toHaveProperty("profile");
  });

  test("records consent only, is accepted while a turn runs, and needs a device-list checkpoint", async () => {
    const { harness, threads: [thread], daemon } = await upgraded(1, { signedRelay: true });
    harness.native.hold = true;
    expect(await send(harness, thread!, "long turn")).toMatchObject({ outcome: "accepted", disposition: "dispatched" });
    const opens = harness.native.opens.length;
    const missing = await unsignedCheckpoint(harness, adoption(thread!));
    expect(missing).toMatchObject({ outcome: "rejected", reason: "missing_checkpoint" });
    expect(header(daemon, thread!).data).not.toHaveProperty("profile");
    // A profile-free settings change keeps working without the sensitive-operation checkpoint.
    expect(await unsignedCheckpoint(harness, { op: "thread_settings", thread: thread!, model: null })).toMatchObject({ outcome: "accepted" });
    expect(await harness.fx.client.call(adoption(thread!))).toMatchObject({ outcome: "accepted", disposition: "applied" });
    expect(header(daemon, thread!).data.profile).toEqual({ id: PROFILE, runtimeEpoch: 0 });
    expect(exceptions(daemon)).toEqual([]);
    expect(harness.native.opens).toHaveLength(opens);
    expect(harness.native.starts).toHaveLength(1);
    expect(daemon.bosund.threads.get(thread!)!.activeRun).not.toBeNull();
    harness.native.release();
  });
});

/** Send a command whose body has no device-list checkpoint. */
async function unsignedCheckpoint(harness: ProfileHarness, body: Record<string, unknown>) {
  const { client, machine } = harness.fx;
  const id = `cmd_${crypto.randomUUID()}`;
  const head = { v: 0, t: "cmd", id, to: machine.device, from: client.keys.device, nonce: b64u(crypto.getRandomValues(new Uint8Array(24))) };
  const ct = sealBox(machine.box.publicKey, canonicalBytes(body));
  const sig = ed25519Sign(client.keys.sign.seed, sha256(canonicalBytes(head), ct));
  (client as unknown as { outstanding: Map<string, string> }).outstanding.set(id, body.op as string);
  client.ws!.send(JSON.stringify({ ...head, ct: b64u(ct), sig: b64u(sig) }));
  return client.result(id);
}

describe("gate", () => {
  /** Make a running thread unauthorized the way an earlier writer's header write would. */
  const revoke = (daemon: Daemon, thread: string) => {
    const runtime = daemon.bosund.threads.get(thread)!;
    const current = header(daemon, thread);
    runtime.writer.write({ ...current, data: { ...current.data, profile: PROFILE } });
  };
  const refusedRun = (daemon: Daemon, thread: string) =>
    daemon.store.items(thread, "run", "failed").find(run => (run.data.failure as { class?: string } | undefined)?.class === "permission_error");

  test("before a cached adapter is reused", async () => {
    const { harness, threads: [thread], daemon } = await upgraded();
    expect(await send(harness, thread!, "opens the adapter")).toMatchObject({ outcome: "accepted" });
    expect(daemon.bosund.threads.get(thread!)!.currentAdapter).not.toBeNull();
    revoke(daemon, thread!);
    expect(await send(harness, thread!, "cached")).toMatchObject({ outcome: "rejected", reason: "denied" });
    expect(harness.native.starts).toHaveLength(1);
  });

  test("at the native submission after the adapter opened", async () => {
    const { harness, threads: [thread], daemon } = await upgraded();
    harness.native.afterOpen = opened => { if (opened === thread) revoke(daemon, thread!); };
    const result = await send(harness, thread!, "refused at submission");
    expect(result).toMatchObject({ outcome: "rejected", reason: "denied" });
    expect(harness.native.opens).toHaveLength(1);
    expect(harness.native.starts).toHaveLength(0);
    const held = daemon.store.items(thread!, "user_message", "pending");
    expect(held).toHaveLength(1);
    expect(held[0]!.data.dispatch).toMatchObject({ state: "refused", reason: "denied" });
    expect(refusedRun(daemon, thread!)?.data.failure).toMatchObject({ message: "This thread has no authorized execution profile" });
  });

  test("at queue promotion, steer and the next queued turn; the queue stays held", async () => {
    const { harness, threads: [thread], daemon } = await upgraded();
    harness.native.hold = true;
    const first = await send(harness, thread!, "running");
    expect(first).toMatchObject({ disposition: "dispatched" });
    const queued = await harness.fx.client.call({ op: "send", thread: thread!, text: "queued", delivery: "queue" });
    expect(queued).toMatchObject({ disposition: "queued" });
    revoke(daemon, thread!);
    expect(await harness.fx.client.call({ op: "send", thread: thread!, text: "steer", delivery: "steer", expectedRun: first.run }))
      .toMatchObject({ outcome: "rejected", reason: "denied" });
    expect(await harness.fx.client.call({ op: "queue_edit", thread: thread!, queuedItem: queued.item, promote: true, expectedRun: first.run }))
      .toMatchObject({ outcome: "rejected", reason: "denied" });
    expect(harness.native.steers).toEqual([]);
    expect(daemon.store.item(thread!, queued.item!)?.status).toBe("pending");
    harness.native.release();
    await until(() => (daemon.store.item(thread!, queued.item!)?.data.dispatch as { state?: string } | undefined)?.state === "refused",
      3000, "held queue");
    expect(harness.native.starts).toHaveLength(1);
    expect(daemon.store.item(thread!, queued.item!)?.status).toBe("pending");
  });

  test("a refused steer keeps its message held in the queue beside a failed run, as a refused prompt does", async () => {
    const { harness, threads: [thread], daemon } = await upgraded();
    harness.native.hold = true;
    const first = await send(harness, thread!, "running");
    const queued = await harness.fx.client.call({ op: "send", thread: thread!, text: "queued", delivery: "queue" });
    revoke(daemon, thread!);
    const steer = await harness.fx.client.call({ op: "send", thread: thread!, text: "steer", delivery: "steer", expectedRun: first.run });
    expect(steer).toMatchObject({ outcome: "rejected", reason: "denied" });
    const saved = daemon.store.items(thread!, "user_message").find(item => item.data.text === "steer");
    expect(saved).toMatchObject({ status: "pending", data: { delivery: "queue", dispatch: { state: "refused", reason: "denied" } } });
    const refused = () => daemon.store.items(thread!, "run", "failed")
      .filter(run => (run.data.failure as { class?: string } | undefined)?.class === "permission_error");
    expect(refused()).toHaveLength(1);
    // A promoted queued message refused the same way stays queued, held, with its own failed run.
    expect(await harness.fx.client.call({ op: "queue_edit", thread: thread!, queuedItem: queued.item, promote: true, expectedRun: first.run }))
      .toMatchObject({ outcome: "rejected", reason: "denied" });
    expect(daemon.store.item(thread!, queued.item!)).toMatchObject({ status: "pending", data: { dispatch: { state: "refused", reason: "denied" } } });
    expect(refused()).toHaveLength(2);
    expect(harness.native.steers).toEqual([]);
    harness.native.release();
  });

  test("at a session restart and after a daemon restart", async () => {
    const { harness, threads: [thread], daemon } = await upgraded();
    expect(await send(harness, thread!, "first")).toMatchObject({ outcome: "accepted" });
    revoke(daemon, thread!);
    expect(await harness.fx.client.call({ op: "session_restart", thread: thread! })).toMatchObject({ outcome: "rejected", reason: "denied" });
    expect(daemon.store.sessionReplacement(thread!)).toBeNull();
    await stop(daemon);
    const restarted = await harness.start();
    expect(await send(harness, thread!, "after restart")).toMatchObject({ outcome: "rejected", reason: "denied" });
    expect(harness.native.starts).toHaveLength(1);
    expect(await harness.fx.client.call(adoption(thread!))).toMatchObject({ outcome: "accepted" });
    expect(await send(harness, thread!, "repaired")).toMatchObject({ outcome: "accepted", disposition: "dispatched" });
    expect(restarted.store.items(thread!, "run", "completed").length).toBeGreaterThan(0);
  });

  test("off: the same header writes change nothing", async () => {
    h = await profileHarness();
    setProfileEnforcement(false);
    const daemon = await h.start();
    const { thread } = await create(h, "dsh");
    expect(await send(h, thread, "first")).toMatchObject({ outcome: "accepted" });
    revoke(daemon, thread);
    expect(await send(h, thread, "cached")).toMatchObject({ outcome: "accepted", disposition: "dispatched" });
    expect(exceptions(daemon)).toEqual([]);
  });
});

describe("operator setting", () => {
  test("reads true, false or a list once, and an unreadable value disables every profile", () => {
    const row = RUNTIME_ROWS.find(runtime => runtime.id === "dsh")!;
    expect(advertisedProfiles(row, profileMachine(undefined))).toEqual([PROFILE]);
    expect(advertisedProfiles(row, profileMachine(true))).toEqual([PROFILE]);
    expect(advertisedProfiles(row, profileMachine([PROFILE]))).toEqual([PROFILE]);
    expect(advertisedProfiles(row, profileMachine([]))).toEqual([]);
    expect(advertisedProfiles(row, profileMachine(false))).toEqual([]);
    expect(advertisedProfiles(row, profileMachine("yes"))).toEqual([]);
    expect(advertisedProfiles(row, profileMachine([1]))).toEqual([]);
    expect(advertisedProfiles({ ...row, login: "logged_out" }, profileMachine(true))).toEqual([]);
    expect(advertisedProfiles(RUNTIME_ROWS.find(runtime => runtime.id === "codex")!, profileMachine(true))).toEqual([]);
  });

  test("disabled profiles refuse creation, switch and prompts, also for exception threads", async () => {
    const { harness, threads: [legacy], daemon } = await upgraded();
    const profiled = (await create(harness, "dsh", { profile: PROFILE })).thread;
    const codex = (await create(harness, "codex")).thread;
    await stop(daemon);
    const disabled = await harness.start({ nativeProfiles: false });
    const call = (body: Record<string, unknown>) => harness.fx.client.call(body);
    expect(await call(createBody(harness, "dsh", { profile: PROFILE }))).toMatchObject({ reason: "runtime_unavailable" });
    expect(await call(switchBody(codex, "dsh", 0, { profile: PROFILE }))).toMatchObject({ reason: "runtime_unavailable" });
    expect(await send(harness, legacy!, "x")).toMatchObject({ reason: "runtime_unavailable" });
    expect(await send(harness, profiled, "x")).toMatchObject({ reason: "runtime_unavailable" });
    expect(await send(harness, codex, "codex still runs")).toMatchObject({ outcome: "accepted" });
    expect(harness.native.starts.map(start => start.native.split("-")[0])).toEqual(["codex"]);
    expect(disabled.store.items(profiled, "user_message")).toHaveLength(0);
  });

  test("a restart with the profile disabled holds the queue that the shutdown left", async () => {
    h = await profileHarness();
    setProfileEnforcement(true);
    const daemon = await h.start();
    const { thread } = await create(h, "dsh", { profile: PROFILE });
    h.native.hold = true;
    expect(await send(h, thread, "in flight")).toMatchObject({ disposition: "dispatched" });
    const queued = await h.fx.client.call({ op: "send", thread, text: "waits", delivery: "queue" });
    expect(queued).toMatchObject({ disposition: "queued" });
    await stop(daemon);
    const restarted = await h.start({ nativeProfiles: false });
    await until(() => (restarted.store.item(thread, queued.item!)?.data.dispatch as { state?: string } | undefined)?.state === "refused",
      3000, "held after restart");
    expect(restarted.store.item(thread, queued.item!)).toMatchObject({ status: "pending",
      data: { dispatch: { state: "refused", reason: "runtime_unavailable" } } });
    expect(h.native.starts).toHaveLength(1);
    const refused = restarted.store.items(thread, "run", "failed").map(run => run.data.failure as { message?: string });
    expect(refused).toContainEqual(expect.objectContaining({ message: "Native execution profiles are disabled on this machine" }));
  });
});

describe("inventory", () => {
  const published = (daemon: Daemon) => {
    const publisher = (daemon.bosund as unknown as { inventory: { body(at: number): { runtimes?: Record<string, unknown>[] } } }).inventory;
    return publisher.body(Date.now()).runtimes;
  };

  test.each([false, true])("runtime rows advertise profiles only while enforced (%p)", async enforced => {
    h = await profileHarness();
    setProfileEnforcement(enforced);
    const daemon = await h.start();
    await until(() => published(daemon) !== undefined, 3000, "runtime inventory");
    const rows = published(daemon)!;
    const dsh = rows.find(row => row.id === "dsh")!;
    if (enforced) expect(dsh.profiles).toEqual([PROFILE]);
    else expect(rows.every(row => !Object.hasOwn(row, "profiles"))).toBe(true);
    expect(rows.find(row => row.id === "codex")).not.toHaveProperty("profiles");
  });
});

test("records refused by the gate are never written as delivered user messages", async () => {
  const { harness, threads: [thread], daemon } = await upgraded();
  const current = header(daemon, thread!);
  daemon.bosund.threads.get(thread!)!.writer.write({ ...current, data: { ...current.data, profile: null } });
  expect(await send(harness, thread!, "x")).toMatchObject({ reason: "denied" });
  const delivered: RecordBody[] = daemon.store.items(thread!, "user_message", "completed");
  expect(delivered).toHaveLength(0);
});
