import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BlobTransfer } from "@bosun/crypto/blob-transfer";
import { createDevice } from "@bosun/identity";
import { LocalRelayBroker } from "../../apps/bosund/src/local-relay.ts";
import { humanLocalFailure, localStartupBanner, STARTUP_BANNER_DELAY_MS } from "../../apps/client/src/enrollment/local-mode.ts";
import { openNativeLocalSession } from "../../apps/client/src/enrollment/local-session.ts";
import {
  BoundedDedupeSet, createLocalSocketBlobFetch, DualPathWebSocket, envelopeDedupeKey,
  LOCAL_RELAY_URL, LocalSocketWebSocket, type NativeLocalRelayBridge,
} from "../../apps/client/src/net/dual-path-socket.ts";
import { RelayConnection } from "../../apps/client/src/net/relay-connection.ts";
import { unixBridgeFor } from "../integration/local-relay-bridge.fixture.ts";

class FakeWs {
  readyState = 0;
  onopen: ((ev: Event) => void) | null = null;
  onmessage: ((ev: MessageEvent) => void) | null = null;
  onclose: ((ev: CloseEvent) => void) | null = null;
  onerror: ((ev: Event) => void) | null = null;
  sent: string[] = [];
  closed = false;

  open() {
    this.readyState = 1;
    this.onopen?.({ type: "open" } as Event);
  }
  deliver(data: string) {
    this.onmessage?.({ type: "message", data } as MessageEvent);
  }
  send(data: string) {
    this.sent.push(data);
  }
  close(code = 1000, reason = "") {
    if (this.closed) return;
    this.closed = true;
    this.readyState = 3;
    this.onclose?.({ type: "close", code, reason, wasClean: code === 1000 } as CloseEvent);
  }
}

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

describe("P3 local-mode pure presentation & error normalization", () => {
  test("startup banner stays hidden for first 300ms, reveals after 300ms, hides when ready", () => {
    const t0 = 10_000;
    const starting = { status: "starting" as const, startedAt: t0, otherDataDirs: [] };
    expect(localStartupBanner(starting, t0)).toBeNull();
    expect(localStartupBanner(starting, t0 + STARTUP_BANNER_DELAY_MS - 1)).toBeNull();
    expect(localStartupBanner(starting, t0 + STARTUP_BANNER_DELAY_MS)).toEqual({
      kind: "starting",
      text: "正在启动本机…",
    });
    expect(localStartupBanner({
      status: "ready",
      device: "dev_aaaaaaaaaaaaaaaaaaaaaaaaaa",
      version: "0.7.0",
      channel: "production",
      socketPath: "/tmp/local-relay.sock",
      dataDir: "/tmp/local",
      daemonInstanceId: "inst-1",
      mode: "local",
      otherDataDirs: [],
    }, t0 + 5_000)).toBeNull();
  });

  test("failed, disabled, newer_version_running, schema_too_new map to concise non-blocking messages", () => {
    expect(localStartupBanner({ status: "failed", reason: "启动超时", otherDataDirs: [] }, 0)).toEqual({
      kind: "failed",
      text: "启动超时",
      canRetry: true,
    });
    expect(localStartupBanner({ status: "newer_version_running", runningVersion: "0.9.0", otherDataDirs: [] }, 0)?.kind).toBe("newer_version");
    expect(localStartupBanner({ status: "schema_too_new", schemaVersion: 99, otherDataDirs: [] }, 0)?.kind).toBe("schema_too_new");
    expect(humanLocalFailure("foreign_installation")).not.toContain("foreign");
    expect(humanLocalFailure("service_manager_unavailable")).not.toContain("launchd");
  });
});

describe("P3 DualPathWebSocket, LocalSocketWebSocket & R1-H5", () => {
  test("R1-H5: DualPathWebSocket operates single-active primary-with-failover (never dual handshakes) and dedupes signed envelopes across failover", () => {
    const dedupe = new BoundedDedupeSet();

    // 1. Primary local succeeds -> cloud is NEVER opened (zero dual handshakes!)
    const local1 = new FakeWs();
    let cloudOpened1 = 0;
    const received1: string[] = [];
    const dual1 = new DualPathWebSocket("wss://relay.example.test/ws", {
      openLocal: () => local1 as unknown as WebSocket,
      openCloud: () => { cloudOpened1++; return new FakeWs() as unknown as WebSocket; },
      dedupe,
    });
    dual1.onmessage = (ev) => received1.push(String(ev.data));
    local1.open();
    expect(cloudOpened1).toBe(0);
    expect(dual1.activePath).toBe("local");
    expect(dual1.localConnected).toBe(true);
    expect(dual1.cloudConnected).toBe(false);

    // Handshake / outbound frame goes strictly to the single active socket
    dual1.send(JSON.stringify({ v: 0, t: "hello", device: "dev_client" }));
    expect(local1.sent).toHaveLength(1);

    // Unsigned / forged frame returns null dedupe key -> NEVER poisons a subsequent valid signed frame!
    const forged = JSON.stringify({ v: 0, t: "rec", thread: "thr_1", epoch: 0, seq: 7 });
    expect(envelopeDedupeKey(forged)).toBeNull();
    local1.deliver(forged);
    const signedRec = JSON.stringify({ v: 0, t: "rec", thread: "thr_1", epoch: 0, seq: 7, sig: "valid_sig_abc" });
    expect(envelopeDedupeKey(signedRec)).toBe("rec:thr_1:0:7:valid_sig_abc");
    local1.deliver(signedRec);
    // MetaEnvelope dedupes via signature (`body` + `sig`, no `id` field)
    const signedMeta = JSON.stringify({ v: 0, t: "meta", thread: "thr_1", body: "eyJ0IjoxfQ", sig: "meta_sig_xyz" });
    expect(envelopeDedupeKey(signedMeta)).toBe("meta:thr_1:meta_sig_xyz");
    local1.deliver(signedMeta);
    expect(received1).toHaveLength(3);

    // Post-open drop closes cleanly so RelayConnection performs a fresh handshake on reconnect
    let closed1 = false;
    dual1.onclose = () => { closed1 = true; };
    local1.close(1006, "local_down");
    expect(closed1).toBe(true);
    expect(dual1.readyState).toBe(DualPathWebSocket.CLOSED);

    // 2. Reconnect: local fails BEFORE opening -> transparently fails over to cloud BEFORE emitting open/close!
    const local2 = new FakeWs();
    const cloud2 = new FakeWs();
    const received2: string[] = [];
    let opened2 = 0;
    const dual2 = new DualPathWebSocket("wss://relay.example.test/ws", {
      openLocal: () => local2 as unknown as WebSocket,
      openCloud: () => cloud2 as unknown as WebSocket,
      dedupe,
    });
    dual2.onopen = () => { opened2++; };
    dual2.onmessage = (ev) => received2.push(String(ev.data));
    local2.close(1006, "local_unavailable");
    expect(dual2.readyState).toBe(DualPathWebSocket.CONNECTING);
    cloud2.open();
    expect(opened2).toBe(1);
    expect(dual2.activePath).toBe("cloud");
    expect(dual2.cloudConnected).toBe(true);

    // Duplicate signed record & meta replayed across failover are suppressed by shared dedupe!
    cloud2.deliver(signedRec);
    cloud2.deliver(signedMeta);
    expect(received2).toHaveLength(0);
    expect(dual2.duplicatesSuppressed).toBe(2);

    // Different signature at same seq is NOT suppressed by earlier different signature
    const otherSigRec = JSON.stringify({ v: 0, t: "rec", thread: "thr_1", epoch: 0, seq: 8, sig: "sig_8" });
    cloud2.deliver(otherSigRec);
    expect(received2).toHaveLength(1);
    dual2.close();
  });

  test("R1-H5: LocalSocketWebSocket closes 4409 on instance mismatch and RelayConnection invokes onInstanceFenced to adopt new daemonInstanceId", async () => {
    let activeInstanceId = "stale-inst";
    let reprobeCount = 0;
    const openedExpectedIds: string[] = [];
    const seenWelcomes: string[] = [];

    const mkBridge = (): NativeLocalRelayBridge => {
      let currentInst = "fresh-inst-2";
      const queues = new Map<number, string[]>();
      let seq = 1;
      return {
        async connectLocalRelay() {
          const id = seq++;
          queues.set(id, []);
          return id;
        },
        async send(id, text) {
          const msg = JSON.parse(text) as { t?: string };
          if (msg.t === "hello") {
            queues.get(id)?.push(JSON.stringify({
              v: 0, t: "welcome", device: "dev_aaaaaaaaaaaaaaaaaaaaaaaaaa", online: [], daemonInstanceId: currentInst,
            }));
          }
        },
        async receive(id) {
          return queues.get(id)?.shift() ?? null;
        },
        async close(id) {
          queues.delete(id);
        },
      };
    };

    const bridge = mkBridge();
    const relay = new RelayConnection({
      url: LOCAL_RELAY_URL,
      token: "dev-token",
      allowInsecureLoopback: true,
      identity: {
        account: "acc_aaaaaaaaaaaaaaaaaaaaaaaaaa",
        deviceId: "dev_aaaaaaaaaaaaaaaaaaaaaaaaaa",
        signRelayChallenge: () => { throw new Error("unused"); },
        checkpoint: () => null,
        pause: () => {},
        syncDeviceList: async () => {},
        applyDeviceEntry: async () => {},
      },
      projection: {
        threads: async () => [],
        thread: async () => { throw new Error("unused"); },
        subscribe: () => () => {},
        cursor: async () => ({ epoch: 0, seq: 0, headHash: "" }),
        verifyRecord: () => {},
        applyRecord: async () => ({ epoch: 0, seq: 0, headHash: "" }),
        applyFrame: async () => {},
        clearFrames: async () => {},
      },
      openSocket: (url) => {
        openedExpectedIds.push(activeInstanceId);
        return new LocalSocketWebSocket(url, bridge, { expectedInstanceId: activeInstanceId, pollMs: 1 }) as unknown as WebSocket;
      },
      onInstanceFenced: async () => {
        reprobeCount++;
        activeInstanceId = "fresh-inst-2";
      },
      onMessage: (msg) => {
        if (msg.t === "welcome") seenWelcomes.push(String(msg.daemonInstanceId ?? ""));
      },
    });
    cleanups.push(() => relay.stop());

    relay.start();
    const deadline = Date.now() + 2000;
    while (relay.connection() !== "connected" && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(reprobeCount).toBe(1);
    expect(openedExpectedIds).toEqual(["stale-inst", "fresh-inst-2"]);
    expect(seenWelcomes).toEqual(["fresh-inst-2"]);
    expect(relay.connection()).toBe("connected");
  });
});

describe("C1 + C2 + R1-H1: openNativeLocalSession isolation, full bootstrap, zero-TCP blobs, and channel separation", () => {
  async function startupFixture(channel: "staging" | "production", opts: {
    startError?: string; disabled?: boolean; missingStart?: boolean; socketPath?: string;
    startWait?: Promise<void>; startupTimeoutMs?: number;
  } = {}) {
    const settings = new Map<string, unknown>();
    const keys = new Map<string, string>();
    const events: string[] = [];
    let instance = "older-daemon";
    let nextConnection = 0;
    const replies = new Map<number, string>();
    if (opts.disabled) settings.set("local-mode:staging:disabled-v1", true);
    const session = await openNativeLocalSession({
      channel,
      socketPath: opts.socketPath,
      startupTimeoutMs: opts.startupTimeoutMs,
      bridge: {
        ...(!opts.missingStart && { async start() {
          events.push("start");
          if (opts.startError) throw new Error(opts.startError);
          await opts.startWait;
          instance = "bundled-daemon";
        } }),
        async connectLocalRelay() {
          events.push("connect");
          return ++nextConnection;
        },
        async send(id, frame) {
          const request = JSON.parse(frame);
          if (request.t === "local_status") {
            replies.set(id, JSON.stringify({ t: "local_status_result", account: request.account,
              device: "dev_aaaaaaaaaaaaaaaaaaaaaaaaaa", version: "0.1.0", daemonInstanceId: instance }));
          }
        },
        async receive(id) { return replies.get(id) ?? null; },
        async close(id) { replies.delete(id); },
      },
      secureStore: {
        async get(key) { return keys.get(key) ?? null; },
        async set(key, value) { keys.set(key, value); },
        async delete(key) { keys.delete(key); },
      },
      localStore: {
        async getSetting(_scope, key) { return settings.get(key) ?? null; },
        async setSetting(_scope, key, value) { settings.set(key, value); },
      },
    }, new AbortController().signal);
    cleanups.push(() => session.close());
    return { localMachine: session.localMachine, events };
  }

  test("bundled staging startup runs before connecting even when an older daemon answers", async () => {
    const { localMachine, events } = await startupFixture("staging");
    expect(await localMachine.ensureReady()).toMatchObject({ status: "ready", daemonInstanceId: "bundled-daemon" });
    expect(events.slice(0, 2)).toEqual(["start", "connect"]);
  });

  test.each([
    ["signature_invalid", "本机服务签名校验失败，请重新安装 Bosun"],
    ["local_daemon_rolled_back", "新版本启动失败，已恢复到之前的服务"],
    ["local_daemon_schema_too_new", "本机数据由更新版本的 Bosun 创建，请更新 Bosun 后再打开"],
    ["local_daemon_disabled", "本机服务已停用"],
    ["local_daemon_start_failed", "本机服务暂时无法启动，请重试"],
    ["bootstrap_failed", "macOS 未能启动本机服务，请重试"],
    ["local_daemon_job_loaded", "现有本机服务仍在运行，暂时无法换用此版本"],
    ["local_daemon_state_locked", "本机数据正在使用，请稍后重试"],
    ["local_daemon_copy_failed", "无法写入应用包内的本机服务，请重试"],
    ["rollback_failed", "本机服务启动失败，旧版本也未能恢复"],
  ])("bundled staging startup failure %s stops before any probe of the older daemon", async (code, reason) => {
    const { localMachine, events } = await startupFixture("staging", { startError: code });
    expect(await localMachine.ensureReady()).toMatchObject({ status: "failed", reason });
    expect(events).toEqual(["start"]);
  });

  test("a timed-out staging launch never probes the old daemon, even if native start returns later", async () => {
    const pending = Promise.withResolvers<void>();
    const { localMachine, events } = await startupFixture("staging", { startWait: pending.promise, startupTimeoutMs: 0 });
    expect(await localMachine.ensureReady()).toMatchObject({ status: "failed", reason: "本机服务启动等待超时，请重试" });
    pending.resolve();
    await pending.promise;
    expect(events).toEqual(["start"]);
  }, 1000);

  test("staging fails closed when the native launch bridge is missing, even with an explicit socket", async () => {
    const { localMachine, events } = await startupFixture("staging", { missingStart: true, socketPath: "/fixture/local-relay.sock" });
    expect(await localMachine.ensureReady()).toMatchObject({ status: "failed", reason: humanLocalFailure("bundle_missing") });
    expect(events).toEqual([]);
  });

  test("bundled staging startup respects the saved disable setting until explicitly enabled", async () => {
    const { localMachine, events } = await startupFixture("staging", { disabled: true });
    expect(await localMachine.ensureReady()).toMatchObject({ status: "disabled" });
    expect(events).toEqual([]);
    expect(await localMachine.enable()).toMatchObject({ status: "ready", daemonInstanceId: "bundled-daemon" });
    expect(events.slice(0, 2)).toEqual(["start", "connect"]);
  });

  test("production reuses its healthy local daemon without calling the installer", async () => {
    const { localMachine, events } = await startupFixture("production");
    expect(await localMachine.ensureReady()).toMatchObject({ status: "ready", daemonInstanceId: "older-daemon" });
    expect(events).not.toContain("start");
  });

  test("isolates local store from projection-account-v0 / purgeAccount, completes full local_bootstrap, and serves blobs with zero TCP", async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "bosun-c1c2-")));
    chmodSync(dir, 0o700);
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    const daemon = createDevice("machine");
    const broker = new LocalRelayBroker({
      home: join(dir, "daemon"),
      daemon,
      verifyPeer: () => true,
    });
    const listener = await broker.listenUnixSocket(join(dir, "run"));
    const bridge = unixBridgeFor(listener.path);
    cleanups.push(async () => {
      bridge.closeAll();
      await listener.stop();
      await broker.stop();
    });

    // Shared cloud store tracker: assert local mode NEVER calls bindAccount or writes cloud keys!
    const sharedSettings = new Map<string, unknown>();
    const secureKeys = new Map<string, string>();
    let bindAccountCalls = 0;

    const sharedStore = {
      async getSetting(accountId: string | null, key: string) {
        return sharedSettings.get(`${accountId ?? "local"}:${key}`) ?? null;
      },
      async setSetting(accountId: string | null, key: string, value: unknown) {
        sharedSettings.set(`${accountId ?? "local"}:${key}`, value);
      },
      async bindAccount() {
        bindAccountCalls++;
        return true;
      },
    };
    const secureStore = {
      async get(slot: string) { return secureKeys.get(slot) ?? null; },
      async set(slot: string, value: string) { secureKeys.set(slot, value); },
      async delete(slot: string) { secureKeys.delete(slot); },
    };

    const ac = new AbortController();
    const session = await openNativeLocalSession({
      bridge: { ...bridge, async start() { /* The fixture already started its Unix broker. */ } },
      secureStore,
      localStore: sharedStore,
      channel: "staging",
      socketPath: listener.path,
    }, ac.signal);
    cleanups.push(() => session.close());

    // C1: Local mode NEVER touched bindAccount, projection-account-v0, or device-identity-v0!
    expect(bindAccountCalls).toBe(0);
    expect(sharedSettings.has("local:projection-account-v0")).toBe(false);
    expect(sharedSettings.has("local:device-identity-v0")).toBe(false);
    // R1-H1: Staging channel uses isolated `local-mode:staging:` namespace for keys & settings!
    expect(secureKeys.has("local-mode:staging:device-signing-key")).toBe(true);
    expect(secureKeys.has("local-mode:staging:device-encryption-key")).toBe(true);
    expect(secureKeys.has("local-mode:device-signing-key")).toBe(false);
    expect(sharedSettings.has("local:local-mode:staging:device-identity-v0")).toBe(true);

    // C2: ensureReady probes local_status (receiving joinRequest), runs local_bootstrap, and connects LiveSession!
    const ready = await session.localMachine.ensureReady();
    expect(ready.status).toBe("ready");
    if (ready.status !== "ready") throw new Error("expected ready");
    expect(ready.device).toBe(daemon.device);
    expect(ready.channel).toBe("staging");

    // Wait for LiveSession to authenticate against the bootstrapped LocalRelayBroker!
    const deadline = Date.now() + 3000;
    while (session.source.connection() !== "connected" && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 15));
    }
    expect(session.source.connection()).toBe("connected");

    // C1: Simulated cloud purgeAccount clears unprefixed cloud keys, leaving local-mode:* untouched!
    for (const k of ["local:projection-account-v0", "local:device-identity-v0", "local:account-profile-v0"]) {
      sharedSettings.delete(k);
    }
    expect(sharedSettings.has("local:local-mode:staging:device-identity-v0")).toBe(true);
    expect(sharedSettings.has("local:local-mode:staging:self-grant-v1")).toBe(true);

    // C2: Zero-TCP createLocalSocketBlobFetch rejects external hosts and transfers encrypted blobs over Unix socket!
    const blobFetch = createLocalSocketBlobFetch(bridge, listener.path);
    await expect(blobFetch("https://relay.example.com/v0/blobs/abc")).rejects.toThrow(TypeError);

    // Verify full BlobTransfer roundtrip using createLocalSocketBlobFetch against the live broker!
    const ws = new LocalSocketWebSocket(LOCAL_RELAY_URL, bridge, { socketPath: listener.path, pollMs: 2 });
    cleanups.push(() => ws.close());
    await new Promise<void>((res) => { ws.onopen = () => res(); });
    const bt = new BlobTransfer(LOCAL_RELAY_URL, (msg) => { ws.send(JSON.stringify(msg)); return true; }, blobFetch);
    ws.addEventListener("message", (ev: unknown) => {
      const parsed = JSON.parse(String((ev as { data: unknown }).data));
      bt.receive(parsed);
    });
    // Authenticate raw socket as daemon to run blob_put/blob_get RPCs
    const { relayAuthResponse } = await import("@bosun/protocol");
    ws.send(JSON.stringify({ v: 0, t: "hello", account: broker.activeAccount(), device: daemon.device, mode: "device" }));
    await new Promise<void>((res) => {
      ws.addEventListener("message", (ev: unknown) => {
        const m = JSON.parse(String((ev as { data: unknown }).data));
        if (m.t === "challenge") {
          ws.send(JSON.stringify(relayAuthResponse(m, LOCAL_RELAY_URL, broker.activeAccount()!, daemon.device, daemon.sign.seed)));
        } else if (m.t === "welcome") res();
      });
    });
    const bigPayload = new Uint8Array(640 * 1024); // > 512 KiB -> exercises multi-chunk local_blob_put/get!
    for (let i = 0; i < bigPayload.length; i++) bigPayload[i] = i & 0xff;
    const ref = await bt.upload(bigPayload);
    const roundtrip = await bt.download(ref);
    expect(roundtrip).toEqual(bigPayload);
  });
});
