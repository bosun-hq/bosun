import { afterEach, expect, test } from "bun:test";
import { sealBlob } from "@bosun/crypto";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
  accountSigner, addEntry, createDevice, DeviceList, joinRequest, PairMailbox, PairSocket, restoreAccount, threadKey,
  WebSocketRendezvous, type DeviceIdentity,
} from "@bosun/identity";
import { b64u, buildRecord, genesisHash, relayAuthResponse, resultCommandId } from "@bosun/protocol";
import { FakeRuntimeAdapter } from "../../apps/bosund/src/adapters/fake";
import { Bosund } from "../../apps/bosund/src/bosund";
import { descriptors } from "../../apps/bosund/src/runtimes/registry";
import { main as bosunCli } from "../../apps/bosund/src/cli";
import { bosunPaths } from "../../apps/bosund/src/config";
import { SqliteEventLog } from "../../apps/bosund/src/eventlog";
import { loadMachineKey, MachineIdentity, pairedRelay, pinAccount, pinnedAccount } from "../../apps/bosund/src/identity";
import type { RuntimeInventory } from "../../apps/bosund/src/inventory/types";
import { connectLocalPairing, localPairDirectory, startLocalPairing } from "../../apps/bosund/src/local-pair";
import { LocalAccountAttachment } from "../../apps/bosund/src/local-account-upgrade";
import { LOCAL_RELAY_URL, LocalRelayBroker, localRelayRpc } from "../../apps/bosund/src/local-relay";
import { RuntimePreferences } from "../../apps/bosund/src/machine-settings";
import { FileProjectRegistry, projectsPath, StaticProjectRegistry } from "../../apps/bosund/src/projects/index";
import { DaemonStore } from "../../apps/bosund/src/store";
import { LiveSession } from "../../apps/client/src/data/live-session";
import type { CachedStoreBridge } from "../../apps/client/src/data/cached";
import type { DataSource } from "../../apps/client/src/data/source";
import { ComposerDraftJournal } from "../../apps/client/src/data/composer-draft-journal";
import type { ProjectionStore } from "../../apps/client/src/data/record-projection";
import type { DataEvent } from "../../apps/client/src/data/types";
import { EnrollmentFailure, enrollmentError, type JoinNotice, type VerifiedEnrollment } from "../../apps/client/src/enrollment/adapter";
import { createIsolatedLocalModeStore, openNativeLocalSession } from "../../apps/client/src/enrollment/local-session";
import { desktopEnrollment } from "../../apps/client/src/enrollment/desktop";
import { verifiedList } from "../../apps/client/src/enrollment/joined-device";
import { provisioningRelay } from "../../apps/client/src/enrollment/provisioning-relay";
import { ClientIdentity, relayRevocationSlot } from "../../apps/client/src/identity";
import { emailSignIn, sessionCookie, testAccountAuth, webRequests } from "../../apps/api/src/access-fixture";
import { initializeRecoveryCheckpointLedger } from "../../apps/api/src/recovery-checkpoints";
import { startRelay } from "../../apps/api/src/server";
import { accountLoginMethodsPort } from "../../apps/client/src/enrollment/login-methods-port";
import { hostAccount } from "../../apps/client/src/ui/settings/account-host";
import { testFrameReplayStore } from "../../packages/identity/src/frame-replay.fixture";
import { unixBridgeFor } from "./local-relay-bridge.fixture";

const email = "desktop-enrollment@example.test";
// One step of enrollment over a real relay and daemons; a slower Mac needs more than 5 s for the heaviest steps.
const signal = () => AbortSignal.timeout(15_000);
let cleanupRegistration: (() => Promise<void>) | undefined;

afterEach(async () => {
  const cleanup = cleanupRegistration;
  cleanupRegistration = undefined;
  await cleanup?.();
});

async function signedResult<T>(operation: Promise<T>, name: string, deadline: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`Timed out waiting for signed ${name}`)),
        Math.min(5_000, Math.max(0, deadline - Date.now())));
    });
    return await Promise.race([operation, timeout]);
  } finally { clearTimeout(timer); }
}

/**
 * `untouched`: the client's own headers reach the service as they are (no Origin is set or replaced by the harness); this needs `realOrigin`,
 * so the service's configured origin is the one the client sends. `recovery`: the service can rotate recovery codes.
 */
function fixture(realOrigin = false, prepareSignOut?: () => Promise<void>, options: { untouched?: boolean; recovery?: boolean; push?: boolean; localUpgrade?: boolean; replayProjection?: boolean } = {}) {
  const auth = testAccountAuth("open");
  let port: number | undefined;
  if (realOrigin) {
    const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(null) });
    port = probe.port!;
    void probe.stop(true);
    auth.options.origin = `http://127.0.0.1:${port}`;
  }
  let clockOffset = 0;
  const recoveryDir = options.recovery ? mkdtempSync(join(tmpdir(), "bosun-desktop-recovery-")) : undefined;
  if (recoveryDir) initializeRecoveryCheckpointLedger(join(recoveryDir, "independent-checkpoint"));
  // Bind the exact address used by the client. On macOS an independent IPv4 loopback
  // listener can own the same numeric port as Bun's default bind and receive the OTP POST.
  const relay = startRelay({ hostname: "127.0.0.1", dbPath: ":memory:", accountAuth: auth.options,
    pageSize: 1, now: () => Date.now() + clockOffset, ...(port !== undefined && { port }),
    ...(options.push && {
      push: {
        capabilities: { apns: true, fcm: true, web: false },
        deliver: async () => "accepted" as const,
      },
    }),
    ...(recoveryDir && { recoveryCheckpointPath: join(recoveryDir, "independent-checkpoint") }) });
  const endpoint = `ws://127.0.0.1:${relay.port}/ws`;
  const cleanup = new Set<() => void>();
  const request = (url: string, init?: RequestInit) => {
    if (options.untouched) return fetch(url, init);
    const headers = new Headers(init?.headers);
    if (headers.has("Origin")) headers.set("Origin", auth.options.origin);
    return fetch(url, { ...init, headers });
  };
  const network = provisioningRelay(endpoint, request);

  function desktop(networkForDevice = network, local?: Parameters<typeof desktopEnrollment>[0]["local"], cache?: CachedStoreBridge) {
    const credentials = new Map<string, string>();
    const settings = new Map<string, unknown>();
    const resets = { count: 0 };
    const purge = { fail: false, count: 0 };
    const cachedThreads: unknown[] = [];
    const acceptFrame = testFrameReplayStore();
    // Exercise actual record replay when isolation checks need non-empty histories.
    // Keep using one projection across mounts until the client purges its account.
    const makeProjection = () => options.replayProjection ? createIsolatedLocalModeStore({
      async getSetting(_account, key) { return settings.get(key) ?? null; },
      async setSetting(_account, key, value) { settings.set(key, value); },
    }, "fixture:") : undefined;
    let projection = makeProjection();
    const stores: Parameters<typeof desktopEnrollment>[0]["stores"] = {
      secureStore: {
        async get(key: string) { return credentials.get(key) ?? null; },
        async set(key: string, value: string) { credentials.set(key, value); },
        async delete(key: string) { credentials.delete(key); },
      },
      localStore: {
        async bindAccount(account: string) {
          const owner = settings.get("projection-account-v0");
          if (owner && owner !== account) return false;
          settings.set("projection-account-v0", account);
          return true;
        },
        async purgeAccount(_account, _discardDrafts, replacement) {
          purge.count++;
          if (purge.fail) throw new Error("fixture purge failure");
          cachedThreads.length = 0;
          projection = makeProjection();
          settings.delete("projection-account-v0");
          if (replacement) {
            settings.delete("device-identity-v0");
            settings.set("projection-account-v0", replacement);
          }
        },
        async getSetting(_scope: null, key: string) { return settings.get(key) ?? null; },
        async setSetting(_scope: null, key: string, value: unknown) { settings.set(key, value); },
        async resetUnreadable() { resets.count++; },
        async acceptFrame(thread, author, boot, n, at, now) { return acceptFrame({ thread, author, boot, n, at, now }); },
      },
    };
    const store: ProjectionStore = {
      async applyProjection() {},
      async listThreads() { return cachedThreads; },
      async threadState() { return { cursors: [] }; },
      async timeline() { return []; },
      async timelineAfter() { return []; },
      async timelineAround() { return null; },
      async search() { return []; },
      async searchThread() { return []; },
    };
    const mounted: ClientIdentity[] = [];
    const adapter = (resetLocalDevice?: () => Promise<void>) => desktopEnrollment({
      relay: networkForDevice, stores, localUpgrade: options.localUpgrade ?? false, ...(local && { local }),
      ...(cache && { cache: { ...store, ...cache } }),
      ...(resetLocalDevice && { resetLocalDevice }),
      async mount(identity, onJoinAnnouncement, _signal, guard) {
        const live = new LiveSession({ identity, store: guard(projection ?? store), url: endpoint, allowInsecureLoopback: true, onJoinAnnouncement });
        mounted.push(identity);
        live.start();
        const close = () => { live.stop(); cleanup.delete(close); };
        cleanup.add(close);
        return { source: live.source, close, ...(prepareSignOut && { prepareSignOut }) };
      },
    });
    async function signIn(user = email) {
      const used = adapter();
      await used.sendSignInCode!(user, signal());
      return used.signIn(signal(), { email: user, otp: auth.sent.get(user)! });
    }
    return { adapter, signIn, mounted, settings, resets, credentials, purge, cachedThreads, stores };
  }

  async function first(local?: Parameters<typeof desktopEnrollment>[0]["local"], user = email) {
    const machine = desktop(network, local);
    const attempt = await machine.signIn(user);
    if (attempt.kind !== "first") throw new Error("Expected an unbound account");
    const draft = await attempt.prepare(signal());
    const groups = draft.revealRecoveryCode();
    const group = groups[draft.challengeGroup - 1]!;
    await expect(draft.confirm(group === "0000" ? "1111" : "0000", signal())).rejects.toMatchObject({ code: "recovery_group" });
    expect(machine.mounted).toHaveLength(0);
    const account = await draft.confirm(group, signal());
    attempt.close();
    await until(() => machine.mounted[0]?.status === "ready");
    return { account, device: machine, code: groups.join("-") };
  }

  async function machineWithThread(account: string, code: string) {
    const root = restoreAccount(code);
    const writer = createDevice("machine");
    const recovery = await network.connect(account, root, signal());
    let list: DeviceList;
    try {
      const page = await recovery.devices(account, 0);
      list = DeviceList.verify(page.entries, { account });
      const add = addEntry(list, accountSigner(root), joinRequest(writer, account), Date.now());
      await recovery.append(add);
      list.append(add);
    } finally { recovery.close(); }
    const thread = threadKey({ list, writer });
    const device = await network.connect(account, writer, signal());
    try { for (const grant of thread.grants) await device.grant(grant); }
    finally { device.close(); }
    const record = buildRecord({
      thread: thread.thread.thread, epoch: 0, seq: 1, prev: genesisHash(),
      body: { item: "first", kind: "assistant_message", ts: 1, status: "completed", data: { text: "fixture history" } },
      threadKey: { id: thread.key.key, key: thread.key.secret },
      writer: { deviceId: writer.device, signingSeed: writer.sign.seed },
    });
    const socket = await signedSocket(endpoint, account, writer);
    try {
      socket.send(record.envelope);
      const abort = signal();
      let reply;
      do { reply = await socket.receive(abort); } while (reply.t === "presence" || reply.t === "mailbox_end");
      expect(reply).toMatchObject({ t: "appended" });
    } finally { socket.close(); }
    return record.envelope;
  }

  return {
    relay, endpoint, network, request, auth, desktop, first, machineWithThread,
    advance(ms: number) { clockOffset += ms; },
    async close() {
      for (const close of cleanup) close();
      await relay.stop();
      if (recoveryDir) rmSync(recoveryDir, { recursive: true, force: true });
    },
  };
}

test("a paired cold start opens read-only history before relay verification and unlocks after reconnect", async () => {
  const f = fixture();
  let networkAllowed = true;
  const startup: string[] = [];
  const relay = {
    ...f.network,
    async connect(...args: Parameters<typeof f.network.connect>) {
      startup.push("connect");
      if (!networkAllowed) throw new EnrollmentFailure("network");
      return f.network.connect(...args);
    },
  };
  const rows = [{ threadId: "cached-thread", itemId: "message", epoch: 0, seq: 1,
    item: { kind: "assistant", md: "Already verified locally" } }];
  const cache: CachedStoreBridge = {
    async listThreads() {
      return [{ id: "cached-thread", machineId: "fixture-machine", projectId: null, header: { title: "Cached thread" }, archived: false }];
    },
    async timeline() { return rows; },
    async timelineAfter() { return []; },
    async timelineAround() { return null; },
    async search() { return []; },
    async searchThread() { return []; },
  };
  try {
    const first = await f.first();
    const second = f.desktop(relay, undefined, cache);
    const signIn = await second.signIn();
    if (signIn.kind !== "existing") throw new Error("Expected an existing account");
    const joined = await signIn.recover(first.code, signal());
    joined.close();
    signIn.close();
    // Simulate a legacy v13/rc3 cache with no owner marker yet: offline cold start binds the owner first.
    second.settings.delete("projection-account-v0");
    networkAllowed = false;
    startup.length = 0;
    const shown = Promise.withResolvers<DataSource>();
    const reconnecting = second.adapter().resume(signal(), source => {
      startup.push("cache");
      expect(second.settings.get("projection-account-v0")).toBe(joined.accountLabel);
      shown.resolve(source);
    });
    // Also observe an early rejection, so the regression fails at the original relay gate.
    const cached = await Promise.race([shown.promise, reconnecting.then(() => { throw new Error("Expected cached startup"); })]);
    expect(cached.readOnly).toBe(true);
    expect(cached.accountId).toBe(joined.accountLabel);
    expect(cached.connection()).toBe("offline");
    expect(await cached.threads()).toMatchObject([{ id: "cached-thread", title: "Cached thread" }]);
    expect(await cached.timeline("cached-thread", 10)).toMatchObject([{ item: { md: "Already verified locally" } }]);
    await expect(cached.sendMessage("cached-thread", "must not leave")).rejects.toThrow("read-only");
    expect(startup).toEqual(["cache", "connect"]);
    expect(second.mounted).toHaveLength(1);

    networkAllowed = true;
    const resumed = await reconnecting;
    expect(resumed?.deviceLabel).toBe(joined.deviceLabel);
    expect(resumed?.source.readOnly).not.toBe(true);
    await expect(cached.threads()).rejects.toThrow("Enrollment is closed");
    resumed?.close();
  } finally { await f.close(); }
});

test.each(["live", "cold", "first device"] as const)("offline startup refuses cache after revocation on %s", async (when) => {
  const f = fixture();
  let networkAllowed = true;
  const relay = {
    ...f.network,
    connect(...args: Parameters<typeof f.network.connect>) {
      if (!networkAllowed) return Promise.reject(new EnrollmentFailure("network"));
      return f.network.connect(...args);
    },
  };
  const cache: CachedStoreBridge = {
    async listThreads() { return []; },
    async timeline() { return []; },
    async timelineAfter() { return []; },
    async timelineAround() { return null; },
    async search() { return []; },
    async searchThread() { return []; },
  };
  try {
    const first = await f.first();
    const phone = f.desktop(relay, undefined, cache);
    const signIn = await phone.signIn();
    if (signIn.kind !== "existing") throw new Error("Expected an existing account");
    const joined = await signIn.recover(first.code, signal());
    signIn.close();
    await until(() => phone.mounted[0]?.status === "ready");
    if (when === "cold") joined.close();
    const target = when === "first device" ? first.account : joined;
    const targetClient = when === "first device" ? first.device : phone;
    const sponsor = when === "first device" ? joined : first.account;
    const details = sponsor.details!;
    await until(() => details.roster().some(entry => entry.device === target.deviceLabel));
    await details.removeDevice({ account: sponsor.accountLabel, device: target.deviceLabel });

    if (when !== "cold") {
      await until(() => targetClient.settings.get(relayRevocationSlot(target.deviceLabel)) === "revoked");
      target.close();
    } else {
      networkAllowed = false;
      const shown = Promise.withResolvers<DataSource>();
      const reconnecting = phone.adapter().resume(signal(), shown.resolve);
      const revoked = reconnecting.catch(error => error);
      const cached = await Promise.race([shown.promise, reconnecting.then(() => { throw new Error("Expected cached startup"); })]);
      await expect(cached.sendMessage("cached-thread", "must not leave")).rejects.toThrow("read-only");
      expect(phone.mounted).toHaveLength(1);
      networkAllowed = true;
      expect(await revoked).toMatchObject({ code: "revoked_device" });
      await expect(cached.threads()).rejects.toThrow("Enrollment is closed");
    }

    networkAllowed = false;
    let reopened = false;
    await expect(targetClient.adapter().resume(signal(), () => { reopened = true; })).rejects.toMatchObject({ code: "revoked_device" });
    expect(reopened).toBe(false);
    expect(targetClient.mounted).toHaveLength(1);
  } finally { await f.close(); }
});

test("offline cold start refuses cached history while confirmed account replacement is pending", async () => {
  const f = fixture();
  let networkAllowed = true;
  let blockBind = false;
  const relay = {
    ...f.network,
    async signIn(...args: Parameters<typeof f.network.signIn>) {
      const binding = await f.network.signIn(...args);
      return {
        ...binding,
        bind(...bindArgs: Parameters<typeof binding.bind>) {
          if (blockBind) return Promise.reject(new EnrollmentFailure("network"));
          return binding.bind(...bindArgs);
        },
      };
    },
    connect(...args: Parameters<typeof f.network.connect>) {
      if (!networkAllowed) return Promise.reject(new EnrollmentFailure("network"));
      return f.network.connect(...args);
    },
  };
  const cache: CachedStoreBridge = {
    async listThreads() {
      return [{ id: "previous-account-thread", machineId: "fixture-machine", projectId: null, header: { title: "Previous account history" }, archived: false }];
    },
    async timeline() {
      return [{ threadId: "previous-account-thread", itemId: "message", epoch: 0, seq: 1,
        item: { kind: "assistant", md: "Must never leak after account replacement" } }];
    },
    async timelineAfter() { return []; },
    async timelineAround() { return null; },
    async search() { return []; },
    async searchThread() { return []; },
  };
  try {
    const first = await f.first();
    const phone = f.desktop(relay, undefined, cache);
    const signIn = await phone.signIn();
    if (signIn.kind !== "existing") throw new Error("Expected an existing account");
    const joined = await signIn.recover(first.code, signal());
    joined.close();
    signIn.close();

    // 1. Confirmed replacement interrupted before server bind (step = "confirmed"): old identity is still present.
    const nextEmail = "replacement-offline-cold@example.test";
    const attempt = await phone.signIn(nextEmail);
    if (attempt.kind !== "first") throw new Error("Expected a new account");
    expect(attempt.completeAutomatically).toBeUndefined();
    const draft = await attempt.prepare(signal());
    expect(draft.replacesLocalData).toBe(true);
    const groups = draft.revealRecoveryCode();
    blockBind = true;
    await expect(draft.confirm(groups[draft.challengeGroup - 1]!, signal())).rejects.toMatchObject({ code: "network" });
    attempt.close();
    blockBind = false;

    networkAllowed = false;
    let leaked = false;
    await expect(phone.adapter().resume(signal(), () => { leaked = true; })).rejects.toMatchObject({ code: "replacement_pending" });
    expect(leaked).toBe(false);
    expect(phone.mounted).toHaveLength(1);

    // 2. Replacement advances to "bound" and fails during purgeAccount: old identity & cache are still present.
    networkAllowed = true;
    phone.purge.fail = true;
    await expect(phone.signIn(nextEmail)).rejects.toThrow("fixture purge failure");
    networkAllowed = false;
    await expect(phone.adapter().resume(signal(), () => { leaked = true; })).rejects.toMatchObject({ code: "replacement_pending" });
    expect(leaked).toBe(false);
    expect(phone.mounted).toHaveLength(1);

    // 3. Replacement purges and reserves the new owner, then crashes before installing the new identity.
    networkAllowed = true;
    phone.purge.fail = false;
    const del = phone.credentials.delete.bind(phone.credentials);
    let interrupted = false;
    phone.credentials.delete = (key: string) => {
      if (!interrupted && key === "device-signing-key") {
        interrupted = true;
        throw new Error("fixture interrupted replacement");
      }
      return del(key);
    };
    await expect(phone.signIn(nextEmail)).rejects.toThrow("fixture interrupted replacement");
    phone.credentials.delete = del;
    expect(interrupted).toBe(true);

    networkAllowed = false;
    await expect(phone.adapter().resume(signal(), () => { leaked = true; })).rejects.toMatchObject({ code: "replacement_pending" });
    expect(leaked).toBe(false);
    expect(phone.mounted).toHaveLength(1);

    // 4. Online sign-in as the replacement account completes cleanly.
    networkAllowed = true;
    const replaced = await phone.signIn(nextEmail);
    expect(replaced).toMatchObject({ kind: "verified" });
    expect(phone.mounted).toHaveLength(2);
    replaced.close();
  } finally { await f.close(); }
});

test("offline cold start refuses cached history when the store belongs to a different account", async () => {
  const f = fixture();
  let networkAllowed = true;
  const relay = {
    ...f.network,
    connect(...args: Parameters<typeof f.network.connect>) {
      if (!networkAllowed) return Promise.reject(new EnrollmentFailure("network"));
      return f.network.connect(...args);
    },
  };
  const cache: CachedStoreBridge = {
    async listThreads() {
      return [{ id: "other-account-thread", machineId: "fixture-machine", projectId: null, header: { title: "Other account" }, archived: false }];
    },
    async timeline() { return []; },
    async timelineAfter() { return []; },
    async timelineAround() { return null; },
    async search() { return []; },
    async searchThread() { return []; },
  };
  try {
    const first = await f.first();
    const other = await f.first(undefined, "other-owner-offline@example.test");
    const phone = f.desktop(relay, undefined, cache);
    const signIn = await phone.signIn();
    if (signIn.kind !== "existing") throw new Error("Expected an existing account");
    const joined = await signIn.recover(first.code, signal());
    joined.close();
    signIn.close();

    phone.settings.set("projection-account-v0", other.account.accountLabel);
    networkAllowed = false;
    let leaked = false;
    await expect(phone.adapter().resume(signal(), () => { leaked = true; })).rejects.toMatchObject({ code: "different_account" });
    expect(leaked).toBe(false);
    expect(phone.mounted).toHaveLength(1);
    other.account.close();
  } finally { await f.close(); }
});

test("confirming account replacement invalidates an active offline cached cold-start session", async () => {
  const f = fixture();
  let blockOldAccount = false;
  let oldAccount = "";
  const relay = {
    ...f.network,
    connect(account: string, device: Parameters<typeof f.network.connect>[1], abort: AbortSignal) {
      if (blockOldAccount && account === oldAccount) return Promise.reject(new EnrollmentFailure("network"));
      return f.network.connect(account, device, abort);
    },
  };
  const cache: CachedStoreBridge = {
    async listThreads() {
      return [{ id: "cached-thread", machineId: "fixture-machine", projectId: null, header: { title: "Cached thread" }, archived: false }];
    },
    async timeline() { return []; },
    async timelineAfter() { return []; },
    async timelineAround() { return null; },
    async search() { return []; },
    async searchThread() { return []; },
  };
  try {
    const first = await f.first();
    oldAccount = first.account.accountLabel;
    const phone = f.desktop(relay, undefined, cache);
    const signIn = await phone.signIn();
    if (signIn.kind !== "existing") throw new Error("Expected an existing account");
    const joined = await signIn.recover(first.code, signal());
    joined.close();
    signIn.close();

    blockOldAccount = true;
    const activeAdapter = phone.adapter();
    const shown = Promise.withResolvers<DataSource>();
    const reconnecting = activeAdapter.resume(signal(), shown.resolve);
    const resumeEnded = reconnecting.catch(error => error);
    const cached = await Promise.race([shown.promise, reconnecting.then(() => { throw new Error("Expected cached startup"); })]);
    expect(await cached.threads()).toMatchObject([{ id: "cached-thread" }]);

    // Confirm a replacement account on the same adapter while the offline cached session is active.
    const nextEmail = "concurrent-replace@example.test";
    await activeAdapter.sendSignInCode!(nextEmail, signal());
    const replacementAttempt = await activeAdapter.signIn(signal(), { email: nextEmail, otp: f.auth.sent.get(nextEmail)! });
    if (replacementAttempt.kind !== "first") throw new Error("Expected a new account");
    expect(replacementAttempt.completeAutomatically).toBeUndefined();
    const draft = await replacementAttempt.prepare(signal());
    expect(draft.replacesLocalData).toBe(true);
    const groups = draft.revealRecoveryCode();
    const replaced = await draft.confirm(groups[draft.challengeGroup - 1]!, signal());
    replacementAttempt.close();

    expect(await resumeEnded).toMatchObject({ code: "unavailable" });
    await expect(cached.threads()).rejects.toThrow("Enrollment is closed");
    expect(replaced.accountLabel).not.toBe(oldAccount);
    replaced.close();
  } finally { await f.close(); }
});

async function signedSocket(endpoint: string, account: string, device: DeviceIdentity) {
  const socket = new PairSocket(endpoint, [{ v: 0, t: "hello", mode: "device", account, device: device.device }]);
  try {
    socket.send(relayAuthResponse(await socket.receive(signal()), endpoint, account, device.device, device.sign.seed));
    expect(await socket.receive(signal())).toMatchObject({ t: "welcome" });
    return socket;
  } catch (error) {
    socket.close();
    throw error;
  }
}

async function until(ready: () => boolean | Promise<boolean>) {
  const abort = signal();
  while (!(await ready())) {
    abort.throwIfAborted();
    await Bun.sleep(5);
  }
}

function compareOnFirst(account: VerifiedEnrollment) {
  const inbox = new PairMailbox<JoinNotice>();
  const stop = account.pairing.subscribe(notice => inbox.push(notice));
  return async () => {
    try { return await account.pairing.compare(await inbox.read(signal()), signal()); }
    finally { stop(); }
  };
}

test("a first owner completes enrollment directly and can resume without a recovery challenge", async () => {
  const f = fixture();
  try {
    const machine = f.desktop();
    const attempt = await machine.signIn();
    if (attempt.kind !== "first" || !attempt.completeAutomatically) throw new Error("Expected automatic enrollment");
    const account = await attempt.completeAutomatically(signal());
    attempt.close();
    await until(() => machine.mounted[0]?.status === "ready");
    expect(await account.readRelayHealth!(signal())).toBe("ready");
    const { accountLabel, deviceLabel } = account;
    account.close();
    const resumed = await machine.adapter().resume(signal());
    expect(resumed?.accountLabel).toBe(accountLabel);
    expect(resumed?.deviceLabel).toBe(deviceLabel);
    resumed?.close();
  } finally { await f.close(); }
});

test("a desktop without the lost keys resets via email and mounts its newly signed account", async () => {
  const f = fixture(true, undefined, { untouched: true });
  try {
    const first = await f.first();
    first.account.close();
    const fresh = f.desktop();
    const binding = await fresh.signIn();
    if (binding.kind !== "existing" || !binding.resetByEmail) throw new Error("Expected email reset");
    const replacement = await binding.resetByEmail(signal());
    expect(replacement.accountLabel).not.toBe(first.account.accountLabel);
    await until(() => fresh.mounted[0]?.status === "ready");
    const details = await replacement.readAccountData!();
    expect(details.devices.map(device => device.id)).toEqual([replacement.deviceLabel]);
    expect(await replacement.readRelayHealth!(signal())).toBe("ready");
  } finally { await f.close(); }
});

test("verified enrollment exposes account membership and relay readiness until closed", async () => {
  const f = fixture();
  try {
    const { account } = await f.first();
    const data = await account.readAccountData!();
    expect(data).toMatchObject({
      relay: { url: `ws://127.0.0.1:${f.relay.port}/ws` },
      devices: [{ id: account.deviceLabel, role: "client", revoked: false }],
      signInMethods: null,
      recoveryCodeStatus: "unknown",
    });
    expect(await account.readRelayHealth!(signal())).toBe("ready");
    account.close();
    await expect(account.readAccountData!()).rejects.toMatchObject({ code: "unavailable" });
  } finally { await f.close(); }
});

test("desktop signs in, compares both SAS prompts, confirms the encrypted request and recovers the same thread on a third device", async () => {
  const f = fixture();
  try {
    const first = await f.first();
    const account = first.account.accountLabel;
    const record = await f.machineWithThread(account, first.code);
    await until(() => {
      try { return first.device.mounted[0]!.openRecord(record.thread, record).supported; }
      catch { return false; }
    });
    const before = f.relay.store.devHead(account)!.seq;
    const second = f.desktop();
    const signIn = await second.signIn();
    if (signIn.kind !== "existing") throw new Error("Expected an existing account");
    expect(signIn.sponsorOnline).toBe(true);
    const compare = compareOnFirst(first.account);
    const joining = signIn.requestApproval(signal());
    const sponsor = await compare();
    const joiner = await joining;
    expect(joiner.sas).toBe(sponsor.sas);
    const confirmation = sponsor.confirm(true, signal());
    expect(f.relay.store.devHead(account)!.seq).toBe(before);
    expect(second.mounted).toHaveLength(0);
    const result = joiner.confirm(true, signal());
    const candidate = await confirmation;
    expect(candidate).toMatchObject({ name: "Mac", platform: "macos" });
    expect(f.relay.store.devHead(account)!.seq).toBe(before);
    expect(second.mounted).toHaveLength(0);
    await candidate!.confirm(signal());
    const verified = await result;
    expect(verified?.deviceLabel).toBe(candidate!.device);
    expect([...second.settings.keys()].filter(key => key.startsWith("pair-invitation-"))).toHaveLength(1);
    expect([...first.device.settings.keys()].filter(key => key.startsWith("pair-invitation-"))).toHaveLength(1);
    await until(() => second.mounted[0]?.status === "ready");
    expect(second.mounted[0]!.openRecord(record.thread, record)).toMatchObject({ body: { data: { text: "fixture history" } } });
    verified?.close();
    signIn.close();
    const reopened = await second.adapter().resume(signal());
    await until(() => second.mounted[1]?.status === "ready");
    expect(second.mounted[1]!.openRecord(record.thread, record)).toMatchObject({ body: { data: { text: "fixture history" } } });
    reopened?.close();

    first.account.close();
    const third = f.desktop();
    const recovery = await third.signIn();
    if (recovery.kind !== "existing") throw new Error("Expected an existing account");
    await expect(recovery.recover("invalid fixture code", signal())).rejects.toMatchObject({ code: "invalid_recovery" });
    expect(third.mounted).toHaveLength(0);
    const recovered = await recovery.recover(first.code, signal());
    expect(recovered.accountLabel).toBe(account);
    await until(() => third.mounted[0]?.status === "ready");
    expect(third.mounted[0]!.openRecord(record.thread, record)).toMatchObject({ body: { data: { text: "fixture history" } } });
    recovered.close();
    recovery.close();
  } finally { await f.close(); }
});

test.each(["joiner", "sponsor"] as const)("declined SAS on the %s leaves no add, identity snapshot or account source", async side => {
  const f = fixture();
  try {
    const first = await f.first();
    const before = f.relay.store.devHead(first.account.accountLabel)!.seq;
    const second = f.desktop();
    const attempt = await second.signIn();
    if (attempt.kind !== "existing") throw new Error("Expected an existing account");
    const compare = compareOnFirst(first.account);
    const pending = attempt.requestApproval(signal());
    const sponsor = await compare();
    const joiner = await pending;
    expect(sponsor.sas).toBe(joiner.sas);
    if (side === "joiner") {
      const decision = sponsor.confirm(true, signal());
      await joiner.confirm(false, signal());
      await expect(decision).rejects.toMatchObject({ code: "declined" });
    } else {
      const decision = joiner.confirm(true, signal());
      await sponsor.confirm(false, signal());
      await expect(decision).rejects.toMatchObject({ code: "declined" });
    }
    expect(f.relay.store.devHead(first.account.accountLabel)!.seq).toBe(before);
    expect(second.mounted).toHaveLength(0);
    expect(second.settings.has("device-identity-v0")).toBe(false);
    attempt.close();
  } finally { await f.close(); }
});

test("expired live SAS room refuses the invitation and the signed-in account stays unmounted", async () => {
  const f = fixture();
  try {
    const first = await f.first();
    const before = f.relay.store.devHead(first.account.accountLabel)!.seq;
    const delayed = provisioningRelay(f.endpoint, async (url, options) => {
      if (new URL(url).pathname === "/v0/join-announcements") f.advance(301_000);
      return f.request(url, options);
    });
    const second = f.desktop(delayed);
    const attempt = await second.signIn();
    if (attempt.kind !== "existing") throw new Error("Expected an existing account");
    await expect(attempt.requestApproval(signal())).rejects.toMatchObject({ code: "expired" });
    expect(f.relay.store.devHead(first.account.accountLabel)!.seq).toBe(before);
    expect(second.mounted).toHaveLength(0);
    expect(second.settings.has("device-identity-v0")).toBe(false);
    attempt.close();
  } finally { await f.close(); }
});

test("announcement HTTP admission rejects cross-origin, replay, closed fields and stale rooms", async () => {
  const f = fixture();
  let close: (() => void) | undefined;
  try {
    await f.first();
    const api = webRequests(f.relay);
    const cookie = sessionCookie(await emailSignIn(api, f.auth.sent, email));
    const rv = b64u(crypto.getRandomValues(new Uint8Array(16)));
    const link = await new WebSocketRendezvous(f.endpoint).open(rv, signal());
    close = link.close;
    const notice = { v: 0, t: "join_announce", rv, device: createDevice("client").device,
      role: "client", expiresAt: link.expiresAt };
    const path = "/v0/join-announcements";
    expect((await api(path, notice, { headers: { Origin: f.auth.options.origin } })).status).toBe(401);
    const unbound = sessionCookie(await emailSignIn(api, f.auth.sent, "unbound-enrollment@example.test"));
    expect((await api(path, notice, { headers: { Cookie: unbound, Origin: f.auth.options.origin } })).status).toBe(403);
    expect((await api(path, notice, { headers: { Cookie: cookie, Origin: "https://example.test" } })).status).toBe(403);
    const headers = { Cookie: cookie, Origin: f.auth.options.origin };
    expect((await api(path, { ...notice, account: "anything" }, { headers })).status).toBe(400);
    expect((await api(path, notice, { headers })).status).toBe(204);
    expect(await (await api(path, notice, { headers })).json()).toEqual({ error: "rv_busy" });
    f.advance(301_000);
    expect((await api(path, notice, { headers })).status).toBe(410);
  } finally { close?.(); await f.close(); }
});

test("an acknowledged add without readable account grants cannot mount, and a new invitation reuses the staged keys", async () => {
  const f = fixture();
  try {
    const first = await f.first();
    const before = f.relay.store.devHead(first.account.accountLabel)!.seq;
    let withhold = true;
    const second = f.desktop({
      ...f.network,
      async connect(account, device, abort) {
        const signed = await f.network.connect(account, device, abort);
        return { ...signed, async grants() { const grants = await signed.grants(); return withhold ? [] : grants; } };
      },
    });
    const attempt = await second.signIn();
    if (attempt.kind !== "existing") throw new Error("Expected an existing account");

    const existing = attempt;
    async function approve() {
      const compare = compareOnFirst(first.account);
      const pending = existing.requestApproval(signal());
      const sponsor = await compare();
      const joiner = await pending;
      const confirm = sponsor.confirm(true, signal());
      const verified = joiner.confirm(true, signal());
      // Consume a fast rejection only after checking the sponsor's durable ACK.
      void verified.catch(() => {});
      const candidate = (await confirm)!;
      await candidate.confirm(signal());
      return { verified, device: candidate.device };
    }

    const firstAttempt = await approve();
    await expect(firstAttempt.verified).rejects.toMatchObject({ code: "missing_key" });
    expect(second.mounted).toHaveLength(0);
    expect(second.settings.has("device-identity-v0")).toBe(false);
    expect(f.relay.store.devHead(first.account.accountLabel)!.seq).toBe(before + 1);

    withhold = false;
    const nextAttempt = await approve();
    expect(nextAttempt.device).toBe(firstAttempt.device);
    const verified = await nextAttempt.verified;
    expect(verified?.deviceLabel).toBe(firstAttempt.device);
    expect(second.mounted).toHaveLength(1);
    expect(f.relay.store.devHead(first.account.accountLabel)!.seq).toBe(before + 1);
    verified?.close();
    attempt.close();
  } finally { await f.close(); }
});

test.each(["machine", "client", "replaced"] as const)("desktop local pairing checks the socket and %s request before append", async scenario => {
  const f = fixture();
  const home = mkdtempSync(join(homedir(), ".bosun-enrollment-"));
  let listener: Awaited<ReturnType<typeof startLocalPairing>> | undefined;
  try {
    const dir = localPairDirectory({ HOME: home, XDG_RUNTIME_DIR: home }, true);
    const path = join(dir, "pair.sock");
    const device = createDevice(scenario === "client" ? "client" : "machine");
    let paired = false;
    listener = await startLocalPairing(dir, {
      isPaired: () => paired,
      onError() {},
      joiner: {
        device, name: "Local fixture", platform: "macos",
        async fetchList(account, abort, _relay, checkpoint) {
          const socket = await f.network.connect(account, device, abort);
          try { return (await verifiedList(socket, account, checkpoint)).entries; }
          finally { socket.close(); }
        },
        persist() { paired = true; },
      },
    });
    const first = await f.first(async abort => {
      const link = await connectLocalPairing(dir, abort);
      return { ...link, async check(signal) { signal.throwIfAborted(); link.requireLive?.(); } };
    });
    // Initial first-device grants arrive on the live session before sponsorship.
    await until(() => first.device.mounted[0]!.pairingState().keys().length > 0);
    const before = f.relay.store.devHead(first.account.accountLabel)!.seq;
    const preparing = first.account.pairing.prepareMachine({ transport: "local" }, signal());
    if (scenario === "client") {
      await expect(preparing).rejects.toThrow();
    } else {
      const candidate = await preparing;
      expect(candidate).toMatchObject({ device: device.device, role: "machine", transport: "local" });
      expect(f.relay.store.devHead(first.account.accountLabel)!.seq).toBe(before);
      if (scenario === "replaced") {
        renameSync(path, path + ".old");
        symlinkSync(path + ".old", path);
        await expect(candidate.confirm(signal())).rejects.toThrow();
      } else {
        await candidate.confirm(signal());
        await until(() => paired);
      }
      candidate.close();
    }
    expect(f.relay.store.devHead(first.account.accountLabel)!.seq).toBe(before + (scenario === "machine" ? 1 : 0));
    expect(paired).toBe(scenario === "machine");
  } finally {
    await listener?.stop();
    rmSync(home, { recursive: true, force: true });
    await f.close();
  }
});

test("local enrollment keeps its threads usable and private while a signed-in machine goes online", async () => {
  const f = fixture(false, undefined, { localUpgrade: true });
  const home = realpathSync(mkdtempSync(join(tmpdir(), "bosun-local-account-upgrade-")));
  chmodSync(home, 0o700);
  const paths = bosunPaths(home);
  const machine = await loadMachineKey(paths);
  const localStore = new DaemonStore(new SqliteEventLog(paths.stateDb));
  const project = { id: "prj_local", name: "Local fixture", path: home };
  const projects = new StaticProjectRegistry([project]);
  const runtimes: RuntimeInventory[] = (["codex", "dsh", "agy", "opencode"] as const).map(id => ({
    id, name: id, installed: true, path: null, version: null, login: "logged_in", accounts: [],
    health: { ok: true, checkedAt: Date.now(), failure: null },
  }));
  const makeCore = (home: string, store: DaemonStore, identity: MachineIdentity,
    relay: NonNullable<ConstructorParameters<typeof Bosund>[0]["relay"]>) => new Bosund({
      home, store, identity, relay, projects, openAdapter: (_thread, config) => FakeRuntimeAdapter.open(config), log() {},
      discovery: { name: "Local fixture", inventory: {
        refreshRuntimes: async () => runtimes, inventory: () => runtimes, rateLimits: () => [],
        quotaSink: () => () => {}, accountFor: () => "unknown",
      } },
    });
  let starts = 0;
  let failNextStart = false;
  const stoppedAccounts: string[] = [];
  const makeAttachment = () => new LocalAccountAttachment({
    home, db: localStore.log.db,
    settings: url => ({ url }),
    async start({ paths, store, identity, relay }) {
      if (failNextStart) {
        failNextStart = false;
        throw new Error("fixture startup failure");
      }
      starts++;
      const core = makeCore(paths.home, store, identity, relay);
      await core.start();
      return { stop(signingOut, revoked) {
        stoppedAccounts.push(identity.account);
        return core.stop(signingOut, revoked);
      } };
    },
  });
  let attachment = makeAttachment();
  let allowPeer = true;
  const makeBroker = () => new LocalRelayBroker({
    home, daemon: machine, verifyPeer: () => allowPeer,
    onUpgradeAccount: (request, signal) => attachment.upgrade(request, signal),
  });
  let broker = makeBroker();
  let listener = await broker.listenUnixSocket(join(home, "run"));
  let startupCalls = 0;
  const bridge = { ...unixBridgeFor(listener.path), async start() { startupCalls++; } };
  let localCore: Bosund | undefined;
  let account: VerifiedEnrollment | undefined;
  let local: Awaited<ReturnType<typeof openNativeLocalSession>> | undefined;
  try {
    const device = f.desktop();
    expect(await device.adapter().resume(signal())).toBeNull();
    const openLocal = () => openNativeLocalSession({
      bridge, channel: "staging", socketPath: listener.path, secureStore: device.stores.secureStore,
      localStore: {
        async getSetting(_account, key) { return device.settings.get(key) ?? null; },
        async setSetting(_account, key, value) { device.settings.set(key, value); },
      },
    }, new AbortController().signal);
    const firstLocal = local = await openLocal();
    const state = await firstLocal.localMachine.ensureReady();
    expect(state.status).toBe("ready");
    expect(startupCalls).toBe(1);
    if (state.status !== "ready") throw new Error("local daemon expected to be ready");
    const localAccount = broker.activeAccount()!;
    pinAccount(localStore.log.db, localAccount);
    const makeLocalCore = () => makeCore(home, localStore, new MachineIdentity(machine, localAccount, localStore.log.db), {
      url: LOCAL_RELAY_URL, openSocket: () => broker.openInProcessWebSocket(LOCAL_RELAY_URL),
    });
    localCore = makeLocalCore();
    await localCore.start();
    await until(async () => (await firstLocal.source.machines()).some(row => row.id === machine.device && row.online));
    // Onboarding sends signed choices to the local machine before there is a signed-in identity.
    const localSettings = new RuntimePreferences(localStore.log.db, localAccount, machine.device);
    for (const [revision, id] of ["codex", "dsh", "agy", "opencode"].entries()) {
      await firstLocal.source.commandActions!.setRuntimeEnabled!(machine.device, id, id === "codex", revision);
    }
    expect(localSettings.snapshot()).toEqual({ revision: 4, disabled: ["agy", "dsh", "opencode"] });
    new RuntimePreferences(localStore.log.db, "other-account", machine.device).set("codex", false, 0);
    new RuntimePreferences(localStore.log.db, localAccount, "other-device").set("codex", false, 0);
    const thread = await firstLocal.source.commandActions!.createThread({ machineId: machine.device, projectId: project.id, runtime: "codex" });
    await until(() => firstLocal.localThreadIds?.().includes(thread) === true);

    // Replace the process behind the original socket after readiness but before
    // signing in. Attachment must use its instance without starting a takeover.
    await localCore.stop();
    await listener.stop();
    await broker.stop();
    broker = makeBroker();
    listener = await broker.listenUnixSocket(join(home, "run"));
    expect(broker.daemonInstanceId).not.toBe(state.daemonInstanceId);
    localCore = makeLocalCore();
    await localCore.start();
    const startsBeforeAttach = startupCalls;

    const signIn = await device.signIn();
    if (signIn.kind !== "first") throw new Error("expected a first-device enrollment");
    const setup = await signIn.prepare(signal());
    const verified = account = await setup.confirm(setup.revealRecoveryCode()[setup.challengeGroup - 1]!, signal());
    signIn.close();
    const target = verified.localAttachment;
    if (!target) throw new Error("verified local account attachment is missing");
    const request = { v: 0, t: "local_upgrade_account", action: "prepare", account: verified.accountLabel,
      relay: f.endpoint, daemonInstanceId: broker.daemonInstanceId };
    allowPeer = false;
    try { await expect(localRelayRpc(listener.path, request)).rejects.toThrow(); }
    finally { allowPeer = true; }
    expect(await localRelayRpc(listener.path, request)).toMatchObject({ t: "local_upgrade_account_result", action: "prepare" });
    const head = f.relay.store.devHead(verified.accountLabel)!;
    expect(await localRelayRpc(listener.path, { ...request, action: "commit", checkpoint: {
      account: verified.accountLabel, seq: head.seq, hash: b64u(head.hash),
    } })).toMatchObject({ t: "error", code: "unauthorized" });

    // A failed preference write must not leave a paired slot, even after the first insert.
    const slot = bosunPaths(join(home, "signed-in", verified.accountLabel));
    const destination = (await loadMachineKey(slot)).device;
    const unpaired = new SqliteEventLog(slot.stateDb);
    try {
      const prefs = new RuntimePreferences(unpaired.db, verified.accountLabel, destination);
      expect(prefs.snapshot()).toEqual({ revision: 0, disabled: [] });
      unpaired.db.run(`CREATE TRIGGER fail_seed BEFORE INSERT ON bosun_runtime_preferences
        WHEN NEW.runtime = 'dsh' BEGIN SELECT RAISE(ABORT, 'fixture seed failure'); END`);
      await expect(firstLocal.attachSignedInAccount!(target, signal())).rejects.toMatchObject({ code: "local_unavailable" });
      expect(pairedRelay(unpaired.db)).toBeNull();
      expect(pinnedAccount(unpaired.db)).toBeNull();
      expect(unpaired.db.query("SELECT 1 FROM device_list LIMIT 1").get()).toBeNull();
      expect(prefs.snapshot()).toEqual({ revision: 0, disabled: [] });
      expect(starts).toBe(0);
      unpaired.db.run("DROP TRIGGER fail_seed");
    } finally { unpaired.close(); }

    // A resumed timeline can request the writer image before account binding completes.
    const receipt = "local-mode:staging:attached-account-v1";
    device.settings.delete(receipt);
    const imageBytes = Uint8Array.of(1, 2, 3, 4);
    const { reference, ciphertext } = sealBlob(imageBytes);
    const reserved = broker.blobs.reserve(reference.blob, ciphertext.length);
    if (!reserved.exists) broker.blobs.putCiphertext(reference.blob, reserved.ticket, ciphertext);
    const startedBinding = Promise.withResolvers<void>();
    const finishBinding = Promise.withResolvers<void>();
    const binding = firstLocal.attachSignedInAccount!({
      ...target,
      async enrollMachine(...args) {
        startedBinding.resolve();
        await finishBinding.promise;
        return target.enrollMachine(...args);
      },
    }, signal());
    await startedBinding.promise;
    const image = { account: target.account, relay: target.relay, writer: machine.device, reference };
    const pendingImage = firstLocal.readWriterAttachment!(image, signal());
    try {
      expect(await firstLocal.readWriterAttachment!({ ...image, account: localAccount }, signal())).toBeNull();
    } finally {
      finishBinding.resolve();
    }
    await binding;
    expect(await pendingImage).toEqual(imageBytes);
    expect(startupCalls).toBe(startsBeforeAttach);
    const online = () => verified.source.machines();
    await until(async () => (await online()).some(row => row.online && row.machineSettings?.runtimePreferences));
    const remote = (await online()).find(row => row.online)!;
    expect(remote.id).not.toBe(machine.device);
    expect(remote.id).toBe(destination);
    expect(remote.machineSettings?.runtimePreferences).toEqual({ revision: 3, disabled: ["agy", "dsh", "opencode"] });
    expect(remote.runtimes?.map(row => row.id)).toEqual(["codex"]);
    await verified.source.commandActions!.setRuntimeEnabled!(remote.id, "dsh", true, 3);
    await until(async () => (await online()).some(row => row.machineSettings?.runtimePreferences?.revision === 4));
    expect(localSettings.snapshot().disabled).toContain("dsh");
    await attachment.close();
    await until(async () => (await online()).some(row => row.id === remote.id && !row.online));
    attachment = makeAttachment();
    failNextStart = true;
    attachment.resumeAfterRestart();
    await until(async () => (await online()).some(row => row.id === remote.id && row.online));
    expect(starts).toBe(2);
    expect(firstLocal.localThreadIds?.()).toContain(thread);
    await until(() => firstLocal.source.connection() === "connected");
    await firstLocal.source.sendMessage(thread, "local-only fixture prompt");
    await until(async () => (await firstLocal.source.timeline(thread, 30)).some(row => row.item.kind === "assistant" && !row.item.streaming));
    expect((await verified.source.threads()).map(row => row.id)).not.toContain(thread);
    expect(f.relay.store.head(thread, verified.accountLabel)).toBeUndefined();
    expect(f.relay.store.head(thread, localAccount)).toBeUndefined();
    expect(f.relay.store.hasThreadGrant(verified.accountLabel, thread)).toBe(false);

    expect((await firstLocal.localMachine.disable()).status).toBe("disabled");
    await until(async () => (await online()).some(row => row.id === remote.id && !row.online));
    const lastInventory = (await online()).find(row => row.id === remote.id)!.inventorySeq!;
    expect((await firstLocal.localMachine.enable()).status).toBe("ready");
    await until(async () => (await online()).some(row => row.id === remote.id && row.online && (row.inventorySeq ?? 0) > lastInventory));
    const resumed = (await online()).find(row => row.id === remote.id)!;
    expect(resumed.machineSettings?.runtimePreferences).toEqual({ revision: 4, disabled: ["agy", "opencode"] });
    await until(() => firstLocal.source.connection() === "connected");
    await firstLocal.source.sendMessage(thread, "local-only after re-enable");
    await until(async () => (await firstLocal.source.timeline(thread, 30)).filter(row => row.item.kind === "assistant" && !row.item.streaming).length === 2);
    expect(starts).toBe(3);

    // Simulate the original client enrollment having been cleared while the
    // local daemon still holds its attachment. Account B replaces it.
    await verified.details!.signOut();
    const switchSignIn = await device.signIn("local-upgrade-other@example.test");
    if (switchSignIn.kind !== "first") throw new Error("expected a second account enrollment");
    // Signing out cleared the client owner. A daemon attachment alone is not an owner.
    if (!switchSignIn.completeAutomatically) throw new Error("Expected automatic enrollment after sign out");
    const nextAccount = account = await switchSignIn.completeAutomatically(signal());
    switchSignIn.close();
    expect(nextAccount.accountLabel).not.toBe(verified.accountLabel);
    // Even on first attachment, preserve an account's own preferences, including explicit enables.
    const otherSlot = bosunPaths(join(home, "signed-in", nextAccount.accountLabel));
    const otherDevice = (await loadMachineKey(otherSlot)).device;
    const otherStore = new SqliteEventLog(otherSlot.stateDb);
    try {
      new RuntimePreferences(otherStore.db, nextAccount.accountLabel, otherDevice).set("agy", true, 0);
    } finally { otherStore.close(); }
    const stopsBeforeSwitch = stoppedAccounts.length;
    await firstLocal.attachSignedInAccount!(nextAccount.localAttachment!, signal());
    await until(async () => (await nextAccount.source.machines()).some(row => row.online && row.machineSettings?.runtimePreferences));
    const other = (await nextAccount.source.machines()).find(row => row.id === otherDevice)!;
    expect(other.machineSettings?.runtimePreferences).toEqual({ revision: 1, disabled: [] });
    expect(starts).toBe(4);
    expect(stoppedAccounts.slice(stopsBeforeSwitch)).toEqual([verified.accountLabel]);

    // Take the socket and account core down before sign-out. The app can
    // retire its credentials immediately, keeping a receipt for reconnection.
    await attachment.close();
    await listener.stop();
    await firstLocal.detachSignedInAccount!(nextAccount.localAttachment!, signal());
    await nextAccount.details!.signOut();
    expect(await device.adapter().resume(signal())).toBeNull();
    expect(JSON.parse(String(device.settings.get(receipt)))).toMatchObject({ account: nextAccount.accountLabel, detachPending: true });
    firstLocal.close();

    listener = await broker.listenUnixSocket(join(home, "run"));
    attachment = makeAttachment();
    const back = local = await openLocal();
    expect((await back.localMachine.ensureReady()).status).toBe("ready");
    expect(device.settings.get(receipt)).toBeNull();
    await attachment.resume();
    expect(starts).toBe(4);
    await until(() => back.localThreadIds?.().includes(thread) === true);
    expect((await back.source.threads()).map(row => row.id)).toContain(thread);
    const another = await back.source.commandActions!.createThread({ machineId: machine.device, projectId: project.id, runtime: "codex" });
    expect(another).not.toBe(thread);
    await until(() => back.localThreadIds?.().includes(another) === true);
  } finally {
    account?.close();
    local?.close();
    bridge.closeAll();
    await attachment.close();
    await localCore?.stop();
    await listener.stop();
    await broker.stop();
    localStore.close();
    await f.close();
    rmSync(home, { recursive: true, force: true });
  }
}, 20_000);

test("a desktop pairs two daemons and runs a signed turn on the sponsor-invited Linux machine", async () => {
  const f = fixture();
  const signedDeadline = Date.now() + 20_000;
  const home = mkdtempSync(join(homedir(), ".bosun-registration-"));
  const daemons: ReturnType<typeof Bun.spawn>[] = [];
  const endpoint = `ws://127.0.0.1:${f.relay.port}/ws`;
  let store: DaemonStore | undefined;
  let runtime: Bosund | undefined;
  let releaseClient: (() => void) | undefined;
  let closing: Promise<void> | undefined;
  const cleanup = () => closing ??= (async () => {
    releaseClient?.();
    for (const daemon of daemons) if (daemon.exitCode === null) daemon.kill();
    try { await runtime?.stop(); }
    finally {
      store?.close();
      await Promise.all(daemons.map(daemon => daemon.exited));
      try { await f.close(); }
      finally { rmSync(home, { recursive: true, force: true }); }
    }
  })();
  cleanupRegistration = cleanup;
  try {
    const { account, device } = await f.first();
    releaseClient = () => account.close();
    await until(() => device.mounted[0]!.pairingState().keys().length > 0);

    const registered: { machine: string; project: string }[] = [];
    // Discovery also searches Homebrew and application bundles, even with a minimal PATH.
    // Keep both enrollment daemons independent of the host's installed CLIs and network.
    const bin = join(home, "bin");
    mkdirSync(bin);
    for (const command of new Set(descriptors().map(runtime => runtime.binary.command))) {
      symlinkSync("/usr/bin/false", join(bin, command));
    }
    for (const platform of ["darwin", "linux"] as const) {
      const env = { HOME: home, BOSUN_HOME: join(home, platform), BOSUN_RELAY_URL: endpoint, PATH: `${bin}:/usr/bin:/bin` };
      const code = new PairMailbox<string>();
      let fingerprint: string | undefined;
      const invite = platform === "linux" ? await account.pairing.inviteMachine!(signal()) : undefined;
      const locator = invite?.command.match(/ --invite ([A-Za-z0-9_-]{22}) --relay /)?.[1];
      if (invite) expect(locator).toBeString();
      let cliSas: string | undefined;
      const cli = bosunCli(locator ? ["join", "--invite", locator, "--relay", new URL(endpoint).origin] : ["join"], {
        env, platform,
        out(text) {
          fingerprint = /^Machine fingerprint: (.+)$/m.exec(text)?.[1] ?? fingerprint;
          const shortCode = /^Pairing code: (.+)$/m.exec(text)?.[1];
          if (shortCode) code.push(shortCode);
        },
        async confirm(prompt) {
          const digits = /^Does (\d{6}) match/.exec(prompt)?.[1];
          if (digits) cliSas = digits;
          else expect(prompt).toContain(account.accountLabel);
          return true;
        },
        err() {},
        run() { throw new Error("unexpected subprocess"); },
      });
      const before = f.relay.store.devHead(account.accountLabel)!.seq;
      const candidate = await (async () => {
        if (!invite) {
          const fromCode = await account.pairing.prepareMachine({ transport: "remote", code: await code.read(signal()) }, signal());
          if (!fingerprint) throw new Error("expected a CLI fingerprint");
          expect(fromCode.idCode).toEqual([fingerprint]);
          return fromCode;
        }
        const comparison = await invite.compare(signal());
        const joined = await comparison.confirm(true, signal());
        expect(cliSas).toBe(comparison.sas);
        if (!joined) throw new Error("expected an invited machine");
        return joined;
      })();
      try {
        expect(candidate).toMatchObject({ transport: "remote", role: "machine" });
        expect(f.relay.store.devHead(account.accountLabel)!.seq).toBe(before);
        await candidate.confirm(signal());
        expect(await cli).toBe(0);
        registered.push({ machine: candidate.device, project: `prj_${platform}` });
      } finally { candidate.close(); }
      expect(await bosunCli(["project", "add", home, "--id", `prj_${platform}`], {
        env, platform, out() {}, err() {},
        run() { throw new Error("unexpected subprocess"); },
      })).toBe(0);
      daemons.push(Bun.spawn([process.execPath, new URL("../../apps/bosund/src/cli.ts", import.meta.url).pathname, "daemon"], {
        env, stdout: "ignore", stderr: "ignore",
      }));
    }

    const deadline = signal();
    for (;;) {
      const machines = await account.source.machines();
      const projects = await account.source.projectSource?.projects() ?? [];
      if (registered.every(({ machine, project }) =>
        machines.some(row => row.id === machine && row.online && row.runtimes !== null && row.runtimes !== undefined)
        && projects.some(row => row.machineId === machine && row.id === project))) break;
      deadline.throwIfAborted();
      await Bun.sleep(20);
    }

    const linux = registered.find(row => row.project === "prj_linux");
    const linuxDaemon = daemons.at(-1);
    if (!linux || !linuxDaemon) throw new Error("Expected a paired Linux machine");

    const events: DataEvent[] = [];
    const unsubscribe = account.source.subscribe(event => events.push(event));
    try {
      linuxDaemon.kill();
      expect(await linuxDaemon.exited).toBe(0);
      await until(() => events.some(event => event.type === "machines" &&
        event.machines.some(machine => machine.id === linux.machine && !machine.online)));

      const paths = bosunPaths(join(home, "linux"));
      store = new DaemonStore(new SqliteEventLog(paths.stateDb));
      const accountId = pinnedAccount(store.log.db);
      const relay = pairedRelay(store.log.db);
      if (accountId !== account.accountLabel || relay !== endpoint) throw new Error("Expected the persisted account and relay");
      const machine = await loadMachineKey(paths);
      expect(machine.device).toBe(linux.machine);

      // Restart with the CLI's persisted enrollment and a hermetic runtime.
      runtime = new Bosund({
        home: paths.home,
        store,
        identity: new MachineIdentity(machine, accountId, store.log.db),
        relay: { url: relay },
        projects: new FileProjectRegistry(projectsPath(paths)),
        github: { env: {}, executable: join(home, "missing-gh") },
        openAdapter: (_, config) => FakeRuntimeAdapter.open(config),
        log() {},
      });
      await runtime.start();

      const commands = account.source.commandActions!;
      const thread = await signedResult(commands.createThread({ machineId: linux.machine, projectId: linux.project, runtime: "claude" }),
        "thread creation", signedDeadline);
      await until(() => events.some(event => event.type === "thread" && event.summary.id === thread));
      const prompt = "linux enrollment fixture";
      await signedResult(account.source.sendMessage(thread, prompt), "message result", signedDeadline);
      await until(() => events.some(event => event.type === "item" && event.threadId === thread &&
        event.item.kind === "assistant" && event.item.md === `echo: ${prompt}` && !event.item.streaming));
      expect(store.thread(thread)?.project).toBe(linux.project);

      // The fixture emits a signed approval request and never executes an actual command.
      const approval = new PairMailbox<string>();
      const stopApproval = account.source.subscribe(event => {
        if (event.type === "item" && event.threadId === thread && event.item.kind === "approval" &&
            event.item.state === "pending") approval.push(event.item.id);
      });
      try {
        await signedResult(account.source.sendMessage(thread, "approve fixture-command"), "message result", signedDeadline);
        const item = await approval.read(signal());
        await signedResult(account.source.approve(thread, item, "approve_once"), "approval result", signedDeadline);
        await until(() => events.some(event => event.type === "item" && event.threadId === thread &&
          event.item.kind === "assistant" && event.item.md === "done" && !event.item.streaming));
        expect(store.item(thread, item)?.data.resolution).toMatchObject({ decision: "approve_once" });
      } finally { stopApproval(); }
    } finally { unsubscribe(); }
  } finally { await cleanup(); }
}, 30_000);

test("machine CLI sign-in announces to the existing client and requires both SAS decisions", async () => {
  const f = fixture(true);
  const home = mkdtempSync(join(homedir(), ".bosun-sign-in-"));
  try {
    const { account } = await f.first();
    const before = f.relay.store.devHead(account.accountLabel)!.seq;
    const authRequest = webRequests(f.relay);
    const cookie = sessionCookie(await emailSignIn(authRequest, f.auth.sent, email));
    const compare = compareOnFirst(account);
    const codes = new PairMailbox<string>();
    const cliSas = new PairMailbox<string>();
    const confirmSas = new PairMailbox<boolean>();
    const cli = bosunCli(["join", "--sign-in"], {
      env: { HOME: home, BOSUN_HOME: home, BOSUN_RELAY_URL: f.endpoint, PATH: "/usr/bin:/bin" },
      platform: "linux",
      out(output) {
        const code = /enter code ([A-F0-9]{10})/.exec(output)?.[1];
        if (code) codes.push(code);
      },
      err() {},
      run() { throw new Error("unexpected subprocess"); },
      confirm(prompt, abort) {
        const digits = /Does (\d{6}) match/.exec(prompt)?.[1];
        if (!digits) throw new Error("unexpected confirmation");
        cliSas.push(digits);
        return confirmSas.read(abort);
      },
    });
    const code = await codes.read(signal());
    const approved = await authRequest("/admin/machine-sign-in", undefined, {
      method: "POST",
      headers: { cookie, Origin: f.auth.options.origin, "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ code }),
    });
    expect(approved.status).toBe(200);
    const sponsor = await compare();
    expect(sponsor.sas).toBe(await cliSas.read(signal()));
    const confirmation = sponsor.confirm(true, signal());
    expect(f.relay.store.devHead(account.accountLabel)!.seq).toBe(before);
    confirmSas.push(true);
    const candidate = await confirmation;
    expect(candidate).toMatchObject({ platform: "linux", role: "machine" });
    expect(f.relay.store.devHead(account.accountLabel)!.seq).toBe(before);
    await candidate!.confirm(signal());
    expect(await cli).toBe(0);
    expect(f.relay.store.devHead(account.accountLabel)!.seq).toBe(before + 1);
  } finally {
    rmSync(home, { recursive: true, force: true });
    await f.close();
  }
}, 12_000);

test("announcement quota counts only accepted rooms and fanout stays within the signed-in account", async () => {
  const f = fixture();
  const links: { close(): void }[] = [];
  try {
    expect(f.relay.server.hostname).toBe(new URL(f.endpoint).hostname);
    const owner = await f.first();
    const otherEmail = "other-enrollment@example.test";
    const other = await f.first(undefined, otherEmail);
    const delivered: JoinNotice[] = [], unrelated: JoinNotice[] = [];
    owner.account.pairing.subscribe(notice => delivered.push(notice));
    other.account.pairing.subscribe(notice => unrelated.push(notice));
    const api = webRequests(f.relay);
    const cookie = sessionCookie(await emailSignIn(api, f.auth.sent, email));
    const otherCookie = sessionCookie(await emailSignIn(api, f.auth.sent, otherEmail));
    const headers = { Cookie: cookie, Origin: f.auth.options.origin };
    const rendezvous = new WebSocketRendezvous(f.endpoint);
    for (let i = 0; i < 6; i++) {
      const rv = b64u(crypto.getRandomValues(new Uint8Array(16)));
      const link = await rendezvous.open(rv, signal());
      links.push(link);
      const notice = { v: 0, t: "join_announce", rv, device: createDevice("client").device, role: "client", expiresAt: link.expiresAt };
      const result = await api("/v0/join-announcements", notice, { headers });
      expect(result.status).toBe(i < 5 ? 204 : 429);
      if (i === 0) {
        expect((await api("/v0/join-announcements", notice, { headers })).status).toBe(409);
      }
      if (i === 5) {
        const otherResult = await api("/v0/join-announcements", notice, { headers: { ...headers, Cookie: otherCookie } });
        expect(otherResult.status).toBe(204);
        await until(() => unrelated.length === 1);
        expect(unrelated[0]!.id).toBe(rv);
      }
    }
    await until(() => delivered.length === 5);
    expect(delivered.some(notice => notice.id === unrelated[0]!.id)).toBe(false);
  } finally {
    for (const link of links) link.close();
    await f.close();
  }
});

test("a relay without Better Auth has no SAS announcement route", async () => {
  const relay = startRelay({ dbPath: ":memory:" });
  try {
    expect((await webRequests(relay)("/v0/join-announcements", {})).status).toBe(404);
  } finally { await relay.stop(); }
});

test("the signed-in client requires an explicit SAS announcement receipt", async () => {
  const f = fixture();
  try {
    const first = await f.first();
    const path = "/v0/join-announcements";
    const network = provisioningRelay(f.endpoint, (url, options) =>
      new URL(url).pathname === path
        ? Promise.resolve(new Response("unhandled route", { status: 200 }))
        : f.request(url, options));
    const second = f.desktop(network);
    const attempt = await second.signIn();
    if (attempt.kind !== "existing") throw new Error("Expected an existing account");
    expect(attempt.sponsorOnline).toBe(true);
    await expect(attempt.requestApproval(signal())).rejects.toMatchObject({ code: "server" });
    expect(second.mounted).toHaveLength(0);
    expect(f.relay.store.devHead(first.account.accountLabel)!.seq).toBe(3);
    attempt.close();
  } finally { await f.close(); }
});

// The demo build could not sign in again: every local read failed and the dialog only said
// "操作未完成，请重试。" without logging why. Each case has a specific outcome, and nothing local is
// discarded unless the person asks for it.
test("an unreadable stored identity is reported, left alone, and cleared only on request", async () => {
  const f = fixture();
  try {
    const first = await f.first();
    first.account.close();
    first.device.settings.set("device-identity-v0", "{not json");
    const logged: string[] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => { logged.push(args.join(" ")); };
    try {
      await expect(first.device.signIn()).rejects.toMatchObject({ code: "local_unreadable" });
      expect(first.device.settings.get("device-identity-v0")).toBe("{not json");
      await first.device.adapter().discardLocal!();
      expect(first.device.settings.get("device-identity-v0") ?? null).toBeNull();
      const attempt = await first.device.signIn();
      if (attempt.kind !== "existing") throw new Error("Expected the existing-account choice");
      attempt.close();
    } finally { console.error = original; }
    expect(logged.join("\n")).toContain("clearing unreadable local identity on request");
    expect(logged.join("\n")).not.toContain(email);
  } finally { await f.close(); }
});

test("a locked local store is reported as such, logged with its stage, and nothing is discarded", async () => {
  const f = fixture();
  try {
    const first = await f.first();
    first.account.close();
    const get = first.device.settings.get.bind(first.device.settings);
    first.device.settings.get = () => { throw new Error("STORE_CREDENTIAL_LOCKED"); };
    const logged: string[] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => { logged.push(args.join(" ")); };
    let failure: unknown;
    try { await first.device.signIn(); } catch (error) { failure = error; } finally { console.error = original; }
    first.device.settings.get = get;
    expect(enrollmentError(failure)).toBe("store_locked");
    expect(logged.join("\n")).toMatch(/enrollment (journal\.resume|identity\.load) failed: Error: STORE_CREDENTIAL_LOCKED/);
    expect(first.device.settings.has("device-identity-v0")).toBe(true);
  } finally { await f.close(); }
});

test("a store that cannot be read is reported and left untouched until the person asks", async () => {
  const f = fixture();
  try {
    const first = await f.first();
    first.account.close();
    const get = first.device.settings.get.bind(first.device.settings);
    first.device.settings.get = () => { throw new Error("STORE_CREDENTIAL_MISSING"); };
    const used = first.device.adapter();
    used.sendSignInCode && await used.sendSignInCode(email, signal());
    await expect(used.signIn(signal(), { email, otp: f.auth.sent.get(email)! })).rejects.toMatchObject({ code: "local_unreadable" });
    first.device.settings.get = get;
    expect(first.device.settings.has("device-identity-v0")).toBe(true);
  } finally { await f.close(); }
});

for (const [target, fault] of [
  ["database", "STORE_CREDENTIAL_UNREADABLE"],
  ["database", "STORE_CREDENTIAL_MISSING"],
  ["database", "STORE_UNREADABLE"],
  ["device", "DEVICE_CREDENTIAL_UNREADABLE"],
  ["device", "invalid_device_key"],
  ["device", "missing_device_key"],
  ["device", "wrong_device_key"],
] as const) {
  test(`${fault} at startup requires confirmation before this device can enroll again`, async () => {
    const f = fixture();
    try {
      const first = await f.first();
      first.account.close();
      const { credentials, settings } = first.device;
      const readSetting = settings.get.bind(settings);
      const readCredential = credentials.get.bind(credentials);
      const snapshot = readSetting("device-identity-v0");
      const head = f.relay.store.devHead(first.account.accountLabel)!.seq;
      if (target === "database") settings.get = () => { throw new Error(fault); };
      else {
        const otherKey = fault === "wrong_device_key" ? b64u(new Uint8Array(32).fill(5)) : undefined;
        credentials.get = key => {
          if (key === "device-signing-key") {
            if (fault === "invalid_device_key") return "malformed";
            if (fault === "missing_device_key") return undefined;
            if (otherKey) return otherKey;
            throw new Error(fault);
          }
          return readCredential(key);
        };
      }
      let attempts = 0;
      const used = first.device.adapter(async () => {
        attempts++;
        settings.get = readSetting;
        credentials.get = readCredential;
        settings.clear();
        credentials.clear();
      });
      await expect(used.resetLocalDevice!()).rejects.toMatchObject({ code: "failed" });
      await expect(used.resume(signal())).rejects.toMatchObject({ code: "local_recovery_required" });
      await used.sendSignInCode!(email, signal());
      await expect(used.signIn(signal(), { email, otp: f.auth.sent.get(email)! }))
        .rejects.toMatchObject({ code: "local_recovery_required" });
      await expect(used.discardLocal!()).rejects.toMatchObject({ code: "local_recovery_required" });
      expect(attempts).toBe(0);
      expect(readSetting("device-identity-v0")).toBe(snapshot);

      await used.resetLocalDevice!();
      expect(attempts).toBe(1);
      expect(await used.resume(signal())).toBeNull();
      await used.sendSignInCode!(email, signal());
      const next = await used.signIn(signal(), { email, otp: f.auth.sent.get(email)! });
      expect(next.kind).toBe("existing");
      next.close();
      expect(f.relay.store.devHead(first.account.accountLabel)!.seq).toBe(head);
    } finally { await f.close(); }
  });
}

test("a locked key or a healthy identity on another relay cannot authorize local recovery", async () => {
  const f = fixture();
  try {
    const first = await f.first();
    first.account.close();
    let attempts = 0;
    const used = first.device.adapter(async () => { attempts++; });
    const { settings, credentials } = first.device;
    const readSetting = settings.get.bind(settings);
    settings.get = () => { throw new Error("STORE_CREDENTIAL_UNREADABLE"); };
    await expect(used.resume(signal())).rejects.toMatchObject({ code: "local_recovery_required" });
    settings.get = readSetting;
    // The initial error can become stale while the confirmation dialog is open.
    await expect(used.resetLocalDevice!()).rejects.toMatchObject({ code: "local_recovery_changed" });
    const reopened = await used.resume(signal());
    expect(reopened?.kind).toBe("verified");
    reopened?.close();
    await expect(used.resetLocalDevice!()).rejects.toMatchObject({ code: "failed" });

    settings.get = () => { throw new Error("STORE_CREDENTIAL_UNREADABLE"); };
    await expect(used.resume(signal())).rejects.toMatchObject({ code: "local_recovery_required" });
    settings.get = readSetting;
    const get = credentials.get.bind(credentials);
    credentials.get = key => {
      if (key === "device-signing-key") throw new Error("DEVICE_CREDENTIAL_LOCKED");
      return get(key);
    };
    await expect(used.resetLocalDevice!()).rejects.toMatchObject({ code: "store_locked" });
    let failure: unknown;
    try { await used.resume(signal()); } catch (error) { failure = error; }
    expect(enrollmentError(failure)).toBe("store_locked");
    await expect(used.resetLocalDevice!()).rejects.toMatchObject({ code: "failed" });
    credentials.get = get;
    const snapshot = JSON.parse(String(settings.get("device-identity-v0")));
    settings.set("device-identity-v0", JSON.stringify({ ...snapshot, relay: "wss://other.example.test/ws" }));
    await expect(used.resume(signal())).rejects.toMatchObject({ code: "invalid_identity_state" });
    await expect(used.resetLocalDevice!()).rejects.toMatchObject({ code: "failed" });
    expect(attempts).toBe(0);
  } finally { await f.close(); }
});

test("an interrupted local recovery blocks enrollment and can be confirmed again", async () => {
  const f = fixture();
  try {
    const device = f.desktop();
    const readSetting = device.settings.get.bind(device.settings);
    device.settings.get = () => { throw new Error("STORE_RECOVERY_PENDING"); };
    let failure = "STORE_RECOVERY_PENDING";
    const used = device.adapter(async () => {
      if (failure) throw new Error(failure);
      device.settings.get = readSetting;
    });
    await expect(used.resume(signal())).rejects.toMatchObject({ code: "local_recovery_pending" });
    await expect(used.resetLocalDevice!()).rejects.toMatchObject({ code: "local_recovery_pending" });
    failure = "STORE_CREDENTIAL_LOCKED";
    await expect(used.resetLocalDevice!()).rejects.toMatchObject({ code: "store_locked" });
    failure = "STORE_RECOVERY_OTHER_KEYCHAIN";
    await expect(used.resetLocalDevice!()).rejects.toMatchObject({ code: "local_recovery_other_keychain" });
    await expect(used.resume(signal())).rejects.toMatchObject({ code: "local_recovery_pending" });
    failure = "";
    await used.resetLocalDevice!();
    expect(await used.resume(signal())).toBeNull();
  } finally { await f.close(); }
});

test("a corrupt key left by an incomplete enrollment can be recovered before signing in", async () => {
  const f = fixture();
  try {
    const device = f.desktop();
    device.credentials.set("device-signing-key", "malformed");
    const used = device.adapter(async () => { device.credentials.clear(); });
    await expect(used.resume(signal())).rejects.toMatchObject({ code: "local_recovery_required" });
    expect(device.credentials.has("device-signing-key")).toBe(true);
    await used.resetLocalDevice!();
    expect(await used.resume(signal())).toBeNull();
  } finally { await f.close(); }
});

test("signing in with another email keeps this device's identity until the new account is confirmed", async () => {
  const f = fixture();
  try {
    const first = await f.first();
    first.account.close();
    const before = first.device.settings.get("device-identity-v0");
    first.device.cachedThreads.push({
      id: "old-account-fixture", machineId: "fixture-machine", projectId: null, archived: false,
      header: { title: "Old account fixture", cachedIndex: { usageLimits: 1, status: { badge: null, waiting: [], subtasks: [] } } },
    });
    const cancelled = await first.device.signIn("no-account-yet@example.test");
    if (cancelled.kind !== "first") throw new Error("Expected an unbound account");
    (await cancelled.prepare(signal())).close();
    cancelled.close();
    expect(first.device.settings.get("device-identity-v0")).toBe(before);
    expect(first.device.cachedThreads).toHaveLength(1);

    const attempt = await first.device.signIn("no-account-yet@example.test");
    if (attempt.kind !== "first") throw new Error("Expected an unbound account");
    const draft = await attempt.prepare(signal());
    const groups = draft.revealRecoveryCode();
    const account = await draft.confirm(groups[draft.challengeGroup - 1]!, signal());
    expect(account.kind).toBe("verified");
    expect(account.accountLabel).not.toBe(first.account.accountLabel);
    expect(await account.source.threads()).toEqual([]);
    account.close();
    attempt.close();
    const reopened = await first.device.adapter().resume(signal());
    expect(await reopened?.source.threads()).toEqual([]);
    reopened?.close();
  } finally { await f.close(); }
});

test("an installed identity cannot mount a store bound to a different account", async () => {
  const f = fixture();
  try {
    const first = await f.first();
    const other = await f.first(undefined, "second-owner@example.test");
    first.account.close();
    first.device.settings.set("projection-account-v0", other.account.accountLabel);
    await expect(first.device.adapter().resume(signal())).rejects.toMatchObject({ code: "different_account" });
    expect(first.device.mounted).toHaveLength(1);
    expect(first.device.purge.count).toBe(0);
  } finally { await f.close(); }
});

test("the old identity can unregister APNs and FCM over the provisioning socket", async () => {
  const f = fixture(false, undefined, { push: true });
  try {
    const first = await f.first();
    first.account.close();
    const identity = first.device.mounted[0]!;
    const socket = await f.network.connect(identity.account, identity.enrollmentDevice(), signal());
    try {
      await socket.clearPush!("apns");
      await socket.clearPush!("fcm");
    } finally { socket.close(); }
  } finally { await f.close(); }
});

test("a confirmed account replacement cannot open either account with an incomplete purge", async () => {
  const f = fixture();
  try {
    const first = await f.first();
    first.account.close();
    const attempt = await first.device.signIn("replacement-restart@example.test");
    if (attempt.kind !== "first") throw new Error("Expected a new account");
    expect(attempt.completeAutomatically).toBeUndefined();
    const draft = await attempt.prepare(signal());
    expect(draft.replacesLocalData).toBe(true);
    const groups = draft.revealRecoveryCode();
    first.device.purge.fail = true;
    await expect(draft.confirm(groups[draft.challengeGroup - 1]!, signal())).rejects.toThrow("fixture purge failure");
    attempt.close();
    await expect(first.device.adapter().resume(signal())).rejects.toMatchObject({ code: "replacement_pending" });
    await expect(first.device.signIn()).rejects.toMatchObject({ code: "different_account" });
    expect(first.device.mounted).toHaveLength(1);
    first.device.purge.fail = false;
    const resumed = await first.device.signIn("replacement-restart@example.test");
    expect(resumed).toMatchObject({ kind: "verified" });
    expect(first.device.mounted).toHaveLength(2);
    resumed.close();
  } finally { await f.close(); }
});

test("a failed journal write keeps the old identity: the replacement happens only after the journal is durable", async () => {
  const f = fixture();
  try {
    const first = await f.first();
    first.account.close();
    const before = first.device.settings.get("device-identity-v0");
    const signingKey = first.device.credentials.get("device-signing-key");
    const set = first.device.credentials.set.bind(first.device.credentials);
    const attempt = await first.device.signIn("another-account@example.test");
    if (attempt.kind !== "first") throw new Error("Expected an unbound account");
    const draft = await attempt.prepare(signal());
    const groups = draft.revealRecoveryCode();
    first.device.credentials.set = ((key: string, value: string) => {
      if (key === "first-device-enrollment-v0") throw new Error("disk full");
      return set(key, value);
    }) as typeof first.device.credentials.set;
    await expect(draft.confirm(groups[draft.challengeGroup - 1]!, signal())).rejects.toThrow();
    first.device.credentials.set = set;
    expect(first.device.settings.get("device-identity-v0")).toBe(before);
    expect(first.device.credentials.get("device-signing-key")).toBe(signingKey);
    attempt.close();
  } finally { await f.close(); }
});

test("a competing first device can win without reserving or wiping the local store", async () => {
  const f = fixture();
  const address = "competing-first@example.test";
  try {
    const first = await f.first();
    first.account.close();
    const attempt = await first.device.signIn(address);
    if (attempt.kind !== "first") throw new Error("Expected an unbound account");
    const draft = await attempt.prepare(signal());
    const winner = await f.first(undefined, address);
    try {
      const groups = draft.revealRecoveryCode();
      await expect(draft.confirm(groups[draft.challengeGroup - 1]!, signal())).rejects.toThrow();
      expect(first.device.purge.count).toBe(0);
      expect(first.device.settings.get("projection-account-v0")).toBe(first.account.accountLabel);
      await expect(first.device.signIn(address)).rejects.toMatchObject({ code: "different_account" });
      const original = await first.device.adapter().resume(signal());
      expect(original?.accountLabel).toBe(first.account.accountLabel);
      original?.close();
    } finally { winner.account.close(); attempt.close(); }
  } finally { await f.close(); }
});

test("an interrupted identity replacement resumes: leftover keys or a stale snapshot never block the new account", async () => {
  const f = fixture();
  try {
    const first = await f.first();
    first.account.close();
    const oldDevice = first.account.deviceLabel;
    // Interrupt the removal of the old identity right after the new journal is written: the snapshot is
    // already cleared but the old device keys are still there.
    const del = first.device.credentials.delete.bind(first.device.credentials);
    let interrupted = false;
    const attempt = await first.device.signIn("interrupted@example.test");
    if (attempt.kind !== "first") throw new Error("Expected an unbound account");
    const draft = await attempt.prepare(signal());
    const groups = draft.revealRecoveryCode();
    first.device.credentials.delete = ((key: string) => {
      if (key === "device-signing-key" && !interrupted) { interrupted = true; throw new Error("power loss"); }
      return del(key);
    }) as typeof first.device.credentials.delete;
    await expect(draft.confirm(groups[draft.challengeGroup - 1]!, signal())).rejects.toThrow();
    first.device.credentials.delete = del;
    attempt.close();
    expect(interrupted).toBe(true);
    expect(first.device.settings.get("projection-account-v0")).not.toBe(first.account.accountLabel);
    expect(first.device.settings.get("device-identity-v0")).toBeNull();
    await expect(first.device.adapter().resume(signal())).rejects.toMatchObject({ code: "replacement_pending" });
    await expect(first.device.signIn()).rejects.toMatchObject({ code: "different_account" });
    expect(first.device.mounted).toHaveLength(1);

    // Signing in again resumes the journalled account and settles the leftovers instead of failing.
    const again = await first.device.signIn("interrupted@example.test");
    expect(again.kind).toBe("verified");
    if (again.kind === "verified") {
      expect(again.accountLabel).not.toBe(first.account.accountLabel);
      expect(again.deviceLabel).not.toBe(oldDevice);
      again.close();
    }
  } finally { await f.close(); }
});

test("account details come from the signed list and the local profile, and sign-out discards the identity", async () => {
  const f = fixture();
  try {
    const first = await f.first();
    const details = first.account.details!;
    expect(details).toBeDefined();
    const roster = details.roster();
    expect(roster).toHaveLength(1);
    expect(roster[0]).toMatchObject({ device: first.account.deviceLabel, role: "client", current: true });
    expect(details.profile()).toMatchObject({ email });
    expect(details.profile().recoveryConfirmedAt).toBeGreaterThan(0);
    expect(details.relayHost).toBe(new URL(f.endpoint).host);
    expect(details.securityCode(first.account.deviceLabel)).toHaveLength(8);

    // The recovery code is checked against the signed list. Neither it nor a wrong code is kept.
    expect(await details.testRecovery("not a recovery code")).toBe(false);
    expect(await details.testRecovery(first.code)).toBe(true);
    expect(JSON.stringify([...first.device.settings.values()])).not.toContain(first.code);

    await details.rename(first.account.deviceLabel, "Work Mac");
    expect(details.profile().labels[first.account.deviceLabel]).toMatchObject({ name: "Work Mac" });
    await details.remember("dev_other", { name: "Mac", platform: "macos" });
    expect(details.profile().labels["dev_other"]).toMatchObject({ announced: "Mac", platform: "macos" });

    let changed = 0;
    const stop = details.subscribe(() => { changed++; });
    await details.rename(first.account.deviceLabel, "Desk Mac");
    expect(changed).toBeGreaterThan(0);
    stop();

    first.account.close();
    await details.signOut();
    expect(first.device.purge.count).toBe(1);
    expect(first.device.resets.count).toBe(0);
    expect(first.device.settings.get("account-profile-v0") ?? null).toBe(null);
    expect(first.device.settings.get("device-identity-v0") ?? null).toBe(null);
    expect(await first.device.adapter().resume(signal())).toBeNull();
  } finally { await f.close(); }
});

test("sign-out and recovery enrollment retain pending composer text and chip names without enabling reuse", async () => {
  const f = fixture();
  try {
    const first = await f.first();
    const account = first.account.accountLabel;
    const record = await f.machineWithThread(account, first.code);
    const device = first.device.mounted[0]!;
    await until(() => {
      try { return device.openRecord(record.thread, record).supported; } catch { return false; }
    });
    const text = "Pending recovery enrollment fixture";
    const envelope = device.signCommand(record.author, "cmd_reenrollment", { op: "send", thread: record.thread, delivery: "new", text });
    const receipt = resultCommandId(envelope);
    const bridge = {
      async getSetting(owner: string | null, key: string) { return owner === account ? first.device.settings.get(key) ?? null : null; },
      async setSetting(_owner: string | null, key: string, value: unknown) { first.device.settings.set(key, value); },
    };
    const chips = [
      { kind: "attachment", label: "fixture.pdf" },
      { kind: "reference", label: "fixture.ts L1–2" },
    ] as const;
    const old = new ComposerDraftJournal(bridge, account, device.deviceId);
    await old.stage(record.thread, text, { id: envelope.id, from: envelope.from, to: envelope.to, op: "send", thread: record.thread,
      replay: { envelope, deadline: Date.now() + 60_000 }, chips }, "editable");
    const restarted = new ComposerDraftJournal(bridge, account, device.deviceId);
    expect(await restarted.recoveryCopies(record.thread)).toEqual([{ text, receipt, retryUntil: expect.any(Number),
      chips: chips.map(chip => ({ ...chip, replayable: true })) }]);
    await first.account.details!.signOut();
    expect(first.device.purge.count).toBe(1);
    const signedIn = await first.device.signIn();
    if (signedIn.kind !== "existing") throw new Error("Expected recovery enrollment");
    const joined = await signedIn.recover(first.code, signal());
    expect(joined.deviceLabel).not.toBe(device.deviceId);
    const again = new ComposerDraftJournal(bridge, account, joined.deviceLabel);
    expect(await again.recoveryCopies(record.thread)).toEqual([{ text, receipt, retiredSender: true,
      chips: chips.map(chip => ({ ...chip, replayable: false })) }]);
    expect(await again.retry(record.thread, receipt)).toEqual({ kind: "retired_sender" });
    expect(await again.recoveryCopies(record.thread + "-other")).toEqual([]);
    expect(await new ComposerDraftJournal(bridge, "other-fixture-account", joined.deviceLabel).recoveryCopies(record.thread)).toEqual([]);
    joined.close();
    signedIn.close();
  } finally { await f.close(); }
});

test("account enrollment removes a device and rotates the signed account key", async () => {
  const f = fixture();
  try {
    const first = await f.first();
    const account = first.account.accountLabel;
    const root = restoreAccount(first.code);
    const other = createDevice("client");
    const recovery = await f.network.connect(account, root, signal());
    try {
      const initial = await verifiedList(recovery, account);
      const oldActive = initial.activeAccountKey;
      await recovery.append(addEntry(initial, accountSigner(root), joinRequest(other, account), Date.now()));
      const details = first.account.details!;
      await until(() => details.roster().some(entry => entry.device === other.device));

      const result = await details.removeDevice({ account, device: other.device });
      expect(result.rotation).toBe("complete");
      const final = await verifiedList(recovery, account);
      expect(final.get(other.device)?.revokedSeq).toBe(result.revokedSeq);
      expect(final.activeAccountKey).toBeDefined();
      expect(final.activeAccountKey).not.toBe(oldActive);
      await expect(f.network.connect(account, other, signal())).rejects.toThrow();
    } finally { recovery.close(); }
  } finally { await f.close(); }
});

test("an interrupted local sign-out fences stale writes and resumes its purge", async () => {
  const f = fixture();
  try {
    const { account, device, code } = await f.first();
    const details = account.details!;
    const record = await f.machineWithThread(account.accountLabel, code);
    device.settings.set("open-in-editor", "fixture");
    device.purge.fail = true;

    await expect(details.signOut()).rejects.toThrow("fixture purge failure");
    expect(device.credentials.has("local-enrollment-wipe-v0")).toBe(true);
    await expect(details.rename(account.deviceLabel, "Late edit")).rejects.toThrow("Enrollment is closed");
    await expect(device.adapter().resume(signal())).rejects.toThrow("fixture purge failure");

    device.purge.fail = false;
    expect(await device.adapter().resume(signal())).toBeNull();
    expect(device.credentials.size).toBe(0);
    expect(device.settings.get("account-profile-v0")).toBeNull();
    expect(device.settings.get("open-in-editor")).toBe("fixture");
    expect(device.purge.count).toBe(3);

    const root = restoreAccount(code);
    const recovery = await f.network.connect(account.accountLabel, root, signal());
    try {
      const page = await recovery.devices(account.accountLabel, 0);
      const list = DeviceList.verify(page.entries, { account: account.accountLabel });
      expect(list.requireActive(account.deviceLabel, "client").device).toBe(account.deviceLabel);
    } finally { recovery.close(); }
    const attempt = await device.signIn();
    if (attempt.kind !== "existing") throw new Error("Expected an existing account");
    const replacement = await attempt.recover(code, signal());
    expect(replacement.accountLabel).toBe(account.accountLabel);
    expect(replacement.deviceLabel).not.toBe(account.deviceLabel);
    await until(() => device.mounted[1]?.status === "ready");
    expect(device.mounted[1]!.openRecord(record.thread, record)).toMatchObject({ body: { data: { text: "fixture history" } } });
    replacement.close();
    attempt.close();
  } finally { await f.close(); }
});

test("sign-out closes the relay promptly and keeps the identity until local release finishes", async () => {
  const release = Promise.withResolvers<void>();
  let releaseQueued = false;
  const f = fixture(false, () => {
    releaseQueued = true;
    return release.promise;
  });
  let signOut: Promise<void> | undefined;
  try {
    const { account, device } = await f.first();
    await until(() => account.source.connection() === "connected");
    signOut = account.details!.signOut();
    expect(releaseQueued).toBe(true);
    expect(account.source.connection()).toBe("offline");
    await until(() => device.credentials.has("local-enrollment-wipe-v0"));
    expect(device.settings.get("device-identity-v0")).toBeString();
    expect(device.purge.count).toBe(0);
    release.resolve();
    await signOut;
    expect(device.credentials.size).toBe(0);
    expect(device.purge.count).toBe(1);
  } finally {
    release.resolve();
    await signOut?.catch(() => {});
    await f.close();
  }
});

test("local sign-out finishes with the relay offline", async () => {
  const f = fixture();
  try {
    const { account, device } = await f.first();
    await f.relay.stop();
    await account.details!.signOut();
    expect(device.purge.count).toBe(1);
    expect(device.credentials.size).toBe(0);
    expect(await device.adapter().resume(signal())).toBeNull();
  } finally { await f.close(); }
});

test("管理登录方式 through the desktop adapter's account details reaches the real service with the client's own headers", async () => {
  // The harness neither sets nor replaces Origin: the service is configured with the origin the client derives from its endpoint, so a
  // client that sent no Origin (or another) would get 403 from the very first call, as it would in the app.
  const f = fixture(true, undefined, { untouched: true, recovery: true });
  try {
    const first = await f.first();
    const details = first.account.details!;
    const port = accountLoginMethodsPort(details)!;
    expect(port).toBeDefined();
    expect(port.canAddPasskey).toBe(false);
    expect(port.canRegenerateRecovery).toBe(true);
    expect(await port.probe!()).toBe("supported");
    // The sign-in address this client signed in with is known, so only the one-time code is asked for.
    expect(port.reauth!.email).toBe(email);
    await expect(port.listMethods()).rejects.toMatchObject({ kind: "reauth_required" });
    await port.reauth!.sendCode(email);
    await port.reauth!.verifyCode(email, f.auth.sent.get(email)!);
    expect(await port.listMethods()).toEqual([expect.objectContaining({ kind: "email", address: email })]);
    // The recovery rotation runs on the same details: a code to the address, the current code, then the new code typed again.
    await port.recoveryStepUp!.sendCode(email);
    const issued = await port.regenerateRecoveryCode({ currentCode: first.code, email, otp: f.auth.sent.get(email)! });
    const code = issued.groups.join("-");
    await issued.confirmSaved(code);
    expect(await port.stagedRecovery!.status()).toBe("none");
    port.close();
    await expect(port.listMethods()).rejects.toMatchObject({ kind: "reauth_required" });
  } finally { await f.close(); }
}, 20_000);

for (const os of ["macos", "ios"] as const) {
  test(`管理登录方式 through the ${os === "ios" ? "iPhone" : "desktop"} host composition (hostAccount) against the real service, client headers untouched`, async () => {
    // `hostAccount` is the one composition EnrollmentDesktop.tsx and MobileVerified.tsx both build their account settings with. The service
    // is configured with the origin the client derives from its endpoint and the harness sets no header, so a client that sent no Origin
    // would be refused (403) from the first call.
    const f = fixture(true, undefined, { untouched: true, recovery: os === "ios" });
    try {
      const first = await f.first();
      const account = hostAccount(first.account.details!, { os, signOut: async () => {}, allowInsecureLoopback: true });
      const settings = account.settings();
      // The settings carry the port (so the phone's 管理登录方式 row is drawn), the page's other actions, and no web address.
      const port = settings.loginMethodsPort!;
      expect(port).toBeDefined();
      expect(settings.relay).toBe(new URL(f.endpoint).host);
      expect(settings.signOut).toBeDefined();
      expect(JSON.stringify(settings)).not.toContain("/admin");
      // The same port on every settings rebuild: a rebuild must not start a new session.
      expect(account.settings().loginMethodsPort).toBe(port);
      // No native WebAuthn on either platform: nothing offers a passkey.
      expect(port.canAddPasskey).toBe(false);
      expect(port.reauth!.verifyPasskey).toBeUndefined();
      expect(await port.probe!()).toBe("supported");
      await expect(port.listMethods()).rejects.toMatchObject({ kind: "reauth_required" });
      await port.reauth!.sendCode(email);
      await port.reauth!.verifyCode(email, f.auth.sent.get(email)!);
      expect(await port.listMethods()).toEqual([expect.objectContaining({ kind: "email", address: email })]);
      if (os === "ios") {
        // The recovery rotation through the phone's composition, and its staged state read back.
        await port.recoveryStepUp!.sendCode(email);
        const issued = await port.regenerateRecoveryCode({ currentCode: first.code, email, otp: f.auth.sent.get(email)! });
        await issued.confirmSaved(issued.groups.join("-"));
        expect(await port.stagedRecovery!.status()).toBe("none");
      }
      // Leaving the settings (or the window) cancels what is in flight and forgets the session.
      account.close();
      await expect(port.listMethods()).rejects.toMatchObject({ kind: "reauth_required" });
    } finally { await f.close(); }
  }, 20_000);
}

// Exercise the real local socket, signed relay, clients and SQLite daemon slots.
// Email, key storage, peer attestation and the agent are fixtures. Client projections run in memory.
async function isolatedDesktop() {
  const f = fixture(false, undefined, { localUpgrade: true, replayProjection: true });
  const device = f.desktop();
  const home = realpathSync(mkdtempSync(join(tmpdir(), "bosun-qa-")));
  chmodSync(home, 0o700);
  const paths = bosunPaths(home);
  const project = { id: "prj_qa", name: "QA fixture", path: home };
  const projects = new StaticProjectRegistry([project]);
  const runtimes: RuntimeInventory[] = [{
    id: "codex", name: "codex", installed: true, path: null, version: null, login: "logged_in", accounts: [],
    health: { ok: true, checkedAt: Date.now(), failure: null },
  }];
  const makeCore = (home: string, store: DaemonStore, identity: MachineIdentity,
    relay: NonNullable<ConstructorParameters<typeof Bosund>[0]["relay"]>) => new Bosund({
      home, store, identity, relay, projects, openAdapter: (_thread, config) => FakeRuntimeAdapter.open(config), log() {},
      discovery: { name: "QA fixture", inventory: {
        refreshRuntimes: async () => runtimes, inventory: () => runtimes, rateLimits: () => [],
        quotaSink: () => () => {}, accountFor: () => "unknown",
      } },
    });
  let stop: (() => Promise<void>) | undefined;
  async function boot() {
    await stop?.();
    expect(await device.adapter().resume(signal())).toBeNull();
    const machine = await loadMachineKey(paths);
    const store = new DaemonStore(new SqliteEventLog(paths.stateDb));
    const attachment = new LocalAccountAttachment({
      home, db: store.log.db, settings: url => ({ url }),
      async start({ paths, store, identity, relay }) {
        const core = makeCore(paths.home, store, identity, relay);
        await core.start();
        return core;
      },
    });
    const broker = new LocalRelayBroker({
      home, daemon: machine, verifyPeer: () => true,
      onUpgradeAccount: (request, signal) => attachment.upgrade(request, signal),
    });
    const listener = await broker.listenUnixSocket(join(home, "run"));
    const bridge = { ...unixBridgeFor(listener.path), async start() {} };
    let core: Bosund | undefined;
    let session: Awaited<ReturnType<typeof openNativeLocalSession>> | undefined;
    stop = async () => {
      stop = undefined;
      session?.close();
      bridge.closeAll();
      await attachment.close();
      await core?.stop();
      await listener.stop();
      await broker.stop();
      store.close();
    };
    session = await openNativeLocalSession({
      bridge, channel: "staging", socketPath: listener.path, secureStore: device.stores.secureStore,
      localStore: {
        async getSetting(_account, key) { return device.settings.get(key) ?? null; },
        async setSetting(_account, key, value) { device.settings.set(key, value); },
      },
    }, signal());
    expect((await session.localMachine.ensureReady()).status).toBe("ready");
    const account = broker.activeAccount()!;
    pinAccount(store.log.db, account);
    core = makeCore(home, store, new MachineIdentity(machine, account, store.log.db), {
      url: LOCAL_RELAY_URL, openSocket: () => broker.openInProcessWebSocket(LOCAL_RELAY_URL),
    });
    await core.start();
    const source = session.source;
    await until(async () => (await source.machines()).some(row => row.id === machine.device && row.online));
    return { session, source, store, account, machine: machine.device, instance: broker.daemonInstanceId };
  }
  return { boot, home, device, projectId: project.id, relay: f.relay, async close() {
    await stop?.();
    await f.close();
    rmSync(home, { recursive: true, force: true });
  } };
}

async function requestFixtureApproval(source: DataSource, machineId: string, projectId: string, marker: string) {
  const events: DataEvent[] = [];
  const unsubscribe = source.subscribe(event => events.push(event));
  try {
    const thread = await source.commandActions!.createThread({ machineId, projectId, runtime: "codex" });
    await until(() => events.some(event => event.type === "thread" && event.summary.id === thread));
    await source.sendMessage(thread, `approve echo ${marker}`);
    await until(() => events.some(event => event.type === "item" && event.threadId === thread &&
      event.item.kind === "approval" && event.item.state === "pending"));
    const pending = events.find(event => event.type === "item" && event.threadId === thread && event.item.kind === "approval");
    if (pending?.type !== "item") throw new Error("missing approval");
    expect(JSON.stringify(events)).toContain(marker);
    return { thread, card: pending.item.id, marker };
  } finally { unsubscribe(); }
}

test("B03 signed-out desktop replays local tool history after a full daemon and client restart", async () => {
  const qa = await isolatedDesktop();
  try {
    const first = await qa.boot();
    const { thread, card, marker } = await requestFixtureApproval(first.source, first.machine, qa.projectId, "B03-local");
    expect(first.store.items(thread, "command")).toHaveLength(0);
    await first.source.approve(thread, card, "approve_once");
    await until(async () => (await first.source.timeline(thread, 30)).some(row =>
      row.item.kind === "assistant" && row.item.md === "done" && !row.item.streaming));
    const before = await first.source.timeline(thread, 30);
    expect(JSON.stringify(before)).toContain(marker);
    expect(first.store.items(thread, "command")).toMatchObject([{ data: { output: "ok", exitCode: 0 } }]);
    const second = await qa.boot();
    expect(second.instance).not.toBe(first.instance);
    expect(second.machine).toBe(first.machine);
    expect(second.account).toBe(first.account);
    await until(() => second.session.localThreadIds?.().includes(thread) === true);
    await until(async () => (await second.source.timeline(thread, 30)).length >= before.length);
    const replay = await second.source.timeline(thread, 30);
    expect(replay.map(row => row.item.id)).toEqual(before.map(row => row.item.id));
    expect(JSON.stringify(replay)).toContain(marker);
    expect(second.store.item(thread, card)?.data.resolution).toMatchObject({ decision: "approve_once" });
    expect(second.store.items(thread, "command")).toMatchObject([{ data: { output: "ok", exitCode: 0 } }]);
    await second.source.sendMessage(thread, "B03-resumed");
    await until(async () => (await second.source.timeline(thread, 30)).some(row =>
      row.item.kind === "assistant" && row.item.md === "echo: B03-resumed" && !row.item.streaming));
    expect(second.store.items(thread, "command")).toHaveLength(1);
    expect(qa.relay.store.hasThreadGrant(second.account, thread)).toBe(false);
    console.info(`B03 signed out, two broker instances, ${replay.length} replayed items, one approved simulated command, resumed turn OK`);
  } finally { await qa.close(); }
}, 30_000);

test("Q01 three synthetic identities on one desktop cannot see or approve each other's pending turns", async () => {
  const qa = await isolatedDesktop();
  let current: VerifiedEnrollment | undefined;
  const prior: Array<{ account: string; machine: string; thread: string; card: string; marker: string; source: DataSource }> = [];
  try {
    const local = await qa.boot();
    for (const n of [1, 2, 3]) {
      const signIn = await qa.device.signIn(`qa-q01-${n}@example.test`);
      if (signIn.kind !== "first") throw new Error("expected a new synthetic identity");
      const setup = await signIn.prepare(signal());
      current = await setup.confirm(setup.revealRecoveryCode()[setup.challengeGroup - 1]!, signal());
      signIn.close();
      await local.session.attachSignedInAccount!(current.localAttachment!, signal());
      const { source, accountLabel } = current;
      await until(async () => (await source.machines()).some(row => row.online));
      const machines = await source.machines();
      const machine = machines.find(row => row.online)!.id;
      const own = await requestFixtureApproval(source, machine, qa.projectId, `Q01-private-${n}`);
      expect(qa.relay.store.hasThreadGrant(accountLabel, own.thread)).toBe(true);
      const threads = await source.threads();
      expect(threads.map(row => row.id)).toContain(own.thread);
      const history = await source.timeline(own.thread, 30);
      expect(JSON.stringify(history)).toContain(own.marker);
      expect(history.some(row => row.item.id === own.card && row.item.kind === "approval" && row.item.state === "pending")).toBe(true);
      for (const old of prior) {
        expect(old.account).not.toBe(accountLabel);
        expect(machines.map(row => row.id)).not.toContain(old.machine);
        expect(threads.map(row => row.id)).not.toContain(old.thread);
        expect(qa.relay.store.hasThreadGrant(accountLabel, old.thread)).toBe(false);
        const timeline = await source.timeline(old.thread, 30);
        expect(JSON.stringify(timeline)).not.toContain(old.marker);
        expect(timeline.map(row => row.item.id)).not.toContain(old.card);
        await expect(source.approve(old.thread, old.card, "approve_once")).rejects.toThrow();
        await expect(source.approve(own.thread, old.card, "approve_once")).rejects.toThrow();
        await expect(old.source.approve(old.thread, old.card, "approve_once")).rejects.toThrow();
        const previous = new DaemonStore(new SqliteEventLog(bosunPaths(join(qa.home, "signed-in", old.account)).stateDb));
        try {
          expect(previous.item(old.thread, old.card)).toBeDefined();
          expect(previous.items(old.thread, "command")).toHaveLength(0);
        } finally { previous.close(); }
      }
      console.info(`Q01 identity ${n} own pending card, ${prior.length} previous identities isolated`);
      if (n === 3) {
        const events: DataEvent[] = [];
        const unsubscribe = source.subscribe(event => events.push(event));
        try {
          await source.approve(own.thread, own.card, "approve_once");
          await until(() => events.some(event => event.type === "item" && event.threadId === own.thread &&
            event.item.kind === "assistant" && event.item.md === "done" && !event.item.streaming));
        } finally { unsubscribe(); }
      } else {
        prior.push({ account: accountLabel, machine, ...own, source });
        await current.details!.signOut();
        expect(await qa.device.adapter().resume(signal())).toBeNull();
        expect(qa.device.purge.count).toBe(n);
      }
    }
  } finally {
    current?.close();
    await qa.close();
  }
}, 45_000);
