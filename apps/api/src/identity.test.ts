// Relay support for §11: device list, discovery and key grants, stored and forwarded as opaque signed text.
import { afterEach, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs"; // no Bun-native temp dir helper
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  accountKey, accountSigner, addEntry, buildDiscovery, buildGrant, buildPortMessage, committedAccountKey, createAccount, createDevice,
  deviceSigner, DeviceList, entryHash, genesisEntry, grantThreadKey, joinRequest, keyActiveEntry, keyCommit, Keyring, newKey, openDiscovery,
  cutoffFor, newThread, openGrant, openPortMessage, openThreadHistory, openThreadRecord, parseThreadDeletionsPage, restoreAccount,
  revokeEntry, signThreadDeleted, threadKey, verifyThreadDeleted, type AccountKeys, type CommittedKey, type DeviceEntry,
  type DeviceIdentity, type GrantEnvelope, type KeyMaterial,
} from "@bosun/identity";
import {
  AccountSettingsProjection, stageAccountSetting, type AccountSettingEnvelope, type AccountSettingField, type AccountSettingsJournal,
} from "@bosun/identity/account-settings";
import {
  b64u, buildMeta, buildRecord, EMPTY_META_CURSOR, FrameSender, fromB64u, genesisHash, MAX_DIRECT_BYTES, metaEnvelopeDigest,
  ProtocolError, relayAuthResponse, sealMetaCheckpointPart, signMetaCheckpoint, type MetaStreamCursor,
} from "@bosun/protocol";
import type { RelayOptions } from "./server.ts";
import { emailSignIn, sessionCookie, testAccountAuth, webRequests } from "./access-fixture.ts";
import { InProcessActorHost } from "./actor.ts";
import { sql } from "drizzle-orm";
import { startRelay, serveRelay } from "./server.ts";
import { PgStore } from "./pg-store.ts";
import { testPostgresDatabase, testPostgresStore, testPostgresUrl } from "./test-postgres.ts";
import { Store, STORE_FORMAT } from "./store.ts";
import { ed25519PublicKey, ed25519Sign, verifyRelayAccessToken, x25519PublicKey } from "@bosun/crypto";
import { activityRowContext, activityRowSigningBytes, signActivityKey, type PushDelivery } from "@bosun/identity";
import { loadRelayPublicKeys } from "./relay-public-keys.ts";
import { forwardDirect } from "./wire.ts";
import { stagingOtp } from "./staging-otp.ts";
import {
  buildRecoveryRotationAbort, buildRecoveryRotationSupport, buildRecoveryRotationSupportRequest, createRecoveryReplacement,
  recoveryAuthV1Digest, recoveryRotateEntry, RecoveryHistory,
} from "@bosun/identity";
import { initializeRecoveryCheckpointLedger } from "./recovery-checkpoints.ts";

type Msg = Record<string, unknown>;
const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => { for (const f of cleanup.splice(0).reverse()) await f(); });

function sqliteRelay(dbPath?: string, extra: Partial<Parameters<typeof startRelay>[0]> = {}) {
  const dir = dbPath ? undefined : mkdtempSync(join(tmpdir(), "bosun-relay-id-"));
  const r = startRelay({ dbPath: dbPath ?? join(dir!, "relay.db"), hostname: "127.0.0.1", devToken: "t0ken", ...extra });
  cleanup.push(async () => { await r.stop(); if (dir) rmSync(dir, { recursive: true, force: true }); });
  return r;
}

async function relay(extra: Partial<Parameters<typeof startRelay>[0]> = {}, sharedToken = true) {
  const opts = { dbPath: ":memory:", hostname: "127.0.0.1", ...(sharedToken && { devToken: "t0ken" }), ...extra };
  if (!testPostgresUrl) {
    const r = startRelay(opts);
    cleanup.push(r.stop);
    await r.ready;
    return r;
  }
  const database = await testPostgresDatabase(testPostgresUrl);
  cleanup.push(database.close);
  const store = await testPostgresStore(database.url);
  const r = serveRelay(opts, store);
  cleanup.push(r.stop);
  await r.ready;
  return { ...r, store };
}

class Client {
  ws: WebSocket;
  private readonly endpoint: string;
  inbox: Msg[] = [];
  closed?: number;
  waiters: { pred: (m: Msg) => boolean; resolve: (m: Msg) => void }[] = [];
  constructor(port: number, private readonly pinnedEndpoint?: string) {
    this.endpoint = `ws://127.0.0.1:${port}/ws`;
    this.ws = new WebSocket(this.endpoint);
    this.ws.onmessage = (e) => {
      const m = JSON.parse(String(e.data));
      const i = this.waiters.findIndex((w) => w.pred(m));
      if (i >= 0) this.waiters.splice(i, 1)[0]!.resolve(m); else this.inbox.push(m);
    };
    this.ws.onclose = (e) => { this.closed = e.code; };
    cleanup.push(() => this.ws.close());
  }
  send(m: unknown) { this.ws.send(JSON.stringify(m)); }
  next(pred: (m: Msg) => boolean, ms = 3000) {
    const i = this.inbox.findIndex(pred);
    if (i >= 0) return Promise.resolve(this.inbox.splice(i, 1)[0]!);
    return new Promise<Msg>((resolve, reject) => {
      const w = { pred, resolve };
      this.waiters.push(w);
      setTimeout(() => { const k = this.waiters.indexOf(w); if (k >= 0) { this.waiters.splice(k, 1); reject(new Error("timeout")); } }, ms);
    });
  }
  async connect(device: string) {
    await new Promise<void>((r) => (this.ws.readyState === 1 ? r() : (this.ws.onopen = () => r())));
    this.send({ v: 0, t: "hello", device, token: "t0ken" });
    await this.next((m) => m.t === "mailbox_end");
    return this;
  }
  async sendSignedAuth(account: string, device: string, seed: Uint8Array, relayTransportVersion?: number) {
    await new Promise<void>((r) => (this.ws.readyState === 1 ? r() : (this.ws.onopen = () => r())));
    this.send({ ...hello(account, device), ...(relayTransportVersion !== undefined && { relayTransportVersion }) });
    const challenge = await this.next(m => m.t === "challenge");
    this.send(relayAuthResponse(challenge, this.pinnedEndpoint ?? this.endpoint, account, device, seed, device === account ? "recovery" : "device"));
  }
  async signed(account: string, device: string, seed: Uint8Array, relayTransportVersion?: number) {
    await this.sendSignedAuth(account, device, seed, relayTransportVersion);
    await this.next(m => m.t === (device === account ? "welcome" : "mailbox_end"));
    return this;
  }
  /** Sends a request and collects every message up to the terminating one. */
  async collect(req: Msg, end: string) {
    const start = this.inbox.length;
    this.send(req);
    const last = await this.next((m) => m.t === end);
    return { items: this.inbox.splice(start), end: last };
  }
  async devices(account: string, after = 0) {
    const { items, end } = await this.collect({ v: 0, t: "devs", account, after }, "devs_end");
    return { entries: items.filter((m) => m.t === "dev"), end };
  }
  async append(entry: DeviceEntry) {
    this.send(entry);
    return this.next((m) => (m.t === "dev_appended" || m.t === "rejected") && m.seq === entry.seq);
  }
}

const json = <T>(v: T): T => JSON.parse(JSON.stringify(v));
const grantFor = (grants: GrantEnvelope[], to: string) => grants.find((g) => g.to === to)!;

test("a witnessed rotation requires all support, fences old recovery, and preserves both escrow generations", async () => {
  const auth = testAccountAuth("open");
  const configuredPort = Bun.env.BOSUN_TEST_RECOVERY_STAGING_PORT;
  const staged = configuredPort !== undefined;
  const origin = staged ? "https://login-staging.example.test" : auth.options.origin;
  let offset = 0;
  let relay: { port: number | undefined };
  if (staged) {
    const port = Number(configuredPort);
    if (!Number.isSafeInteger(port) || port < 1025 || port > 65535) throw new Error("Expected an isolated staging loopback port");
    relay = { port };
  } else {
    const dir = mkdtempSync(join(tmpdir(), "bosun-recovery-e2e-"));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const path = join(dir, "independent-checkpoint");
    initializeRecoveryCheckpointLedger(path);
    const local = sqliteRelay(join(dir, "account.sqlite"), {
      hostname: "127.0.0.1", accountAuth: auth.options, recoveryCheckpointPath: path, now: () => Date.now() + offset,
    });
    await local.ready;
    relay = local;
  }
  const connect = () => new Client(relay.port!, staged ? origin.replace(/^https/, "wss") + "/ws" : undefined);
  const request = webRequests(relay);
  let cookie;
  if (staged) {
    expect((await request("/health")).headers.get("x-bosun-staging-otp")).toBe("1");
    const email = "test1@bosun.test";
    expect((await request("/api/auth/email-otp/send-verification-otp", { email, type: "sign-in" })).status).toBe(200);
    cookie = sessionCookie(await request("/api/auth/sign-in/email-otp", { email, otp: stagingOtp }, {
      headers: { Origin: origin },
    }));
  } else {
    cookie = sessionCookie(await emailSignIn(request, auth.sent, "recovery@example.test"));
  }
  const old = createAccount().keys;
  const account = old.account;
  const phone = createDevice("client");
  const worker = createDevice("machine");
  const genesis = genesisEntry(old, joinRequest(phone, account), Date.now());
  expect((await request("/v0/accounts", genesis, { headers: { cookie } })).status).toBe(201);
  expect(await (await request("/v0/accounts", undefined, { headers: { cookie } })).json())
    .toMatchObject({ accountId: account, recoveryRotationV1: true });
  const list = DeviceList.verify([genesis], { account });
  const phoneSocket = await connect().signed(account, phone.device, phone.sign.seed);
  const addWorker = addEntry(list, deviceSigner(phone), joinRequest(worker, account), Date.now());
  expect((await phoneSocket.append(addWorker)).t).toBe("dev_appended");
  list.append(addWorker);
  const workerSocket = await connect().signed(account, worker.device, worker.sign.seed);
  const formerRecovery = await connect().signed(account, account, old.root.seed);
  const initialized = accountKey({ list, author: phone, at: Date.now() });
  expect((await phoneSocket.append(initialized.entry)).t).toBe("dev_appended");
  list.append(initialized.entry);
  const previousEscrow = grantFor(initialized.grants, account);
  phoneSocket.send(previousEscrow);
  expect(await phoneSocket.next(message => message.t === "granted")).toMatchObject({ duplicate: false });

  const replacement = createRecoveryReplacement(account).keys;
  const entry = recoveryRotateEntry(list, { current: old, replacement, author: phone, at: Date.now() });
  expect(await phoneSocket.append(entry)).toMatchObject({ t: "rejected", code: "recovery_rotate_only" });
  expect(await formerRecovery.append(entry)).toMatchObject({ t: "rejected", code: "recovery_rotate_only" });
  const post = (support: unknown[], session?: string) => request("/v0/recovery/rotate", { entry, support }, {
    headers: { Origin: origin, ...(session && { cookie: session }) },
  });
  expect((await post([])).status).toBe(401);
  expect(await (await post([], cookie)).json()).toEqual({ code: "invalid_support" });
  const collection = buildRecoveryRotationSupportRequest(list, phone, { expiresAt: Date.now() + 240_000 });
  phoneSocket.send(collection);
  const isRequest = (message: Msg) => message.t === "recovery_rotation_support_request";
  expect(await phoneSocket.next(isRequest)).toEqual({ ...collection });
  expect(await workerSocket.next(isRequest)).toEqual({ ...collection });
  const attestations = [phone, worker].map(device => buildRecoveryRotationSupport(list, device, collection))
    .sort((a, b) => a.device < b.device ? -1 : 1);
  for (const [device, socket] of [[phone, phoneSocket], [worker, workerSocket]] as const) {
    const support = attestations.find(value => value.device === device.device)!;
    const message = { v: 0, t: "recovery_rotation_support_response", support };
    socket.send(message);
    expect(await phoneSocket.next(next => next.t === message.t)).toEqual(message);
  }
  const committed = await post(attestations, cookie);
  expect(committed.status).toBe(200);
  list.append(entry);
  const head = { seq: entry.seq, hash: b64u(entryHash(entry)) };
  expect(await committed.json()).toEqual({ head, duplicate: false });
  expect(await formerRecovery.next(message => message.t === "error")).toMatchObject({ code: "stale_recovery_generation" });
  const later = addEntry(list, deviceSigner(phone), joinRequest(createDevice("client"), account), Date.now());
  expect((await phoneSocket.append(later)).t).toBe("dev_appended");
  list.append(later);
  offset = 301_000;
  expect(await (await post([])).json()).toEqual({ head, duplicate: true });

  phoneSocket.send(previousEscrow);
  expect(await phoneSocket.next(message => message.t === "rejected")).toMatchObject({ code: "stale_recovery_generation" });
  const material = committedAccountKey(account, initialized.material);
  const currentEscrow = buildGrant(material, { id: account, box: replacement.rbox.publicKey }, phone, list);
  phoneSocket.send(currentEscrow);
  expect(await phoneSocket.next(message => message.t === "granted")).toMatchObject({ duplicate: false });

  const open = async (client: Client) => {
    if (client.ws.readyState !== WebSocket.OPEN) await new Promise<void>(resolve => { client.ws.onopen = () => resolve(); });
  };
  const legacy = connect();
  await open(legacy);
  const hello = { v: 0, t: "hello", account, device: account, mode: "recovery" };
  legacy.send(hello);
  expect(await legacy.next(message => message.t === "error"))
    .toEqual({ v: 0, t: "error", code: "recovery_upgrade_required" });
  const authenticate = async (keys: AccountKeys) => {
    const connection = connect();
    await open(connection);
    connection.send({ ...hello, recoveryRotationV1: true });
    const challenge = await connection.next(message => message.t === "challenge");
    expect(challenge.generation).toBe(1);
    const digest = recoveryAuthV1Digest({ account, nonce: challenge.nonce as string, relay: challenge.relay as string,
      at: challenge.at as number, generation: 1 });
    connection.send({ v: 0, t: "auth", generation: 1, sig: b64u(ed25519Sign(keys.root.seed, digest)) });
    return connection;
  };
  const wrong = await authenticate(old);
  expect(await wrong.next(message => message.t === "error")).toEqual({ v: 0, t: "error", code: "unauthorized" });
  const current = await authenticate(replacement);
  await current.next(message => message.t === "welcome");
  const recovered = await current.collect({ v: 0, t: "grants" }, "grants_end");
  expect(recovered.items).toEqual([{ ...previousEscrow }, { ...currentEscrow }]);
  const history = new RecoveryHistory(list, replacement);
  try {
    for (const raw of recovered.items) {
      expect(openGrant(raw, { list, reader: replacement, recoveryHistory: history }).secret).toEqual(material.secret);
    }
  } finally { history.close(); }
});

test("POST /v0/recovery/rotate/abort fences uncommitted rotations, answers applied idempotently, and survives restart, throttling, disable, and drain", async () => {
  const auth = testAccountAuth();
  const origin = auth.options.origin;
  const dir = mkdtempSync(join(tmpdir(), "bosun-recovery-abort-e2e-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = join(dir, "account.sqlite");
  const witnessPath = join(dir, "independent-checkpoint");
  initializeRecoveryCheckpointLedger(witnessPath);

  // Without a witness, the abort endpoint reports 404 unsupported.
  const withoutWitness = sqliteRelay(join(dir, "no-witness.sqlite"), { hostname: "127.0.0.1", accountAuth: auth.options });
  await withoutWitness.ready;
  const unsupportedRes = await webRequests(withoutWitness)("/v0/recovery/rotate/abort", { entry: {}, sig: "" }, {
    headers: { Origin: origin },
  });
  expect(unsupportedRes.status).toBe(404);
  expect(await unsupportedRes.json()).toEqual({ code: "recovery_upgrade_required" });

  let offset = 0;
  const local = sqliteRelay(dbPath, {
    hostname: "127.0.0.1", accountAuth: auth.options, recoveryCheckpointPath: witnessPath, now: () => Date.now() + offset,
  });
  await local.ready;
  const request = webRequests(local);
  const cookie = sessionCookie(await emailSignIn(request, auth.sent, "abort@example.test"));

  const old = createAccount().keys;
  const account = old.account;
  const phone = createDevice("client");
  const tablet = createDevice("client");
  const genesis = genesisEntry(old, joinRequest(phone, account), Date.now());
  expect((await request("/v0/accounts", genesis, { headers: { cookie } })).status).toBe(201);
  expect(await (await request("/v0/accounts", undefined, { headers: { cookie } })).json())
    .toMatchObject({ accountId: account, recoveryRotationV1: true, recoveryRotationAbortV1: true });

  const list = DeviceList.verify([genesis], { account });
  const phoneSocket = await new Client(local.port!).signed(account, phone.device, phone.sign.seed);
  const addTablet = addEntry(list, deviceSigner(phone), joinRequest(tablet, account), Date.now());
  expect((await phoneSocket.append(addTablet)).t).toBe("dev_appended");
  list.append(addTablet);
  const tabletSocket = await new Client(local.port!).signed(account, tablet.device, tablet.sign.seed);

  const collectSupport = async (currentList: DeviceList) => {
    const req = buildRecoveryRotationSupportRequest(currentList, phone, { expiresAt: Date.now() + offset + 240_000 });
    phoneSocket.send(req);
    const isReq = (m: Msg) => m.t === "recovery_rotation_support_request";
    await phoneSocket.next(isReq);
    await tabletSocket.next(isReq);
    const attestations = [phone, tablet].map(device => buildRecoveryRotationSupport(currentList, device, req))
      .sort((a, b) => a.device < b.device ? -1 : 1);
    for (const [device, socket] of [[phone, phoneSocket], [tablet, tabletSocket]] as const) {
      const support = attestations.find(item => item.device === device.device)!;
      socket.send({ v: 0, t: "recovery_rotation_support_response", support });
      await phoneSocket.next(m => m.t === "recovery_rotation_support_response");
    }
    return attestations;
  };

  const abortedReplacement = createRecoveryReplacement(account).keys;
  const abortedEntry = recoveryRotateEntry(list, { current: old, replacement: abortedReplacement, author: phone, at: Date.now() });
  const abortedPayload = buildRecoveryRotationAbort(abortedEntry, phone);
  const postAbort = (body: unknown, headers: Record<string, string> = { Origin: origin }) =>
    request("/v0/recovery/rotate/abort", body, { headers });
  const postCommit = (entry: unknown, support: unknown[], session?: string) =>
    request("/v0/recovery/rotate", { entry, support }, { headers: { Origin: origin, ...(session && { cookie: session }) } });

  // Origin, unknown account, malformed body, and wrong-device signer checks.
  expect((await postAbort(abortedPayload, { Origin: "https://evil.example.test" })).status).toBe(403);
  expect((await postAbort({ entry: list.entries[0], sig: abortedPayload.sig })).status).toBe(400);
  const unknownAcct = createAccount().keys;
  const unknownClient = createDevice("client");
  const unknownList = DeviceList.verify([genesisEntry(unknownAcct, joinRequest(unknownClient, unknownAcct.account), Date.now())], {
    account: unknownAcct.account,
  });
  const unknownEntry = recoveryRotateEntry(unknownList, {
    current: unknownAcct, replacement: createRecoveryReplacement(unknownAcct.account).keys, author: unknownClient, at: Date.now(),
  });
  expect((await postAbort(buildRecoveryRotationAbort(unknownEntry, unknownClient))).status).toBe(401);
  const wrongSignerSig = b64u(ed25519Sign(tablet.sign.seed, new Uint8Array(32)));
  expect((await postAbort({ entry: abortedEntry, sig: wrongSignerSig })).status).toBe(401);

  // Abort before commit (no session cookie needed) -> never_applies, idempotent.
  const firstAbort = await postAbort(abortedPayload);
  expect(firstAbort.status).toBe(200);
  expect(await firstAbort.json()).toEqual({ result: "never_applies" });
  expect(await (await postAbort(abortedPayload)).json()).toEqual({ result: "never_applies" });

  // Commit of the fenced entry fails permanently with 409 aborted — even with valid support,
  // and even after session expiry / without a session (fence checked before prior & freshness).
  const support = await collectSupport(list);
  const commitFenced = await postCommit(abortedEntry, support, cookie);
  expect(commitFenced.status).toBe(409);
  expect(await commitFenced.json()).toEqual({ code: "aborted" });
  const commitFencedNoSession = await postCommit(abortedEntry, []);
  expect(commitFencedNoSession.status).toBe(409);
  expect(await commitFencedNoSession.json()).toEqual({ code: "aborted" });

  // A later different candidate at the same seq is unaffected and commits cleanly.
  const replacement1 = createRecoveryReplacement(account).keys;
  const entry1 = recoveryRotateEntry(list, { current: old, replacement: replacement1, author: phone, at: Date.now() });
  const commit1 = await postCommit(entry1, support, cookie);
  expect(commit1.status).toBe(200);
  const head1 = { seq: entry1.seq, hash: b64u(entryHash(entry1)) };
  expect(await commit1.json()).toEqual({ head: head1, duplicate: false });
  list.append(entry1);

  // Abort after commit tests `prior` first, writes no fence, and returns applied idempotently.
  const abort1Payload = buildRecoveryRotationAbort(entry1, phone);
  expect(await (await postAbort(abort1Payload)).json()).toEqual({ result: "applied", head: head1 });
  expect(await (await postAbort(abort1Payload)).json()).toEqual({ result: "applied", head: head1 });
  expect(await (await postCommit(entry1, [])).json()).toEqual({ head: head1, duplicate: true });

  // Concurrent commit vs abort race resolves to one consistent outcome.
  const support2 = await collectSupport(list);
  const replacement2 = createRecoveryReplacement(account).keys;
  const entry2 = recoveryRotateEntry(list, { current: replacement1, replacement: replacement2, author: phone, at: Date.now() });
  const abort2Payload = buildRecoveryRotationAbort(entry2, phone);
  const [raceCommit, raceAbort] = await Promise.all([
    postCommit(entry2, support2, cookie),
    postAbort(abort2Payload),
  ]);
  const raceCommitBody = await raceCommit.json() as Record<string, unknown>;
  const raceAbortBody = await raceAbort.json() as Record<string, unknown>;
  expect(raceAbort.status).toBe(200);
  if (raceAbortBody.result === "applied") {
    expect(raceCommit.status).toBe(200);
    expect(raceCommitBody).toEqual({ head: { seq: entry2.seq, hash: b64u(entryHash(entry2)) }, duplicate: false });
    expect(raceAbortBody).toEqual({ result: "applied", head: { seq: entry2.seq, hash: b64u(entryHash(entry2)) } });
    list.append(entry2);
  } else {
    expect(raceAbortBody).toEqual({ result: "never_applies" });
    expect(raceCommit.status).toBe(409);
    expect(raceCommitBody).toEqual({ code: "aborted" });
  }

  // Advance clock past commit rate window, exhaust commit's 6/account quota, and verify abort is NOT throttled.
  offset += 61_000;
  for (let i = 0; i < 6; i++) {
    expect((await postCommit(entry1, [])).status).toBe(200);
  }
  expect((await postCommit(entry1, [])).status).toBe(429);
  const unthrottledAbort = await postAbort(abort1Payload);
  expect(unthrottledAbort.status).toBe(200);
  expect(await unthrottledAbort.json()).toEqual({ result: "applied", head: head1 });

  // Restart preserves the abort fence and continues answering definitively.
  phoneSocket.ws.close();
  tabletSocket.ws.close();
  await local.stop();

  let releaseHold!: () => void;
  let holdStarted!: () => void;
  let queuedBehindHold!: () => void;
  const holdPromise = new Promise<void>(resolve => { releaseHold = resolve; });
  const startedPromise = new Promise<void>(resolve => { holdStarted = resolve; });
  const queuedPromise = new Promise<void>(resolve => { queuedBehindHold = resolve; });
  const baseActors = new InProcessActorHost();
  let holdNext = false;
  let notifyNextQueued = false;
  const controlledActors = {
    run<T>(key: string, fn: () => T | Promise<T>): Promise<T> {
      if (notifyNextQueued && key === `acc:${account}`) {
        notifyNextQueued = false;
        queuedBehindHold();
      }
      return baseActors.run(key, async () => {
        if (holdNext && key === `acc:${account}`) {
          holdNext = false;
          holdStarted();
          await holdPromise;
        }
        return fn();
      });
    },
  };
  const restarted = startRelay({
    dbPath, port: 0, hostname: "127.0.0.1", accountAuth: auth.options, recoveryCheckpointPath: witnessPath,
    actors: controlledActors, now: () => Date.now() + offset + 61_000,
  });
  await restarted.ready;
  const req2 = webRequests(restarted);
  const abortedCommitAfterRestart = await req2("/v0/recovery/rotate", { entry: abortedEntry, support: [] }, {
    headers: { Origin: origin },
  });
  expect(abortedCommitAfterRestart.status).toBe(409);
  expect(await abortedCommitAfterRestart.json()).toEqual({ code: "aborted" });
  expect(await (await req2("/v0/recovery/rotate/abort", abortedPayload, { headers: { Origin: origin } })).json())
    .toEqual({ result: "never_applies" });

  // Disabled account still answers definitively (applied for committed, never_applies with fence for uncommitted).
  restarted.store.db.query("UPDATE relay_accounts SET disabled = 1 WHERE accountId = ?").run(account);
  const activeHead = list.recoveryGeneration === 2 ? replacement2 : replacement1;
  const disabledEntry = recoveryRotateEntry(list, {
    current: activeHead, replacement: createRecoveryReplacement(account).keys, author: phone, at: Date.now(),
  });
  const disabledAbort = buildRecoveryRotationAbort(disabledEntry, phone);
  expect(await (await req2("/v0/recovery/rotate/abort", abort1Payload, { headers: { Origin: origin } })).json())
    .toEqual({ result: "applied", head: head1 });
  expect(await (await req2("/v0/recovery/rotate/abort", disabledAbort, { headers: { Origin: origin } })).json())
    .toEqual({ result: "never_applies" });

  // While draining (!accepting), commit returns 503 unavailable while abort still answers definitively.
  const drainEntry = recoveryRotateEntry(list, {
    current: activeHead, replacement: createRecoveryReplacement(account).keys, author: phone, at: Date.now(),
  });
  const drainAbort = buildRecoveryRotationAbort(drainEntry, phone);
  holdNext = true;
  const heldRequest = req2("/v0/recovery/rotate/abort", abort1Payload, { headers: { Origin: origin } });
  await startedPromise;
  const stopping = restarted.stop();
  const commitWhileDraining = await req2("/v0/recovery/rotate", { entry: drainEntry, support: [] }, {
    headers: { Origin: origin },
  });
  expect(commitWhileDraining.status).toBe(503);
  notifyNextQueued = true;
  const abortWhileDrainingPromise = req2("/v0/recovery/rotate/abort", drainAbort, { headers: { Origin: origin } });
  await queuedPromise;
  releaseHold();
  expect((await heldRequest).status).toBe(200);
  const abortWhileDraining = await abortWhileDrainingPromise;
  expect(abortWhileDraining.status).toBe(200);
  expect(await abortWhileDraining.json()).toEqual({ result: "never_applies" });
  await stopping;

  // Verify the drain-time abort fence survived shutdown and blocks commit after restart.
  const third = sqliteRelay(dbPath, {
    hostname: "127.0.0.1", accountAuth: auth.options, recoveryCheckpointPath: witnessPath,
    now: () => Date.now() + offset + 122_000,
  });
  await third.ready;
  third.store.db.query("UPDATE relay_accounts SET disabled = 0 WHERE accountId = ?").run(account);
  const afterDrainCommit = await webRequests(third)("/v0/recovery/rotate", { entry: drainEntry, support: [] }, {
    headers: { Origin: origin },
  });
  expect(afterDrainCommit.status).toBe(409);
  expect(await afterDrainCommit.json()).toEqual({ code: "aborted" });
});

/** Phone creates the account, commits account key k1 and adds the Mac mini, through the relay. */
async function setup(extra: Partial<Parameters<typeof startRelay>[0]> = {}, signed = false) {
  const auth = testAccountAuth();
  const r = await relay(signed ? { ...extra, accountAuth: auth.options } : extra);
  const { recoveryCode, keys } = createAccount();
  const phone = createDevice("client");
  const mini = createDevice("machine");
  const genesis = genesisEntry(keys, joinRequest(phone, keys.account), 1);
  const list = new DeviceList(keys.account);
  let p: Client;
  if (signed) {
    const request = webRequests(r);
    const cookie = sessionCookie(await emailSignIn(request, auth.sent, "identity@example.test"));
    expect((await request("/v0/accounts", genesis, { headers: { cookie } })).status).toBe(201);
    list.append(genesis);
    p = await new Client(r.port!).signed(keys.account, phone.device, phone.sign.seed);
  } else {
    p = await new Client(r.port!).connect(phone.device);
    expect(await p.append(genesis)).toMatchObject({ t: "dev_appended", seq: 1 });
    list.append(genesis);
  }
  const publish = async (e: DeviceEntry) => {
    expect(await p.append(e)).toMatchObject({ t: "dev_appended", seq: e.seq });
    list.append(json(e));
  };
  const acct = accountKey({ list, author: phone, at: 2 });
  await publish(acct.entry);
  await publish(addEntry(list, deviceSigner(phone), joinRequest(mini, keys.account), 3));
  const m = signed ? await new Client(r.port!).signed(keys.account, mini.device, mini.sign.seed)
    : await new Client(r.port!).connect(mini.device);
  return { r, keys, recoveryCode, phone, mini, p, m, list, publish, accountMaterial: acct.material, accountGrants: acct.grants };
}

test("push registration and targets enforce roles, exact replays, and rotation", async () => {
  let at = 100_000;
  const key = b64u(x25519PublicKey(new Uint8Array(32).fill(17)));
  const notification = "11".repeat(32);
  const token = "22".repeat(32);
  const update = "33".repeat(32);
  const deliveries: PushDelivery[] = [];
  const proof = (account: string, phone: DeviceIdentity, at: number) => ({
    token, ...signActivityKey(account, phone, key, at),
  });
  const { p, m, keys, phone, mini, list, publish } = await setup({
    now: () => at,
    push: {
      capabilities: { apns: true, fcm: false, web: false },
      deliver: async delivery => { deliveries.push(delivery); return "accepted"; },
    },
  }, true);
  const register = { v: 0, t: "push_register", notification: notification,
    activity: proof(keys.account, phone, at), update: null };
  m.send(register);
  expect(await m.next(msg => msg.t === "error")).toMatchObject({ code: "not_client" });
  p.send(register);
  expect(await p.next(msg => msg.t === "push_registered")).toEqual({ v: 0, t: "push_registered" });
  m.send({ v: 0, t: "push_targets" });
  const response = await m.next(msg => msg.t === "push_targets_result");
  expect(JSON.stringify(response)).not.toContain(token);
  expect(response.targets).toEqual([{
    device: phone.device, key: key, issued: register.activity.issued,
    expires: register.activity.expires, sig: register.activity.sig,
  }]);
  const activity = (active: boolean) => {
    const body = new Uint8Array(80).fill(42);
    const context = activityRowContext(keys.account, phone.device, key);
    const sig = ed25519Sign(mini.sign.seed, activityRowSigningBytes(context, body));
    return { v: 0, t: "push_activity", to: phone.device, key, active, alert: false, at,
      sealed: b64u(Buffer.concat([body, sig])) };
  };
  m.send(activity(true));
  m.send({ v: 0, t: "push_targets" });
  await m.next(msg => msg.t === "push_targets_result");
  expect(deliveries[0]).toMatchObject({ token, kind: "activity", event: "start" });
  p.send({ ...register, update: update });
  expect(await p.next(msg => msg.t === "error")).toMatchObject({ code: "stale_push_key" });
  at += 5001;
  p.send({ ...register, activity: proof(keys.account, phone, at), update: update });
  await p.next(msg => msg.t === "push_registered");
  expect(deliveries[1]).toMatchObject({ token: update, kind: "activity", event: "update" });
  at += 5001;
  m.send(activity(false));
  m.send({ v: 0, t: "push_targets" });
  await m.next(msg => msg.t === "push_targets_result");
  expect(deliveries[2]).toMatchObject({ token: update, kind: "activity", event: "end" });
  const id = b64u(new Uint8Array(32).fill(1));
  m.send({ v: 0, t: "push_notify", kind: "approval", id, title: "forbidden" });
  expect(await m.next(msg => msg.t === "error")).toMatchObject({ code: "invalid" });
  m.send({ v: 0, t: "push_notify", kind: "approval", id });
  m.send({ v: 0, t: "push_notify", kind: "approval", id });
  m.send({ v: 0, t: "push_targets" });
  await m.next(msg => msg.t === "push_targets_result");
  expect(deliveries.slice(3)).toEqual([{ token: notification, kind: "approval" }]);
  at++;
  p.send({ ...register, notification: null, activity: null });
  await p.next(msg => msg.t === "push_registered");
  p.send(register);
  expect(await p.next(msg => msg.t === "error")).toMatchObject({ code: "stale_push_key" });
  await publish(revokeEntry(list, deviceSigner(phone), mini.device, at));
});

test("only a successful registration supersedes older signed sockets for that device", async () => {
  const deliveries: PushDelivery[] = [];
  const { r, keys, phone, p, m } = await setup({
    push: {
      capabilities: { apns: true, fcm: false, web: false },
      deliver: async delivery => { deliveries.push(delivery); return "accepted"; },
    },
  }, true);
  const newer = await new Client(r.port!).signed(keys.account, phone.device, phone.sign.seed);
  const register = { v: 0, t: "push_register", notification: "11", activity: null, update: null };
  newer.send({ ...register, notification: "invalid" });
  expect(await newer.next(msg => msg.t === "error")).toMatchObject({ code: "invalid" });
  p.send(register);
  await p.next(msg => msg.t === "push_registered");
  newer.send(register); // An exact replay can take over the writer generation.
  await newer.next(msg => msg.t === "push_registered");
  newer.ws.close();
  p.send({ ...register, notification: null });
  expect(await p.next(msg => msg.t === "error")).toMatchObject({ code: "stale_push_key" });
  m.send({ v: 0, t: "push_notify", kind: "wake", id: b64u(new Uint8Array(32)) });
  m.send({ v: 0, t: "push_targets" });
  await m.next(msg => msg.t === "push_targets_result");
  expect(deliveries).toEqual([{ token: "11", kind: "wake" }]);
});

test("revocation commits during a gateway request and suppresses the queued fanout", async () => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<"retry">();
  const deliveries: PushDelivery[] = [];
  const { r, keys, phone, mini, p, m, list, publish } = await setup({
    push: {
      capabilities: { apns: true, fcm: false, web: false },
      deliver: delivery => {
        deliveries.push(delivery);
        entered.resolve();
        return release.promise;
      },
    },
  }, true);
  cleanup.push(() => release.resolve("retry"));

  for (let i = 0; i < 17; i++) {
    const recipient = i === 0 ? phone : createDevice("client");
    if (i > 0) await publish(addEntry(list, deviceSigner(phone), joinRequest(recipient, keys.account), 3 + i));
    const socket = i === 0 ? p : await new Client(r.port!).signed(keys.account, recipient.device, recipient.sign.seed);
    socket.send({ v: 0, t: "push_register", notification: i.toString(16).padStart(2, "0"), activity: null, update: null });
    await socket.next(msg => msg.t === "push_registered");
  }

  m.send({ v: 0, t: "push_notify", kind: "wake", id: b64u(new Uint8Array(32)) });
  await entered.promise;
  await publish(revokeEntry(list, deviceSigner(phone), mini.device, Date.now()));
  expect(deliveries).toHaveLength(16);
  release.resolve("retry");
  // Cross the next production sweep with free gateway capacity and a revoked sender.
  await Bun.sleep(5_100);
  expect(deliveries).toHaveLength(16);
}, 15_000);

test("restart releases revoked durable token owners and keeps the activity fence", async () => {
  let at = 100_000;
  const dir = mkdtempSync(join(tmpdir(), "bosun-push-restart-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "relay.db");
  const auth = testAccountAuth();
  const options: Partial<RelayOptions> = {
    now: () => at,
    accountAuth: auth.options,
    push: { capabilities: { apns: true, fcm: false, web: false }, deliver: async () => "accepted" },
  };
  const r = sqliteRelay(path, options);
  await r.ready;
  const request = webRequests(r);
  const { keys } = createAccount();
  const phone = createDevice("client");
  const other = createDevice("client");
  const genesis = genesisEntry(keys, joinRequest(phone, keys.account), 1);
  const cookie = sessionCookie(await emailSignIn(request, auth.sent, "push-restart@example.test"));
  expect((await request("/v0/accounts", genesis, { headers: { cookie } })).status).toBe(201);
  const list = new DeviceList(keys.account);
  list.append(genesis);
  const p = await new Client(r.port!).signed(keys.account, phone.device, phone.sign.seed);
  const commit = accountKey({ list, author: phone, at: 2 }).entry;
  expect(await p.append(commit)).toMatchObject({ t: "dev_appended" });
  list.append(commit);
  const add = addEntry(list, deviceSigner(phone), joinRequest(other, keys.account), 3);
  expect(await p.append(add)).toMatchObject({ t: "dev_appended" });
  list.append(add);
  const o = await new Client(r.port!).signed(keys.account, other.device, other.sign.seed);
  const key = b64u(x25519PublicKey(new Uint8Array(32).fill(17)));
  const register = { v: 0, t: "push_register", notification: "11",
    activity: { token: "22", ...signActivityKey(keys.account, other, key, at + 1_000) }, update: "33" };
  o.send(register);
  await o.next(msg => msg.t === "push_registered");
  const revoked = revokeEntry(list, deviceSigner(phone), other.device, ++at);
  // Persist the device-list entry directly to model a crash before the cleanup callback.
  r.store.devAppend(keys.account, revoked.seq, entryHash(revoked), JSON.stringify(revoked), at);
  await r.stop();

  const reopened = sqliteRelay(path, options);
  await reopened.ready;
  expect(reopened.store.db.query("SELECT * FROM push_token_owners").all()).toEqual([]);
  const row = reopened.store.db.query<{ state: string }, [string, string]>(
    "SELECT state FROM push_registrations WHERE account = ? AND device = ?").get(keys.account, other.device)!;
  expect(JSON.parse(row.state)).toEqual({ notification: null, activity: null, update: null, activityFence: register.activity.issued });
  const recovered = await new Client(reopened.port!).signed(keys.account, phone.device, phone.sign.seed);
  recovered.send({ ...register, activity: { token: "22", ...signActivityKey(keys.account, phone, key, at) } });
  await recovered.next(msg => msg.t === "push_registered");
});

test("device direct accepts queued sends without reporting an unavailable delivery", () => {
  expect(forwardDirect(0, MAX_DIRECT_BYTES, () => "ok")).toBe(true);
  expect(forwardDirect(MAX_DIRECT_BYTES, MAX_DIRECT_BYTES, () => "pressure")).toBe(true);
  expect(forwardDirect(MAX_DIRECT_BYTES, MAX_DIRECT_BYTES, () => "dropped")).toBe(false);
  expect(forwardDirect(2 * MAX_DIRECT_BYTES, 1, () => { throw new Error("oversize frame was sent"); })).toBe(false);
});

test("device direct forwards exact ciphertext to the signed recipient and has no mailbox", async () => {
  const { r, keys, phone, mini, p, m, list } = await setup({}, true);
  const thread = newThread(keys.account, mini.device).thread;
  const packet = buildPortMessage(list, phone, mini.device, { op: "ports_list", thread });
  const raw = JSON.parse(packet);
  p.ws.send(packet);
  const received = await m.next(msg => msg.t === "device_direct");
  expect(JSON.stringify(received)).toBe(packet);
  expect(openPortMessage(received, list, mini).body).toEqual({ op: "ports_list", thread });
  p.send(raw.cmd);
  expect(await p.next(msg => msg.t === "error")).toMatchObject({ code: "invalid", id: raw.cmd.id });
  m.send(raw);
  expect(await m.next(msg => msg.t === "error")).toMatchObject({ code: "from_mismatch", id: raw.cmd.id });
  const token = await new Client(r.port!).connect(phone.device);
  token.send(raw);
  expect(await token.next(msg => msg.t === "error")).toMatchObject({ code: "device_required" });
  m.ws.close();
  await p.next(msg => msg.t === "presence" && msg.device === mini.device && msg.online === false);
  p.send(raw);
  expect(await p.next(msg => msg.t === "error")).toMatchObject({ code: "direct_unavailable", id: raw.cmd.id });
  const reopened = await new Client(r.port!).signed(keys.account, mini.device, mini.sign.seed);
  expect(reopened.inbox.some(msg => msg.t === "cmd" || msg.t === "device_direct")).toBe(false);
  const duplicate = await new Client(r.port!).signed(keys.account, mini.device, mini.sign.seed);
  p.send(raw);
  expect(await p.next(msg => msg.t === "error")).toMatchObject({ code: "direct_unavailable", id: raw.cmd.id });
  expect(reopened.inbox.some(msg => msg.t === "device_direct")).toBe(false);
  expect(duplicate.inbox.some(msg => msg.t === "device_direct")).toBe(false);
});

test("split routing issues bounded credentials only to upgraded signed account devices", async () => {
  const signingKey = crypto.getRandomValues(new Uint8Array(32));
  const direct = { issuer: "https://account.example.test", origin: "wss://transport.example.test", kid: "key1", signingKey };
  const actor = new InProcessActorHost();
  const releaseMailbox = Promise.withResolvers<void>();
  let pauseAfterWelcome = false;
  let pauseMailbox = false;
  const { r, keys, phone, mini, p, list } = await setup({
    relayTransport: direct,
    observeFrame(direction, text) {
      if (pauseAfterWelcome && direction === "sent" && JSON.parse(text).t === "welcome") pauseMailbox = true;
    },
    actors: {
      run(key, work) {
        return actor.run(key, async () => {
          if (pauseMailbox) await releaseMailbox.promise;
          return work();
        });
      },
    },
  }, true);
  const frame = JSON.parse(buildPortMessage(list, phone, mini.device, { op: "ports_list", thread: newThread(keys.account, mini.device).thread }));
  p.send(frame);
  expect(await p.next(msg => msg.t === "error")).toMatchObject({ code: "direct_unavailable", id: frame.cmd.id, reason: "upgrade_required", minRelayTransportVersion: 1 });
  p.send({ v: 0, t: "relay_token_request" });
  expect(await p.next(msg => msg.t === "error")).toMatchObject({ code: "direct_unavailable", reason: "upgrade_required" });

  const upgraded = new Client(r.port!);
  pauseAfterWelcome = true;
  try {
    await upgraded.sendSignedAuth(keys.account, phone.device, phone.sign.seed, 1);
    expect(await upgraded.next(msg => msg.t === "welcome")).toMatchObject({ relayTransport: true, relayOrigin: direct.origin, minRelayTransportVersion: 1 });
    upgraded.send({ v: 0, t: "relay_token_request" });
    expect(await upgraded.next(msg => msg.t === "error")).toMatchObject({ code: "not_ready" });
  } finally {
    pauseAfterWelcome = false;
    pauseMailbox = false;
    releaseMailbox.resolve();
  }
  await upgraded.next(msg => msg.t === "mailbox_end");
  upgraded.send({ v: 0, t: "relay_token_request", account: "unexpected" });
  expect(await upgraded.next(msg => msg.t === "error")).toMatchObject({ code: "invalid" });
  for (let i = 0; i < 6; i++) {
    upgraded.send({ v: 0, t: "relay_token_request" });
    const { token } = await upgraded.next(msg => msg.t === "relay_token");
    expect(verifyRelayAccessToken(token, {
      issuer: direct.issuer, audience: direct.origin, keys: new Map([[direct.kid, ed25519PublicKey(signingKey)]]), now: Math.floor(Date.now() / 1000),
    })).toMatchObject({ device: phone.device, account: keys.account, pub: b64u(phone.sign.publicKey), role: "client" });
  }
  const reconnected = await new Client(r.port!).signed(keys.account, phone.device, phone.sign.seed, 1);
  reconnected.send({ v: 0, t: "relay_token_request" });
  expect(await reconnected.next(msg => msg.t === "error")).toMatchObject({ code: "rate_limited" });
});

test("relay verification keys are published only to ready upgraded machines and may be withdrawn", async () => {
  const signingKey = new Uint8Array(32).fill(42);
  const publicKey = ed25519PublicKey(signingKey);
  const nextKey = ed25519PublicKey(new Uint8Array(32).fill(17));
  const direct = { issuer: "https://account.example.test", origin: "wss://transport.example.test", kid: "current", signingKey };
  const actor = new InProcessActorHost();
  const releaseMailbox = Promise.withResolvers<void>();
  let pauseAfterWelcome = false;
  let pauseMailbox = false;
  const { r, keys, mini, phone, m } = await setup({
    relayTransport: direct,
    observeFrame(direction, text) {
      if (pauseAfterWelcome && direction === "sent" && JSON.parse(text).t === "welcome") pauseMailbox = true;
    },
    actors: {
      run(key, work) {
        return actor.run(key, async () => {
          if (pauseMailbox) await releaseMailbox.promise;
          return work();
        });
      },
    },
  }, true);
  const request = { v: 0, t: "relay_keys_request" };
  m.send(request);
  expect(await m.next(msg => msg.t === "error")).toMatchObject({ code: "direct_unavailable", reason: "upgrade_required" });
  const client = await new Client(r.port!).signed(keys.account, phone.device, phone.sign.seed, 1);
  client.send(request);
  expect(await client.next(msg => msg.t === "error")).toMatchObject({ code: "not_machine" });

  const machine = new Client(r.port!);
  pauseAfterWelcome = true;
  try {
    await machine.sendSignedAuth(keys.account, mini.device, mini.sign.seed, 1);
    await machine.next(msg => msg.t === "welcome");
    machine.send(request);
    expect(await machine.next(msg => msg.t === "error")).toMatchObject({ code: "not_ready" });
  } finally {
    pauseAfterWelcome = false;
    pauseMailbox = false;
    releaseMailbox.resolve();
  }
  await machine.next(msg => msg.t === "mailbox_end");
  machine.send({ ...request, account: keys.account });
  expect(await machine.next(msg => msg.t === "error")).toMatchObject({ code: "invalid" });
  machine.send(request);
  expect(await machine.next(msg => msg.t === "relay_keys")).toEqual({ v: 0, t: "relay_keys", keys: [{ kid: "current", pub: b64u(publicKey) }] });
  expect(r.replaceRelayKeys(new Map([["current", nextKey]]))).toBe(false);
  expect(r.replaceRelayKeys(new Map([["next", nextKey]]))).toBe(true);
  expect(r.replaceRelayKeys(new Map([["current", publicKey], ["next", nextKey]]))).toBe(false);
  machine.send(request);
  expect(await machine.next(msg => msg.t === "relay_keys")).toEqual({ v: 0, t: "relay_keys", keys: [{ kid: "next", pub: b64u(nextKey) }] });
  machine.send({ v: 0, t: "relay_token_request" });
  expect(await machine.next(msg => msg.t === "error")).toMatchObject({ code: "direct_unavailable" });
  const reconnected = await new Client(r.port!).signed(keys.account, mini.device, mini.sign.seed, 1);
  for (let i = 0; i < 2; i++) {
    reconnected.send(request);
    expect(await reconnected.next(msg => msg.t === "relay_keys")).toMatchObject({ keys: [{ kid: "next", pub: b64u(nextKey) }] });
  }
  reconnected.send(request);
  expect(await reconnected.next(msg => msg.t === "error")).toMatchObject({ code: "rate_limited" });
});

test("configured relay verification keys are bounded and require unique IDs", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bosun-account-keys-test-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "keys.json");
  const publicKey = ed25519PublicKey(new Uint8Array(32).fill(42));
  const pub = b64u(publicKey);
  await Bun.write(file, JSON.stringify({ first: pub }));
  expect(await loadRelayPublicKeys(file)).toEqual(new Map([["first", publicKey]]));
  await Bun.write(file, `{ "first": "${pub}", "\\u0066irst": "${pub}" }`);
  await expect(loadRelayPublicKeys(file)).rejects.toThrow();
  await Bun.write(file, JSON.stringify(Object.fromEntries([1, 2, 3, 4, 5].map(i => [`key${i}`, pub]))));
  await expect(loadRelayPublicKeys(file)).rejects.toThrow();
  await Bun.write(file, "{}");
  expect(await loadRelayPublicKeys(file)).toEqual(new Map());
});

async function upload(c: Client, g: GrantEnvelope) {
  c.send(g);
  return c.next((x) => (x.t === "granted" || x.t === "rejected") && x.scope === g.scope && x.to === g.to);
}

test("the relay stores the device list; clients fetch it, verify it and get later entries live", async () => {
  const { r, keys, phone, mini, m, list, publish } = await setup();
  const fetched = await m.devices(keys.account);
  const verified = DeviceList.verify(fetched.entries, { account: keys.account });
  expect(verified.head).toEqual(list.head);
  expect(verified.checkRemoteHead(fetched.end.head as { seq: number; hash: string })).toBe(false);
  expect(verified.writer(mini.device).deviceId).toBe(mini.device);
  const laptop = createDevice("client");
  await publish(addEntry(list, deviceSigner(phone), joinRequest(laptop, keys.account), 4));
  verified.append(await m.next((x) => x.t === "dev" && x.seq === 4));
  expect(verified.approver(laptop.device).device).toBe(laptop.device);
  expect((await m.devices(keys.account, 3)).entries).toHaveLength(1);
  expect([...await r.store.devEntries(keys.account)]).toHaveLength(4);
});

test("the relay refuses entries that do not verify (it checks the same rules, without any secret)", async () => {
  const { keys, phone, mini, p, m, list } = await setup();
  const stranger = createDevice("client");
  expect(await p.append(addEntry(list, deviceSigner(stranger), joinRequest(createDevice("machine"), keys.account), 4))).toMatchObject({ t: "rejected", code: "unknown_author" });
  expect(await m.append(addEntry(list, deviceSigner(mini), joinRequest(stranger, keys.account), 4))).toMatchObject({ t: "rejected", code: "not_client" });
  const stale = await p.append({ ...addEntry(list, deviceSigner(phone), joinRequest(stranger, keys.account), 4), seq: 2 });
  expect(stale).toMatchObject({ t: "rejected", code: "seq_conflict", head: { seq: 3 } });
  p.send({ ...addEntry(list, deviceSigner(mini), joinRequest(stranger, keys.account), 4), title: "x" });
  expect(await p.next((x) => x.t === "rejected")).toMatchObject({ code: "invalid" });
});

test("acceptance: a forged device inserted by the relay is rejected by clients", async () => {
  const { r, keys, phone, m, list } = await setup();
  const relayKey = createDevice("client");
  const evil = createDevice("machine");
  const forged = addEntry(list, deviceSigner(relayKey), joinRequest(evil, keys.account), 4);
  await r.store.devAppend(keys.account, 4, entryHash(forged), JSON.stringify(forged), 0);
  const served = await m.devices(keys.account);
  expect(served.entries).toHaveLength(4);
  expect(() => DeviceList.verify(served.entries, { account: keys.account })).toThrow(expect.objectContaining({ code: "unknown_author" }));
  const malformed = JSON.stringify({ ...forged, author: phone.device });
  if (r.store instanceof PgStore) {
    await r.store.db.execute(sql`UPDATE devlist SET envelope = ${malformed} WHERE account = ${keys.account} AND seq = 4`);
  } else {
    r.store.db.query("UPDATE devlist SET envelope = ? WHERE account = ? AND seq = 4").run(malformed, keys.account);
  }
  const reserved = (await m.devices(keys.account)).entries;
  expect(() => DeviceList.verify(reserved, { account: keys.account })).toThrow(expect.objectContaining({ code: "bad_signature" }));
  const trusted = list.head!;
  if (r.store instanceof PgStore) {
    await r.store.db.execute(sql`DELETE FROM devlist WHERE account = ${keys.account} AND seq >= 2`);
  } else {
    r.store.db.query("DELETE FROM devlist WHERE account = ? AND seq >= 2").run(keys.account);
  }
  const shorter = await m.devices(keys.account);
  expect(() => DeviceList.verify(shorter.entries, { account: keys.account, trusted })).toThrow(expect.objectContaining({ code: "rollback" }));
  expect(() => list.checkRemoteHead({ seq: 1, hash: "x" })).toThrow(ProtocolError);
});

test("discovery records: latest per device, author-bound, opaque to the relay, verified by clients", async () => {
  const { r, keys, mini, p, m, list, accountMaterial } = await setup();
  const ring = new Keyring(keys.account);
  ring.add(accountMaterial);
  const inv = (at: number) => ({ name: "Mac mini", at, runtimes: [{ id: "claude", loggedIn: true }] });
  const d1 = buildDiscovery({ account: keys.account, author: mini, seq: 1, accountKey: accountMaterial, inventory: inv(1) });
  const d2 = buildDiscovery({ account: keys.account, author: mini, seq: 2, accountKey: accountMaterial, inventory: inv(2) });
  await p.collect({ v: 0, t: "discs", account: keys.account }, "discs_end");
  m.send(d1);
  expect(await m.next((x) => x.t === "disc_stored")).toMatchObject({ seq: 1 });
  expect(openDiscovery(await p.next((x) => x.t === "disc"), { list, accountKeys: ring }).inventory.at).toBe(1);
  m.send(d2);
  await m.next((x) => x.t === "disc_stored");
  m.send(d1);
  expect(await m.next((x) => x.t === "rejected")).toMatchObject({ code: "stale" });
  p.send(d2);
  expect(await p.next((x) => x.t === "rejected")).toMatchObject({ code: "author_mismatch" });
  const outsider = createDevice("machine");
  const o = await new Client(r.port!).connect(outsider.device);
  o.send(buildDiscovery({ account: keys.account, author: outsider, seq: 1, accountKey: accountMaterial, inventory: inv(1) }));
  expect(await o.next((x) => x.t === "rejected")).toMatchObject({ code: "unknown_device" });
  const all = await p.collect({ v: 0, t: "discs", account: keys.account }, "discs_end");
  expect(all.end).toMatchObject({ count: 1, more: false });
  expect(openDiscovery(all.items[0], { list, accountKeys: ring, lastSeq: 1 }).inventory.at).toBe(2);
  expect(JSON.stringify([...await r.store.discAll(keys.account)])).not.toContain("Mac mini");
});

test("review 3: under the shared token, unsigned or unauthorized writes never take a discovery or grant slot", async () => {
  const { r, keys, phone, mini, m, list, accountMaterial } = await setup();
  // A token holder claims to be the mini (hello.device is not authenticated in phase 1).
  const spoof = await new Client(r.port!).connect(mini.device);
  const fake = createDevice("machine");
  const real = buildDiscovery({ account: keys.account, author: mini, seq: 1, accountKey: accountMaterial, inventory: { name: "mini", at: 1 } });
  const forgedDisc = { ...buildDiscovery({ account: keys.account, author: fake, seq: 1, accountKey: accountMaterial, inventory: { name: "x", at: 1 } }), author: mini.device, seq: 999 };
  spoof.send(forgedDisc);
  expect(await spoof.next((x) => x.t === "rejected")).toMatchObject({ code: "bad_signature" });
  const rogueKey: KeyMaterial = newKey(keys.account, { key: "k2" });
  spoof.send(buildDiscovery({ account: keys.account, author: mini, seq: 5, accountKey: rogueKey, inventory: { name: "x", at: 1 } }));
  expect(await spoof.next((x) => x.t === "rejected")).toMatchObject({ code: "unknown_key" });
  expect(await r.store.discSeq(keys.account, mini.device)).toBe(0);
  m.send(real);
  expect(await m.next((x) => x.t === "disc_stored" || x.t === "rejected")).toMatchObject({ t: "disc_stored", seq: 1 });

  // The same for grants: a forged signature, or a key the sender has no authority for, is refused before storage.
  const t = threadKey({ list, writer: mini });
  const phoneGrant = grantFor(t.grants, phone.device);
  expect(await upload(spoof, { ...phoneGrant, sig: b64u(new Uint8Array(64).fill(1)) })).toMatchObject({ t: "rejected", code: "bad_signature" });
  const strangerGrant = buildGrant(t.key, { id: phone.device, box: phone.box.publicKey }, fake, list);
  const s2 = await new Client(r.port!).connect(fake.device);
  expect(await upload(s2, strangerGrant)).toMatchObject({ t: "rejected", code: "unknown_device" });
  expect([...await r.store.grantsFor(phone.device)]).toHaveLength(0);
  expect(await upload(m, phoneGrant)).toMatchObject({ t: "granted", duplicate: false });
  expect([...await r.store.grantsFor(phone.device)]).toHaveLength(1);
});

test("review 2: an unrelated machine cannot occupy or replace a thread key; a writer cannot equivocate", async () => {
  const { r, keys, phone, mini, p, m, list, publish } = await setup();
  const vm = createDevice("machine");
  await publish(addEntry(list, deviceSigner(phone), joinRequest(vm, keys.account), 4));
  const v = await new Client(r.port!).connect(vm.device);
  const t = threadKey({ list, writer: mini });
  // vm (active, unrelated) claims a key for mini's thread under its own name: the thread id pins mini.
  const bogus = newKey(t.thread.thread);
  const claimed = { ...bogus, account: keys.account, commit: keyCommit(bogus.secret), authority: { writer: vm.device, tnonce: t.thread.nonce, ksig: b64u(new Uint8Array(64)) } } as CommittedKey;
  expect(await upload(v, buildGrant(claimed, { id: phone.device, box: phone.box.publicKey }, vm, list))).toMatchObject({ t: "rejected", code: "bad_thread_id" });
  // vm copies mini's commitment but seals a different secret, and uploads first: it only fills vm's own slot.
  expect(await upload(v, buildGrant({ ...t.key, secret: bogus.secret }, { id: phone.device, box: phone.box.publicKey }, vm, list))).toMatchObject({ t: "granted" });
  expect(await upload(m, grantFor(t.grants, phone.device))).toMatchObject({ t: "granted", duplicate: false });
  // The sender and recipient use separate sockets. Drain their live copies before requesting history.
  for (const author of [vm.device, mini.device]) {
    await p.next(msg => msg.t === "grant" && msg.author === author && msg.scope === t.thread.thread);
  }
  const got = await p.collect({ v: 0, t: "grants", scope: t.thread.thread }, "grants_end");
  const opened = got.items.filter((x) => x.t === "grant").map((g) => { try { return openGrant(g, { list, reader: phone }).commit; } catch (e) { return (e as ProtocolError).code; } });
  expect(opened.sort()).toEqual([t.key.commit, "key_conflict"].sort());
  // mini equivocates: a second, different k1 for the same thread is refused by the relay.
  const second = grantThreadKey({ material: newKey(t.thread.thread), thread: t.thread, list, writer: mini });
  expect(await upload(m, grantFor(second.grants, phone.device))).toMatchObject({ t: "rejected", code: "key_conflict" });
});

test("key grants: delivered live, one slot per sealer, account keys checked against the list", async () => {
  const { r, keys, phone, mini, p, m, list, accountGrants } = await setup();
  const t = threadKey({ list, writer: mini });
  for (const g of t.grants) expect(await upload(m, g)).toMatchObject({ duplicate: false });
  const live = await p.next((x) => x.t === "grant");
  expect(openGrant(live, { list, reader: phone }).secret).toEqual(t.key.secret);
  expect((await p.collect({ v: 0, t: "grants", scope: t.thread.thread }, "grants_end")).end).toMatchObject({ count: 1, more: false });
  expect(await upload(m, t.grants[0]!)).toMatchObject({ t: "granted", duplicate: true });
  // Account key k1 was committed by the phone; its escrow grant is accepted, a grant of an uncommitted k2 is not.
  expect(await upload(p, grantFor(accountGrants, keys.account))).toMatchObject({ t: "granted" });
  const k2 = committedAccountKey(keys.account, newKey(keys.account, { key: "k2" }));
  expect(await upload(p, buildGrant(k2, { id: mini.device, box: mini.box.publicKey }, phone, list))).toMatchObject({ t: "rejected", code: "unknown_key" });
  p.send(buildGrant(t.key, { id: phone.device, box: phone.box.publicKey }, mini, list));
  expect(await p.next((x) => x.t === "rejected")).toMatchObject({ code: "author_mismatch" });
  p.send({ v: 0, t: "grants", to: mini.device });
  expect(await p.next((x) => x.t === "error")).toMatchObject({ code: "invalid" });
  expect(JSON.stringify([...await r.store.grantsFor(phone.device)])).not.toContain(b64u(t.key.secret));
});

test("P2-1: discovery paging never loses an in-place update to an author already paged", async () => {
  const { r, keys, phone, mini, m, list, publish, accountMaterial } = await setup({ pageSize: 1 });
  const vm = createDevice("machine");
  await publish(addEntry(list, deviceSigner(phone), joinRequest(vm, keys.account), 4));
  const v = await new Client(r.port!).connect(vm.device);
  const disc = (d: DeviceIdentity, seq: number) => buildDiscovery({ account: keys.account, author: d, seq, accountKey: accountMaterial, inventory: { name: d.device, at: seq } });
  m.send(disc(mini, 1)); await m.next((x) => x.t === "disc_stored");
  v.send(disc(vm, 1)); await v.next((x) => x.t === "disc_stored");
  const reader = await new Client(r.port!).connect(createDevice("client").device);
  const first = await reader.collect({ v: 0, t: "discs", account: keys.account }, "discs_end");
  expect(first.end).toMatchObject({ count: 1, more: true });
  const pagedAuthor = (first.items.find((x) => x.t === "disc")!).author as string;
  // The author already paged publishes seq 2 before the reader asks for the next page.
  const author = pagedAuthor === mini.device ? { c: m, d: mini } : { c: v, d: vm };
  author.c.send(disc(author.d, 2));
  await author.c.next((x) => x.t === "disc_stored" && x.seq === 2);
  const latest = new Map<string, number>();
  const take = (x: Msg) => { if (x.t === "disc") latest.set(x.author as string, Math.max(latest.get(x.author as string) ?? 0, x.seq as number)); };
  first.items.forEach(take);
  for (let after = first.end.next as string, more = true; more;) {
    const pg = await reader.collect({ v: 0, t: "discs", account: keys.account, after }, "discs_end");
    pg.items.forEach(take);
    after = pg.end.next as string;
    more = pg.end.more as boolean;
  }
  reader.inbox.forEach(take); // live updates that arrived between pages
  expect(latest.get(pagedAuthor)).toBe(2);
  expect(latest.size).toBe(2);
});

test("discovery subscribers receive no live device entries until ordered device-list paging completes", async () => {
  const { r, keys, phone, mini, m, list, publish, accountMaterial } = await setup({ pageSize: 1 });
  const reader = await new Client(r.port!).connect(createDevice("client").device);
  await reader.collect({ v: 0, t: "discs", account: keys.account }, "discs_end");
  const first = await reader.devices(keys.account);
  expect(first.end).toMatchObject({ count: 1, more: true });
  await publish(addEntry(list, deviceSigner(phone), joinRequest(createDevice("machine"), keys.account), 4));
  m.send(buildDiscovery({ account: keys.account, author: mini, seq: 1, accountKey: accountMaterial, inventory: { name: "mini", at: 1 } }));
  expect(await reader.next((x) => x.t === "disc")).toMatchObject({ seq: 1 });
  expect(reader.inbox.filter((x) => x.t === "dev")).toEqual([]);

  const got = [...first.entries];
  for (let after = first.end.next as number, more = true; more;) {
    const pg = await reader.devices(keys.account, after);
    got.push(...pg.entries);
    after = pg.end.next as number;
    more = pg.end.more as boolean;
  }
  expect(got.map((e) => e.seq)).toEqual([1, 2, 3, 4]);
  expect(DeviceList.verify(got, { account: keys.account }).head).toEqual(list.head);
  await publish(addEntry(list, deviceSigner(phone), joinRequest(createDevice("machine"), keys.account), 5));
  expect(await reader.next((x) => x.t === "dev")).toMatchObject({ seq: 5 });
});

test("hello: the shared token is compared in constant time and a wrong or missing token is refused", async () => {
  const { r } = await setup();
  for (const token of ["t0kem", "t0ken0", "", undefined, 1]) {
    const c = new Client(r.port!);
    await new Promise<void>((res) => (c.ws.readyState === 1 ? res() : (c.ws.onopen = () => res())));
    c.send({ v: 0, t: "hello", device: "dev_x", token });
    expect(await c.next((x) => x.t === "error")).toMatchObject({ code: "unauthorized" });
  }
});

test("escrow grants page under a bounded send buffer and every one arrives", async () => {
  const { r, keys, mini, m, list } = await setup({ pageSize: 16, backpressureLimit: 4096 }, true);
  const ids: string[] = [];
  for (let i = 0; i < 60; i++) {
    const t = threadKey({ list, writer: mini });
    ids.push(t.thread.thread);
    expect(await upload(m, grantFor(t.grants, keys.account))).toMatchObject({ t: "granted" });
  }
  const c = await new Client(r.port!).signed(keys.account, keys.account, keys.root.seed);
  const got: string[] = [];
  const ends: Msg[] = [];
  for (let after = 0, more = true; more;) {
    const { items, end } = await c.collect({ v: 0, t: "grants", to: keys.account, after }, "grants_end");
    got.push(...items.filter((x) => x.t === "grant").map((g) => g.scope as string));
    ends.push(end);
    after = end.next as number;
    more = end.more as boolean;
  }
  expect(c.closed).toBeUndefined();
  expect(got).toEqual(ids);
  expect(ends.length).toBeGreaterThanOrEqual(4);
  expect(ends.reduce((n, e) => n + (e.count as number), 0)).toBe(60);
}, 30000);

/** Builds `n` records of `thread` written by `writer` under `key`. */
function records(thread: string, n: number, writer: DeviceIdentity, key: { key: string; secret: Uint8Array }) {
  let prev = genesisHash();
  const out = Array.from({ length: n }, (_, i) => {
    const rec = buildRecord({ thread, epoch: 0, seq: i + 1, prev, body: { item: `i${i}`, kind: "assistant_message", ts: i, status: "completed", data: { text: `m${i}` } }, threadKey: { id: key.key, key: key.secret }, writer: { deviceId: writer.device, signingSeed: writer.sign.seed } });
    prev = rec.hash;
    return rec.envelope;
  });
  return { envelopes: out, head: prev };
}

test("acceptance: restore on a fresh device after losing both the phone (grant author) and the writer, through the relay", async () => {
  const { r, keys, recoveryCode, phone, mini, p, m, list, accountGrants, accountMaterial } = await setup({}, true);
  expect(await upload(p, grantFor(accountGrants, keys.account))).toMatchObject({ t: "granted" }); // sealed by the phone
  const t = threadKey({ list, writer: mini });
  for (const g of t.grants) await upload(m, g);
  const recs = records(t.thread.thread, 2, mini, t.key);
  for (const rec of recs.envelopes) { m.send(rec); await m.next((x) => x.t === "appended" && x.seq === rec.seq); }

  // Phone and mini are lost. A fresh laptop knows only the recovery code.
  const restored: AccountKeys = restoreAccount(recoveryCode);
  expect(restored.account).toBe(keys.account);
  const laptop = createDevice("client");
  const recovery = await new Client(r.port!).signed(restored.account, restored.account, restored.root.seed);
  const l = DeviceList.verify((await recovery.devices(restored.account)).entries, { account: restored.account });
  const add = addEntry(l, accountSigner(restored), joinRequest(laptop, restored.account), 4);
  expect(await recovery.append(add)).toMatchObject({ t: "dev_appended" });
  l.append(add);
  const c = await new Client(r.port!).signed(restored.account, laptop.device, laptop.sign.seed);
  const publish = async (e: DeviceEntry) => { expect(await c.append(e)).toMatchObject({ t: "dev_appended" }); l.append(json(e)); };

  // Escrowed grants (both scopes) open with the recovery key; the laptop checks the thread it can see...
  const escrow = (await recovery.collect({ v: 0, t: "grants", to: restored.account }, "grants_end")).items.filter((x) => x.t === "grant");
  expect(escrow).toHaveLength(2);
  const keysBack = escrow.map((g) => openGrant(g, { list: l, reader: restored }));
  const tk = keysBack.find((k) => k.scope === t.thread.thread)!;
  const ring = new Keyring(t.thread.thread);
  ring.add(tk);
  const page = (await c.collect({ v: 0, t: "sub", thread: t.thread.thread }, "page_end")).items.filter((x) => x.t === "rec");
  expect(page.map((x) => { const o = openThreadRecord(x, { list: l, keyring: ring }); return o.supported ? o.body.data.text : null; })).toEqual(["m0", "m1"]);
  // ...then revokes the phone and the mini, keeping the mini's history up to what it verified.
  await publish(revokeEntry(l, deviceSigner(laptop), phone.device, 5));
  await publish(revokeEntry(l, deviceSigner(laptop), mini.device, 6, [cutoffFor(ring, { epoch: 0, seq: 2, hash: recs.head })]));

  // After both revocations: the account key still opens (vouched for by the list), the thread key too (cutoff).
  const again = escrow.map((g) => openGrant(g, { list: l, reader: restored }));
  expect(again.find((k) => k.scope === keys.account)!.secret).toEqual(accountMaterial.secret);
  // The laptop re-grants the historical thread key to itself; the relay accepts it within the cutoff.
  expect(await upload(c, buildGrant(tk, { id: laptop.device, box: laptop.box.publicKey }, laptop, l))).toMatchObject({ t: "granted" });
  const mine = new Keyring(t.thread.thread);
  for (const g of (await c.collect({ v: 0, t: "grants", scope: t.thread.thread }, "grants_end")).items.filter((x) => x.t === "grant")) mine.add(openGrant(g, { list: l, reader: laptop }));
  expect(openThreadHistory(page, { list: l, keyring: mine }).map((o) => (o.supported ? o.body.data.text : null))).toEqual(["m0", "m1"]);
  // A record the stolen mini key appends afterwards is refused by readers.
  const late = buildRecord({ thread: t.thread.thread, epoch: 0, seq: 3, prev: recs.head, body: { item: "x", kind: "assistant_message", ts: 3, status: "completed", data: { text: "forged" } }, threadKey: { id: "k1", key: t.key.secret }, writer: { deviceId: mini.device, signingSeed: mini.sign.seed } });
  expect(() => openThreadRecord(json(late.envelope), { list: l, keyring: mine })).toThrow(expect.objectContaining({ code: "unanchored" }));
  expect(() => openThreadHistory([...page, json(late.envelope)], { list: l, keyring: mine })).toThrow(expect.objectContaining({ code: "unanchored" }));
  // Everyone sees the same list: the laptop may approve now, neither lost device may.
  const seen = DeviceList.verify((await c.devices(keys.account)).entries, { account: keys.account });
  expect(seen.approver(laptop.device).device).toBe(laptop.device);
  expect(() => seen.approver(phone.device)).toThrow(expect.objectContaining({ code: "revoked_device" }));
  expect(seen.isActive(mini.device)).toBe(false);
});

test("a revoked writer's cutoff finishes catch-up and releases the live subscription slot", async () => {
  const { keys, phone, mini, p, m, list, publish } = await setup({ maxSubscriptions: 1 }, true);
  const { thread, key, grants } = threadKey({ list, writer: mini });
  expect(await upload(m, grantFor(grants, mini.device))).toMatchObject({ t: "granted" });
  const keyring = new Keyring(thread.thread);
  keyring.add(key);
  const [first, second] = records(thread.thread, 2, mini, key).envelopes;
  for (const record of [first!, second!]) {
    m.send(record);
    expect(await m.next(msg => msg.t === "appended")).toMatchObject({ seq: record.seq });
  }
  const opened = openThreadRecord(first, { list, keyring });
  const cutoff = cutoffFor(keyring, { epoch: 0, seq: 1, hash: opened.hash });
  await publish(revokeEntry(list, deviceSigner(phone), mini.device, 4, [cutoff]));

  const { items, end } = await p.collect({ v: 0, t: "sub", thread: thread.thread, epoch: 0, after: 0 }, "page_end");
  expect(items.filter(message => message.t === "rec").map(message => message.seq)).toEqual([1]);
  expect(end).toMatchObject({ more: false, head: { epoch: 0, seq: 1, hash: cutoff.hash } });
  p.send({ v: 0, t: "devs", account: keys.account, after: 0 });
  expect(await p.next(message => message.t === "devs_end" || message.t === "error")).toMatchObject({ t: "devs_end" });
});

test("machine revocation releases existing live slots both at the cutoff and without one", async () => {
  const { r, keys, phone, mini, m, list, publish } = await setup({ maxSubscriptions: 1 }, true);
  const readers = [];
  const retained = [];
  for (const keep of [true, false]) {
    const { thread, key, grants } = threadKey({ list, writer: mini });
    expect(await upload(m, grantFor(grants, mini.device))).toMatchObject({ t: "granted" });
    const { envelopes, head } = records(thread.thread, 1, mini, key);
    m.send(envelopes[0]);
    await m.next(msg => msg.t === "appended");
    const reader = await new Client(r.port!).signed(keys.account, phone.device, phone.sign.seed);
    const { end } = await reader.collect({ v: 0, t: "sub", thread: thread.thread }, "page_end");
    expect(end).toMatchObject({ more: false, head: { epoch: 0, seq: 1 } });
    readers.push(reader);
    if (keep) {
      const keyring = new Keyring(thread.thread);
      keyring.add(key);
      retained.push(cutoffFor(keyring, { epoch: 0, seq: 1, hash: head }));
    }
  }
  await publish(revokeEntry(list, deviceSigner(phone), mini.device, 4, retained));
  for (const reader of readers) {
    reader.send({ v: 0, t: "devs", account: keys.account, after: 0 });
    expect(await reader.next(message => message.t === "devs_end" || message.t === "error")).toMatchObject({ t: "devs_end" });
  }
});

test("revocation releases a pre-genesis slot and does not reserve it on a new follow", async () => {
  const { r, keys, phone, mini, p, m, list, publish } = await setup({ maxSubscriptions: 1 }, true);
  const { thread, grants } = threadKey({ list, writer: mini });
  expect(await upload(m, grantFor(grants, phone.device))).toMatchObject({ t: "granted" });
  expect(await r.store.head(thread.thread, keys.account)).toBeUndefined();

  const follow = { v: 0, t: "sub", thread: thread.thread };
  const devices = { v: 0, t: "devs", account: keys.account, after: 0 };
  const subscriptionResult = (message: Msg) => message.t === "devs_end" || message.t === "error";
  expect((await p.collect(follow, "page_end")).end).toMatchObject({ count: 0, more: false, head: null });
  p.send(devices);
  expect(await p.next(subscriptionResult)).toMatchObject({ code: "subscription_limit" });

  await publish(revokeEntry(list, deviceSigner(phone), mini.device, 4));
  p.send(devices);
  expect(await p.next(subscriptionResult)).toMatchObject({ t: "devs_end" });

  const later = await new Client(r.port!).signed(keys.account, phone.device, phone.sign.seed);
  expect((await later.collect(follow, "page_end")).end).toMatchObject({ count: 0, more: false, head: null });
  later.send(devices);
  expect(await later.next(subscriptionResult)).toMatchObject({ t: "devs_end" });
});

test("writer removal preserves catch-up already in progress through the signed cutoff", async () => {
  const pageGate = Promise.withResolvers<void>();
  const { phone, mini, p, m, list, publish } = await setup({
    pageSize: 1, catchUpPause: () => pageGate.promise,
  }, true);
  cleanup.push(() => pageGate.resolve());
  const { thread, key, grants } = threadKey({ list, writer: mini });
  expect(await upload(m, grantFor(grants, mini.device))).toMatchObject({ t: "granted" });
  const { envelopes } = records(thread.thread, 3, mini, key);
  for (const record of envelopes) {
    m.send(record);
    await m.next(msg => msg.t === "appended" && msg.seq === record.seq);
  }
  const keyring = new Keyring(thread.thread);
  keyring.add(key);
  const anchor = openThreadRecord(envelopes[1], { list, keyring });
  const cutoff = cutoffFor(keyring, { epoch: 0, seq: 2, hash: anchor.hash });
  p.send({ v: 0, t: "sub", thread: thread.thread, epoch: 0, after: 0 });
  await p.next(message => message.t === "rec" && message.seq === 1);
  expect(await p.next(message => message.t === "page_end")).toMatchObject({ more: true });
  await publish(revokeEntry(list, deviceSigner(phone), mini.device, 4, [cutoff]));
  pageGate.resolve();
  expect(await p.next(message => message.t === "rec")).toMatchObject({ seq: 2 });
  expect(await p.next(message => message.t === "page_end")).toMatchObject({ more: false, head: { seq: 2, hash: cutoff.hash } });
});

for (const format of [1, 2]) test(`format ${format} migration preserves legacy ciphertext, grants, mailbox tombstones and enqueue sequence`, async () => {
  const dir = mkdtempSync(join(tmpdir(), "bosun-relay-id-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = join(dir, "relay.db");
  const { keys } = createAccount();
  const phone = createDevice("client");
  const machine = createDevice("machine");
  const list = DeviceList.verify([genesisEntry(keys, joinRequest(phone, keys.account), 1)], { account: keys.account });
  list.append(addEntry(list, deviceSigner(phone), joinRequest(machine, keys.account), 2));
  const t = threadKey({ list, writer: machine });
  const rec = records(t.thread.thread, 1, machine, t.key);
  const grant = grantFor(t.grants, phone.device);
  const recordText = JSON.stringify(rec.envelopes[0]);
  const commandText = JSON.stringify({
    v: 0, t: "cmd", to: machine.device, from: phone.device, id: "cmd_kept",
    nonce: b64u(new Uint8Array(24)), ct: b64u(new Uint8Array(32)), sig: b64u(new Uint8Array(64)),
  });

  const db = new Database(dbPath);
  db.exec(`
    CREATE TABLE store_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    INSERT INTO store_meta VALUES ('format', '${format}');
    CREATE TABLE records (thread TEXT NOT NULL, epoch INTEGER NOT NULL, seq INTEGER NOT NULL, hash BLOB NOT NULL,
      envelope TEXT NOT NULL, received_at INTEGER NOT NULL, PRIMARY KEY (thread, epoch, seq));
    CREATE TABLE heads (thread TEXT PRIMARY KEY, epoch INTEGER NOT NULL, seq INTEGER NOT NULL, hash BLOB NOT NULL, writer TEXT NOT NULL);
    CREATE TABLE mailbox (n INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, recipient TEXT NOT NULL, sender TEXT NOT NULL,
      envelope TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
      delivered_at INTEGER, acked_at INTEGER, revoked_at INTEGER);
    CREATE INDEX mailbox_recipient_n ON mailbox (recipient, n);
    CREATE TABLE meta (thread TEXT NOT NULL, n INTEGER PRIMARY KEY AUTOINCREMENT, envelope TEXT NOT NULL, received_at INTEGER NOT NULL);
    CREATE TABLE devlist (account TEXT NOT NULL, seq INTEGER NOT NULL, hash BLOB NOT NULL, envelope TEXT NOT NULL, received_at INTEGER NOT NULL,
      PRIMARY KEY (account, seq));
    CREATE TABLE discovery (account TEXT NOT NULL, author TEXT NOT NULL, seq INTEGER NOT NULL, envelope TEXT NOT NULL, received_at INTEGER NOT NULL,
      PRIMARY KEY (account, author));
    CREATE TABLE grants (n INTEGER PRIMARY KEY AUTOINCREMENT, scope TEXT NOT NULL, key TEXT NOT NULL, recipient TEXT NOT NULL,
      author TEXT NOT NULL, envelope TEXT NOT NULL, received_at INTEGER NOT NULL, UNIQUE (scope, key, recipient, author));
    CREATE TABLE key_commits (scope TEXT NOT NULL, key TEXT NOT NULL, commit_hash TEXT NOT NULL, PRIMARY KEY (scope, key));
  `);
  db.query("INSERT INTO records VALUES (?, 0, 1, ?, ?, 3)").run(t.thread.thread, rec.head, recordText);
  db.query("INSERT INTO heads VALUES (?, 0, 1, ?, ?)").run(t.thread.thread, rec.head, machine.device);
  for (const entry of list.entries) {
    db.query("INSERT INTO devlist VALUES (?, ?, ?, ?, ?)").run(keys.account, entry.seq, entryHash(entry), JSON.stringify(entry), entry.at);
  }
  db.query("INSERT INTO grants VALUES (4, ?, ?, ?, ?, ?, 3)")
    .run(grant.scope, grant.key, grant.to, grant.author, JSON.stringify(grant));
  db.query("INSERT INTO mailbox VALUES (2, 'cmd_kept', ?, ?, ?, 3, 10000000, 4, NULL, NULL)")
    .run(machine.device, phone.device, commandText);
  db.query("INSERT INTO mailbox VALUES (6, 'cmd_burned', ?, ?, '', 3, 10000000, NULL, NULL, 4)")
    .run(machine.device, phone.device);
  db.query("UPDATE sqlite_sequence SET seq = 40 WHERE name = 'mailbox'").run();
  if (format === 1) db.exec("DROP TABLE devlist; DROP TABLE discovery; DROP TABLE grants; DROP TABLE key_commits");
  db.close();

  const r = sqliteRelay(dbPath);
  expect(r.store.db.query("SELECT value FROM store_meta WHERE key = 'format'").get()).toEqual({ value: String(STORE_FORMAT) });
  expect(r.store.head(t.thread.thread)?.hash).toEqual(rec.head);
  expect(r.store.head(t.thread.thread, keys.account)).toBeUndefined();
  expect([...r.store.page(t.thread.thread, 0, 0, 10)]).toEqual([{ seq: 1, envelope: recordText }]);
  expect([...r.store.devEntries(keys.account)].map(row => row.envelope))
    .toEqual(format === 2 ? list.entries.map(entry => JSON.stringify(entry)) : []);
  expect([...r.store.grantsFor(phone.device, { account: keys.account })])
    .toEqual(format === 2 ? [{ n: 4, envelope: JSON.stringify(grant), account: keys.account }] : []);
  expect(r.store.pending(machine.device, 5)).toEqual([{ n: 2, id: "cmd_kept", sender: phone.device, envelope: commandText }]);
  expect(r.store.revoke("", "cmd_kept", phone.device, machine.device, 6, 10)).toBe("already_delivered");
  expect(r.store.enqueue("", "cmd_burned", machine.device, phone.device, commandText, 6, 10)).toEqual({ result: "revoked" });
  expect(r.store.enqueue("", "cmd_next", machine.device, phone.device, commandText, 6, 10)).toEqual({ result: "queued", n: 41 });
});

async function openClient(port: number) {
  const client = new Client(port);
  await new Promise<void>(resolve => { client.ws.onopen = () => resolve(); });
  return client;
}

const hello = (account: string, device: string) => ({ v: 0, t: "hello", account, device, mode: account === device ? "recovery" : "device" });
const waitClose = (client: Client) => new Promise<CloseEvent>(resolve => client.ws.addEventListener("close", resolve, { once: true }));

async function begin(client: Client, account: string, device: string) {
  client.send(hello(account, device));
  return client.next(msg => msg.t === "challenge");
}

test("device sockets reject a forged signer, a replayed challenge and a revoked device", async () => {
  const { r, keys, phone, mini, m, list, publish } = await setup({}, true);
  const endpoint = `ws://127.0.0.1:${r.port}/ws`;
  const forged = await openClient(r.port!);
  const challenge = await begin(forged, keys.account, mini.device);
  const replay = relayAuthResponse(challenge, endpoint, keys.account, mini.device, mini.sign.seed);
  const forgedClosed = waitClose(forged);
  forged.send(relayAuthResponse(challenge, endpoint, keys.account, mini.device, phone.sign.seed));
  forged.send(replay);
  expect(await forgedClosed).toMatchObject({ code: 4401, reason: "unauthorized" });

  const other = await openClient(r.port!);
  const otherChallenge = await begin(other, keys.account, mini.device);
  expect(otherChallenge.nonce).not.toBe(challenge.nonce);
  const otherClosed = waitClose(other);
  other.send(replay);
  expect(await otherClosed).toMatchObject({ code: 4401 });

  const revoked = waitClose(m);
  await publish(revokeEntry(list, deviceSigner(phone), mini.device, 5));
  expect(await revoked).toMatchObject({ code: 4403, reason: "revoked" });
  const reconnect = await openClient(r.port!);
  const refused = waitClose(reconnect);
  reconnect.send(relayAuthResponse(await begin(reconnect, keys.account, mini.device), endpoint, keys.account, mini.device, mini.sign.seed));
  expect(await refused).toMatchObject({ code: 4403, reason: "revoked" });
});

test("a device hello requires its explicit mode and recovery uses a separate signature domain", async () => {
  const { r, keys, phone } = await setup({}, true);
  const endpoint = `ws://127.0.0.1:${r.port}/ws`;
  for (const message of [
    { v: 0, t: "hello", account: keys.account, device: phone.device },
    { ...hello(keys.account, keys.account), mode: "device" },
    { ...hello(keys.account, phone.device), mode: "recovery" },
  ]) {
    const socket = await openClient(r.port!);
    const closed = waitClose(socket);
    socket.send(message);
    expect(await closed).toMatchObject({ code: 4401 });
  }
  const socket = await openClient(r.port!);
  const closed = waitClose(socket);
  const challenge = await begin(socket, keys.account, keys.account);
  socket.send(relayAuthResponse(challenge, endpoint, keys.account, keys.account, keys.root.seed, "device"));
  expect(await closed).toMatchObject({ code: 4401 });
});

test("key activation requires a verified grant to each active member and the escrow", async () => {
  const { keys, phone, mini, p, m, list, publish, accountMaterial, accountGrants } = await setup({}, true);
  const signer = deviceSigner(phone);
  const key = committedAccountKey(keys.account, accountMaterial);
  const activate = keyActiveEntry(list, signer, key.key, 4);
  const machineGrant = buildGrant(key, { id: mini.device, box: mini.box.publicKey }, phone, list);
  const disc = (material: KeyMaterial, seq: number) => buildDiscovery({
    account: keys.account, author: mini, seq, accountKey: material, inventory: { name: "mini", at: seq },
  });
  const announce = async (material: KeyMaterial, seq: number) => {
    m.send(disc(material, seq));
    return m.next(msg => (msg.t === "disc_stored" || msg.t === "rejected") && msg.seq === seq);
  };
  expect(await announce(key, 1)).toMatchObject({ code: "stale_key" });
  expect(await upload(p, grantFor(accountGrants, phone.device))).toMatchObject({ t: "granted" });
  expect(await upload(p, { ...machineGrant, sig: b64u(new Uint8Array(64)) })).toMatchObject({ code: "bad_signature" });
  expect(await p.append(activate)).toMatchObject({ code: "missing_grants", head: { seq: 3 } });
  expect(await upload(p, machineGrant)).toMatchObject({ t: "granted" });
  expect(await p.append(activate)).toMatchObject({ code: "missing_grants", head: { seq: 3 } });
  expect(await upload(p, grantFor(accountGrants, keys.account))).toMatchObject({ t: "granted" });
  await publish(activate);
  expect(await announce(key, 1)).toMatchObject({ t: "disc_stored" });

  const removed = createDevice("client");
  await publish(addEntry(list, signer, joinRequest(removed, keys.account), 5));
  const next = accountKey({ list, author: phone, at: 6 });
  await publish(next.entry);
  for (const grant of next.grants) expect(await upload(p, grant)).toMatchObject({ t: "granted" });
  expect(await announce(next.material, 2)).toMatchObject({ code: "stale_key" });
  expect(await announce(key, 2)).toMatchObject({ t: "disc_stored" });
  await publish(revokeEntry(list, signer, removed.device, 7));
  expect(await p.append(keyActiveEntry(list, signer, next.material.key, 8))).toMatchObject({ code: "superseded" });
  expect(await announce(key, 3)).toMatchObject({ code: "stale_key" });
  const fresh = accountKey({ list, author: phone, at: 8 });
  await publish(fresh.entry);
  for (const grant of fresh.grants) expect(await upload(p, grant)).toMatchObject({ t: "granted" });
  await publish(keyActiveEntry(list, signer, fresh.material.key, 9));
  expect(await announce(key, 3)).toMatchObject({ code: "stale_key" });
  expect(await announce(fresh.material, 3)).toMatchObject({ t: "disc_stored" });
});

test("device and recovery share an account budget across reconnects while other namespaces have their own", async () => {
  const auth = testAccountAuth("open");
  const r = await relay({ accountAuth: auth.options, accountMessageBurst: 2, accountMessagesPerSecond: 0.01 });
  const request = webRequests(r);
  async function register(email: string) {
    const { keys } = createAccount();
    const device = createDevice("client");
    const cookie = sessionCookie(await emailSignIn(request, auth.sent, email));
    const genesis = genesisEntry(keys, joinRequest(device, keys.account), 1);
    expect((await request("/v0/accounts", genesis, { headers: { cookie } })).status).toBe(201);
    return { keys, device };
  }
  const a = await register("first@example.test");
  const b = await register("second@example.test");
  const first = await new Client(r.port!).signed(a.keys.account, a.device.device, a.device.sign.seed);
  const recovery = await new Client(r.port!).signed(a.keys.account, a.keys.account, a.keys.root.seed);
  expect((await first.devices(a.keys.account)).end).toMatchObject({ count: 1 });
  expect((await recovery.devices(a.keys.account)).end).toMatchObject({ count: 1 });

  const closed = waitClose(first);
  first.ws.close();
  await closed;
  const reconnected = await new Client(r.port!).signed(a.keys.account, a.device.device, a.device.sign.seed);
  const limited = waitClose(reconnected);
  reconnected.send({ v: 0, t: "devs", account: a.keys.account, after: 0 });
  expect(await limited).toMatchObject({ code: 1013, reason: "message rate limit" });

  const second = await new Client(r.port!).signed(b.keys.account, b.device.device, b.device.sign.seed);
  expect((await second.devices(b.keys.account)).end).toMatchObject({ count: 1 });
  const development = await new Client(r.port!).connect("dev_budget");
  development.send({ v: 0, t: "sub", thread: "thr_dev" });
  expect(await development.next(msg => msg.t === "page_end")).toMatchObject({ count: 0 });
});

test("signed account settings page exclusively and receive live replacements from the first page", async () => {
  const { r, keys, phone, mini, p, m, list, publish, accountMaterial, accountGrants } = await setup({ pageSize: 1 }, true);
  const account = keys.account;
  const signer = deviceSigner(phone);
  const activation = keyActiveEntry(list, signer, accountMaterial.key, 4);
  const accountKeys = new Keyring(account);
  accountKeys.add(accountMaterial);
  const frames = new Map<AccountSettingField, AccountSettingEnvelope>();
  const journal: AccountSettingsJournal = {
    async update({ field }, stage) {
      const frame = stage(frames.get(field));
      frames.set(field, frame);
      return frame;
    },
  };
  const write = (field: AccountSettingField, value: string | null, wall: number, verified = list) =>
    stageAccountSetting({ list: verified, accountKeys }, journal, phone, field, { value, hlc: { wall, n: 0, dev: phone.device } });
  const append = async (socket: Client, frame: AccountSettingEnvelope) => {
    socket.send(frame);
    return socket.next((msg) => msg.t === "acct_stored" || msg.t === "rejected");
  };
  const page = async (socket: Client, after?: unknown) => {
    const { items, end } = await socket.collect({ v: 0, t: "accts", account, after }, "accts_end");
    return { entries: items.filter((msg) => msg.t === "acct"), end };
  };
  const runtime = "settings.chat.defaultRuntime";
  const verifiedActivation = DeviceList.verify([...list.entriesAfter(0), activation], { account });
  const first = await write(runtime, "codex", 5, verifiedActivation);
  expect(await append(p, first)).toMatchObject({ t: "rejected", code: "rotation_pending" });

  const key = committedAccountKey(account, accountMaterial);
  const machineGrant = buildGrant(key, { id: mini.device, box: mini.box.publicKey }, phone, list);
  for (const grant of [...accountGrants, machineGrant]) expect(await upload(p, grant)).toMatchObject({ t: "granted" });
  await publish(activation);

  expect(await append(m, first)).toMatchObject({ t: "rejected", code: "wrong_author" });
  const legacy = await new Client(r.port!).connect(phone.device);
  expect(await append(legacy, first)).toMatchObject({ t: "rejected", code: "wrong_account" });
  legacy.send({ v: 0, t: "accts", account });
  expect(await legacy.next((msg) => msg.t === "error")).toMatchObject({ code: "wrong_account" });
  const recovery = await new Client(r.port!).signed(account, account, keys.root.seed);
  recovery.send({ v: 0, t: "accts", account });
  expect(await recovery.next((msg) => msg.t === "error")).toMatchObject({ code: "recovery_only" });
  m.send({ v: 0, t: "accts", account: createAccount().keys.account });
  expect(await m.next((msg) => msg.t === "error")).toMatchObject({ code: "wrong_account" });
  m.send({ v: 0, t: "accts", account, after: "invalid" });
  expect(await m.next((msg) => msg.t === "error")).toMatchObject({ code: "invalid" });

  expect(await append(p, first)).toMatchObject({ t: "acct_stored", rev: 1, duplicate: false });
  const second = await write("settings.chat.defaultReplyTarget", "subtask", 6);
  expect(await append(p, second)).toMatchObject({ t: "acct_stored", duplicate: false });
  const initial = await page(m);
  expect(initial.entries).toEqual([{ ...first }]);
  expect(initial.end).toMatchObject({ count: 1, more: true });

  const reset = await write(runtime, null, 7);
  const updated = await append(p, reset);
  expect(updated).toMatchObject({ t: "acct_stored", rev: 2, duplicate: false });
  expect(await m.next((msg) => msg.t === "acct")).toEqual({ ...reset });
  expect(await append(p, reset)).toMatchObject({ t: "acct_stored", rev: 2, duplicate: true, cursor: updated.cursor });

  const next = await page(m, initial.end.next);
  expect(next.entries).toEqual([{ ...second }]);
  expect(next.end).toMatchObject({ count: 1, more: true });
  const tail = await page(m, next.end.next);
  expect(tail.entries).toEqual([{ ...reset }]);
  expect(tail.end).toMatchObject({ count: 1, next: updated.cursor, more: false });
  expect((await page(m, tail.end.next)).end).toMatchObject({ count: 0, next: updated.cursor, more: false });

  const removed = createDevice("client");
  await publish(addEntry(list, signer, joinRequest(removed, account), 8));
  const queued = await write(runtime, "claude", 9);
  await publish(revokeEntry(list, signer, removed.device, 10));
  expect(await append(p, queued)).toMatchObject({ code: "rotation_pending" });
  const rotated = accountKey({ list, author: phone, at: 11 });
  await publish(rotated.entry);
  for (const grant of rotated.grants) expect(await upload(p, grant)).toMatchObject({ t: "granted" });
  expect(await append(p, queued)).toMatchObject({ code: "rotation_pending" });
  await publish(keyActiveEntry(list, signer, rotated.material.key, 12));
  expect(await append(p, queued)).toMatchObject({ code: "stale_key" });

  accountKeys.add(rotated.material);
  const moved = await stageAccountSetting({ list, accountKeys }, journal, phone, runtime);
  expect(await append(p, moved)).toMatchObject({ t: "acct_stored", key: rotated.material.key, rev: 1 });
  expect(await m.next((msg) => msg.t === "acct")).toEqual({ ...moved });
  const historical = await page(m);
  expect(historical.entries).toEqual([{ ...second }]);
  const historicalReset = await page(m, historical.end.next);
  expect(historicalReset.entries).toEqual([{ ...reset }]);
  const projection = new AccountSettingsProjection({ list, accountKeys }, () => 12);
  projection.receive(reset);
  expect(projection.snapshot().get(runtime)?.value).toBeNull();
  projection.receive(moved);
  expect(projection.snapshot().get(runtime)?.value).toBe("claude");
});

test("account boundaries cover thread reads, device lists, discovery, commands and mailbox tuples", async () => {
  const auth = testAccountAuth("open");
  const r = await relay({ accountAuth: auth.options, blobs: {
    uploadUrl: "https://relay.example/v0/blobs/",
    quotaBytes: 36,
    objects: {
      async put() {}, async copy() {}, async delete() {},
      download(key) { return `https://object.example/${key}`; },
    },
  } });
  const request = webRequests(r);
  async function create(email: string, device = createDevice("client")) {
    const keys = createAccount().keys;
    const cookie = sessionCookie(await emailSignIn(request, auth.sent, email));
    const genesis = genesisEntry(keys, joinRequest(device, keys.account), 1);
    expect((await request("/v0/accounts", genesis, { headers: { cookie } })).status).toBe(201);
    return { keys, device, socket: await new Client(r.port!).signed(keys.account, device.device, device.sign.seed),
      list: DeviceList.verify([genesis], { account: keys.account }) };
  }
  const a = await create("first@example.test");
  const b = await create("second@example.test", a.device); // The same public key may belong to two signed lists.
  const machine = createDevice("machine");
  const second = createDevice("machine");
  const otherWriter = createDevice("machine");
  const addOther = addEntry(b.list, deviceSigner(b.device), joinRequest(otherWriter, b.keys.account), 2);
  expect(await b.socket.append(addOther)).toMatchObject({ t: "dev_appended" });
  const otherMachine = await new Client(r.port!).signed(b.keys.account, otherWriter.device, otherWriter.sign.seed);
  for (const peer of [machine, second]) {
    const add = addEntry(a.list, deviceSigner(a.device), joinRequest(peer, a.keys.account), 2);
    expect(await a.socket.append(add)).toMatchObject({ t: "dev_appended" });
    a.list.append(add);
  }
  const firstMachine = await new Client(r.port!).signed(a.keys.account, machine.device, machine.sign.seed);
  const secondMachine = await new Client(r.port!).signed(a.keys.account, second.device, second.sign.seed);
  const t = threadKey({ list: a.list, writer: machine });
  const rec = records(t.thread.thread, 1, machine, t.key).envelopes[0]!;
  for (const [t, payload] of [["sub", { thread: rec.thread }], ["devs", { account: a.keys.account }], ["discs", { account: a.keys.account }]] as const) {
    b.socket.send({ v: 0, t, ...payload });
    expect(await b.socket.next(msg => msg.t === "error")).toMatchObject({ code: "wrong_account" });
  }

  // A foreign append under the same wire ID cannot reserve a thread in either account.
  const otherRec = records(t.thread.thread, 1, otherWriter, newKey(t.thread.thread)).envelopes[0]!;
  otherMachine.send(otherRec);
  expect(await otherMachine.next(msg => msg.t === "rejected")).toMatchObject({ code: "unknown_thread", head: null });
  b.socket.send({ v: 0, t: "sub", thread: rec.thread });
  expect(await b.socket.next(msg => msg.t === "error")).toMatchObject({ code: "wrong_account" });

  a.socket.send({ v: 0, t: "sub", thread: rec.thread });
  expect(await a.socket.next(msg => msg.t === "error")).toMatchObject({ code: "wrong_account" });
  expect(await upload(firstMachine, grantFor(t.grants, a.device.device))).toMatchObject({ t: "granted" });
  a.socket.send({ v: 0, t: "sub", thread: rec.thread });
  expect(await a.socket.next(msg => msg.t === "page_end")).toMatchObject({ count: 0 });
  expect(await upload(firstMachine, grantFor(t.grants, machine.device))).toMatchObject({ t: "granted" });
  firstMachine.send(rec);
  await firstMachine.next(msg => msg.t === "appended");
  expect(await a.socket.next(msg => msg.t === "rec")).toEqual({ ...rec });

  const frame = new FrameSender().build({
    thread: rec.thread, body: { kind: "heartbeat" }, key: { id: t.key.key, key: t.key.secret },
    author: { deviceId: machine.device, signingSeed: machine.sign.seed },
  });
  firstMachine.send(frame);
  expect(await a.socket.next(msg => msg.t === "frm")).toEqual({ ...frame });
  // Round-trip in the other socket before checking its inbox for live fanout.
  b.socket.send({ v: 0, t: "sub", thread: rec.thread, after: 1 });
  expect(await b.socket.next(msg => msg.t === "error")).toMatchObject({ code: "wrong_account" });
  expect(b.socket.inbox.some(msg => msg.t === "rec" || msg.t === "frm")).toBe(false);
  expect(b.socket.inbox.some(msg => msg.t === "presence" && (msg.device === machine.device || msg.device === second.device))).toBe(false);
  b.socket.send({ v: 0, t: "acct", account: a.keys.account });
  expect(await b.socket.next(msg => msg.t === "rejected")).toMatchObject({ code: "wrong_account" });
  b.socket.send({ v: 0, t: "accts", account: a.keys.account });
  expect(await b.socket.next(msg => msg.t === "error")).toMatchObject({ code: "wrong_account" });

  const { sealBlob } = await import("@bosun/crypto");
  const { reference: { blob }, ciphertext } = sealBlob(new Uint8Array());
  const rpc = (socket: Client, t: string, fields: Record<string, unknown>) => {
    const id = crypto.randomUUID();
    socket.send({ v: 0, t, id, ...fields });
    return socket.next(msg => msg.id === id);
  };
  const ticket = await rpc(a.socket, "blob_put", { blob, bytes: ciphertext.length });
  expect(ticket).toMatchObject({ t: "blob_put_ticket" });
  expect((await fetch(`http://127.0.0.1:${r.port}/v0/blobs/${blob}`, {
    method: "PUT", headers: { Authorization: `Bosun-Ticket ${ticket.ticket}` }, body: new Uint8Array(ciphertext),
  })).status).toBe(201);
  expect(await rpc(b.socket, "blob_commit", { blob })).toMatchObject({ code: "blob_missing" });
  expect(await rpc(a.socket, "blob_commit", { blob })).toMatchObject({ t: "blob_committed" });
  expect(await rpc(b.socket, "blob_get", { blob })).toMatchObject({ code: "not_found" });
  expect(await rpc(b.socket, "blob_touch", { blobs: [blob] })).toMatchObject({ blobs: [] });
  expect(await rpc(b.socket, "blob_put", { blob, bytes: ciphertext.length })).toMatchObject({ t: "blob_put_ticket" });

  const command = (from: string, to: string) =>
    ({ v: 0, t: "cmd", from, to, id: "cmd_repeat", nonce: b64u(new Uint8Array(24)), ct: b64u(new Uint8Array(32)), sig: b64u(new Uint8Array(64)) });
  b.socket.send(command(b.device.device, machine.device));
  expect(await b.socket.next(msg => msg.t === "error")).toMatchObject({ code: "unknown_device" });
  for (const [socket, from] of [[firstMachine, machine.device], [secondMachine, second.device]] as const) {
    socket.send(command(from, a.device.device));
    expect(await socket.next(msg => msg.t === "queued")).toMatchObject({ duplicate: false });
    await a.socket.next(msg => msg.t === "cmd" && msg.from === from);
  }
  const ack = (from: string) => ({ v: 0, t: "ack", from, id: "cmd_repeat" });
  b.socket.send(ack(machine.device));
  expect(await b.socket.next(msg => msg.t === "acked")).toMatchObject({ ok: false });
  firstMachine.send({ v: 0, t: "revoke", to: second.device, id: "cmd_repeat" });
  expect(await firstMachine.next(msg => msg.t === "revoke_result")).toMatchObject({ result: "not_found" });
  firstMachine.send({ v: 0, t: "revoke", to: a.device.device, id: "cmd_repeat" });
  expect(await firstMachine.next(msg => msg.t === "revoke_result")).toMatchObject({ result: "already_delivered" });
  a.socket.send(ack(machine.device));
  expect(await a.socket.next(msg => msg.t === "acked")).toMatchObject({ ok: true });
  a.socket.send(ack(second.device));
  expect(await a.socket.next(msg => msg.t === "acked")).toMatchObject({ ok: true });
});

test("#193: authenticated genesis requires the writer's self-grant and its initial key", async () => {
  const { r, keys, phone, mini, m, list, publish } = await setup({}, true);
  const peer = createDevice("machine");
  await publish(addEntry(list, deviceSigner(phone), joinRequest(peer, keys.account), 4));
  const p = await new Client(r.port!).signed(keys.account, peer.device, peer.sign.seed);
  const { thread, grants, key } = threadKey({ list, writer: mini });
  const genesis = records(thread.thread, 1, mini, key).envelopes[0]!;
  const wrongWriter = records(thread.thread, 1, peer, newKey(thread.thread)).envelopes[0]!;
  const rejectAppend = async (socket: Client, record: typeof genesis, code: string) => {
    socket.send(record);
    expect(await socket.next(msg => msg.t === "rejected")).toMatchObject({ thread: thread.thread, code, head: null });
    expect(await r.store.head(thread.thread, keys.account)).toBeUndefined();
  };

  await rejectAppend(m, genesis, "unknown_thread");
  expect(await upload(m, grantFor(grants, phone.device))).toMatchObject({ t: "granted" });
  await rejectAppend(p, wrongWriter, "unknown_thread"); // A recipient grant cannot pin genesis.
  const peerGrant = buildGrant(key, { id: peer.device, box: peer.box.publicKey }, peer, list);
  expect(await upload(p, peerGrant)).toMatchObject({ t: "granted" });
  await rejectAppend(m, genesis, "unknown_thread"); // A different sealer's grant to itself cannot pin it either.

  const laterK1 = grantThreadKey({ material: { ...key, fromEpoch: 1 }, thread, list, writer: mini });
  expect(await upload(m, grantFor(laterK1.grants, mini.device))).toMatchObject({ t: "rejected", code: "invalid" });
  await rejectAppend(m, genesis, "unknown_thread");

  const self = grantFor(grants, mini.device);
  expect(await upload(m, self)).toMatchObject({ t: "granted", duplicate: false });
  expect(await upload(m, self)).toMatchObject({ t: "granted", duplicate: true });
  await rejectAppend(p, wrongWriter, "not_writer");
  const wrongKey = records(thread.thread, 1, mini, newKey(thread.thread, { key: "k2" })).envelopes[0]!;
  await rejectAppend(m, wrongKey, "unknown_key");

  m.send(genesis);
  expect(await m.next(msg => msg.t === "appended")).toMatchObject({ thread: thread.thread, epoch: 0, seq: 1 });
  expect(await r.store.head(thread.thread, keys.account)).toMatchObject({ writer: mini.device, epoch: 0, seq: 1 });
});

test("pair mode is isolated, bounds each direction, expires, burns and rate limits rendezvous", async () => {
  let now = 1_000_000;
  const r = await relay({ now: () => now }, false);
  const standby = async () => {
    const c = await openClient(r.port!);
    c.send({ v: 0, t: "hello", mode: "pair" });
    return c;
  };
  const a = await standby(), b = await standby(), stranger = await standby();
  const rv = b64u(new Uint8Array(16));
  const words = b64u(new TextEncoder().encode("w4194303"));
  const m = (t: string, data?: string, id = rv) => ({ v: 0, t, rv: id, ...(data !== undefined ? { data } : {}) });
  a.send({ v: 0, t: "sub", thread: "thr_no" });
  expect(await a.next(x => x.t === "rejected")).toMatchObject({ code: "pair_only" });
  a.send(m("pair_open"));
  expect(await a.next(x => x.t === "pair_opened")).toMatchObject({ rv, expiresAt: now + 300_000 });
  b.send(m("pair_join"));
  await Promise.all([a.next(x => x.t === "pair_peer"), b.next(x => x.t === "pair_peer")]);
  stranger.send(m("pair_join"));
  expect(await stranger.next(x => x.t === "rejected")).toMatchObject({ code: "rv_busy" });
  a.send(m("pair_msg", b64u(new Uint8Array(65537))));
  expect(await a.next(x => x.t === "rejected")).toMatchObject({ code: "invalid" });
  const exact = m("pair_msg", b64u(new Uint8Array(65536)));
  a.send(exact);
  expect(await b.next(x => x.t === "pair_msg")).toEqual(exact);
  for (let i = 1; i < 16; i++) a.send(m("pair_msg", "AA"));
  for (let i = 1; i < 16; i++) await b.next(x => x.t === "pair_msg");
  a.send(m("pair_msg", "AA"));
  expect(await a.next(x => x.t === "rejected")).toMatchObject({ code: "message_limit" });
  b.send(m("pair_msg", "AA"));
  await a.next(x => x.t === "pair_msg");
  const ended = [waitClose(a), waitClose(b)];
  now += 300_000;
  a.send(m("pair_close"));
  expect((await Promise.all(ended)).map(e => e.code)).toEqual([1000, 1000]);
  const late = await standby();
  late.send(m("pair_open"));
  expect(await late.next(x => x.t === "rejected")).toMatchObject({ code: "rv_busy" });
  for (let i = 0; i < 9; i++) {
    late.send(m("pair_join", undefined, words));
    expect(await late.next(x => x.t === "rejected")).toMatchObject({ code: "rv_not_found" });
  }
  late.send(m("pair_open", undefined, words));
  expect(await late.next(x => x.t === "rejected")).toMatchObject({ code: "rate_limit" });
  now += 600_000;
  const good = await standby();
  good.send(m("pair_open"));
  expect(await good.next(x => x.t === "pair_opened")).toMatchObject({ rv });
});

test("idle pair sockets have their own admission capacity and deadline", async () => {
  const r = await relay({ maxConnections: 8, helloTimeoutMs: 250 }, false);
  const a = await openClient(r.port!), b = await openClient(r.port!), extra = await openClient(r.port!);
  const closed = [waitClose(a), waitClose(b), waitClose(extra)];
  for (const client of [a, b]) {
    client.send({ v: 0, t: "hello", mode: "pair" });
    client.send({ v: 0, t: "sub", thread: "thr_probe" });
    expect(await client.next(message => message.t === "rejected")).toMatchObject({ code: "pair_only" });
  }
  extra.send({ v: 0, t: "hello", mode: "pair" });
  expect(await closed[2]).toMatchObject({ code: 1013, reason: "pair connection limit" });
  for (const result of await Promise.all(closed.slice(0, 2))) {
    expect(result).toMatchObject({ code: 1008, reason: "pair admission timeout" });
  }
});

test("signature challenges work before 30 seconds and expire at 30 seconds", async () => {
  const { r, keys, phone } = await setup({}, true);
  const endpoint = `ws://127.0.0.1:${r.port}/ws`;
  const signChallenge = (challenge: Msg) => relayAuthResponse(challenge, endpoint, keys.account, phone.device, phone.sign.seed);
  let now = performance.now();
  const clock = spyOn(performance, "now").mockImplementation(() => now);
  try {
    const admitted = await openClient(r.port!);
    const challenge = await begin(admitted, keys.account, phone.device);
    now += 29_999;
    admitted.send(signChallenge(challenge));
    await admitted.next(m => m.t === "welcome");
    const expired = await openClient(r.port!);
    const stale = await begin(expired, keys.account, phone.device);
    const closed = waitClose(expired);
    now += 30_000;
    expired.send(signChallenge(stale));
    expect(await closed).toMatchObject({ code: 4401, reason: "unauthorized" });
  } finally {
    clock.mockRestore();
  }
});

test("recovery socket can read its escrow and append a root add, commitment and activation", async () => {
  const { r, keys, phone, p, list, accountGrants } = await setup({}, true);
  const escrow = grantFor(accountGrants, keys.account);
  expect(await upload(p, escrow)).toMatchObject({ t: "granted" });
  p.send({ v: 0, t: "grants", to: keys.account });
  expect(await p.next(x => x.t === "error")).toMatchObject({ code: "invalid" });
  const dev = await new Client(r.port!).connect(phone.device);
  dev.send({ v: 0, t: "grants", to: keys.account });
  expect(await dev.next(x => x.t === "error")).toMatchObject({ code: "invalid" });

  const rec = await new Client(r.port!).signed(keys.account, keys.account, keys.root.seed);
  rec.send({ v: 0, t: "discs", account: keys.account });
  expect(await rec.next(x => x.t === "error")).toMatchObject({ code: "recovery_only" });
  rec.send({ v: 0, t: "grants", to: phone.device });
  expect(await rec.next(x => x.t === "error")).toMatchObject({ code: "invalid" });
  const page = await rec.collect({ v: 0, t: "grants" }, "grants_end");
  expect(page.items).toContainEqual({ ...escrow });
  const fresh = createDevice("client");
  const unsigned = addEntry(list, deviceSigner(phone), joinRequest(fresh, keys.account), 4);
  expect(await rec.append(unsigned)).toMatchObject({ code: "author_mismatch" });
  const add = addEntry(list, accountSigner(keys), joinRequest(fresh, keys.account), 4);
  expect(await rec.append(add)).toMatchObject({ t: "dev_appended" });
  expect(await rec.append(revokeEntry(DeviceList.verify([...list.entries, add], { account: keys.account }), accountSigner(keys), phone.device, 5)))
    .toMatchObject({ code: "recovery_only" });
  list.append(add);
  const restored = await new Client(r.port!).signed(keys.account, fresh.device, fresh.sign.seed);
  const revoke = revokeEntry(list, deviceSigner(phone), phone.device, 5);
  expect(await p.append(revoke)).toMatchObject({ t: "dev_appended" });
  list.append(revoke);
  const rotated = accountKey({ list, author: fresh, signer: accountSigner(keys), at: 6 });
  expect(await restored.append(rotated.entry)).toMatchObject({ code: "author_mismatch" });
  expect(await rec.append(rotated.entry)).toMatchObject({ t: "dev_appended" });
  list.append(rotated.entry);
  const activate = keyActiveEntry(list, accountSigner(keys), rotated.material.key, 7);
  expect(await rec.append(activate)).toMatchObject({ code: "missing_grants" });
  rec.send(rotated.grants[0]!);
  expect(await rec.next(x => x.t === "error")).toMatchObject({ code: "recovery_only" });
  for (const grant of rotated.grants) expect(await upload(restored, grant)).toMatchObject({ t: "granted" });
  expect(await rec.append(activate)).toMatchObject({ t: "dev_appended" });
});

test("HTTP registration verifies genesis, binds one account per user and disabling closes device and recovery sockets", async () => {
  const auth = testAccountAuth();
  const r = await relay({ accountAuth: auth.options });
  const post = webRequests(r);
  const signIn = await post("/admin", undefined, { redirect: "manual" });
  expect(signIn.headers.get("Location")).toBe("/admin/sign-in");
  expect(await (await post("/admin/sign-in")).text()).toContain('"page":"sign-in"');
  for (const [file, type] of [["client.js", "text/javascript"], ["client.css", "text/css"]] as const) {
    const asset = await post("/admin/" + file);
    expect(asset.status).toBe(200);
    expect(asset.headers.get("Content-Type")).toStartWith(type);
    expect((await asset.text()).length).toBeGreaterThan(1000);
    const again = await post("/admin/" + file, undefined, { headers: { "If-None-Match": asset.headers.get("ETag")! } });
    expect(again.status).toBe(304);
  }
  const admin = sessionCookie(await emailSignIn(post, auth.sent, "admin@example.test"));
  const requestCode = (email: string) => post("/api/auth/email-otp/send-verification-otp", { email, type: "sign-in" });
  expect((await requestCode("blocked@example.test")).status).toBe(200);
  expect(auth.sent.has("blocked@example.test")).toBe(false);
  const form = (path: string, cookie: string, body: Record<string, string>) => post(path, undefined, {
    method: "POST", headers: { cookie, Origin: auth.options.origin }, body: new URLSearchParams(body), redirect: "manual",
  });
  expect((await form("/admin/invite", admin, { email: "invited@example.test" })).status).toBe(303);
  const member = sessionCookie(await emailSignIn(post, auth.sent, "invited@example.test"));
  const passkey = await post("/api/auth/passkey/generate-register-options", undefined, { headers: { cookie: member } });
  expect(passkey.status).toBe(200);
  expect(await passkey.json()).toMatchObject({ rp: { id: "127.0.0.1", name: "Bosun relay" } });
  const keys = createAccount().keys;
  const phone = createDevice("client");
  const genesis = genesisEntry(keys, joinRequest(phone, keys.account), 1);
  expect((await post("/v0/accounts", genesis)).status).toBe(401);
  const bind = (cookie: string, body: unknown) => post("/v0/accounts", body, { headers: { cookie } });
  expect((await bind(member, { ...genesis, sig: b64u(new Uint8Array(64)) })).status).toBe(400);
  const created = await bind(member, genesis);
  expect(created.status).toBe(201);
  expect(await created.json()).toEqual({ accountId: keys.account });
  expect((await bind(admin, genesis)).status).toBe(409);
  const other = createAccount().keys;
  expect((await bind(member, genesisEntry(other, joinRequest(phone, other.account), 1))).status).toBe(409);
  const p = await new Client(r.port!).signed(keys.account, phone.device, phone.sign.seed);
  const recovery = await new Client(r.port!).signed(keys.account, keys.account, keys.root.seed);
  const html = await (await post("/admin", undefined, { headers: { cookie: member } })).text();
  // Devices are managed in the Bosun apps, and this page has none of them.
  expect(html).not.toContain(phone.device);
  expect(html).toContain('"admin":false');
  expect((await post("/admin/users", undefined, { headers: { cookie: member } })).status).toBe(403);
  expect((await form("/admin/ban", member, { email: "invited@example.test" })).status).toBe(403);
  const closed = [waitClose(p), waitClose(recovery)];
  expect((await form("/admin/ban", admin, { email: "invited@example.test" })).status).toBe(303);
  for (const close of await Promise.all(closed)) expect(close).toMatchObject({ code: 4403, reason: "disabled" });
  const refused = await openClient(r.port!), denied = waitClose(refused);
  const challenge = await begin(refused, keys.account, phone.device);
  refused.send(relayAuthResponse(challenge, `ws://127.0.0.1:${r.port}/ws`, keys.account, phone.device, phone.sign.seed));
  expect(await denied).toMatchObject({ code: 4403, reason: "disabled" });
  expect((await post("/v0/accounts", undefined, { headers: { cookie: member } })).status).toBe(401);
  auth.sent.delete("invited@example.test");
  expect((await requestCode("invited@example.test")).status).toBe(200);
  expect(auth.sent.has("invited@example.test")).toBe(false);
  const store = r.store;
  if (store instanceof PgStore) {
    const [owner] = await store.db.execute<{ userId: string }>(
      sql`SELECT "userId" FROM relay_accounts WHERE "accountId" = ${keys.account}`);
    await expect(store.db.execute(sql`INSERT INTO "session" (id, "userId", token, "createdAt", "updatedAt", "expiresAt")
      VALUES ('stale-login', ${owner!.userId}, 'test-only-token', now(), now(), now())`)
      .catch((error: Error) => { throw error.cause ?? error; })).rejects.toThrow("Account disabled");
  } else {
    const userId = store.db.query<{ userId: string }, [string]>("SELECT userId FROM relay_accounts WHERE accountId = ?").get(keys.account)!.userId;
    expect(() => store.db.query(`INSERT INTO "session" (id, userId, token, createdAt, updatedAt, expiresAt)
      VALUES ('stale-login', ?, 'test-only-token', 1, 1, 10)`).run(userId)).toThrow("Account disabled");
  }
  // The same account and device work again after the ban.
  expect((await form("/admin/unban", admin, { email: "invited@example.test" })).status).toBe(303);
  const back = sessionCookie(await emailSignIn(post, auth.sent, "invited@example.test"));
  expect(await (await post("/v0/accounts", undefined, { headers: { cookie: back } })).json()).toMatchObject({ accountId: keys.account });
  const again = await new Client(r.port!).signed(keys.account, phone.device, phone.sign.seed);
  expect((await again.devices(keys.account)).entries).toHaveLength(1);
});

test("OTP delivery rate limits use the peer IP instead of arbitrary client forwarding headers", async () => {
  const auth = testAccountAuth();
  const r = await relay({ accountAuth: { ...auth.options, rateLimit: true } }, false);
  const request = webRequests(r);
  const statuses = [];
  for (let i = 1; i <= 4; i++) {
    const response = await request("/api/auth/email-otp/send-verification-otp",
      { email: `bootstrap${i}@example.test`, type: "sign-in" },
      { headers: { "x-forwarded-for": `192.0.2.${i}`, "x-bosun-relay-client-ip": `192.0.2.${i}` } },
    );
    statuses.push(response.status);
  }
  expect(statuses).toEqual([200, 200, 200, 429]);
  expect(auth.sent.size).toBe(3);
});

test("shared-token hello is off by default; web cookies cannot authenticate a device hello", async () => {
  const auth = testAccountAuth();
  const r = await relay({ accountAuth: auth.options }, false);
  const cookie = sessionCookie(await emailSignIn(webRequests(r), auth.sent, "bootstrap@example.test"));
  const BunSocket = WebSocket as unknown as new (url: string, options: Bun.WebSocketOptions) => WebSocket;
  for (const headers of [{}, { Cookie: cookie }]) {
    const socket = new BunSocket(`ws://127.0.0.1:${r.port}/ws`, { headers });
    cleanup.push(() => socket.close());
    const closed = new Promise<CloseEvent>(resolve => { socket.onclose = resolve; });
    await new Promise<void>(resolve => { socket.onopen = () => resolve(); });
    socket.send(JSON.stringify({ v: 0, t: "hello", device: createDevice("client").device, token: "t0ken" }));
    expect(await closed).toMatchObject({ code: 4401 });
  }
});

test("signed device sockets expose verified attachments only after commit and after source disconnect", async () => {
  const { openBlob, sealBlob } = await import("@bosun/crypto");
  const objects = new Map<string, Uint8Array>();
  const { r, p, m, keys, phone } = await setup({ blobs: {
    uploadUrl: "https://relay.example/v0/blobs/",
    objects: {
      async put(key, bytes) { objects.set(key, bytes.slice()); },
      async copy(source, destination) { objects.set(destination, objects.get(source)!.slice()); },
      async delete(key) { objects.delete(key); },
      download(key) { return `https://object.example/${key}`; },
    },
  } }, true);
  const plaintext = new TextEncoder().encode("source-offline fixture");
  const { reference, ciphertext } = sealBlob(plaintext);
  const { blob } = reference;
  function request(connection: Client, t: string, fields: Record<string, unknown> = {}) {
    const id = crypto.randomUUID();
    connection.send({ v: 0, t, id, blob, ...fields });
    return connection.next(message => message.id === id);
  }
  const dev = await new Client(r.port!).connect(phone.device);
  expect(await request(dev, "blob_put", { bytes: ciphertext.length })).toMatchObject({ t: "rejected", code: "invalid" });
  let reservation = await request(p, "blob_put", { bytes: ciphertext.length });
  expect(reservation).toMatchObject({ t: "blob_put_ticket", blob });
  const upload = async (body: Uint8Array<ArrayBuffer>) => fetch(`http://127.0.0.1:${r.port}/v0/blobs/${blob}`, {
    method: "PUT", headers: { Authorization: `Bosun-Ticket ${reservation.ticket}` }, body,
  });
  const tampered = new Uint8Array(ciphertext);
  tampered[0] = 0;
  expect((await upload(tampered)).status).toBe(422);
  expect(objects.size).toBe(0);
  reservation = await request(p, "blob_put", { bytes: ciphertext.length });
  expect((await upload(new Uint8Array(ciphertext))).status).toBe(201);
  expect(await request(m, "blob_get")).toMatchObject({ t: "rejected", code: "not_found" });
  expect(await request(p, "blob_commit")).toMatchObject({ t: "blob_committed", blob });
  const rows = r.store instanceof PgStore
    ? await r.store.db.execute(sql`SELECT * FROM relay_blobs`)
    : r.store.db.query("SELECT * FROM relay_blobs").all();
  expect(JSON.stringify(rows)).not.toContain(reference.fileKey);
  const closed = waitClose(p);
  p.ws.close();
  await closed;
  const reader = await request(m, "blob_get");
  expect(reader).toMatchObject({ t: "blob_get_url", blob });
  expect(openBlob(reference, objects.get(new URL(String(reader.url)).pathname.slice(1))!)).toEqual(plaintext);
  const recovery = await new Client(r.port!).signed(keys.account, keys.account, keys.root.seed);
  recovery.send({ v: 0, t: "blob_get", id: "recovery", blob });
  expect(await recovery.next(message => message.t === "error")).toMatchObject({ code: "recovery_only" });
});


const metadataId = (label: string) => b64u(new TextEncoder().encode(label.padEnd(16, ".")));

async function metadataFixture(options: Partial<RelayOptions> = {}, quotaBytes = 1024) {
  const objects = new Map<string, Uint8Array>();
  let now = 10_000;
  const state = await setup({
    now: () => now, metaPrune: true, ...options,
    blobs: {
      quotaBytes, retentionMs: 1000, uploadUrl: "https://relay.example/v0/blobs/",
      objects: {
        async put(key, bytes) { objects.set(key, bytes.slice()); },
        async copy(source, destination) { objects.set(destination, objects.get(source)!.slice()); },
        async delete(key) { objects.delete(key); },
        download(key) { return `https://storage.example/${key}`; },
      },
    },
  }, true);
  const { r, p, list, phone, mini, m, keys } = state;
  const { thread: identity, key, grants } = threadKey({ list, writer: mini });
  const thread = identity.thread;
  for (const grant of grants) expect(await upload(m, grant)).toMatchObject({ t: "granted" });
  for (const record of records(thread, 3, mini, key).envelopes) {
    m.send(record);
    await m.next(msg => msg.t === "appended" && msg.seq === record.seq);
  }
  const sign = (from: MetaStreamCursor, base: MetaStreamCursor, parts: { blob: string; bytes: number }[]) => signMetaCheckpoint({
    v: 0, t: "meta_checkpoint", account: keys.account, thread, from, base, author: phone.device,
    key: key.key, ckpt: list.checkpoint(), parts,
  }, phone.sign.seed);
  const proof = (n: number) => buildMeta({
    thread, author: { deviceId: phone.device, signingSeed: phone.sign.seed }, key: { id: key.key, key: key.secret },
    update: { field: "title", value: `Fixture ${n}`, hlc: { dev: phone.device, wall: now, n } },
  });
  const connect = () => new Client(r.port!).signed(keys.account, phone.device, phone.sign.seed);
  const subscribe = (reader: Client, id: string, after: MetaStreamCursor, compact = true, recordAfter = 3) => reader.send({
    v: 0, t: "sub", thread, epoch: 0, after: recordAfter, metaResume: { id: metadataId(id), after, reject: true, ...(compact && { compact: true }) },
  });
  const ack = (reader: Client, id: string, next: unknown) => reader.send({ v: 0, t: "meta_page_ack", thread, id: metadataId(id), next });
  const publish = (connection: Client, id: string, since: MetaStreamCursor, envelope: ReturnType<typeof proof>) => {
    connection.send({ v: 0, t: "meta_publish", thread, id: metadataId(id), since, envelope: JSON.stringify(envelope) });
    return connection.next(msg => ["meta_stored", "meta_rejected", "error"].includes(String(msg.t)));
  };
  const blobRpc = (connection: Client, t: string, fields: object) => {
    const id = crypto.randomUUID();
    connection.send({ v: 0, t, id, ...fields });
    return connection.next(msg => msg.id === id);
  };
  const uploadPart = async ({ part, ciphertext }: ReturnType<typeof sealMetaCheckpointPart>, status = 201) => {
    const ticket = await blobRpc(p, "blob_put", part);
    expect(ticket).toMatchObject({ t: "blob_put_ticket", blob: part.blob });
    const response = await fetch(`http://127.0.0.1:${r.port}/v0/blobs/${part.blob}`, {
      method: "PUT", headers: { Authorization: `Bosun-Ticket ${ticket.ticket}` },
      body: status === 201 ? new Uint8Array(ciphertext) : new Uint8Array(ciphertext.length),
    });
    expect(response.status).toBe(status);
    if (status === 201) expect(await blobRpc(p, "blob_commit", { blob: part.blob })).toMatchObject({ t: "blob_committed" });
  };
  const control = async (checkpoint: ReturnType<typeof sign>, operation?: "reserve" | "cancel") => {
    p.send(operation ? { v: 0, t: `meta_checkpoint_${operation}`, checkpoint } : checkpoint);
    return p.next(msg => msg.t === "error" || String(msg.t).startsWith("meta_checkpoint_"));
  };
  const live = async (connection: Client, id: string, base = EMPTY_META_CURSOR) => {
    subscribe(connection, id, base);
    const page = await connection.next(msg => msg.t === "meta_page_end");
    ack(connection, id, page.next);
    await connection.next(msg => msg.t === "meta_live" && msg.id === metadataId(id));
  };
  return { ...state, thread, identity, key, proof, sign, connect, subscribe, ack, live,
    publishProof: publish, blobRpc, uploadPart, control,
    objects, advance: (ms: number) => { now += ms; } };
}

test("metadata checkpoint reset follows a new writer epoch after an outstanding page ACK", async () => {
  const f = await metadataFixture();
  const { p, m, r, keys, thread } = f;
  await f.live(p, "publisher");
  const first = await f.publishProof(p, "publisher", EMPTY_META_CURSOR, f.proof(1));
  const reader = await f.connect();
  f.subscribe(reader, "awaiting", EMPTY_META_CURSOR);
  const page = await reader.next(msg => msg.t === "meta_page_end");
  expect(page.next).toEqual(first.at);
  const proof = f.proof(2);
  const second = await f.publishProof(p, "publisher", first.at as MetaStreamCursor, proof);

  const nextKey = grantThreadKey({
    material: newKey(thread, { key: "k2", fromEpoch: 1 }), thread: f.identity, list: f.list, writer: f.mini,
  });
  for (const grant of nextKey.grants) expect(await upload(m, grant)).toMatchObject({ t: "granted" });
  const head = (await r.store.head(thread, keys.account))!;
  m.send(buildRecord({
    thread, epoch: 1, seq: 1, prev: head.hash,
    writer: { deviceId: f.mini.device, signingSeed: f.mini.sign.seed },
    threadKey: { id: nextKey.key.key, key: nextKey.key.secret },
    body: { item: "rotation", kind: "snapshot", status: "completed", ts: 10_000,
      data: { fromEpoch: 0, upToSeq: head.seq, headHash: b64u(head.hash), items: 0, state: { carry: true }, meta: { inline: [] } } },
  }).envelope);
  expect(await m.next(msg => msg.t === "appended" || msg.t === "rejected")).toMatchObject({ t: "appended", epoch: 1 });

  const part = sealMetaCheckpointPart([proof], nextKey.key.secret);
  await f.uploadPart(part);
  const checkpoint = signMetaCheckpoint({
    v: 0, t: "meta_checkpoint", account: keys.account, thread, from: EMPTY_META_CURSOR,
    base: second.at as MetaStreamCursor, author: f.phone.device, key: nextKey.key.key, ckpt: f.list.checkpoint(),
    parts: [part.part],
  }, f.phone.sign.seed);
  expect(await f.control(checkpoint)).toMatchObject({ t: "meta_checkpoint_stored", base: second.at });

  f.ack(reader, "awaiting", page.next);
  expect(await reader.next(msg => msg.t === "meta_reset_required")).toMatchObject({ checkpoint });
  expect(reader.inbox.filter(msg => msg.t === "rec")).toMatchObject([{ epoch: 1, seq: 1 }]);
  expect(reader.inbox.findLast(msg => msg.t === "page_end")).toMatchObject({ epoch: 1, more: false });
});

test("a record that comes during the metadata ACK does not keep a reader from going live", async () => {
  const f = await metadataFixture();
  const { m, r, keys, thread } = f;
  const reader = await f.connect();
  f.subscribe(reader, "reader", EMPTY_META_CURSOR);
  const page = await reader.next(msg => msg.t === "meta_page_end");
  const head = (await r.store.head(thread, keys.account))!;
  const append = buildRecord({
    thread, epoch: head.epoch, seq: head.seq + 1, prev: head.hash,
    writer: { deviceId: f.mini.device, signingSeed: f.mini.sign.seed },
    threadKey: { id: f.key.key, key: f.key.secret },
    body: { item: "during", kind: "assistant_message", status: "completed", ts: 10_000, data: { text: "hello" } },
  });
  m.send(append.envelope);
  await m.next(msg => msg.t === "appended");

  f.ack(reader, "reader", page.next);
  expect(await reader.next(msg => msg.t === "rec" && msg.seq === head.seq + 1)).toMatchObject({ epoch: head.epoch });
  const next = await reader.next(msg => msg.t === "meta_live" || msg.t === "meta_page_end");
  expect(next).toMatchObject({ t: "meta_live", records: { epoch: head.epoch, seq: head.seq + 1 }, meta: page.next });
});

test("metadata pruning resets every stale replay leg and preserves exact retained receipts", async () => {
  const recordsGate = Promise.withResolvers<void>();
  const f = await metadataFixture({ pageSize: 1, catchUpPause: () => recordsGate.promise, metaLimits: { threadRows: 19 } });
  cleanup.push(() => recordsGate.resolve());
  const { p, r, keys, thread } = f;
  expect(await p.next(msg => msg.t === "welcome")).toMatchObject({ metaResume: true, metaCompact: true, metaReject: true });
  await f.live(p, "publisher");
  const cursors = [EMPTY_META_CURSOR];
  const proofs = Array.from({ length: 19 }, (_, i) => f.proof(i + 1));
  for (const envelope of proofs.slice(0, 18)) {
    const result = await f.publishProof(p, "publisher", cursors.at(-1)!, envelope);
    expect(result).toMatchObject({ t: "meta_stored", duplicate: false });
    cursors.push(result.at as MetaStreamCursor);
  }
  const [metadataReader, baseReader, recordReader, legacy, plain] = await Promise.all([
    f.connect(), f.connect(), f.connect(), f.connect(), f.connect(),
  ]);
  f.subscribe(metadataReader, "meta-replay", EMPTY_META_CURSOR);
  const page = await metadataReader.next(msg => msg.t === "meta_page_end");
  expect(page).toMatchObject({ count: 16, next: cursors[16] });
  f.subscribe(baseReader, "ack-at-base", cursors[1]!);
  const pageThroughBase = await baseReader.next(msg => msg.t === "meta_page_end");
  expect(pageThroughBase).toMatchObject({ count: 16, next: cursors[17] });
  f.subscribe(recordReader, "rec-replay", EMPTY_META_CURSOR, true, 0);
  expect(await recordReader.next(msg => msg.t === "page_end")).toMatchObject({ more: true });
  f.subscribe(legacy, "legacy", EMPTY_META_CURSOR, false);
  await legacy.next(msg => msg.t === "meta_page_end");
  plain.send({ v: 0, t: "sub", thread, epoch: 0, after: 3 });
  await plain.next(msg => msg.t === "page_end");

  const part = sealMetaCheckpointPart([proofs[16]!], f.key.secret);
  const checkpoint = f.sign(EMPTY_META_CURSOR, cursors[17]!, [part.part]);
  const { sig: _sig, ...header } = checkpoint;
  const wrong = createAccount().keys.account;
  expect(await f.control(signMetaCheckpoint({
    ...header, account: wrong, ckpt: { ...header.ckpt, account: wrong },
  }, f.phone.sign.seed))).toMatchObject({ t: "error", code: "wrong_account" });
  expect(await f.control({ ...checkpoint, sig: b64u(new Uint8Array(64)) })).toMatchObject({ t: "error", code: "bad_signature" });
  f.m.send(signMetaCheckpoint({ ...header, author: f.mini.device }, f.mini.sign.seed));
  expect(await f.m.next(msg => msg.t === "error")).toMatchObject({ code: "not_client" });
  expect(await f.control(checkpoint)).toMatchObject({ t: "error", code: "blob_missing" });
  expect(await r.store.metadata.receipt(keys.account, thread, metaEnvelopeDigest(new TextEncoder().encode(JSON.stringify(proofs[0])))))
    .toEqual(cursors[1]!);
  await f.uploadPart(part);
  const appended = await f.publishProof(p, "publisher", cursors[18]!, proofs[18]!);
  expect(appended).toMatchObject({ t: "meta_stored", at: { seq: 19 } });
  expect(await f.publishProof(p, "publisher", EMPTY_META_CURSOR, proofs[18]!)).toMatchObject({ duplicate: true, at: appended.at });
  expect(await f.publishProof(p, "publisher", appended.at as MetaStreamCursor, f.proof(20))).toMatchObject({ code: "quota" });

  expect(await f.control(checkpoint)).toMatchObject({ t: "meta_checkpoint_stored", thread, base: cursors[17] });
  expect(await f.control(checkpoint)).toMatchObject({ t: "meta_checkpoint_stored", base: cursors[17] });
  const stale = f.sign(EMPTY_META_CURSOR, cursors[18]!, [part.part]);
  expect(await f.control(stale)).toMatchObject({ t: "error", code: "invalid" });
  expect(await f.control(stale, "reserve")).toMatchObject({ t: "error", code: "invalid" });
  expect(await legacy.next(msg => msg.t === "error")).toMatchObject({ code: "meta_upgrade_required", thread });
  legacy.send({ v: 0, t: "sub", thread, epoch: 0, after: 3,
    metaResume: { compact: true, id: metadataId("without-reject"), after: checkpoint.base } });
  expect(await legacy.next(msg => msg.t === "error")).toMatchObject({ code: "meta_upgrade_required", thread });
  expect(await r.store.metadata.head(keys.account, thread)).toEqual(appended.at as MetaStreamCursor);
  f.ack(metadataReader, "meta-replay", page.next);
  expect(await metadataReader.next(msg => msg.t === "meta_reset_required")).toEqual({
    v: 0, t: "meta_reset_required", thread, id: metadataId("meta-replay"), checkpoint,
  });
  f.ack(baseReader, "ack-at-base", pageThroughBase.next);
  const nextPage = await baseReader.next(msg => msg.t === "meta_page_end" || msg.t === "meta_reset_required");
  expect(nextPage).toMatchObject({ t: "meta_page_end", after: checkpoint.base, count: 2, next: appended.at });
  f.ack(baseReader, "ack-at-base", nextPage.next);
  await baseReader.next(msg => msg.t === "meta_live");
  recordsGate.resolve();
  expect(await recordReader.next(msg => msg.t === "meta_reset_required")).toMatchObject({ id: metadataId("rec-replay"), checkpoint });
  expect(recordReader.inbox.filter(msg => msg.t === "rec").map(msg => msg.seq)).toEqual([1, 2, 3]);

  const freshReader = await f.connect();
  f.subscribe(freshReader, "fresh-reset", EMPTY_META_CURSOR, true, 0);
  expect(await freshReader.next(msg => msg.t === "meta_reset_required")).toMatchObject({ id: metadataId("fresh-reset"), checkpoint });
  expect(freshReader.inbox.filter(msg => msg.t === "rec").map(msg => msg.seq)).toEqual([1, 2, 3]);
  expect(freshReader.inbox.findLast(msg => msg.t === "page_end")).toMatchObject({ more: false });

  f.subscribe(metadataReader, "wrong-base", { seq: checkpoint.base.seq, hash: EMPTY_META_CURSOR.hash });
  expect(await metadataReader.next(msg => msg.t === "meta_reset_required")).toEqual({
    v: 0, t: "meta_reset_required", thread, id: metadataId("wrong-base"),
  });
  f.subscribe(metadataReader, "recovered", checkpoint.base);
  const tail = await metadataReader.next(msg => msg.t === "meta_page_end");
  expect(tail).toMatchObject({ count: 2, after: checkpoint.base, next: appended.at });
  f.ack(metadataReader, "recovered", tail.next);
  await metadataReader.next(msg => msg.t === "meta_live" && msg.id === metadataId("recovered"));

  const priorReceipt = await f.publishProof(p, "publisher", EMPTY_META_CURSOR, proofs[18]!);
  expect(priorReceipt).toMatchObject({ t: "meta_stored", duplicate: true, at: appended.at });
  const lost = await f.publishProof(p, "publisher", EMPTY_META_CURSOR, proofs[0]!);
  expect(lost).toMatchObject({ t: "meta_rejected", id: metadataId("publisher"), reason: "outcome_unknown" });
  expect(await f.publishProof(p, "publisher", { ...checkpoint.base, hash: EMPTY_META_CURSOR.hash }, f.proof(20)))
    .toMatchObject({ t: "error", code: "invalid" });
  p.send(f.proof(20));
  expect(await p.next(msg => msg.t === "error")).toMatchObject({ code: "meta_upgrade_required" });
  expect(await f.publishProof(p, "publisher", checkpoint.base, f.proof(20))).toMatchObject({ t: "meta_stored", at: { seq: 20 } });
  plain.send({ v: 0, t: "sub", thread, epoch: 0, after: 3 });
  await plain.next(msg => msg.t === "page_end");
  expect(plain.inbox.filter(msg => msg.t === "meta")).toHaveLength(1); // The final pre-prune append only.

  const nextKey = grantThreadKey({
    material: newKey(thread, { key: "k2", fromEpoch: 1 }), thread: f.identity, list: f.list, writer: f.mini,
  });
  for (const grant of nextKey.grants) expect(await upload(f.m, grant)).toMatchObject({ t: "granted" });
  const head = (await r.store.head(thread, keys.account))!;
  f.m.send(buildRecord({
    thread, epoch: 1, seq: 1, prev: head.hash,
    writer: { deviceId: f.mini.device, signingSeed: f.mini.sign.seed },
    threadKey: { id: nextKey.key.key, key: nextKey.key.secret },
    body: { item: "rotation", kind: "snapshot", status: "completed", ts: 10_000,
      data: { fromEpoch: 0, upToSeq: head.seq, headHash: b64u(head.hash), items: 0, state: { carry: true }, meta: { inline: [] } } },
  }).envelope);
  expect(await f.m.next(msg => msg.t === "appended" || msg.t === "rejected")).toMatchObject({ t: "appended", epoch: 1 });
  expect(await f.publishProof(p, "publisher", EMPTY_META_CURSOR, proofs[18]!)).toMatchObject({ t: "meta_stored", duplicate: true });
  expect(await f.publishProof(p, "publisher", EMPTY_META_CURSOR, f.proof(21))).toMatchObject({ reason: "outcome_unknown" });
  expect(await f.publishProof(p, "publisher", checkpoint.base, f.proof(22))).toMatchObject({ reason: "stale_key" });
}, 15_000);

test("metadata checkpoint blobs survive expiry and replacement credit excludes ordinary reservations", async () => {
  const f = await metadataFixture({}, 74);
  const { p, r, keys, thread } = f;
  await f.live(p, "credit");
  const first = sealMetaCheckpointPart([], f.key.secret);
  const second = sealMetaCheckpointPart([], f.key.secret);
  const firstAt = (await f.publishProof(p, "credit", EMPTY_META_CURSOR, f.proof(1))).at as MetaStreamCursor;
  const secondAt = (await f.publishProof(p, "credit", firstAt, f.proof(2))).at as MetaStreamCursor;
  const one = f.sign(EMPTY_META_CURSOR, firstAt, [first.part]);
  const two = f.sign(firstAt, secondAt, [second.part]);
  expect(await f.control(one, "reserve")).toMatchObject({ t: "meta_checkpoint_reserved", base: firstAt });
  await f.uploadPart(first, 422);
  await f.uploadPart(first);
  expect(await f.control(one)).toMatchObject({ t: "meta_checkpoint_stored", base: firstAt });
  f.advance(1001);
  expect(await f.blobRpc(p, "blob_get", { blob: first.part.blob })).toMatchObject({ t: "blob_get_url" });

  // The ordinary reservation fills the rest of the ledger and cannot spend replacement credit.
  const ordinary = await f.blobRpc(p, "blob_put", { blob: b64u(new Uint8Array(32)), bytes: 36 });
  expect(ordinary).toMatchObject({ t: "blob_put_ticket" });
  expect(await f.control(two, "reserve")).toMatchObject({ t: "meta_checkpoint_reserved", base: secondAt });
  const enough = await f.blobRpc(p, "blob_put", { blob: b64u(new Uint8Array(32).fill(1)), bytes: 36 });
  expect(enough).toMatchObject({ t: "rejected", code: "quota" });
  expect(await f.blobRpc(p, "blob_touch", { blobs: [first.part.blob] })).toMatchObject({ t: "blob_touched", blobs: [] });
  expect(await f.control(two)).toMatchObject({ t: "error", code: "blob_missing" });
  expect(await f.blobRpc(p, "blob_get", { blob: first.part.blob })).toMatchObject({ t: "blob_get_url" });
  expect(await r.store.metadata.checkpoint(keys.account, thread)).toEqual(one);
  expect(await f.control(two, "cancel")).toMatchObject({ t: "meta_checkpoint_cancelled", base: secondAt });
  const inactive = await f.control(two);
  expect(inactive).toMatchObject({ t: "error", code: "invalid" });
  // Cancellation queues the staged generation for collection. It finishes before credit can be granted again.
  for (let attempt = 0; attempt < 10; attempt++) {
    const reserved = await f.control(two, "reserve");
    if (reserved.t === "meta_checkpoint_reserved") break;
    expect(reserved).toMatchObject({ t: "error", code: "busy" });
    await Bun.sleep(5);
  }
  expect(await f.control(two, "reserve")).toMatchObject({ t: "meta_checkpoint_reserved" });
  await f.uploadPart(second);
  expect(await f.control(two)).toMatchObject({ t: "meta_checkpoint_stored", base: secondAt });
  expect(await f.blobRpc(p, "blob_get", { blob: first.part.blob })).toMatchObject({ t: "rejected", code: "not_found" });
  expect(await f.blobRpc(p, "blob_get", { blob: second.part.blob })).toMatchObject({ t: "blob_get_url" });
  f.subscribe(p, "floor", secondAt);
  expect(await p.next(msg => msg.t === "meta_page_end" && msg.id === metadataId("floor"))).toMatchObject({ count: 0, next: secondAt, head: secondAt });
}, 15_000);


test("metadata compaction is advertised with blob storage while pruning is opt-in", async () => {
  const f = await metadataFixture({ metaPrune: false });
  expect(await f.p.next(msg => msg.t === "welcome")).toMatchObject({ metaCompact: true });
  await f.live(f.p, "disabled");
  const appended = await f.publishProof(f.p, "disabled", EMPTY_META_CURSOR, f.proof(1));
  expect(appended).toMatchObject({ t: "meta_stored", at: { seq: 1 } });
  const part = sealMetaCheckpointPart([], f.key.secret);
  const checkpoint = f.sign(EMPTY_META_CURSOR, appended.at as MetaStreamCursor, [part.part]);
  await f.uploadPart(part);
  expect(await f.control(checkpoint)).toMatchObject({ t: "error", code: "meta_prune_disabled" });
  expect(await f.r.store.metadata.matches(f.keys.account, f.thread, EMPTY_META_CURSOR)).toBe(true);
  expect(Array.from(await f.r.store.metadata.page(f.keys.account, f.thread, 0))).toHaveLength(1);
});


test("signed thread deletion admission, replay, and catch-up fencing over the account socket", async () => {
  const context = createAccount();
  const { account } = context.keys;
  const list = new DeviceList(account);
  const reader = createDevice("client"), freshReader = createDevice("client"), writer = createDevice("machine");
  let releaseCatchUp!: () => void;
  const pause = new Promise<void>(resolve => { releaseCatchUp = resolve; });
  const dir = mkdtempSync(join(tmpdir(), "bosun-deletion-activation-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = join(dir, "account.db");
  const pg = testPostgresUrl && await testPostgresDatabase(testPostgresUrl);
  if (pg) cleanup.push(pg.close);
  const store = pg ? await testPostgresStore(pg.url) : new Store(dbPath);
  async function register(id: string) {
    const owner = `fixture-${id}`;
    if (store instanceof PgStore) {
      await store.db.execute(sql`INSERT INTO relay_accounts ("accountId", "userId", "createdAt") VALUES (${id}, ${owner}, 0)`);
    } else {
      store.db.run('INSERT INTO relay_accounts ("accountId", "userId", "createdAt") VALUES (?, ?, 0)', [id, owner]);
    }
  }
  await register(account);
  const genesis = genesisEntry(context.keys, joinRequest(reader, account), 1);
  list.append(genesis);
  await store.devAppend(account, genesis.seq, entryHash(genesis), JSON.stringify(genesis), 1);
  const enrolled = addEntry(list, deviceSigner(reader), joinRequest(writer, account), 2);
  list.append(enrolled);
  await store.devAppend(account, enrolled.seq, entryHash(enrolled), JSON.stringify(enrolled), 2);
  const freshEntry = addEntry(list, deviceSigner(reader), joinRequest(freshReader, account), 3);
  list.append(freshEntry);
  await store.devAppend(account, freshEntry.seq, entryHash(freshEntry), JSON.stringify(freshEntry), 3);
  const relay = serveRelay({ dbPath, hostname: "127.0.0.1", pageSize: 1, devToken: "t0ken",
    threadDeletionAccounts: new Set([account]), catchUpPause: () => pause }, store);
  cleanup.push(async () => { releaseCatchUp(); await relay.stop(); });
  await relay.ready;
  const r = await new Client(relay.port!).signed(account, reader.device, reader.sign.seed);
  const w = await new Client(relay.port!).signed(account, writer.device, writer.sign.seed);
  const dev = await new Client(relay.port!).connect("fixture-device");
  const recovery = new Client(relay.port!);
  await recovery.sendSignedAuth(account, account, context.keys.root.seed);
  expect(await r.next(msg => msg.t === "welcome")).toHaveProperty("threadDelete", true);
  expect(await dev.next(msg => msg.t === "welcome")).not.toHaveProperty("threadDelete");
  expect(await recovery.next(msg => msg.t === "welcome")).not.toHaveProperty("threadDelete");
  const other = createAccount().keys;
  const otherReader = createDevice("client");
  const otherGenesis = genesisEntry(other, joinRequest(otherReader, other.account), 1);
  await register(other.account);
  await store.devAppend(other.account, otherGenesis.seq, entryHash(otherGenesis), JSON.stringify(otherGenesis), 1);
  const unconfigured = await new Client(relay.port!).signed(other.account, otherReader.device, otherReader.sign.seed);
  expect(await unconfigured.next(msg => msg.t === "welcome")).not.toHaveProperty("threadDelete");
  unconfigured.send({ v: 0, t: "thread_deletions", id: b64u(new Uint8Array(16)), after: 0 });
  expect(await unconfigured.next(msg => msg.t === "error")).toMatchObject({ code: "unknown_type" });

  const plan = threadKey({ list, writer });
  const { thread, nonce } = plan.thread;
  // The fresh client has an active device but never received a thread key.
  for (const grant of [grantFor(plan.grants, writer.device), grantFor(plan.grants, reader.device)]) {
    w.send(grant);
    await w.next(msg => msg.t === "granted");
  }
  const rec = (seq: number, prev: Uint8Array) => buildRecord({
    thread, epoch: 0, seq, prev,
    body: { item: `fixture-${seq}`, kind: "assistant_message", ts: seq, status: "completed", data: { text: "synthetic" } },
    writer: { deviceId: writer.device, signingSeed: writer.sign.seed },
    threadKey: { id: plan.key.key, key: plan.key.secret },
  });
  const a = rec(1, genesisHash()), b = rec(2, a.hash);
  for (const record of [a, b]) {
    w.send(record.envelope);
    await w.next(msg => msg.t === "appended");
  }
  const marker = signThreadDeleted(list, writer, thread, nonce, { epoch: 0, seq: 2, hash: b64u(b.hash) });
  const stale = signThreadDeleted(list, writer, thread, nonce, { epoch: 0, seq: 1, hash: b64u(a.hash) });
  const { digest } = verifyThreadDeleted(marker, { list });
  const status = { v: 0, t: "thread_delete_status", thread, digest };
  const query = { v: 0, t: "thread_deletions", id: b64u(new Uint8Array(16).fill(7)), after: 0 };
  const rejected = async (peer: Client, msg: unknown, code: string) => {
    peer.send(msg);
    expect(await peer.next(m => m.t === "error" || m.t === "rejected")).toMatchObject({ code });
  };

  await rejected(dev, marker, "device_required");
  await rejected(recovery, query, "recovery_only");
  await rejected(w, query, "not_client");
  await rejected(r, marker, "not_writer");
  await rejected(r, status, "not_writer");
  await rejected(w, { ...marker, extra: true }, "invalid");
  w.ws.send(JSON.stringify(marker).replace('{"v":0', '{"v":0,"v":0'));
  expect(await w.next(msg => msg.t === "error")).toMatchObject({ code: "invalid" });
  await rejected(w, stale, "head_mismatch");
  await rejected(w, status, "unknown_thread");

  r.send(query);
  expect(parseThreadDeletionsPage(await r.next(m => m.t === "thread_deletions_page"), query))
    .toMatchObject({ next: 0, head: 0, entries: [] });
  r.send({ v: 0, t: "sub", thread, epoch: 0, after: 0, meta: true });
  expect(await r.next(m => m.t === "rec")).toEqual({ ...a.envelope });
  expect(await r.next(m => m.t === "page_end")).toMatchObject({ more: true });
  w.send(marker);
  const pending = { v: 0, t: "thread_delete_state", thread, digest, state: "pending" };
  expect(await w.next(m => m.t === pending.t)).toEqual(pending);
  const page = parseThreadDeletionsPage(await r.next(m => m.t === "thread_deletions_page"), query);
  expect(page).toMatchObject({ next: 1, head: 1, entries: [marker] });
  expect(await r.next(m => m.t === "thread_deleted")).toEqual({ ...marker });
  releaseCatchUp();
  const purged = { ...pending, state: "purged" };
  let state;
  for (let attempt = 0; attempt < 20; attempt++) {
    w.send(status);
    state = await w.next(m => m.t === pending.t);
    if (state.state === "purged") break;
    await Bun.sleep(10);
  }
  expect(state).toEqual(purged);
  w.send(marker);
  expect(await w.next(m => m.t === pending.t)).toEqual(purged);
  await rejected(w, stale, "thread_deleted");
  r.send(status);
  expect(await r.next(m => m.t === pending.t)).toEqual(purged);
  await rejected(w, rec(3, b.hash).envelope, "thread_deleted");
  await rejected(w, grantFor(plan.grants, writer.device), "thread_deleted");
  await rejected(w, new FrameSender().build({
    thread, body: { kind: "heartbeat" }, key: { id: plan.key.key, key: plan.key.secret },
    author: { deviceId: writer.device, signingSeed: writer.sign.seed },
  }), "thread_deleted");
  const meta = buildMeta({
    thread, author: { deviceId: reader.device, signingSeed: reader.sign.seed },
    key: { id: plan.key.key, key: plan.key.secret },
    update: { field: "title", value: "synthetic", hlc: { dev: reader.device, wall: 1, n: 0 } },
  });
  await rejected(r, meta, "thread_deleted");
  await rejected(r, { v: 0, t: "meta_publish", thread, id: query.id, since: EMPTY_META_CURSOR,
    envelope: JSON.stringify(meta) }, "thread_deleted");
  const { items, end } = await r.collect({ v: 0, t: "grants", scope: thread }, "grants_end");
  expect(items).toEqual([]);
  expect(end).toMatchObject({ count: 0 });
  const fresh = await new Client(relay.port!).signed(account, freshReader.device, freshReader.sign.seed);
  await rejected(fresh, { v: 0, t: "sub", thread }, "thread_deleted");
  fresh.send(query);
  expect(parseThreadDeletionsPage(await fresh.next(m => m.t === "thread_deletions_page"), query)).toEqual(page);
  fresh.send({ v: 0, t: "sub", thread });
  expect(await fresh.next(m => m.t === "thread_deleted")).toEqual({ ...marker });
  const revoked = revokeEntry(list, deviceSigner(reader), writer.device, 4);
  expect(await r.append(revoked)).toMatchObject({ t: "dev_appended", seq: revoked.seq });
  list.append(revoked);
  fresh.send({ ...query, id: b64u(new Uint8Array(16).fill(8)) });
  const historical = await fresh.next(m => m.t === "thread_deletions_page");
  const [entry] = parseThreadDeletionsPage(historical, { ...query, id: String(historical.id) }).entries;
  expect(verifyThreadDeleted(entry, { list, source: "authenticated_journal" }).digest).toEqual(digest);
  expect(r.inbox.filter(m => m.t === "rec" || m.t === "page_end" || m.t === "thread_deletions_page")).toEqual([]);

  await relay.stop();
  const restartedStore = pg ? await testPostgresStore(pg.url) : new Store(dbPath);
  const restarted = serveRelay({ dbPath, hostname: "127.0.0.1" }, restartedStore);
  cleanup.push(restarted.stop);
  await restarted.ready;
  const resumed = await new Client(restarted.port!).signed(account, reader.device, reader.sign.seed);
  expect(await resumed.next(msg => msg.t === "welcome")).toHaveProperty("threadDelete", true);
  resumed.send(query);
  expect(parseThreadDeletionsPage(await resumed.next(m => m.t === "thread_deletions_page"), query)).toEqual(page);
});


test("ordinary account sockets leave thread deletion inactive", async () => {
  const { p } = await setup({}, true);
  expect(await p.next(msg => msg.t === "welcome")).not.toHaveProperty("threadDelete");
  p.send({ v: 0, t: "thread_deletions", id: b64u(new Uint8Array(16)), after: 0 });
  expect(await p.next(msg => msg.t === "error")).toMatchObject({ code: "unknown_type" });
});

test.each([true, false])("staging fixture deletion is scoped to test3 device authentication (fixed OTP: %s)", async stagingFixedOtp => {
  const auth = testAccountAuth("open");
  const r = await relay({ accountAuth: { ...auth.options, stagingFixedOtp } });
  await r.ready;
  const post = webRequests(r);
  for (const email of ["test1@bosun.test", "test3@bosun.test"]) {
    const keys = createAccount().keys;
    const phone = createDevice("client");
    const genesis = genesisEntry(keys, joinRequest(phone, keys.account), 1);
    const send = await post("/api/auth/email-otp/send-verification-otp", { email, type: "sign-in" });
    expect(send.ok).toBe(true);
    const cookie = sessionCookie(await post("/api/auth/sign-in/email-otp", {
      email, otp: stagingFixedOtp ? stagingOtp : auth.sent.get(email),
    }));
    expect((await post("/v0/accounts", genesis, { headers: { cookie } })).status).toBe(201);
    const client = await new Client(r.port!).signed(keys.account, phone.device, phone.sign.seed);
    const welcome = await client.next(msg => msg.t === "welcome");
    if (stagingFixedOtp && email === "test3@bosun.test") expect(welcome.threadDelete).toBe(true);
    else expect(welcome).not.toHaveProperty("threadDelete");
    const recovery = new Client(r.port!);
    await recovery.sendSignedAuth(keys.account, keys.account, keys.root.seed);
    expect(await recovery.next(msg => msg.t === "welcome")).not.toHaveProperty("threadDelete");
  }
});
