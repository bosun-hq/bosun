import { describe, expect, test } from "bun:test";
import {
  accountKey,
  addEntry,
  buildGrant,
  commitThreadKey,
  createAccount,
  createDevice,
  DeviceList,
  deviceSigner,
  genesisEntry,
  joinRequest,
  keyActiveEntry,
  Keyring,
  newKey,
  newThread,
} from "@bosun/identity";
import { stageAccountSetting, USER_S3_SETTING_FIELD } from "@bosun/identity/account-settings";
import {
  b64u,
  buildRecord,
  FRAME_BOOT_LIMIT,
  FRAME_FRESHNESS_MS,
  fromB64u,
  genesisHash,
  ProtocolError,
  relayAuthDigest,
  type UserS3StorageConfig,
} from "@bosun/protocol";
import { ed25519Verify, generateStorageId, sealBlob, sha256 } from "@bosun/crypto";
import {
  batchGroups,
  batchKey,
  buildWebPushRegisterMessage,
  compactNumber,
  DemoDataSource,
  DesktopBridgeDataSource,
  detectWebPushEnvironment,
  ENCRYPTION_KEY_SLOT,
  formatBalance,
  formatBytes,
  formatMoney,
  formatPasteFilename,
  getDesktopBridgeConfig,
  IndexedDbLocalStore,
  loadDeviceKeys,
  MemoryDeviceKeyStore,
  MemoryLocalStore,
  PASTE_TEXT_LIMIT,
  permissionModesUpTo,
  modeCeiling,
  processPastedText,
  runtimeCatalogs,
  saveDeviceKeys,
  SIGNING_KEY_SLOT,
  urlBase64ToUint8Array,
  validateRelayUrl,
  visibleMachineRuntimes,
  WebAccountClient,
  WebDeviceKeys,
  WebLiveSession,
  type ApprovalItem,
  type Machine,
  type WakeJobRecord,
} from "./index.ts";

describe("WebDeviceKeys & MemoryDeviceKeyStore", () => {
  test("wraps device keys with non-extractable WebCrypto AES-GCM and round-trips", async () => {
    const store = new MemoryDeviceKeyStore();
    const device = await loadDeviceKeys(store, false);
    expect(device.device).toMatch(/^dev_/);

    // Raw ciphertext record must exist and never equal plaintext base64url bytes
    const rawSign = store.inspectRawRecord(SIGNING_KEY_SLOT);
    const rawBox = store.inspectRawRecord(ENCRYPTION_KEY_SLOT);
    expect(rawSign?.v).toBe(1);
    expect(rawSign?.iv.byteLength).toBe(12);
    expect(rawSign?.ct.byteLength).toBeGreaterThan(32);
    expect(rawBox?.v).toBe(1);

    const reloaded = await loadDeviceKeys(store, true);
    expect(reloaded.device).toBe(device.device);
    expect(reloaded.sign.publicKey).toEqual(device.sign.publicKey);
    expect(reloaded.box.publicKey).toEqual(device.box.publicKey);
  });

  test("rejects overwriting existing device keys with a different identity", async () => {
    const store = new WebDeviceKeys();
    const first = createDevice("client");
    const second = createDevice("client");
    await saveDeviceKeys(store, first);
    await expect(saveDeviceKeys(store, second)).rejects.toThrow(/another device/i);
    await store.clear();
    expect(await store.get(SIGNING_KEY_SLOT)).toBeNull();
  });
});

describe("IndexedDbLocalStore / MemoryLocalStore", () => {
  test("persists settings, projections, timeline queries, search, and outbox", async () => {
    const store = new IndexedDbLocalStore();
    await store.setSetting(null, "theme", "dark");
    expect(await store.getSetting(null, "theme")).toBe("dark");
    await store.setSetting(null, "theme", null);
    expect(await store.getSetting(null, "theme")).toBeNull();

    await store.applyProjection({
      threads: [
        { id: "thr_1", machineId: "dev_1", projectId: "prj_1", header: { title: "Alpha" }, unread: 3, pinned: true, archived: false },
      ],
      records: [
        { threadId: "thr_1", epoch: 0, seq: 1, itemId: "itm_1", item: { text: "first message" }, searchable: "first message" },
        { threadId: "thr_1", epoch: 0, seq: 2, itemId: "itm_2", item: { text: "second webpush" }, searchable: "second webpush" },
        { threadId: "thr_1", epoch: 0, seq: 3, itemId: "itm_3", item: { text: "third reply" }, searchable: "third reply" },
      ],
      cursors: [
        { threadId: "thr_1", epoch: 0, seq: 3, headHash: "abc123", frameKey: "k1" },
      ],
    });

    // preserveLocalFlags keeps pinned/unread intact
    await store.applyProjection({
      threads: [
        { id: "thr_1", machineId: "dev_1", projectId: "prj_1", header: { title: "Alpha updated" }, unread: 0, pinned: false, archived: false, preserveLocalFlags: true },
      ],
    });
    const header = await store.getThread("thr_1");
    expect(header?.unread).toBe(3);
    expect(header?.pinned).toBe(true);

    const newestFirst = await store.timeline("thr_1", null, 2);
    expect(newestFirst.map(r => r.itemId)).toEqual(["itm_3", "itm_2"]);

    const around = await store.timelineAround("thr_1", "itm_2", 1);
    expect(around?.item.itemId).toBe("itm_2");
    expect(around?.older.map(r => r.itemId)).toEqual(["itm_1"]);
    expect(around?.newer.map(r => r.itemId)).toEqual(["itm_3"]);

    const hits = await store.search("webpush", 10);
    expect(hits).toHaveLength(1);
    expect(hits[0]?.itemId).toBe("itm_2");

    // Command outbox
    await store.enqueue({ id: "cmd_1", target: "dev_1", op: "send", envelope: { t: "cmd" }, createdAt: 100 });
    expect((await store.pendingCommands()).map(c => c.id)).toEqual(["cmd_1"]);
    await store.markFailed("cmd_1", "timeout");
    expect(await store.pendingCommands()).toHaveLength(0);
    await store.enqueue({ id: "cmd_2", target: "dev_1", op: "approve", envelope: { t: "cmd" }, createdAt: 200 });
    await store.acknowledge("cmd_2");
    expect(await store.pendingCommands()).toHaveLength(0);
  });

  test("acceptFrame enforces freshness, monotonic sequence replay protection, and boot cap", async () => {
    const store = new MemoryLocalStore();
    const now = 1_700_000_000_000;
    expect(await store.acceptFrame("thr_1", "dev_m", "boot_1", 1, now, now)).toBe("accepted");
    expect(await store.acceptFrame("thr_1", "dev_m", "boot_1", 1, now, now)).toBe("replay");
    expect(await store.acceptFrame("thr_1", "dev_m", "boot_1", 0, now, now)).toBe("replay");
    expect(await store.acceptFrame("thr_1", "dev_m", "boot_1", 2, now, now)).toBe("accepted");
    expect(await store.acceptFrame("thr_1", "dev_m", "boot_1", 3, now - FRAME_FRESHNESS_MS - 1, now)).toBe("stale_frame");

    for (let i = 2; i <= FRAME_BOOT_LIMIT; i++) {
      expect(await store.acceptFrame("thr_1", "dev_m", `boot_${i}`, 1, now, now)).toBe("accepted");
    }
    expect(await store.acceptFrame("thr_1", "dev_m", "boot_overflow", 1, now, now)).toBe("too_many_boots");
  });
});

describe("Runtime Visibility IRON RULE", () => {
  test("filters out disabled, logged_out, unknown, unhealthy, blocked, and non-V1 runtimes", () => {
    const machine: Machine = {
      id: "dev_test",
      name: "Test Mac",
      os: "macOS",
      online: true,
      lastSeen: "刚刚",
      projects: [],
      disabledRuntimes: ["codex"],
      blockedRuntimes: ["agy"],
      runtimes: [
        { id: "claude", version: "2.1.48", login: "logged_in", healthy: true, accountCount: 1, limits: [], models: [{ id: "sonnet", label: "Sonnet", default: true }] },
        { id: "codex", version: "0.178.0", login: "logged_in", healthy: true, accountCount: 1, limits: [] },
        { id: "agy", version: "1.6.4", login: "logged_in", healthy: true, accountCount: 1, limits: [] },
        { id: "cursor", version: "0.49.0", login: "logged_out", healthy: true, accountCount: 0, limits: [] },
        { id: "grok", version: "0.9.0", login: "logged_in", healthy: false, accountCount: 1, limits: [] },
      ],
    };

    const visible = visibleMachineRuntimes(machine);
    expect(visible.map(r => r.id)).toEqual(["claude"]);
    const codexWith = (over: object) =>
      visibleMachineRuntimes({ runtimes: [{ id: "codex", version: "1", login: "unknown", healthy: true, accountCount: 0, limits: [], ...over }] })
        .map(r => r.id);
    expect(codexWith({ apiKeyAuth: true })).toEqual(["codex"]);
    expect(codexWith({ loginProbeFailed: true })).toEqual([]);
    expect(codexWith({ apiKeyAuth: true, login: "logged_out" })).toEqual([]);

    const catalogs = runtimeCatalogs(machine);
    expect(catalogs).toHaveLength(1);
    expect(catalogs[0]?.runtime).toBe("Claude Code");
  });

  test("excludes unhealthy or logged_out visible runtimes and returns empty when none ready", () => {
    const machine: Machine = {
      id: "dev_empty",
      name: "Empty Host",
      os: "Linux",
      online: true,
      lastSeen: "刚刚",
      projects: [],
      runtimes: [
        { id: "claude", version: "2.1.48", login: "logged_out", healthy: true, accountCount: 0, limits: [] },
        { id: "codex", version: "0.178.0", login: "logged_in", healthy: false, accountCount: 1, limits: [] },
      ],
    };
    expect(runtimeCatalogs(machine)).toHaveLength(0);
  });
});

describe("Formatting & 400KB Paste Rule", () => {
  test("formats numbers compactly without raw token concatenation", () => {
    expect(compactNumber(72513)).toBe("72.5k");
    expect(compactNumber(1_240_000)).toBe("1.24M");
    expect(compactNumber(512)).toBe("512");
    expect(formatMoney(946.42)).toBe("US$946.42");
    expect(formatMoney(0.004)).toBe("<US$0.01");
    expect(formatBalance(42.8)).toBe("$42.80");
    expect(formatBytes(412 * 1024)).toBe("412 KB");
  });

  test("converts pasted text > 400 KB (UTF-8 bytes) to a .txt attachment", () => {
    const small = "a".repeat(PASTE_TEXT_LIMIT);
    const keepRes = processPastedText(small);
    expect(keepRes.converted).toBe(false);

    // 140,000 CJK chars = 420,000 UTF-8 bytes (> 409,600)
    const largeCjk = "中".repeat(140_000);
    const fixedDate = new Date(2026, 11, 23, 9, 5, 7);
    expect(formatPasteFilename(fixedDate)).toBe("pasted-text-20261223-090507.txt");

    const converted = processPastedText(largeCjk, fixedDate);
    expect(converted.converted).toBe(true);
    if (converted.converted) {
      expect(converted.attachment.name).toBe("pasted-text-20261223-090507.txt");
      expect(converted.attachment.mime).toBe("text/plain");
      expect(converted.attachment.pastedText).toBe(true);
      expect(converted.byteLength).toBe(420_000);
      expect(converted.notice).toContain("粘贴文本转为文件附件");
    }
  });
});

describe("WebAccountClient, Web Push, & Protocol Compatibility", () => {
  test("validates wss:// and loopback ws:// URLs, rejects non-loopback ws://", () => {
    expect(validateRelayUrl("wss://relay.bosun.sh").socketUrl).toBe("wss://relay.bosun.sh/ws");
    expect(validateRelayUrl("ws://127.0.0.1:8787", true).httpOrigin).toBe("http://127.0.0.1:8787");
    expect(() => validateRelayUrl("ws://example.com/ws", true)).toThrow();
  });

  test("builds push_register_web payloads and detects iOS Safari non-standalone mode", () => {
    const msg = buildWebPushRegisterMessage({
      endpoint: "https://push.example/sub/123",
      p256dh: "BKey",
      auth: "AuthSecret",
    });
    expect(msg).toEqual({
      v: 0,
      t: "push_register_web",
      subscription: {
        endpoint: "https://push.example/sub/123",
        p256dh: "BKey",
        auth: "AuthSecret",
      },
    });
    expect(buildWebPushRegisterMessage(null)).toEqual({
      v: 0,
      t: "push_register_web",
      subscription: null,
    });
    expect(urlBase64ToUint8Array("AQID").length).toBe(3);

    const iosSafari = detectWebPushEnvironment(
      "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1",
      false,
    );
    expect(iosSafari.isIos).toBe(true);
    expect(iosSafari.needsIosHomeScreenInstall).toBe(true);

    const iosPwa = detectWebPushEnvironment(
      "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1",
      true,
    );
    expect(iosPwa.needsIosHomeScreenInstall).toBe(false);
  });

  test("prepares first-device enrollment and verifies recovery code", () => {
    const client = new WebAccountClient({ relayUrl: "ws://127.0.0.1:8787" });
    const prepared = client.prepareFirstDeviceEnrollment();
    const groups = prepared.recoveryCode.split("-");
    const expectedGroup = groups[prepared.confirmationGroup - 1]!;
    expect(prepared.confirmGroup("WRONG")).toBe(false);
    expect(prepared.confirmGroup(expectedGroup)).toBe(true);

    const list = DeviceList.verify([prepared.genesis], { account: prepared.accountId });
    expect(client.verifyRecoveryCodeForAccount(prepared.recoveryCode, prepared.accountId, list)).toBe(true);
    expect(client.verifyRecoveryCodeForAccount("AAAA-BBBB-CCCC", prepared.accountId, list)).toBe(false);
  });

  test("WebLiveSession signs valid Ed25519 relayAuthResponse during handshake", async () => {
    const { keys } = createAccount();
    const device = createDevice("client");
    const genesis = genesisEntry(keys, joinRequest(device, keys.account), Date.now());
    const keyStore = new MemoryDeviceKeyStore();
    await saveDeviceKeys(keyStore, device);
    const localStore = new MemoryLocalStore();

    const sent: Record<string, unknown>[] = [];
    let activeSocket: {
      readyState: number;
      onopen: (() => void) | null;
      onmessage: ((e: { data: string }) => void) | null;
      onclose: (() => void) | null;
      onerror: (() => void) | null;
      send(data: string): void;
      close(): void;
    } | null = null;

    const session = new WebLiveSession({
      relayUrl: "ws://127.0.0.1:8787/ws",
      accountId: keys.account,
      keyStore,
      localStore,
      initialDeviceEntries: [genesis],
      openSocket: () => {
        activeSocket = {
          readyState: 1,
          onopen: null,
          onmessage: null,
          onclose: null,
          onerror: null,
          send(data: string) {
            sent.push(JSON.parse(data) as Record<string, unknown>);
          },
          close() {
            this.readyState = 3;
          },
        };
        return activeSocket as unknown as WebSocket;
      },
    });

    await session.start();
    activeSocket!.onopen!();
    expect(sent[0]?.t).toBe("hello");
    expect(sent[0]?.account).toBe(keys.account);
    expect(sent[0]?.device).toBe(device.device);

    const nonceBytes = new Uint8Array(32);
    crypto.getRandomValues(nonceBytes);
    const challenge = {
      nonce: b64u(nonceBytes),
      relay: "ws://127.0.0.1:8787",
      at: Date.now(),
    };
    activeSocket!.onmessage!({ data: JSON.stringify({ v: 0, t: "challenge", ...challenge }) });
    await Promise.resolve();

    const auth = sent[1]!;
    expect(auth.t).toBe("auth");

    const digest = relayAuthDigest(keys.account, device.device, challenge, "device");
    expect(ed25519Verify(device.sign.publicKey, digest, fromB64u(String(auth.sig)))).toBe(true);

    // Welcome triggers real Bosun relay sync (`devs` -> `devs_end` -> `grants` + `discs`) and supports push_register_web
    activeSocket!.onmessage!({
      data: JSON.stringify({ v: 0, t: "welcome", pushWeb: true, webPushPublicKey: "BTestVapidKey65Bytes" }),
    });
    await new Promise(r => setTimeout(r, 10));
    expect(session.connection()).toBe("connected");
    expect(session.getWebPushCapability()).toEqual({ supported: true, vapidPublicKey: "BTestVapidKey65Bytes" });
    expect(sent.some(m => m.t === "devs")).toBe(true);

    activeSocket!.onmessage!({
      data: JSON.stringify({ v: 0, t: "devs_end", account: keys.account, after: 1, count: 0, next: 1, more: false }),
    });
    await new Promise(r => setTimeout(r, 10));
    expect(sent.some(m => m.t === "grants")).toBe(true);
    expect(sent.some(m => m.t === "discs")).toBe(true);

    const regPromise = session.registerWebPush({ endpoint: "https://push.test/1", p256dh: "k1", auth: "a1" });
    activeSocket!.onmessage!({ data: JSON.stringify({ v: 0, t: "push_registered" }) });
    expect(await regPromise).toBe(true);
    expect(session.getRegisteredWebPush()).toEqual({ endpoint: "https://push.test/1", p256dh: "k1", auth: "a1" });
    expect(sent.find(m => m.t === "push_register_web")).toEqual({
      v: 0,
      t: "push_register_web",
      subscription: { endpoint: "https://push.test/1", p256dh: "k1", auth: "a1" },
    });

    // Server rejection (`error` frame) MUST settle registerWebPush as `false` and leave prior state intact
    const rejectedPromise = session.registerWebPush({ endpoint: "https://push.test/bad", p256dh: "k2", auth: "a2" });
    activeSocket!.onmessage!({ data: JSON.stringify({ v: 0, t: "error", code: "rate_limit" }) });
    expect(await rejectedPromise).toBe(false);
    expect(session.getRegisteredWebPush()).toEqual({ endpoint: "https://push.test/1", p256dh: "k1", auth: "a1" });

    // Unsubscribe (`null`) acknowledged by relay clears registered state
    const unsubPromise = session.registerWebPush(null);
    activeSocket!.onmessage!({ data: JSON.stringify({ v: 0, t: "push_registered" }) });
    expect(await unsubPromise).toBe(true);
    expect(session.getRegisteredWebPush()).toBeNull();
    session.close();
  });

  test("returns false on timeout/disconnect/offline and never lets a stale uncorrelated push_registered ACK settle a later request", async () => {
    const { keys } = createAccount();
    const device = createDevice("client");
    const genesis = genesisEntry(keys, joinRequest(device, keys.account), Date.now());
    const keyStore = new MemoryDeviceKeyStore();
    await saveDeviceKeys(keyStore, device);
    const localStore = new MemoryLocalStore();

    interface MockWs {
      readyState: number;
      onopen: (() => void) | null;
      onmessage: ((e: { data: string }) => void) | null;
      onclose: ((e?: { code?: number; reason?: string }) => void) | null;
      onerror: (() => void) | null;
      send(data: string): void;
      close(): void;
    }

    const sockets: MockWs[] = [];
    const session = new WebLiveSession({
      relayUrl: "ws://127.0.0.1:8787/ws",
      accountId: keys.account,
      keyStore,
      localStore,
      initialDeviceEntries: [genesis],
      pushAckTimeoutMs: 35,
      openSocket: () => {
        const ws: MockWs = {
          readyState: 1,
          onopen: null,
          onmessage: null,
          onclose: null,
          onerror: null,
          send() {},
          close() {
            this.readyState = 3;
          },
        };
        sockets.push(ws);
        return ws as unknown as WebSocket;
      },
    });

    // 1. Offline before start -> false immediately
    expect(await session.registerWebPush({ endpoint: "https://push.test/off", p256dh: "k", auth: "a" })).toBe(false);

    // 2. Connect socket 0 & verify mid-flight disconnect settles false
    await session.start();
    const sock0 = sockets[0]!;
    sock0.onmessage!({
      data: JSON.stringify({ v: 0, t: "welcome", pushWeb: true, webPushPublicKey: "BTestVapidKey65Bytes" }),
    });
    await new Promise(r => setTimeout(r, 10));
    const dropped = session.registerWebPush({ endpoint: "https://push.test/drop", p256dh: "k", auth: "a" });
    sock0.onclose!({ code: 1006, reason: "network_lost" });
    expect(await dropped).toBe(false);
    expect(session.getRegisteredWebPush()).toBeNull();

    // 3. Reconnect socket 1: let registration A time out -> immediately retrying B on the same tainted socket MUST fail
    await new Promise(r => setTimeout(r, 1050));
    const sock1 = sockets[1]!;
    expect(sock1).toBeDefined();
    sock1.onmessage!({
      data: JSON.stringify({ v: 0, t: "welcome", pushWeb: true, webPushPublicKey: "BTestVapidKey65Bytes" }),
    });
    await new Promise(r => setTimeout(r, 10));

    const regA = await session.registerWebPush({ endpoint: "https://push.test/A", p256dh: "kA", auth: "aA" });
    expect(regA).toBe(false);
    expect(session.getRegisteredWebPush()).toBeNull();

    // Immediate retry B on the tainted socket MUST return false; a late uncorrelated ACK from A cannot resolve B!
    const regBOnTainted = session.registerWebPush({ endpoint: "https://push.test/B", p256dh: "kB", auth: "aB" });
    sock1.onmessage!({ data: JSON.stringify({ v: 0, t: "push_registered" }) });
    expect(await regBOnTainted).toBe(false);
    expect(session.getRegisteredWebPush()).toBeNull();

    // 4. Fresh session socket 2: stale socket 1 firing a late push_registered MUST NOT settle request B on socket 2!
    sock1.onclose!({ code: 1000, reason: "refresh" });
    await new Promise(r => setTimeout(r, 1050));
    const sock2 = sockets[2]!;
    expect(sock2).toBeDefined();
    sock2.onmessage!({
      data: JSON.stringify({ v: 0, t: "welcome", pushWeb: true, webPushPublicKey: "BTestVapidKey65Bytes" }),
    });
    await new Promise(r => setTimeout(r, 10));

    const regBFresh = session.registerWebPush({ endpoint: "https://push.test/B", p256dh: "kB", auth: "aB" });
    // Stale ACK delivered on previous socket 1 MUST be ignored
    sock1.onmessage!({ data: JSON.stringify({ v: 0, t: "push_registered" }) });
    // Still unsettled until socket 2 itself ACKs -> let it resolve ONLY on sock2!
    let settledEarly = false;
    void regBFresh.then(() => {
      settledEarly = true;
    });
    await new Promise(r => setTimeout(r, 10));
    expect(settledEarly).toBe(false);
    sock2.onmessage!({ data: JSON.stringify({ v: 0, t: "push_registered" }) });
    expect(await regBFresh).toBe(true);
    expect(session.getRegisteredWebPush()).toEqual({ endpoint: "https://push.test/B", p256dh: "kB", auth: "aB" });

    session.close();
  });
});

describe("DemoDataSource & DesktopBridgeDataSource", () => {
  test("provides realistic machines (incl. offline target), Auto defaults, editable Plan, subtask retry, and individual approval signatures", async () => {
    const demo = new DemoDataSource();
    expect(demo.machines()).toHaveLength(3);
    expect(demo.machines().some(m => !m.online)).toBe(true);
    expect(demo.attentionItems().length).toBeGreaterThanOrEqual(5);

    // Ordinary threads default to `auto_edit`
    expect(demo.thread("thr_web_push")?.summary.location.permissionMode).toBe("auto_edit");
    expect(demo.thread("thr_kv_cache")?.summary.location.permissionMode).toBe("auto_edit");

    // Low-remaining runtime (<= 15%) is sorted first in limits, and 90d range is supported
    const usage = demo.usage({ range: "30d", machineId: null, runtime: null });
    expect(usage.totalCostUsd).toBe(946.42);
    expect(usage.limits[0]?.runtime).toBe("Codex");
    expect(usage.limits[0]?.remainingPct).toBe(12);
    const usage90d = demo.usage({ range: "90d", machineId: null, runtime: null });
    expect(usage90d.buckets).toHaveLength(90);
    expect(usage90d.capabilities?.ranges).toContain("90d");

    // Individual signatures for each approval
    const receipt1 = await demo.approve("thr_web_push", "itm_ap_file", "approve_once");
    const receipt2 = await demo.approve("thr_web_push", "itm_ap_cmd", "approve_once");
    expect(receipt1.signaturePreview).not.toBe(receipt2.signaturePreview);
    expect(demo.signedApprovalLog).toHaveLength(2);

    // Plan review strictly enforces thread permission ceiling & accepts inline step edits + decision forks
    expect(permissionModesUpTo("auto_edit")).toEqual(["read_only", "approval_required", "auto_edit"]);
    expect(permissionModesUpTo("auto_edit", "agy")).toEqual(["approval_required", "auto_edit"]);
    expect(modeCeiling({ permissionCap: "full_access", permissionCaps: { agy: "auto_edit" } }, "agy")).toBe("auto_edit");
    // A daemon that names no modes for Antigravity only lets it ask.
    expect(modeCeiling({ permissionCap: "full_access", permissionCaps: { claude: "full_access" } }, "agy")).toBe("approval_required");
    expect(modeCeiling({ permissionCap: "full_access" }, "codex")).toBe("full_access");
    await expect(
      demo.reviewPlan("thr_kv_cache", "itm_kv_plan1", { start: true, mode: "full_access" }),
    ).rejects.toThrow(/权限上限/);
    await demo.reviewPlan("thr_kv_cache", "itm_kv_plan1", {
      start: true,
      mode: "auto_edit",
      steps: ["自定义第一步", "自定义第二步"],
      decisions: { d1: "INT8 对称量化" },
    });
    const planItem = demo.thread("thr_kv_cache")?.items.find(i => i.id === "itm_kv_plan1");
    expect(planItem?.kind).toBe("plan_review");
    if (planItem?.kind === "plan_review") {
      expect(planItem.steps).toEqual(["自定义第一步", "自定义第二步"]);
      expect(planItem.continuousAutoRun).toBe(true);
      expect(planItem.decisions?.[0]?.chosen).toBe("INT8 对称量化");
    }

    // Subtask retry works on online machine and reports offline blocking cleanly on offline machine
    await demo.retrySubtask("sub_failed_demo");
    const retried = demo.subtasks().find(s => s.id === "sub_failed_demo");
    expect(retried?.state).toBe("running");
    expect(retried?.attempt).toBe(2);

    await demo.retrySubtask("itm_sub_offline_long");
    const offline = demo.subtasks().find(s => s.id === "itm_sub_offline_long");
    expect(offline?.state).toBe("failed");
    expect(offline?.blockingReason).toContain("离线");

    demo.close();
  });

  test("DesktopBridgeDataSource rejects non-loopback configs and projects Rust snapshots cleanly", () => {
    expect(getDesktopBridgeConfig()).toBeNull();

    const bridge = new DesktopBridgeDataSource(
      { baseUrl: "http://127.0.0.1:45678", token: "test_token", client: "bosun-desktop", artifactExternalBrowser: true },
      {
        state: {
          connectionState: "connected",
          authState: { accountId: "acc_desk", deviceId: "dev_desk" },
          machines: [
            {
              id: "dev_m1",
              name: "Mac Studio",
              platform: "macos-arm64",
              online: true,
              isLocal: true,
              lastSeenMs: Date.now(),
              runtimes: [
                { id: "claude", displayName: "Claude Code", installed: true, enabled: true, loggedIn: true, healthy: true, models: [{ id: "claude-sonnet-4-6", label: "Claude Sonnet 4.6", isDefault: true }] },
              ],
            },
          ],
          projects: [{ id: "prj_1", machineId: "dev_m1", name: "bosun", path: "/tmp/bosun", branch: "main" }],
          threads: [
            {
              id: "thr_desk_1",
              title: "Desktop Shared UI Thread",
              machineId: "dev_m1",
              machineName: "Mac Studio",
              projectId: "prj_1",
              projectName: "bosun",
              runtime: "claude",
              model: "claude-sonnet-4-6",
              permissionMode: "auto_edit",
              workspaceMode: "worktree",
              branch: "main",
              badge: "done",
              unreadCount: 0,
              pendingAttentionCount: 0,
              pinned: false,
              archived: false,
              preview: "Ready",
              updatedAtMs: Date.now(),
            },
          ],
          attention: [],
          subtasks: [
            {
              id: "sub_desk_1",
              threadId: "thr_desk_1",
              threadTitle: "Desktop Shared UI Thread",
              title: "Cross-machine build check",
              machineId: "dev_m1",
              machineName: "Mac Studio",
              machineOnline: true,
              runtime: "claude",
              status: "failed",
              phase: "failed",
              currentAction: "Compile check failed",
              dependsOn: ["lint"],
              progressCompleted: 1,
              progressTotal: 2,
              errorDetail: "exit code 1",
              canRetry: true,
              latestOutput: "exit code 1",
              updatedAtMs: Date.now(),
            },
          ],
          usage: { totalTokens: 1000, totalCostUsd: 1.5, activeSessions: 2, daily: [], byRuntime: [], quotas: [] },
        },
        threadDetails: {
          thr_desk_1: {
            summary: {
              id: "thr_desk_1",
              title: "Desktop Shared UI Thread",
              machineId: "dev_m1",
              machineName: "Mac Studio",
              projectId: "prj_1",
              projectName: "bosun",
              runtime: "claude",
              model: "claude-sonnet-4-6",
              permissionMode: "auto_edit",
              workspaceMode: "worktree",
              branch: "main",
              badge: "done",
              unreadCount: 0,
              pendingAttentionCount: 0,
              pinned: false,
              archived: false,
              preview: "Ready",
              updatedAtMs: Date.now(),
            },
            timeline: [
              { kind: "artifact_card", id: "itm_art", artifactId: "art_1", title: "Report.html", byteLen: 120, tsMs: Date.now() },
            ],
            isRunning: false,
            queuedMessages: [],
          },
        },
      },
    );

    expect(bridge.threads()[0]?.location.permissionMode).toBe("auto_edit");
    expect(bridge.subtasks()[0]?.dependsOn).toEqual(["lint"]);
    expect(bridge.subtasks()[0]?.canRetry).toBe(true);
    expect(bridge.thread("thr_desk_1")?.items[0]?.kind).toBe("artifact");
    expect(typeof bridge.openArtifactExternal).toBe("function");
    bridge.close();
  });

  test("DesktopBridgeDataSource preserves verified machine permission caps, clamped PlanReview modes, Subtask state, and Attention routing", () => {
    const bridge = new DesktopBridgeDataSource(
      {
        baseUrl: "http://127.0.0.1:43211",
        token: "tok_test_verified_recv",
        client: "bosun-desktop",
        artifactExternalBrowser: true,
      },
      {
        state: {
          connectionState: { kind: "connected" },
          authState: { kind: "signed_in", accountId: "acc_test", deviceId: "dev_cli", email: "dev@bosun.test" },
          machines: [
            {
              id: "dev_studio",
              name: "Studio Mac M4",
              platform: "macOS",
              online: true,
              isLocal: false,
              lastSeenMs: 1_765_000_001_000,
              permissionCap: "auto_edit",
              runtimes: [
                {
                  id: "claude",
                  displayName: "Claude Code",
                  installed: true,
                  enabled: true,
                  loggedIn: true,
                  healthy: true,
                  version: "2.1.48",
                  defaultModel: "claude-sonnet-4-6",
                  permissionCap: "approval_required",
                  models: [{ id: "claude-sonnet-4-6", label: "Claude Sonnet 4.6", isDefault: true }],
                },
                {
                  id: "codex",
                  displayName: "Codex",
                  installed: true,
                  enabled: true,
                  loggedIn: true,
                  healthy: true,
                  version: "0.104.0",
                  defaultModel: "gpt-5.3-codex",
                  permissionCap: "auto_edit",
                  models: [{ id: "gpt-5.3-codex", label: "GPT-5.3 Codex", isDefault: true }],
                },
              ],
            },
          ],
          projects: [
            { id: "prj_bosun", machineId: "dev_studio", name: "bosun", path: "/Users/dev/bosun", branch: "main" },
          ],
          threads: [
            {
              id: "thr_verified_1",
              title: "Remote Plan & Subtask Thread",
              machineId: "dev_studio",
              machineName: "Studio Mac M4",
              projectId: "prj_bosun",
              projectName: "bosun",
              runtime: "claude",
              model: "claude-sonnet-4-6",
              permissionMode: "approval_required",
              workspaceMode: "worktree",
              branch: "main",
              badge: { waiting: "plan_review" },
              unreadCount: 0,
              pendingAttentionCount: 1,
              pinned: false,
              archived: false,
              preview: "",
              updatedAtMs: 1_765_000_002_200,
            },
          ],
          attention: [
            {
              id: "att_itm_plan_v1",
              requestId: "pln_verified_1",
              threadId: "thr_verified_1",
              threadTitle: "Remote Plan & Subtask Thread",
              machineName: "Studio Mac M4",
              kind: "plan_review",
              title: "Deploy Cache Policy",
              subtitle: "Review and approve implementation plan",
              createdAtMs: 1_765_000_002_100,
            },
            {
              id: "att_sub_tsk_verified_1",
              requestId: "tsk_verified_1",
              threadId: "thr_verified_1",
              threadTitle: "Remote Plan & Subtask Thread",
              machineName: "Studio Mac M4",
              kind: "subtask_input",
              title: "Verify remote cache shard",
              subtitle: "Waiting for canary confirmation",
              createdAtMs: 1_765_000_002_200,
            },
          ],
          subtasks: [
            {
              id: "tsk_verified_1",
              threadId: "thr_verified_1",
              threadTitle: "Remote Plan & Subtask Thread",
              title: "Verify remote cache shard",
              machineId: "dev_studio",
              machineName: "Studio Mac M4",
              machineOnline: true,
              runtime: "codex",
              status: "waiting_input",
              phase: "blocked",
              currentAction: "Waiting for canary confirmation",
              attempt: 1,
              attemptId: "tsk_verified_1.a1",
              permissionMode: "auto_edit",
              canRetry: false,
              latestOutput: "Waiting for canary confirmation",
              updatedAtMs: 1_765_000_002_200,
            },
          ],
          usage: { totalTokens: 0, totalCostUsd: 0, activeSessions: 1, daily: [], byRuntime: [], quotas: [] },
        },
        threadDetails: {
          thr_verified_1: {
            summary: {
              id: "thr_verified_1",
              title: "Remote Plan & Subtask Thread",
              machineId: "dev_studio",
              machineName: "Studio Mac M4",
              projectId: "prj_bosun",
              projectName: "bosun",
              runtime: "claude",
              model: "claude-sonnet-4-6",
              permissionMode: "approval_required",
              workspaceMode: "worktree",
              branch: "main",
              badge: { waiting: "plan_review" },
              unreadCount: 0,
              pendingAttentionCount: 1,
              pinned: false,
              archived: false,
              preview: "",
              updatedAtMs: 1_765_000_002_200,
            },
            timeline: [
              {
                kind: "plan_review",
                id: "itm_plan_v1",
                request_id: "pln_verified_1",
                bind: "bind_verified_1",
                plan_hash: "hash_v1",
                title: "Deploy Cache Policy",
                markdown: "1. Enforce machine permission cap\n2. Deduplicate replayed cards",
                steps: ["Enforce machine permission cap", "Deduplicate replayed cards"],
                allowed_modes: ["read_only", "approval_required", "auto_edit"],
                decisions: [
                  {
                    id: "rollout_scope",
                    question: "Rollout scope",
                    options: ["Canary first", "All nodes"],
                    recommended: "Canary first",
                  },
                ],
                continuous_auto_run: false,
                status: "pending",
                ts_ms: 1_765_000_002_100,
              },
              {
                kind: "subtask_card",
                id: "itm_task_v1",
                subtask_id: "tsk_verified_1",
                title: "Verify remote cache shard",
                status: "waiting_input",
                summary: "Waiting for canary confirmation",
                ts_ms: 1_765_000_002_200,
              },
            ],
            isRunning: false,
            queuedMessages: [],
          },
        },
      },
    );

    const machines = bridge.machines();
    expect(machines).toHaveLength(1);
    expect(machines[0]?.name).toBe("Studio Mac M4");
    expect(machines[0]?.permissionCap).toBe("auto_edit");
    expect(machines[0]?.permissionCaps).toEqual({
      claude: "approval_required",
      codex: "auto_edit",
    });

    const snap = bridge.thread("thr_verified_1");
    expect(snap).toBeDefined();
    expect(snap?.summary.location.machineName).toBe("Studio Mac M4");
    expect(snap?.summary.waiting).toEqual(["plan"]);

    const plan = snap?.items.find(i => i.kind === "plan_review");
    expect(plan?.kind).toBe("plan_review");
    if (plan?.kind === "plan_review") {
      expect(plan.requestId).toBe("pln_verified_1");
      expect(plan.machine).toBe("Studio Mac M4");
      expect(plan.allowedModes).toEqual(["read_only", "approval_required"]);
      expect(plan.currentMode).toBe("approval_required");
      expect(plan.state).toBe("waiting");
    }

    const sub = snap?.items.find(i => i.kind === "subtask");
    expect(sub?.kind).toBe("subtask");
    if (sub?.kind === "subtask") {
      expect(sub.id).toBe("tsk_verified_1");
      expect(sub.machine).toBe("Studio Mac M4");
      expect(sub.machineId).toBe("dev_studio");
      expect(sub.machineOnline).toBe(true);
      expect(sub.runtime).toBe("Codex");
      expect(sub.permissionMode).toBe("auto_edit");
      expect(sub.attemptId).toBe("tsk_verified_1.a1");
      expect(sub.state).toBe("waiting_input");
    }

    const attention = bridge.attentionItems();
    expect(attention).toHaveLength(2);
    const planAtt = attention.find(a => a.itemId === "pln_verified_1");
    expect(planAtt?.machineId).toBe("dev_studio");
    expect(planAtt?.machineName).toBe("Studio Mac M4");
    expect(planAtt?.runtime).toBe("Claude Code");
    const subAtt = attention.find(a => a.itemId === "tsk_verified_1");
    expect(subAtt?.machineId).toBe("dev_studio");
    expect(subAtt?.machineName).toBe("Studio Mac M4");
    expect(subAtt?.runtime).toBe("Codex");

    bridge.close();
  });

  test("batchGroups enforces exact matching scope and excludes mediated, onceOnly, bosun tools, and heterogeneous commands", () => {
    const base: ApprovalItem = {
      id: "ap_1",
      kind: "approval",
      requestId: "req_1",
      bindDigest: "sha256:aaa",
      type: "command",
      who: "Claude Code · MacBook Pro",
      command: "cargo test --offline",
      cwd: "/repo/bosun",
      reason: "运行单元测试",
      state: "pending",
      ts: 1000,
    };

    const items: ApprovalItem[] = [
      base,
      { ...base, id: "ap_2", requestId: "req_2", bindDigest: "sha256:bbb" },
      // Different cwd -> MUST NOT join same group
      { ...base, id: "ap_3", requestId: "req_3", bindDigest: "sha256:ccc", cwd: "/repo/other" },
      // mediated -> NEVER batchable
      { ...base, id: "ap_4", requestId: "req_4", bindDigest: "sha256:ddd", mediated: true },
      // onceOnly -> NEVER batchable
      { ...base, id: "ap_5", requestId: "req_5", bindDigest: "sha256:eee", onceOnly: true },
      // bosun orchestration MCP tool -> NEVER batchable
      {
        ...base,
        id: "ap_6",
        requestId: "req_6",
        bindDigest: "sha256:fff",
        type: "tool",
        tool: { server: "bosun", name: "spawn_tasks", writes: true, args: [["count", "2"]] },
      },
      {
        ...base,
        id: "ap_7",
        requestId: "req_7",
        bindDigest: "sha256:ggg",
        type: "tool",
        tool: { server: "bosun", name: "spawn_tasks", writes: true, args: [["count", "2"]] },
      },
      // Non-bosun MCP tool with identical args -> batchable
      {
        ...base,
        id: "ap_8",
        requestId: "req_8",
        bindDigest: "sha256:hhh",
        type: "tool",
        tool: { server: "github", name: "get_pr", writes: false, args: [["id", "42"]] },
      },
      {
        ...base,
        id: "ap_9",
        requestId: "req_9",
        bindDigest: "sha256:iii",
        type: "tool",
        tool: { server: "github", name: "get_pr", writes: false, args: [["id", "42"]] },
      },
    ];

    expect(batchKey(items[3]!)).toBeNull();
    expect(batchKey(items[4]!)).toBeNull();
    expect(batchKey(items[5]!)).toBeNull();

    const groups = batchGroups(items);
    expect(groups).toHaveLength(2);
    expect(groups[0]?.entries.map(e => e.id)).toEqual(["ap_1", "ap_2"]);
    expect(groups[1]?.entries.map(e => e.id)).toEqual(["ap_8", "ap_9"]);
  });

  test("DesktopBridgeDataSource maps real model catalogs without fake defaults and dispatches set_thread_model", async () => {
    const dispatched: Array<{ token: string | null; body: Record<string, unknown> }> = [];
    const srv = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/api/desktop/action" && req.method === "POST") {
          dispatched.push({
            token: req.headers.get("X-Bosun-Desktop-Token"),
            body: (await req.json()) as Record<string, unknown>,
          });
          return Response.json({ ok: true, state: null });
        }
        return Response.json({ ok: true });
      },
    });

    try {
      const bridge = new DesktopBridgeDataSource(
        { baseUrl: `http://127.0.0.1:${srv.port}`, token: "tok_test", client: "bosun-desktop" },
        {
          state: {
            connectionState: { kind: "connected" },
            authState: { kind: "signed_in", account_id: "acc_test", device_id: "dev_client" },
            machines: [
              {
                id: "dev_m1",
                name: "Workstation",
                platform: "macOS",
                online: true,
                isLocal: true,
                lastSeenMs: 1_765_000_000_000,
                permissionCap: "auto_edit",
                runtimes: [
                  {
                    id: "claude",
                    displayName: "Claude Code",
                    installed: true,
                    loggedIn: true,
                    healthy: true,
                    enabled: true,
                    version: "2.1.48",
                    remainingFraction: 0.64,
                    limited: false,
                    models: [
                      {
                        id: "claude-opus-4-6",
                        label: "Claude Opus 4.6",
                        description: "深度推理模型",
                        isDefault: true,
                        efforts: ["medium", "high"],
                        defaultEffort: "high",
                        fastOutput: false,
                      },
                    ],
                  },
                ],
              },
            ],
            projects: [],
            threads: [
              {
                id: "thr_m1",
                title: "Model bridge test",
                machineId: "dev_m1",
                machineName: "Workstation",
                projectName: "bosun",
                runtime: "claude",
                runtimeEpoch: 2,
                model: "claude-opus-4-6",
                effort: "high",
                fast: false,
                permissionMode: "auto_edit",
                workspaceMode: "worktree",
                badge: "done",
                unreadCount: 0,
                pendingAttentionCount: 0,
                pinned: false,
                archived: false,
                preview: "",
                updatedAtMs: 1_765_000_000_000,
              },
            ],
            attention: [],
            subtasks: [],
            usage: { totalTokens: 0, totalCostUsd: 0, activeSessions: 1, daily: [], byRuntime: [], quotas: [] },
          },
          threadDetails: {},
        },
      );

      const rt = bridge.machines()[0]?.runtimes[0];
      expect(rt?.limits?.[0]?.remaining).toBeCloseTo(0.64);
      expect(rt?.models).toHaveLength(1);
      expect(rt?.models?.[0]?.description).toBe("深度推理模型");
      expect(rt?.models?.[0]?.efforts).toEqual(["medium", "high"]);
      expect(rt?.models?.[0]?.defaultEffort).toBe("high");
      expect(rt?.models?.[0]?.fast).toBeFalsy();
      const cat = runtimeCatalogs(bridge.machines()[0])[0];
      expect(Boolean(cat?.models[0]?.fastOutput)).toBe(false);

      await bridge.setThreadModel("thr_m1", {
        runtime: "Claude Code",
        runtimeId: "claude",
        model: "claude-opus-4-6",
        effort: "medium",
        fast: false,
      });
      expect(dispatched).toEqual([
        {
          token: "tok_test",
          body: {
            kind: "setThreadModel",
            threadId: "thr_m1",
            runtimeId: "claude",
            expectedRuntimeEpoch: 2,
            model: "claude-opus-4-6",
            effort: "medium",
            fast: false,
          },
        },
      ]);

      bridge.close();
    } finally {
      srv.stop(true);
    }
  });

  test("DesktopBridgeDataSource sends queue edits, decline reasons, secret declines and cleanup settings, and surfaces refusals", async () => {
    const dispatched: Record<string, unknown>[] = [];
    let refusal: string | null = null;
    const srv = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        if (new URL(req.url).pathname !== "/api/desktop/action") return Response.json({ ok: true });
        dispatched.push((await req.json()) as Record<string, unknown>);
        return refusal
          ? Response.json({ ok: false, error: refusal, ...(refusal === "not_a_repo" ? { code: refusal } : {}) }, { status: 400 })
          : Response.json({ ok: true, outcome: {} });
      },
    });
    const summary = {
      id: "thr_1", title: "Actions", machineId: "dev_m1", machineName: "Workstation", projectName: "bosun", runtime: "codex",
      model: "", permissionMode: "auto_edit", workspaceMode: "worktree", badge: "done", unreadCount: 0,
      pendingAttentionCount: 0, pinned: false, archived: false, preview: "", updatedAtMs: 1,
    };
    const machine = { id: "dev_m1", name: "Workstation", platform: "macOS", online: true, isLocal: true, lastSeenMs: 1, runtimes: [] };
    const bridge = new DesktopBridgeDataSource(
      { baseUrl: `http://127.0.0.1:${srv.port}`, token: "tok_test", client: "bosun-desktop" },
      {
        state: {
          connectionState: { kind: "connected" },
          authState: { kind: "local_only" },
          machines: [{ ...machine, workspaceCleanup: "6h" }, { ...machine, id: "dev_m2", workspaceCleanup: "bogus" }],
          projects: [],
          threads: [summary],
          attention: [],
          subtasks: [],
          usage: { totalTokens: 0, totalCostUsd: 0, activeSessions: 0, daily: [], byRuntime: [], quotas: [] },
        },
        threadDetails: {
          thr_1: {
            summary,
            timeline: [
              {
                kind: "question_card", id: "itm_1", request_id: "req_1", prompt: "Database?", multi_select: false, options: [],
                questions: [
                  { id: "db", prompt: "Database?", allowOther: false, options: [{ label: "SQLite" }] },
                  { id: "notes", prompt: "Anything else?", allowOther: true, options: [] },
                ],
                selected: [], answered: false, ts_ms: 1,
              },
              {
                kind: "question_card", id: "itm_3", request_id: "req_3", prompt: "Color?", options: [{ label: "Blue" }],
                questions: [{ id: "color", prompt: "Color?", options: [{ label: "Blue" }] }, { id: "why", prompt: "Why?", allowOther: true, options: [] }],
                selected: ["Blue"], answers: { color: { selected: ["Blue"] }, why: { selected: [], other: "calm" } }, answered: true, ts_ms: 1,
              },
              { kind: "question_card", id: "itm_2", request_id: "req_2", prompt: "Skip?", options: [], selected: [], answered: true, skipped: true, ts_ms: 1 },
            ],
            isRunning: false,
            queuedMessages: [],
            contextUsedTokens: 0,
            contextLimitTokens: 1,
          },
        },
      },
    );
    try {
      const questions = bridge.thread("thr_1")!.items.flatMap(i => (i.kind === "question" ? [i] : []));
      expect(questions[0]?.questions.map(q => [q.id, q.allowOther])).toEqual([["db", false], ["notes", true]]);
      expect(questions.map(q => q.state)).toEqual(["waiting", "answered", "skipped"]);
      expect(questions[1]?.answer).toMatchObject({ color: { selected: ["Blue"] }, why: { other: "calm" } });
      expect(questions[2]?.answer).toBeUndefined();
      expect(bridge.machines().map(m => m.workspaceCleanup)).toEqual(["6h", undefined]);
      await bridge.editQueued("thr_1", "itm_q", "Edited");
      const receipt = await bridge.approve("thr_1", "apr_1", "decline", "Use trash instead");
      expect(receipt.feedback).toBe("Use trash instead");
      await bridge.approve("thr_1", "apr_2", "decline");
      await bridge.declineSecret("thr_1", "sec_1");
      await bridge.setWorkspaceCleanup("dev_m1", "1h");
      await bridge.addFolder("dev_m1", "f".repeat(24));
      await bridge.addDiscovered("dev_m1", "cand_x");
      await bridge.cloneProject("dev_m1", { folder: "f".repeat(24), remote: "https://github.com/a/b.git", name: "b" });
      await expect(bridge.browseFolders("dev_m1", { folder: "f".repeat(24), child: 2 })).rejects.toMatchObject({ code: "invalid" });
      expect(dispatched).toEqual([
        { kind: "editQueued", threadId: "thr_1", queuedId: "itm_q", text: "Edited" },
        { kind: "approve", threadId: "thr_1", requestId: "apr_1", decision: "decline", feedback: "Use trash instead" },
        { kind: "approve", threadId: "thr_1", requestId: "apr_2", decision: "decline" },
        { kind: "declineSecret", threadId: "thr_1", requestId: "sec_1" },
        { kind: "setWorkspaceCleanup", machineId: "dev_m1", after: "1h" },
        { kind: "addFolder", machineId: "dev_m1", folder: "f".repeat(24) },
        { kind: "addDiscovered", machineId: "dev_m1", candidate: "cand_x" },
        { kind: "cloneProject", machineId: "dev_m1", folder: "f".repeat(24), remote: "https://github.com/a/b.git", name: "b" },
        { kind: "browseFolders", machineId: "dev_m1", folder: "f".repeat(24), child: 2 },
      ]);
      dispatched.length = 0;
      const answer = { db: { selected: ["SQLite"], other: null }, notes: { selected: [], other: "Keep it small" } };
      await bridge.answerQuestion("thr_1", "req_1", answer);
      await bridge.answerQuestion("thr_1", "req_2", null);
      expect(dispatched).toEqual([
        { kind: "answerQuestion", threadId: "thr_1", requestId: "req_1", answers: answer },
        { kind: "answerQuestion", threadId: "thr_1", requestId: "req_2", skip: true },
      ]);
      dispatched.length = 0;
      const file = { path: "out.txt", kind: "add" as const };
      await expect(bridge.workspaceDiff("thr_1", file)).rejects.toMatchObject({ code: "invalid" });
      refusal = "not_a_repo";
      expect(await bridge.workspaceChanges("thr_1")).toEqual({ git: false, files: [], truncated: false });
      expect(dispatched).toEqual([
        { kind: "readWorkspace", threadId: "thr_1", path: "out.txt" },
        { kind: "readWorkspace", threadId: "thr_1" },
      ]);
      refusal = "unsupported_op";
      await expect(bridge.declineSecret("thr_1", "sec_1")).rejects.toThrow("unsupported_op");
      await expect(bridge.editQueued("thr_1", "itm_q", "Late")).rejects.toThrow("unsupported_op");
    } finally {
      bridge.close();
      srv.stop(true);
    }
  });

  test("DesktopBridgeDataSource.usage() filters range/runtime honestly and never fabricates splits or machine-filtered totals", () => {
    const daily = Array.from({ length: 10 }, (_, idx) => ({
      date: `2026-12-${String(10 + idx).padStart(2, "0")}`,
      claudeTokens: 100_000,
      codexTokens: 50_000,
      agyTokens: 20_000,
      claudeCostUsd: 10,
      codexCostUsd: 5,
      agyCostUsd: 2,
    }));

    const bridge = new DesktopBridgeDataSource(
      { baseUrl: "http://127.0.0.1:45679", token: "tok_usage", client: "bosun-desktop", artifactExternalBrowser: true },
      {
        state: {
          connectionState: "connected",
          authState: { signedIn: true, accountId: "acc_u", deviceId: "dev_u" },
          machines: [],
          projects: [],
          threads: [],
          attention: [],
          subtasks: [],
          usage: {
            totalTokens: 1_700_000,
            totalCostUsd: 170,
            activeSessions: 12,
            daily,
            byRuntime: [
              {
                runtime: "claude",
                label: "Claude Code",
                inputTokens: 180_000,
                outputTokens: 120_000,
                cachedTokens: 700_000,
                totalTokens: 1_000_000,
                costUsd: 100,
                sessionCount: 7,
              },
              {
                runtime: "codex",
                label: "Codex",
                inputTokens: 110_000,
                outputTokens: 90_000,
                cachedTokens: 300_000,
                totalTokens: 500_000,
                costUsd: 50,
                sessionCount: 4,
              },
              {
                runtime: "agy",
                label: "Antigravity",
                inputTokens: 40_000,
                outputTokens: 30_000,
                cachedTokens: 130_000,
                totalTokens: 200_000,
                costUsd: 20,
                sessionCount: 1,
              },
            ],
            quotas: [
              { id: "q_claude", runtime: "claude", label: "5 小时窗口", remainingFraction: 0.72, lowRemainingWarning: false },
              { id: "q_codex", runtime: "codex", label: "5 小时窗口", remainingFraction: 0.11, lowRemainingWarning: true },
            ],
          },
        },
        threadDetails: {},
      },
    );

    // Full 30d window uses REAL byRuntime token splits (zero hardcoded 0.65/0.09/0.14/0.38 fabrication!)
    const full = bridge.usage({ range: "30d", machineId: null, runtime: null });
    expect(full.totalCostUsd).toBe(170);
    expect(full.totalTokens).toBe(1_700_000);
    expect(full.buckets).toHaveLength(10);
    expect(full.tokenSplit).toEqual({
      cacheRead: 1_130_000,
      cacheWrite: 0,
      output: 240_000,
      uncachedInput: 330_000,
      cacheSavingsUsd: 0,
    });
    expect(full.capabilities).toMatchObject({
      ranges: ["24h", "7d", "30d"],
      machineFilter: false,
      tokenSplitAvailable: true,
      cacheWriteAvailable: false,
      cacheSavingsAvailable: false,
    });
    expect(full.limits[0]?.runtime).toBe("Codex");

    // Runtime filter narrows totals, buckets, models, sessions, splits, and limits to Claude only
    const claudeOnly = bridge.usage({ range: "30d", machineId: null, runtime: "Claude Code" });
    expect(claudeOnly.totalCostUsd).toBe(100);
    expect(claudeOnly.totalTokens).toBe(1_000_000);
    expect(claudeOnly.sessions).toBe(7);
    expect(claudeOnly.activeRuntimes).toEqual(["Claude Code"]);
    expect(claudeOnly.models).toHaveLength(1);
    expect(claudeOnly.models[0]?.shareCost).toBeCloseTo(1);
    expect(claudeOnly.tokenSplit.cacheRead).toBe(700_000);
    expect(claudeOnly.tokenSplit.output).toBe(120_000);
    expect(claudeOnly.tokenSplit.uncachedInput).toBe(180_000);
    expect(claudeOnly.limits.map(l => l.runtime)).toEqual(["Claude Code"]);

    // Shorter 7d range slices daily buckets and recomputes totals instead of reusing 10d summary,
    // and marks tokenSplitAvailable=false since daily rows lack input/output/cache breakdown
    const last7d = bridge.usage({ range: "7d", machineId: null, runtime: null });
    expect(last7d.buckets).toHaveLength(7);
    expect(last7d.totalCostUsd).toBe(119);
    expect(last7d.totalTokens).toBe(1_190_000);
    expect(last7d.capabilities?.tokenSplitAvailable).toBe(false);

    // 24h range slices latest 1 day and adds honest daily-granularity note
    const last24h = bridge.usage({ range: "24h", machineId: null, runtime: "Codex" });
    expect(last24h.buckets).toHaveLength(1);
    expect(last24h.totalCostUsd).toBe(5);
    expect(last24h.totalTokens).toBe(50_000);
    expect(last24h.capabilities?.notes?.[0]).toContain("24 小时");

    // Machine filter is unsupported by bridge snapshot -> never presents unchanged totals as machine-filtered!
    const byMachine = bridge.usage({ range: "30d", machineId: "dev_mac_1", runtime: null });
    expect(byMachine.totalCostUsd).toBe(0);
    expect(byMachine.buckets).toHaveLength(0);
    expect(byMachine.capabilities?.machineFilter).toBe(false);
    expect(byMachine.capabilities?.notes?.[0]).toContain("所有机器");

    bridge.close();
  });

  test("WebLiveSession projects verified artifact records, decrypts & SHA-256-verifies HTML blobs on demand, rejects tampered blobs, and reports site/storageId limitations honestly", async () => {
    const { keys } = createAccount();
    const clientDev = createDevice("client");
    const machineDev = createDevice("machine");
    const genesis = genesisEntry(keys, joinRequest(clientDev, keys.account), Date.now());
    const list = DeviceList.verify([genesis], { account: keys.account });
    const addMach = addEntry(list, deviceSigner(clientDev), joinRequest(machineDev, keys.account), Date.now());
    list.append(addMach);

    const thr = newThread(keys.account, machineDev.device);
    const thrKeyMat = newKey(thr.thread);
    const thrCommit = commitThreadKey(thrKeyMat, thr, machineDev);
    const grantForClient = buildGrant(thrCommit, { id: clientDev.device, box: clientDev.box.publicKey }, machineDev, list);

    const htmlBytes = new TextEncoder().encode("<h1>Verified Live Report</h1><table><tr><th>A</th></tr><tr><td>1</td></tr></table>");
    const htmlSealed = sealBlob(htmlBytes);
    const htmlSha = b64u(sha256(htmlBytes));

    const tamperedBytes = new TextEncoder().encode("<h1>Tampered</h1>");
    const tamperedSealed = sealBlob(tamperedBytes);
    const wrongExpectedSha = b64u(sha256(new TextEncoder().encode("<h1>Expected</h1>")));

    const blobCiphertexts = new Map<string, Uint8Array>([
      [htmlSealed.reference.blob, htmlSealed.ciphertext],
      [tamperedSealed.reference.blob, tamperedSealed.ciphertext],
    ]);

    const writer = { deviceId: machineDev.device, signingSeed: machineDev.sign.seed };
    const threadKey = { id: thrKeyMat.key, key: thrKeyMat.secret };
    const now = Date.now();

    const recHtml = buildRecord({
      thread: thr.thread,
      epoch: 0,
      seq: 1,
      prev: genesisHash(),
      threadKey,
      writer,
      body: {
        item: "art_live_html_0001",
        kind: "artifact",
        status: "completed",
        ts: now,
        data: {
          artifact: "art_live_html_0001",
          version: 1,
          state: "active",
          title: "live-report.html",
          artifactKind: "html",
          bytes: htmlSealed.reference.size,
          sha256: htmlSha,
          blob: htmlSealed.reference.blob,
          fileKey: htmlSealed.reference.fileKey,
          replies: false,
          updatedAt: now,
        },
      },
    });
    const recTampered = buildRecord({
      thread: thr.thread,
      epoch: 0,
      seq: 2,
      prev: recHtml.hash,
      threadKey,
      writer,
      body: {
        item: "art_live_tampered_2",
        kind: "artifact",
        status: "completed",
        ts: now + 1,
        data: {
          artifact: "art_live_tampered_2",
          version: 1,
          state: "active",
          title: "tampered.html",
          artifactKind: "html",
          bytes: tamperedSealed.reference.size,
          sha256: wrongExpectedSha,
          blob: tamperedSealed.reference.blob,
          fileKey: tamperedSealed.reference.fileKey,
          replies: false,
          updatedAt: now + 1,
        },
      },
    });
    const recSite = buildRecord({
      thread: thr.thread,
      epoch: 0,
      seq: 3,
      prev: recTampered.hash,
      threadKey,
      writer,
      body: {
        item: "art_live_site_0003",
        kind: "artifact",
        status: "completed",
        ts: now + 2,
        data: {
          artifact: "art_live_site_0003",
          version: 1,
          state: "active",
          title: "site-bundle.zip",
          artifactKind: "site",
          entry: "index.html",
          files: 3,
          bytes: 1024,
          sha256: htmlSha,
          blob: htmlSealed.reference.blob,
          fileKey: htmlSealed.reference.fileKey,
          replies: false,
          updatedAt: now + 2,
        },
      },
    });
    const recByos = buildRecord({
      thread: thr.thread,
      epoch: 0,
      seq: 4,
      prev: recSite.hash,
      threadKey,
      writer,
      body: {
        item: "art_live_byos_0004",
        kind: "artifact",
        status: "completed",
        ts: now + 3,
        data: {
          artifact: "art_live_byos_0004",
          version: 1,
          state: "active",
          title: "s3-report.html",
          artifactKind: "html",
          bytes: htmlSealed.reference.size,
          sha256: htmlSha,
          blob: htmlSealed.reference.blob,
          fileKey: htmlSealed.reference.fileKey,
          storageId: "s3_custom_bucket_01",
          replies: false,
          updatedAt: now + 3,
        },
      },
    });

    const keyStore = new MemoryDeviceKeyStore();
    await saveDeviceKeys(keyStore, clientDev);
    const localStore = new MemoryLocalStore();
    const emitRef: { send: ((payload: object) => void) | null } = { send: null };

    class MockArtifactSocket {
      readyState: number = WebSocket.OPEN;
      onopen: (() => void) | null = null;
      onmessage: ((e: { data: string }) => void) | null = null;
      onclose: ((e: { code: number; reason: string }) => void) | null = null;
      onerror: (() => void) | null = null;
      constructor() {
        emitRef.send = payload => this.onmessage?.({ data: JSON.stringify(payload) });
        queueMicrotask(() => {
          this.onopen?.();
        });
      }
      send(raw: string) {
        const msg = JSON.parse(raw) as Record<string, unknown>;
        if (msg.t === "hello") {
          emitRef.send?.({
            v: 0,
            t: "challenge",
            nonce: b64u(new Uint8Array(32).fill(5)),
            relay: "ws://127.0.0.1:49999",
            at: Date.now(),
          });
        } else if (msg.t === "auth") {
          emitRef.send?.({ v: 0, t: "welcome", threadDelete: false, online: [clientDev.device, machineDev.device] });
        } else if (msg.t === "devs") {
          emitRef.send?.(genesis);
          emitRef.send?.(addMach);
          emitRef.send?.({ v: 0, t: "devs_end", more: false });
        } else if (msg.t === "grants") {
          emitRef.send?.(grantForClient);
          emitRef.send?.({ v: 0, t: "grants_end", more: false });
        } else if (msg.t === "discs") {
          emitRef.send?.({ v: 0, t: "discs_end", more: false });
        } else if (msg.t === "sub" && msg.thread === thr.thread) {
          emitRef.send?.(recHtml.envelope);
          emitRef.send?.(recTampered.envelope);
          emitRef.send?.(recSite.envelope);
          emitRef.send?.(recByos.envelope);
          emitRef.send?.({ v: 0, t: "sub_end", thread: thr.thread, more: false });
        } else if (msg.t === "blob_get" && typeof msg.id === "string" && typeof msg.blob === "string") {
          emitRef.send?.({
            v: 0,
            t: "blob_get_url",
            id: msg.id,
            blob: msg.blob,
            url: `http://127.0.0.1:49999/blobs/${msg.blob}`,
            expiresAt: Date.now() + 60_000,
          });
        }
      }
      close() {
        this.readyState = WebSocket.CLOSED;
      }
    }

    const session = new WebLiveSession({
      relayUrl: "ws://127.0.0.1:49999/ws",
      accountId: keys.account,
      keyStore,
      localStore,
      allowInsecureLoopback: true,
      openSocket: () => new MockArtifactSocket() as unknown as WebSocket,
      fetchImpl: async input => {
        const urlStr = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        const blobId = urlStr.split("/").pop() ?? "";
        const bytes = blobCiphertexts.get(blobId);
        if (!bytes) return new Response("not found", { status: 404 });
        return new Response(new Uint8Array(bytes), {
          status: 200,
          headers: { "Content-Length": String(bytes.byteLength) },
        });
      },
    });

    await session.start();
    const deadline = Date.now() + 2_000;
    while ((session.thread(thr.thread)?.items.length ?? 0) < 4 && Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 10));
    }

    const items = session.thread(thr.thread)?.items ?? [];
    expect(items.filter(i => i.kind === "artifact")).toHaveLength(4);

    // 1. Valid encrypted HTML blob decrypts, passes SHA-256 check, and populates previewHtml
    await session.loadArtifactPreview(thr.thread, "art_live_html_0001");
    const loadedHtml = session.thread(thr.thread)?.items.find(i => i.id === "art_live_html_0001");
    expect(loadedHtml?.kind === "artifact" ? loadedHtml.previewHtml : "").toContain("Verified Live Report");

    // 2. Tampered ciphertext fails SHA-256 integrity verification and NEVER populates previewHtml
    const integrityErr = await session
      .loadArtifactPreview(thr.thread, "art_live_tampered_2")
      .then(() => null, e => e);
    expect(integrityErr).toBeInstanceOf(ProtocolError);
    expect((integrityErr as ProtocolError).code).toBe("integrity");
    const tamperedItem = session.thread(thr.thread)?.items.find(i => i.id === "art_live_tampered_2");
    expect(tamperedItem?.kind === "artifact" ? tamperedItem.previewHtml : undefined).toBeUndefined();

    // 3. Invalid/unarchived site blob and unconfigured custom S3 storage report honest errors instead of fake content
    const siteErr = await session.loadArtifactPreview(thr.thread, "art_live_site_0003").then(() => null, e => e);
    expect(siteErr).toBeInstanceOf(ProtocolError);
    expect(["unsupported", "integrity"]).toContain((siteErr as ProtocolError).code);

    const byosErr = await session.loadArtifactPreview(thr.thread, "art_live_byos_0004").then(() => null, e => e);
    expect(byosErr).toBeInstanceOf(ProtocolError);
    expect((byosErr as ProtocolError).code).toBe("unsupported");

    // 4. Deletion record transitions state to deleted and prevents stale replay resurrection
    const recDel = buildRecord({
      thread: thr.thread,
      epoch: 0,
      seq: 5,
      prev: recByos.hash,
      threadKey,
      writer,
      body: {
        item: "art_live_html_0001",
        kind: "artifact",
        status: "cancelled",
        ts: now + 10,
        data: {
          artifact: "art_live_html_0001",
          version: 1,
          state: "deleted",
          title: "live-report.html",
          artifactKind: "html",
          deletedBy: machineDev.device,
          updatedAt: now + 10,
        },
      },
    });
    emitRef.send?.(recDel.envelope);
    const delDeadline = Date.now() + 1_000;
    while (
      session.thread(thr.thread)?.items.find(i => i.id === "art_live_html_0001")?.kind === "artifact" &&
      (session.thread(thr.thread)?.items.find(i => i.id === "art_live_html_0001") as { state: string }).state !== "deleted" &&
      Date.now() < delDeadline
    ) {
      await new Promise(r => setTimeout(r, 10));
    }
    const deletedItem = session.thread(thr.thread)?.items.find(i => i.id === "art_live_html_0001");
    expect(deletedItem?.kind === "artifact" && deletedItem.state).toBe("deleted");
    const postDelErr = await session.loadArtifactPreview(thr.thread, "art_live_html_0001").then(() => null, e => e);
    expect(postDelErr).toBeInstanceOf(ProtocolError);
    expect((postDelErr as ProtocolError).code).toBe("not_found");

    session.close();
  });

  test("WebLiveSession.loadArtifactPreview supports >2 MiB HTML, synced BYOS S3 (including paused), and multi-file static site bundles with SHA-256 verification", async () => {
    const now = Date.now();
    const { keys } = createAccount();
    const clientDev = createDevice("client");
    const machineDev = createDevice("machine");

    const genesis = genesisEntry(keys, joinRequest(clientDev, keys.account), now);
    const list = DeviceList.verify([genesis], { account: keys.account });
    const addMach = addEntry(list, deviceSigner(clientDev), joinRequest(machineDev, keys.account), now + 1);
    list.append(addMach);
    const acctKeyBundle = accountKey({ list, author: clientDev, at: now + 2 });
    list.append(acctKeyBundle.entry);
    const acctKeyActivate = keyActiveEntry(list, deviceSigner(clientDev), acctKeyBundle.material.key, now + 3);
    list.append(acctKeyActivate);
    const acctGrantForClient = acctKeyBundle.grants.find(g => g.to === clientDev.device)!;

    const accountRing = new Keyring(keys.account);
    accountRing.add(acctKeyBundle.material);

    // Sync a paused (`enabled: false`) BYOS S3 setting so historical artifacts remain readable!
    const byosConfig: UserS3StorageConfig = {
      v: 1,
      storageId: generateStorageId(),
      provider: "r2",
      endpoint: "https://acct.r2.cloudflarestorage.com",
      region: "auto",
      bucket: "bosun-artifacts",
      prefix: "enc/",
      accessKeyId: "AKIAEXAMPLE00000001",
      secretAccessKey: "secret-access-key-0000000000000001",
      forcePathStyle: true,
      allowInsecureLocal: false,
      enabled: false,
      updatedAt: now + 4,
    };
    const acctSettingEnv = await stageAccountSetting(
      { list, accountKeys: accountRing },
      {
        update: async (_id, stage) => stage(undefined),
      },
      clientDev,
      USER_S3_SETTING_FIELD,
      { value: byosConfig, hlc: { wall: now + 4, n: 0, dev: clientDev.device } },
    );

    const thr = newThread(keys.account, machineDev.device);
    const thrKeyMat = newKey(thr.thread);
    const committedThreadKey = commitThreadKey(thrKeyMat, thr, machineDev);
    const threadGrantForClient = buildGrant(
      committedThreadKey,
      { id: clientDev.device, box: clientDev.box.publicKey },
      machineDev,
      list,
    );
    const threadKey = { id: thrKeyMat.key, key: thrKeyMat.secret };

    const utf8Enc = new TextEncoder();
    // 1. >2 MiB single-file HTML (2.4 MiB) hosted on relay
    const largeHtml = `<!doctype html><html><body><h1>Large Report 2.4MB</h1><!-- ${"X".repeat(2_400_000)} --></body></html>`;
    const largeBytes = utf8Enc.encode(largeHtml);
    const largeSealed = sealBlob(largeBytes);
    const largeSha = b64u(sha256(largeBytes));

    // 2. BYOS S3 hosted HTML artifact
    const s3Html = `<!doctype html><html><body><h1>BYOS S3 Artifact OK</h1></body></html>`;
    const s3Bytes = utf8Enc.encode(s3Html);
    const s3Sealed = sealBlob(s3Bytes);
    const s3Sha = b64u(sha256(s3Bytes));

    // 3. Multi-file static TAR bundle with relative CSS & SVG image + script that must be stripped
    const makeTarEntry = (name: string, content: Uint8Array) => {
      const hdr = new Uint8Array(512);
      hdr.set(utf8Enc.encode(name).subarray(0, 100), 0);
      hdr.set(utf8Enc.encode("0000644\0"), 100);
      hdr.set(utf8Enc.encode("0000000\0"), 108);
      hdr.set(utf8Enc.encode("0000000\0"), 116);
      hdr.set(utf8Enc.encode(`${content.byteLength.toString(8).padStart(11, "0")}\0`), 124);
      hdr.set(utf8Enc.encode(`${Math.floor(now / 1000).toString(8).padStart(11, "0")}\0`), 136);
      hdr.fill(0x20, 148, 156);
      hdr[156] = 0x30;
      hdr.set(utf8Enc.encode("ustar\0"), 257);
      hdr.set(utf8Enc.encode("00"), 263);
      let sum = 0;
      for (let i = 0; i < 512; i++) sum += hdr[i]!;
      hdr.set(utf8Enc.encode(`${sum.toString(8).padStart(6, "0")}\0 `), 148);
      const padded = Math.ceil(content.byteLength / 512) * 512;
      const out = new Uint8Array(512 + padded);
      out.set(hdr, 0);
      out.set(content, 512);
      return out;
    };
    const eIndex = makeTarEntry(
      "index.html",
      utf8Enc.encode(`<!doctype html><html><head><link rel="stylesheet" href="assets/style.css"><script>alert(1)</script></head><body><h1>Multi-File Static Site</h1><img src="assets/pic.svg"></body></html>`),
    );
    const eCss = makeTarEntry("assets/style.css", utf8Enc.encode(`.bundle-ok { color: #123456; }`));
    const eSvg = makeTarEntry("assets/pic.svg", utf8Enc.encode(`<svg xmlns="http://www.w3.org/2000/svg"></svg>`));
    const tarBytes = new Uint8Array(eIndex.byteLength + eCss.byteLength + eSvg.byteLength + 1024);
    tarBytes.set(eIndex, 0);
    tarBytes.set(eCss, eIndex.byteLength);
    tarBytes.set(eSvg, eIndex.byteLength + eCss.byteLength);
    const siteSealed = sealBlob(tarBytes);
    const siteSha = b64u(sha256(tarBytes));

    const relayBlobs = new Map<string, Uint8Array>([
      [largeSealed.reference.blob, largeSealed.ciphertext],
      [siteSealed.reference.blob, siteSealed.ciphertext],
    ]);

    const writer = { deviceId: machineDev.device, signingSeed: machineDev.sign.seed };
    const r1 = buildRecord({
      thread: thr.thread, epoch: 0, seq: 1, prev: genesisHash(), threadKey, writer,
      body: {
        item: "art_large_html_01", kind: "artifact", status: "completed", ts: now,
        data: {
          artifact: "art_large_html_01", version: 1, state: "active", title: "large-2.4mb.html",
          artifactKind: "html", bytes: largeBytes.byteLength, sha256: largeSha,
          blob: largeSealed.reference.blob, fileKey: largeSealed.reference.fileKey, replies: false, updatedAt: now,
        },
      },
    });
    const r2 = buildRecord({
      thread: thr.thread, epoch: 0, seq: 2, prev: r1.hash, threadKey, writer,
      body: {
        item: "art_byos_s3_02", kind: "artifact", status: "completed", ts: now + 1,
        data: {
          artifact: "art_byos_s3_02", version: 1, state: "active", title: "s3-report.html",
          artifactKind: "html", bytes: s3Bytes.byteLength, sha256: s3Sha,
          blob: s3Sealed.reference.blob, fileKey: s3Sealed.reference.fileKey,
          storageId: byosConfig.storageId, replies: false, updatedAt: now + 1,
        },
      },
    });
    const r3 = buildRecord({
      thread: thr.thread, epoch: 0, seq: 3, prev: r2.hash, threadKey, writer,
      body: {
        item: "art_site_tar_03", kind: "artifact", status: "completed", ts: now + 2,
        data: {
          artifact: "art_site_tar_03", version: 1, state: "active", title: "static-site",
          artifactKind: "site", entry: "index.html", files: 3, bytes: tarBytes.byteLength, sha256: siteSha,
          blob: siteSealed.reference.blob, fileKey: siteSealed.reference.fileKey, replies: false, updatedAt: now + 2,
        },
      },
    });

    const keyStore = new MemoryDeviceKeyStore();
    await saveDeviceKeys(keyStore, clientDev);
    const localStore = new MemoryLocalStore();
    await localStore.setSetting(null, `acct/v0/${keys.account}/${clientDev.device}/settings.storage.s3`, acctSettingEnv);
    const emitRef: { send: ((payload: object) => void) | null } = { send: null };
    const s3Downloads: string[] = [];

    let refuseSettings = false;
    class MockExtendedArtifactSocket {
      readyState: number = WebSocket.OPEN;
      onopen: (() => void) | null = null;
      onmessage: ((e: { data: string }) => void) | null = null;
      onclose: ((e: { code: number; reason: string }) => void) | null = null;
      onerror: ((e: Event) => void) | null = null;
      constructor() {
        emitRef.send = payload => this.onmessage?.({ data: JSON.stringify(payload) });
        queueMicrotask(() => this.onopen?.());
      }
      send(raw: string) {
        const msg = JSON.parse(raw) as Record<string, unknown>;
        if (msg.t === "hello") {
          emitRef.send?.({ v: 0, t: "challenge", nonce: b64u(new Uint8Array(32).fill(9)), relay: "ws://127.0.0.1:49998", at: Date.now() });
        } else if (msg.t === "auth") {
          emitRef.send?.({ v: 0, t: "welcome", threadDelete: false, online: [clientDev.device, machineDev.device] });
        } else if (msg.t === "devs") {
          emitRef.send?.(genesis);
          emitRef.send?.(addMach);
          emitRef.send?.(acctKeyBundle.entry);
          emitRef.send?.(acctKeyActivate);
          emitRef.send?.({ v: 0, t: "devs_end", more: false });
        } else if (msg.t === "grants") {
          emitRef.send?.(acctGrantForClient);
          emitRef.send?.(threadGrantForClient);
          emitRef.send?.({ v: 0, t: "grants_end", more: false });
        } else if (msg.t === "discs") {
          emitRef.send?.({ v: 0, t: "discs_end", more: false });
        } else if (msg.t === "accts") {
          emitRef.send?.(acctSettingEnv);
          emitRef.send?.({ v: 0, t: "accts_end", account: keys.account, count: 1, more: false });
        } else if (msg.t === "acct") {
          const { account, author, key, slot, rev } = msg;
          emitRef.send?.(refuseSettings
            ? { v: 0, t: "rejected", account, code: "stale" }
            : { v: 0, t: "acct_stored", account, author, key, slot, rev, cursor: "AAAAAAAAAAA", duplicate: false });
        } else if (msg.t === "sub" && msg.thread === thr.thread) {
          emitRef.send?.(r1.envelope);
          emitRef.send?.(r2.envelope);
          emitRef.send?.(r3.envelope);
          emitRef.send?.({ v: 0, t: "sub_end", thread: thr.thread, more: false });
        } else if (msg.t === "blob_get" && typeof msg.id === "string" && typeof msg.blob === "string") {
          emitRef.send?.({
            v: 0, t: "blob_get_url", id: msg.id, blob: msg.blob,
            url: `http://127.0.0.1:49998/blobs/${msg.blob}`, expiresAt: Date.now() + 60_000,
          });
        }
      }
      close() {
        this.readyState = WebSocket.CLOSED;
      }
    }

    const session = new WebLiveSession({
      relayUrl: "ws://127.0.0.1:49998/ws",
      accountId: keys.account,
      keyStore,
      localStore,
      allowInsecureLoopback: true,
      openSocket: () => new MockExtendedArtifactSocket() as unknown as WebSocket,
      s3ClientFactory: cfg => ({
        downloadBlob: async ref => {
          s3Downloads.push(`${cfg.storageId}:${ref.blob}`);
          return s3Bytes;
        },
      }),
      fetchImpl: async input => {
        const urlStr = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        const blobId = urlStr.split("/").pop() ?? "";
        const bytes = relayBlobs.get(blobId);
        if (!bytes) return new Response("not found", { status: 404 });
        return new Response(new Uint8Array(bytes), {
          status: 200,
          headers: { "Content-Length": String(bytes.byteLength) },
        });
      },
    });

    await session.start();
    const deadline = Date.now() + 2_000;
    while ((session.thread(thr.thread)?.items.length ?? 0) < 3 && Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 10));
    }

    // 1. >2 MiB single-file HTML succeeds
    await session.loadArtifactPreview(thr.thread, "art_large_html_01");
    const loadedLarge = session.thread(thr.thread)?.items.find(i => i.id === "art_large_html_01");
    expect(loadedLarge?.kind === "artifact" ? loadedLarge.previewHtml : "").toContain("Large Report 2.4MB");

    // 2. Synced BYOS S3 (even paused) downloads, verifies SHA-256, and renders
    await session.loadArtifactPreview(thr.thread, "art_byos_s3_02");
    expect(s3Downloads).toEqual([`${byosConfig.storageId}:${s3Sealed.reference.blob}`]);
    const loadedS3 = session.thread(thr.thread)?.items.find(i => i.id === "art_byos_s3_02");
    expect(loadedS3?.kind === "artifact" ? loadedS3.previewHtml : "").toContain("BYOS S3 Artifact OK");

    // 3. Multi-file static TAR bundle unpacks, inlines CSS + SVG, keeps its own scripts
    await session.loadArtifactPreview(thr.thread, "art_site_tar_03");
    const loadedSite = session.thread(thr.thread)?.items.find(i => i.id === "art_site_tar_03");
    const siteHtml = loadedSite?.kind === "artifact" ? (loadedSite.previewHtml ?? "") : "";
    expect(siteHtml).toContain("Multi-File Static Site");
    expect(siteHtml).toContain(".bundle-ok { color: #123456; }");
    expect(siteHtml).toContain("data:image/svg+xml;base64,");
    expect(siteHtml).toContain("<script");

    // 4. A change of the storage reaches the account, and a refused one changes nothing
    const storage = session.storage;
    expect(storage.status()).toMatchObject({ mode: "user_s3_paused", ready: true });
    await storage.setEnabled(true);
    expect(storage.status().mode).toBe("user_s3");
    refuseSettings = true;
    expect(await storage.setEnabled(false).catch((error: ProtocolError) => error.code)).toBe("stale");
    expect(storage.status().mode).toBe("user_s3");
    refuseSettings = false;
    await storage.deleteConfig();
    expect(storage.status()).toMatchObject({ mode: "server", ready: true });
    expect(storage.status().config).toBeUndefined();

    session.close();
  });

  test("DesktopBridgeDataSource projects Wake/Cron jobs, dispatches authenticated Wake/quota actions, and never fakes success", async () => {
    const actions: Record<string, unknown>[] = [];
    let currentJobs: WakeJobRecord[] = [
      {
        id: "wake_local_1",
        accountId: "acc_local",
        threadId: "thr_1",
        machineId: "dev_mac",
        title: "本地巡检",
        kind: "delay",
        action: "notify_only",
        state: "scheduled",
        timezone: "Asia/Shanghai",
        nextRunAtMs: Date.UTC(2026, 11, 25, 1, 0, 0),
        misfirePolicy: "coalesce_once",
        retryCount: 0,
        maxRetries: 3,
        minIntervalMs: 60_000,
        revision: 1,
        idempotencyKey: "k1",
        permissionMode: "auto_edit",
        createdAtMs: 1_700_000_000_000,
        updatedAtMs: 1_700_000_000_000,
      },
    ];

    const makeSnapshot = () => ({
      state: {
        connectionState: { kind: "connected" },
        authState: { kind: "local_only" },
        machines: [],
        projects: [],
        threads: [],
        attention: [],
        subtasks: [],
        wakeJobs: currentJobs,
        usage: { totalTokens: 0, totalCostUsd: 0, activeSessions: 0, daily: [], byRuntime: [], quotas: [] },
      },
      threadDetails: {},
    });

    const bridge = new DesktopBridgeDataSource(
      { baseUrl: "http://127.0.0.1:41999", token: "tok_wake_bridge", client: "bosun-desktop" },
      makeSnapshot(),
      {
        fetchImpl: async (_url, init) => {
          const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
          actions.push(body);
          if (body.kind === "scheduleWake") {
            const created: WakeJobRecord = {
              ...currentJobs[0]!,
              id: "wake_local_2",
              title: String(body.title),
              kind: String(body.wakeKind) as WakeJobRecord["kind"],
            };
            currentJobs = [...currentJobs, created];
            return new Response(JSON.stringify({ ok: true, outcome: { kind: "wakeJob", job: created }, snapshot: makeSnapshot() }), { status: 200 });
          }
          if (body.kind === "pauseWake") {
            const paused: WakeJobRecord = { ...currentJobs[0]!, state: "paused" };
            currentJobs = [paused, ...currentJobs.slice(1)];
            return new Response(JSON.stringify({ ok: true, outcome: { kind: "wakeJob", job: paused }, snapshot: makeSnapshot() }), { status: 200 });
          }
          if (body.kind === "deleteWake") {
            currentJobs = currentJobs.filter(j => j.id !== body.jobId);
            return new Response(JSON.stringify({ ok: true, outcome: { kind: "wakeDeleted", jobId: body.jobId, deleted: true }, snapshot: makeSnapshot() }), { status: 200 });
          }
          if (body.kind === "refreshWakeJobs") {
            return new Response(JSON.stringify({ ok: true, outcome: { kind: "wakeJobs", jobs: currentJobs }, snapshot: makeSnapshot() }), { status: 200 });
          }
          if (body.kind === "refreshUsage" || body.kind === "refreshRuntimes") {
            return new Response(JSON.stringify({ ok: true, outcome: { kind: "ok" }, snapshot: makeSnapshot() }), { status: 200 });
          }
          return new Response(JSON.stringify({ ok: false, error: "unsupported" }), { status: 400 });
        },
      },
    );

    expect(bridge.wakeJobs().map(j => j.id)).toEqual(["wake_local_1"]);
    const created = await bridge.scheduleWake({
      threadId: "thr_1",
      machineId: "dev_mac",
      title: "本地 Cron",
      kind: "cron",
      cronExpr: "0 9 * * 1-5",
      timezone: "Asia/Shanghai",
    });
    expect(created.id).toBe("wake_local_2");
    expect(actions[0]?.kind).toBe("scheduleWake");
    expect(actions[0]?.wakeKind).toBe("cron");

    await bridge.pauseWake("wake_local_1");
    expect(bridge.wakeJobs().find(j => j.id === "wake_local_1")?.state).toBe("paused");
    await bridge.deleteWake("wake_local_2");
    expect(bridge.wakeJobs().map(j => j.id)).toEqual(["wake_local_1"]);

    await bridge.refreshWakeJobs("dev_mac");
    await bridge.refreshUsage("dev_mac");
    await bridge.refreshRuntimes("dev_mac");
    expect(actions.map(a => a.kind)).toEqual([
      "scheduleWake",
      "pauseWake",
      "deleteWake",
      "refreshWakeJobs",
      "refreshUsage",
      "refreshRuntimes",
    ]);
    bridge.close();
  });

  test("DesktopBridgeDataSource hands files over with every kind of message and keeps the daemon's reason", async () => {
    const actions: Record<string, unknown>[] = [];
    let refuse: { error: string; code?: string } | null = null;
    const bridge = new DesktopBridgeDataSource(
      { baseUrl: "http://127.0.0.1:41999", token: "tok", client: "bosun-desktop" },
      undefined,
      {
        fetchImpl: async (_url, init) => {
          actions.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
          return refuse
            ? new Response(JSON.stringify({ ok: false, ...refuse }), { status: 400 })
            : new Response(JSON.stringify({ ok: true, outcome: { threadId: "thr_new" } }), { status: 200 });
        },
      },
    );
    const file = { id: "att_1", name: "a.txt", mime: "text/plain", bytes: 2, blob: new Blob(["hi"]) } as never;
    const wire = [{ id: "att_1", name: "a.txt", mime: "text/plain", bytes: 2, data: "aGk" }];
    expect(bridge.sendsFiles).toBe(true);
    await bridge.sendMessage("thr_1", "one", [file]);
    await bridge.steer("thr_1", "two", [file]);
    await bridge.queueMessage("thr_1", "three", [file]);
    expect(actions.map(a => [a.kind, a.attachments])).toEqual([["sendMessage", wire], ["steer", wire], ["queueMessage", wire]]);

    actions.length = 0;
    const base = { machineId: "dev_a", workspaceMode: "scratch", runtimeId: "claude", permissionMode: "auto_edit" } as const;
    expect(await bridge.createThread({ ...base, text: "看附件", attachments: [file] })).toBe("thr_new");
    expect(actions).toMatchObject([
      { kind: "createThread", title: "看附件", text: "" },
      { kind: "sendMessage", threadId: "thr_new", text: "看附件", attachments: wire },
    ]);

    refuse = { error: "command rejected: stale_run", code: "stale_run" };
    await expect(bridge.steer("thr_1", "late")).rejects.toMatchObject({ code: "stale_run", message: expect.stringContaining("没有正在运行") });
    refuse = { error: "command rejected: conflict", code: "conflict" };
    await expect(bridge.setProjectContext("thr_1", { rev: 0, goal: "", rules: "", decisions: [] })).rejects.toMatchObject({ code: "conflict" });
    refuse = { error: "Attachment upload failed (quota): full" };
    await expect(bridge.sendMessage("thr_1", "x", [file])).rejects.toThrow("附件存储已满");
    bridge.close();
  });

  test("WebLiveSession.createThread sends the files with the first message and declares a project's main chat", async () => {
    const session = new WebLiveSession({
      relayUrl: "ws://127.0.0.1:8787/ws",
      accountId: createAccount().keys.account,
      keyStore: new MemoryDeviceKeyStore(),
      localStore: new MemoryLocalStore(),
    });
    const created: Record<string, unknown>[] = [];
    const sent: unknown[][] = [];
    Object.assign(session, {
      signDispatchAndAwaitAck: async (_machine: string, body: Record<string, unknown>) => void created.push(body),
      followThread: async () => {},
      sendMessage: async (...args: unknown[]) => void sent.push(args),
    });
    const file = { id: "att_1", name: "notes.txt", mimeType: "text/plain", size: 2 } as never;
    const base = { machineId: "dev_a", workspaceMode: "scratch", runtimeId: "claude", permissionMode: "auto_edit" } as const;
    const plain = await session.createThread({ ...base, text: "", attachments: [file] });
    expect(sent).toEqual([[plain, "", [file]]]);
    expect(created[0]).not.toHaveProperty("role");

    // Antigravity starts in the same mode, unless its machine still runs a daemon that only lets it ask.
    const agy = { ...base, runtimeId: "agy" as const, text: "" };
    const { machinesMap } = session as unknown as { machinesMap: Map<string, unknown> };
    for (const permissionCaps of [{ claude: "full_access" }, { claude: "full_access", agy: "full_access" }]) {
      machinesMap.set(base.machineId, { id: base.machineId, permissionCaps });
      await session.createThread(agy);
    }
    machinesMap.delete(base.machineId);
    expect(created.splice(1).map(body => [body.mode, body.profile])).toEqual([
      ["approval_required", "agy_native_default"], ["auto_edit", "agy_native_default"],
    ]);

    const chat = await session.createThread({ ...base, role: "project", title: "接口性能", text: "" });
    expect(created[1]).toMatchObject({ role: "project", title: "接口性能", project: null });
    expect(session.threads().find(t => t.id === chat)).toMatchObject({ role: "project", title: "接口性能" });
    expect(sent).toHaveLength(1);

    // The machine that holds the main chat reads the project's context itself. Any other one gets a copy.
    const context = { rev: 3, goal: "降到 200 毫秒", rules: "", decisions: [{ id: "dec_1", text: "用 Redis", ts: 1 }] };
    session.threads().find(t => t.id === chat)!.projectContext = context;
    await session.createThread({ ...base, home: chat, title: "加缓存", text: "" });
    expect(created[2]).toMatchObject({ home: chat, title: "加缓存" });
    expect(created[2]).not.toHaveProperty("context");
    const { rev: _, ...copy } = context;
    const remote = await session.createThread({ ...base, machineId: "dev_b", home: chat, title: "压测", text: "" });
    expect(created[3]).toMatchObject({ home: chat, context: copy });
    expect(session.threads().find(t => t.id === remote)?.homeThreadId).toBe(chat);
    session.close();
  });

  test.each([true, false])("a ticket is closed only once its text is safe (machine keeps briefs: %s)", async keepsBrief => {
    const session = new WebLiveSession({
      relayUrl: "ws://127.0.0.1:8787/ws",
      accountId: createAccount().keys.account,
      keyStore: new MemoryDeviceKeyStore(),
      localStore: new MemoryLocalStore(),
    });
    const ops: string[] = [];
    let fail = true;
    Object.assign(session, {
      machinesMap: new Map([["dev_a", { id: "dev_a", name: "a", projects: [], supportsThreadBrief: keepsBrief }]]),
      signDispatchAndAwaitAck: async (_machine: string, body: { op: string }) => void ops.push(body.op),
      writerOf: () => "dev_a",
      followThread: async () => {},
      sendMessage: async (_thread: string, text: string) => {
        ops.push(text);
        if (fail) throw new Error("offline");
      },
    });
    const input = {
      machineId: "dev_a", workspaceMode: "scratch", runtimeId: "claude", permissionMode: "auto_edit",
      home: "thr_chat", ticket: "tkt_1", title: "导出", text: "导出", brief: { text: "财务要用", by: "user" },
    } as const;
    const failure = await session.createThread(input).catch((err: unknown) => err as { threadId: string });
    const created = session.threads().find(t => t.id === (failure as { threadId: string }).threadId)!;
    expect(ops).toEqual(keepsBrief ? ["thread_create", "project_ticket_close", "导出"] : ["thread_create", "导出\n\n财务要用"]);
    // A thread that names the ticket hides it from the list.
    expect(created.ticketId).toBe(keepsBrief ? "tkt_1" : undefined);

    fail = false;
    ops.length = 0;
    await session.createThread(input);
    expect(ops.toSorted()).toEqual(["thread_create", "project_ticket_close", keepsBrief ? "导出" : "导出\n\n财务要用"].toSorted());
    session.close();
  });
});
