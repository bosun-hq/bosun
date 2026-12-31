import type { LimitClock } from "../thread-limit.ts";
// End-to-end fixture on real identity (#108): an account with one client, the machine and a peer machine on a
// signed device list stored in a real in-process relay (`startRelay`); bosund instances on a temp BOSUN_HOME; and a
// headless client that subscribes and verifies records (`openThreadRecord` + the protocol cursor) and signed frames
// (`openThreadFrame`) under thread keys it receives as grants, sends commands with `buildCommand` (checkpoint
// included), and verifies the sealed `command_result`s in its mailbox (§5.5). Used by bosund.e2e.test.ts and the
// opt-in live test.
import { mkdtempSync, realpathSync, rmSync } from "node:fs"; // no Bun-native temp dir helper
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type AccountKeys, accountKey, addEntry, buildCommand, buildGrant, committedAccountKey, createAccount, createDevice, type DeviceEntry, type DeviceIdentity, DeviceList,
  deviceSigner, entryHash, genesisEntry, joinRequest, keyActiveEntry, Keyring, type KeyMaterial, openCommand, openGrant, openThreadFrame, openThreadRecord, parseCommandEnvelope,
  threadIdOf,
} from "@bosun/identity";
import {
  b64u, CAPTURE_REF, type CommandResultBody, type FrameBody, type OpenedRecord, parseCommandResult, ProtocolError,
  type RecordBody, relayAuthResponse, resultCommandId, ThreadCursor,
} from "@bosun/protocol";
import { testFrameReplayStore } from "../../../../packages/identity/src/frame-replay.fixture.ts";
import { emailSignIn, sessionCookie, testAccountAuth, webRequests } from "../../../api/src/access-fixture.ts";
import { serveRelay, startRelay, type RelayOptions } from "../../../api/src/server.ts";
import { Store } from "../../../api/src/store.ts";
import { FakeRuntimeAdapter } from "../adapters/fake.ts";
import { Bosund, type BosundOptions } from "../bosund.ts";
import { bosunPaths, ensureHome } from "../config.ts";
import { type FileOperation, isFileOperation, resultFrameId } from "../files/results.ts";
import { SqliteEventLog } from "../eventlog.ts";
import { profilesEnforced } from "../profile-enforcement.ts";
import { MachineIdentity } from "../identity.ts";
import { type Project, StaticProjectRegistry } from "../projects.ts";
import { DaemonStore } from "../store.ts";
import type { AdapterFactory } from "../thread.ts";

export const TOKEN = "relay-test-token-5d1f";

export type TestClientErrorKind = "connection_closed" | "queue_timeout" | "receipt_timeout" | "wait_timeout";

export interface TestClientErrorDetails {
  commandId?: string;
  op?: string;
  elapsedMs?: number;
  timeoutMs?: number;
  closeCode?: number | null;
}

export class TestClientError extends Error {
  constructor(
    readonly kind: TestClientErrorKind,
    message: string,
    readonly details: TestClientErrorDetails = {},
  ) {
    super(message);
    this.name = "TestClientError";
  }
}

export interface CommandSendOptions {
  id?: string;
  as?: DeviceIdentity;
  list?: DeviceList;
  queueTimeoutMs?: number;
  failOnDisconnect?: boolean;
}

export interface ResultObserveOptions {
  timeoutMs?: number;
  /** Soft latency threshold: invokes `onDelayed` once without cancelling or resending the command. */
  softTimeoutMs?: number;
  onDelayed?: (elapsedMs: number) => void;
  failOnDisconnect?: boolean;
}

export interface CommandCallOptions {
  id?: string;
  list?: DeviceList;
  queueTimeoutMs?: number;
  resultTimeoutMs?: number;
  softResultTimeoutMs?: number;
  failOnDisconnect?: boolean;
  onQueued?: (elapsedMs: number) => void;
  onDelayed?: (elapsedMs: number) => void;
}

export async function until(cond: () => boolean, ms = 3000, what = "condition"): Promise<void> {
  const started = performance.now();
  while (!cond()) {
    const elapsedMs = Math.round(performance.now() - started);
    if (elapsedMs > ms) {
      throw new TestClientError("wait_timeout", `timeout waiting for ${what}`, { elapsedMs, timeoutMs: ms });
    }
    await Bun.sleep(2);
  }
}

type Msg = Record<string, unknown>;

/** A device on the relay: reader (verified projection per thread), command sender and result reader. */
export class TestClient {
  ws: WebSocket | null = null;
  readonly records = new Map<string, { seq: number; body: RecordBody }[]>();
  readonly cursors = new Map<string, ThreadCursor>();
  readonly firstFrameAt = new Map<string, number>();
  readonly frames = new Map<string, FrameBody[]>();
  readonly keyrings = new Map<string, Keyring>();
  readonly inbox: Msg[] = [];
  readonly alerts: string[] = [];
  /** Verified command results by the command id they answer. */
  readonly results = new Map<string, CommandResultBody>();
  readonly resultIds: string[] = [];
  readonly taskAcks: Msg[] = [];
  readonly replies = new Map<string, { id: string; body: Msg }[]>();
  private readonly acceptFrame = testFrameReplayStore();
  private readonly outstanding = new Map<string, string>();
  private wsClosed = false;
  private wsCloseCode: number | null = null;
  private n = 0;

  constructor(
    readonly keys: DeviceIdentity,
    private readonly port: () => number,
    private readonly machine: DeviceIdentity,
    /** This device's verified view of the device list. */
    public list: DeviceList,
    private readonly signedRelay = false,
  ) {}

  async connect(): Promise<void> {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) return;
    const endpoint = relayUrl(this.port());
    const ws = new WebSocket(endpoint);
    this.ws = ws;
    this.wsClosed = false;
    this.wsCloseCode = null;
    ws.onmessage = (e) => {
      const message = JSON.parse(String(e.data)) as Msg;
      if (this.signedRelay && message.t === "challenge") {
        ws.send(JSON.stringify(relayAuthResponse(message, endpoint, this.list.account, this.keys.device, this.keys.sign.seed)));
      } else this.receive(message);
    };
    ws.onclose = (e) => {
      if (this.ws === ws) {
        this.wsClosed = true;
        this.wsCloseCode = typeof e.code === "number" ? e.code : null;
      }
    };
    await new Promise<void>((resolve, reject) => {
      ws.onopen = () => resolve();
      ws.onerror = () => reject(new Error("client connect failed"));
    });
    const auth = this.signedRelay ? { account: this.list.account, mode: "device" } : { token: TOKEN };
    ws.send(JSON.stringify({ v: 0, t: "hello", device: this.keys.device, ...auth }));
    await until(() => this.inbox.some((m) => m.t === "mailbox_end"), 3000, "client mailbox_end");
    for (const thread of this.cursors.keys()) this.sub(thread);
  }

  disconnect(): void {
    this.wsClosed = true;
    this.ws?.close();
    this.ws = null;
    this.inbox.length = 0;
  }

  /** Publish a device-list entry this client signed (it must already be appended to `list`). */
  async publish(entry: DeviceEntry): Promise<void> {
    this.ws!.send(JSON.stringify(entry));
    await until(() => this.inbox.some((m) => m.t === "dev_appended" && m.seq === entry.seq), 3000, `dev ${entry.seq}`);
  }

  /** Fetch every grant addressed to this device and add the keys (§11.3). */
  async fetchGrants(): Promise<void> {
    const before = this.inbox.length;
    this.ws!.send(JSON.stringify({ v: 0, t: "grants" }));
    await until(() => this.inbox.slice(before).some((m) => m.t === "grants_end"), 3000, "grants_end");
  }

  /** Subscribe from our cursor (protocol §7). */
  sub(thread: string): void {
    if (!this.cursors.has(thread)) {
      this.cursors.set(thread, new ThreadCursor(0));
      this.records.set(thread, []);
      this.frames.set(thread, []);
    }
    const c = this.cursors.get(thread)!;
    this.ws?.send(JSON.stringify({ v: 0, t: "sub", thread, epoch: c.epoch, after: c.lastAppliedSeq }));
  }

  private receive(m: Msg): void {
    if (m.t === "rec") return this.onRecord(m);
    if (m.t === "frm") { void this.onFrame(m); return; }
    if (m.t === "cmd") return this.onResult(m);
    if (m.t === "grant") return this.onGrant(m);
    this.inbox.push(m);
  }

  private onGrant(m: Msg): void {
    try {
      const k = openGrant(m, { list: this.list, reader: this.keys });
      let ring = this.keyrings.get(k.scope);
      if (!ring) this.keyrings.set(k.scope, (ring = new Keyring(k.scope)));
      ring.add(k);
    } catch (e) {
      this.alerts.push(`grant:${e instanceof ProtocolError ? e.code : String(e)}`);
    }
  }

  private async onFrame(m: Msg): Promise<void> {
    const thread = String(m.thread);
    const ring = this.keyrings.get(thread);
    const list = this.frames.get(thread);
    const cursor = this.cursors.get(thread);
    const appliedKey = cursor && ring?.frameKey(cursor.epoch)?.key;
    if (!ring || !list || !cursor?.lastAppliedSeq || !appliedKey) return;
    try {
      const opened = await openThreadFrame(m, {
        list: this.list, keyring: ring, appliedEpoch: cursor.epoch, appliedKey, acceptFrame: this.acceptFrame,
      });
      list.push(opened.body);
      if (!this.firstFrameAt.has(thread)) this.firstFrameAt.set(thread, Date.now());
    } catch (e) {
      this.alerts.push(`frame:${e instanceof ProtocolError ? e.code : String(e)}`);
    }
  }

  /** A result must be from the command's target, verified against the list, and answer an outstanding command. */
  private onResult(m: Msg): void {
    try {
      const env = parseCommandEnvelope(m);
      if (env.from !== this.machine.device) throw new ProtocolError("invalid", "not from our machine");
      const { body } = openCommand(m, { list: this.list, me: this.keys });
      if (body.op === "task_ack" && this.keys.role === "machine") {
        this.list.acceptCheckpoint(body.ckpt);
        this.taskAcks.push(body);
        this.ws?.send(JSON.stringify({ v: 0, t: "ack", from: env.from, id: env.id }));
        return;
      }
      const replyTo = body.replyTo;
      const op = typeof replyTo === "string" && this.outstanding.get(replyTo);
      if (!op || typeof replyTo !== "string") throw new ProtocolError("invalid", "unexpected result");
      const request = { from: this.keys.device, to: this.machine.device, id: replyTo };
      // Only the Rust daemon knows the last one.
      const framed = isFileOperation(op) || op === "fs.readAttachment";
      if (framed || op === "read_ref" || op === CAPTURE_REF) this.list.acceptCheckpoint(body.ckpt);
      if (body.op === "result_frame") {
        if (!framed || typeof body.seq !== "number" || !Number.isSafeInteger(body.seq) || body.seq < 0 ||
            env.id !== resultFrameId(request, op as FileOperation, body.seq)) throw new ProtocolError("invalid", "frame id");
      } else {
        const result = parseCommandResult(body);
        if (env.id !== resultCommandId(request)) throw new ProtocolError("invalid", "result id");
        if (!this.results.has(replyTo)) {
          this.results.set(replyTo, result);
          this.resultIds.push(env.id);
        }
      }
      const replies = this.replies.get(replyTo) ?? [];
      replies.push({ id: env.id, body });
      this.replies.set(replyTo, replies);
      this.ws?.send(JSON.stringify({ v: 0, t: "ack", from: env.from, id: env.id }));
    } catch (e) {
      this.alerts.push(`result:${e instanceof ProtocolError ? e.code : String(e)}`);
    }
  }

  private onRecord(m: Msg): void {
    const thread = String(m.thread);
    const cursor = this.cursors.get(thread);
    const ring = this.keyrings.get(thread);
    if (!cursor) return;
    let opened: OpenedRecord;
    try {
      if (!ring) throw new ProtocolError("missing_key", "no grant yet");
      opened = openThreadRecord(m, { list: this.list, keyring: ring });
    } catch (e) {
      this.alerts.push(e instanceof ProtocolError ? e.code : String(e));
      return;
    }
    const decision = cursor.classify(opened.envelope);
    if (decision.action === "drop") return;
    if (decision.action === "enter_epoch") {
      if (!cursor.enterEpoch(opened).entered) {
        this.alerts.push("record_gap");
        return;
      }
    } else if (decision.action === "apply") {
      cursor.applied(opened.envelope.seq, opened.hash);
    } else {
      this.alerts.push(decision.action);
      return;
    }
    if (opened.supported) this.records.get(thread)!.push({ seq: opened.envelope.seq, body: opened.body });
  }

  /** Latest version of every item, in first-seen order. */
  items(thread: string): RecordBody[] {
    const latest = new Map<string, RecordBody>();
    for (const { body } of this.records.get(thread) ?? []) latest.set(body.item, body);
    return [...latest.values()];
  }

  latest(thread: string, pred: (b: RecordBody) => boolean): RecordBody | undefined {
    return this.items(thread).find(pred);
  }

  bodies(thread: string): RecordBody[] {
    return (this.records.get(thread) ?? []).map((r) => r.body);
  }

  async waitFor(thread: string, pred: (b: RecordBody) => boolean, what = "record", ms = 3000): Promise<RecordBody> {
    await until(() => this.items(thread).some(pred), ms, what);
    return this.latest(thread, pred)!;
  }

  private connectionLost(): boolean {
    return this.wsClosed || !this.ws || this.ws.readyState === WebSocket.CLOSING || this.ws.readyState === WebSocket.CLOSED;
  }

  /** Wait for the verified result of command `id`, distinguishing delay, connection loss and true timeout. */
  async observeResult(
    id: string,
    opts: ResultObserveOptions = {},
  ): Promise<{ result: CommandResultBody; elapsedMs: number; delayed: boolean }> {
    const timeoutMs = opts.timeoutMs ?? 3000;
    const softTimeoutMs = opts.softTimeoutMs;
    const failOnDisconnect = opts.failOnDisconnect ?? false;
    const op = this.outstanding.get(id);
    const started = performance.now();
    let delayed = false;
    while (!this.results.has(id)) {
      const elapsedMs = Math.round(performance.now() - started);
      if (softTimeoutMs !== undefined && !delayed && elapsedMs >= softTimeoutMs) {
        delayed = true;
        opts.onDelayed?.(elapsedMs);
      }
      if (failOnDisconnect && this.connectionLost()) {
        throw new TestClientError("connection_closed", `connection closed waiting for result of ${id}`, {
          commandId: id, ...(op && { op }), elapsedMs, timeoutMs, closeCode: this.wsCloseCode,
        });
      }
      if (elapsedMs >= timeoutMs) {
        throw new TestClientError("receipt_timeout", `timeout waiting for result of ${id}`, {
          commandId: id, ...(op && { op }), elapsedMs, timeoutMs,
        });
      }
      await Bun.sleep(2);
    }
    const elapsedMs = Math.round(performance.now() - started);
    if (softTimeoutMs !== undefined && !delayed && elapsedMs >= softTimeoutMs) {
      delayed = true;
      opts.onDelayed?.(elapsedMs);
    }
    return { result: this.results.get(id)!, elapsedMs, delayed };
  }

  /** Wait for the verified result of command `id`. */
  async result(id: string, ms = 3000): Promise<CommandResultBody> {
    return (await this.observeResult(id, { timeoutMs: ms })).result;
  }

  /** Send a command and wait for its result. Default timeout stays 3000ms for deterministic unit/mock tests. */
  async call(body: Record<string, unknown>, opts: CommandCallOptions = {}): Promise<CommandResultBody & { id: string }> {
    const started = performance.now();
    const id = await this.command(body, opts);
    opts.onQueued?.(Math.round(performance.now() - started));
    const { result } = await this.observeResult(id, {
      ...(opts.resultTimeoutMs !== undefined && { timeoutMs: opts.resultTimeoutMs }),
      ...(opts.softResultTimeoutMs !== undefined && { softTimeoutMs: opts.softResultTimeoutMs }),
      ...(opts.failOnDisconnect !== undefined && { failOnDisconnect: opts.failOnDisconnect }),
      ...(opts.onDelayed && { onDelayed: opts.onDelayed }),
    });
    return { ...result, id };
  }

  /**
   * Seal, sign (with our checkpoint) and send one command; resolves once the relay queued it.
   * `as`: sign with another device's key under our id (a forgery); `list`: build from another view of the list.
   */
  async command(body: Record<string, unknown>, opts: CommandSendOptions = {}): Promise<string> {
    const id = opts.id ?? `cmd_${this.keys.device.slice(4, 10)}_${++this.n}_${Date.now()}`;
    const op = String(body.op);
    const failOnDisconnect = opts.failOnDisconnect ?? false;
    if (failOnDisconnect && this.connectionLost()) {
      throw new TestClientError("connection_closed", `connection closed before sending ${id}`, {
        commandId: id, op, elapsedMs: 0, timeoutMs: opts.queueTimeoutMs ?? 3000, closeCode: this.wsCloseCode,
      });
    }
    const from = opts.as ? { ...opts.as, device: this.keys.device } : this.keys;
    const env = buildCommand({ list: opts.list ?? this.list, from, to: this.machine.device, id, body: body as { op: string } });
    this.outstanding.set(id, op);
    this.ws!.send(JSON.stringify(env));
    const queueTimeoutMs = opts.queueTimeoutMs ?? 3000;
    const started = performance.now();
    while (!this.inbox.some((m) => m.t === "queued" && m.id === id)) {
      const elapsedMs = Math.round(performance.now() - started);
      if (failOnDisconnect && this.connectionLost()) {
        throw new TestClientError("connection_closed", `connection closed waiting for queued of ${id}`, {
          commandId: id, op, elapsedMs, timeoutMs: queueTimeoutMs, closeCode: this.wsCloseCode,
        });
      }
      if (elapsedMs >= queueTimeoutMs) {
        throw new TestClientError("queue_timeout", `timeout waiting for queued`, {
          commandId: id, op, elapsedMs, timeoutMs: queueTimeoutMs,
        });
      }
      await Bun.sleep(2);
    }
    return id;
  }
}

export interface Fixture {
  dir: string;
  relay: ReturnType<typeof startRelay>;
  account: string;
  accountMaterial: KeyMaterial;
  machine: DeviceIdentity;
  peer: DeviceIdentity;
  client: TestClient;
  logs: string[];
  adapters: FakeRuntimeAdapter[];
  /** Registered project `prj_test` → the fixture directory. */
  project: Project;
  /** Start a bosund on the fixture's state.db (call again after `stop` to restart it). */
  bosund(opts?: { machine?: DeviceIdentity; projects?: BosundOptions["projects"]; openAdapter?: AdapterFactory; heartbeatMs?: number; maxRecordBytes?: number; waitForSync?: boolean; waitForDrain?: boolean; limitClock?: LimitClock; github?: BosundOptions["github"]; prCheckoutFixtureRunner?: BosundOptions["prCheckoutFixtureRunner"]; taskMcp?: BosundOptions["taskMcp"]; now?: () => number; appendTimeoutMs?: number; secretTestOptions?: BosundOptions["secretTestOptions"]; blobFetch?: BosundOptions["blobFetch"]; snapshotProofs?: BosundOptions["snapshotProofs"]; discovery?: BosundOptions["discovery"]; runtimeUpdates?: BosundOptions["runtimeUpdates"]; mcpRegistrations?: BosundOptions["mcpRegistrations"]; developmentPorts?: boolean; terminalAccess?: BosundOptions["terminalAccess"]; nativeHistoryEnv?: BosundOptions["nativeHistoryEnv"]; nativeHistoryEnabled?: boolean; artifactBlobs?: BosundOptions["artifactBlobs"]; isThreadArchived?: BosundOptions["isThreadArchived"]; artifactIpc?: boolean; onRelayReady?: BosundOptions["onRelayReady"]; nativeProfiles?: BosundOptions["nativeProfiles"]; taskOrchestration?: BosundOptions["taskOrchestration"]; processProof?: BosundOptions["processProof"] }): Promise<{ bosund: Bosund; store: DaemonStore; identity: MachineIdentity }>;
  /** A thread id committing to the machine (§11.3) and the nonce it commits with. */
  newThread(): { thread: string; nonce: string };
  /** `thread_create` on `prj_test`, then wait for the key grant and subscribe. Returns the thread id. */
  createThread(runtime?: string, extra?: Record<string, unknown>): Promise<string>;
  /** Wait until the client holds the key of `thread`, then subscribe. */
  follow(thread: string): Promise<void>;
  /** `changed`: options that the deployment has from now on. */
  restartRelay(duringOutage?: () => Promise<void>, changed?: Partial<RelayOptions>): Promise<void>;
  cleanup(): Promise<void>;
}

export function relayUrl(port: number): string {
  return `ws://127.0.0.1:${port}/ws`;
}

export function fixtureStore(home: string): DaemonStore {
  const paths = bosunPaths(home);
  ensureHome(paths);
  return new DaemonStore(new SqliteEventLog(paths.stateDb));
}

const json = <T>(v: T): T => JSON.parse(JSON.stringify(v));

export interface FixtureIdentities { account: AccountKeys; client: DeviceIdentity; machine: DeviceIdentity; peer: DeviceIdentity }

export async function fixture({ signedRelay = false, activatedAccountKey = false, blobs, websites, metaPrune, metaLimits, pageSize, push, port: relayPort, deletionFixture, observeFrame, relayTransport, secondClient, loopback = true, identities, hostname, onListen }: {
  secondClient?: boolean;
  /** Match the clients' IPv4 loopback address so a wildcard listener cannot share their port. */
  loopback?: boolean;
  deletionFixture?: true; observeFrame?: RelayOptions["observeFrame"]; relayTransport?: NonNullable<RelayOptions["relayTransport"]>;
  /** Fixed identities, so that a daemon on another machine can derive the same account and device keys. */
  identities?: FixtureIdentities;
  /** The relay's listen address; `onListen` makes it reachable on this machine's loopback, where the daemons connect. */
  hostname?: string; onListen?: (port: number) => Promise<() => Promise<void>>;
  signedRelay?: boolean; activatedAccountKey?: boolean; pageSize?: number; push?: NonNullable<RelayOptions["push"]>; port?: number; blobs?: Parameters<typeof startRelay>[0]["blobs"]; websites?: RelayOptions["websites"];
  metaPrune?: boolean;
  metaLimits?: Parameters<typeof startRelay>[0]["metaLimits"];
} = {}): Promise<Fixture> {
  if (deletionFixture && !signedRelay) throw new Error("Deletion fixtures require signed devices");
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "bosun-e2e-"));
  const relayDb = join(dir, "relay.db");
  const auth = testAccountAuth();
  const relayOptions = { dbPath: relayDb, ...(relayPort !== undefined && { port: relayPort }), ...(pageSize !== undefined && { pageSize }),
    ...(deletionFixture || loopback ? { hostname: "127.0.0.1" } : {}),
    ...(deletionFixture ? {} : signedRelay ? { accountAuth: auth.options } : { devToken: TOKEN }),
    ...(blobs && { blobs }), ...(websites && { websites }), ...(push && { push }), ...(observeFrame && { observeFrame }), ...(relayTransport && { relayTransport }), ...(hostname !== undefined && { hostname }),
    ...(metaPrune !== undefined && { metaPrune }), ...(metaLimits && { metaLimits }) };
  const openRelay = (options: RelayOptions) => {
    if (!deletionFixture) return startRelay(options);
    const store = new Store(relayDb);
    try { return { ...serveRelay(options, store, undefined, "loopback-fixture"), store }; }
    catch (error) { store.close(); throw error; }
  };
  // The listener binds before account storage is ready. Until then even the first OTP request can receive 503.
  const startReadyRelay = async (options: RelayOptions) => {
    const next = openRelay(options);
    try { await next.ready; return next; }
    catch (error) { await next.stop().catch(() => {}); throw error; }
  };
  let relay: ReturnType<typeof openRelay>;
  try { relay = await startReadyRelay(relayOptions); }
  catch (error) { rmSync(dir, { recursive: true, force: true }); throw error; }
  const port = relay.port!;
  const unlisten = await onListen?.(port);
  const account = identities?.account ?? createAccount().keys;
  const machine = identities?.machine ?? createDevice("machine");
  const clientKeys = identities?.client ?? createDevice("client");
  // A second machine on the device list: it may send commands, but never client ops (not_client).
  const peer = identities?.peer ?? createDevice(secondClient ? "client" : "machine");
  const list = new DeviceList(account.account);
  const client = new TestClient(clientKeys, () => port, machine, list, signedRelay);
  const genesis = genesisEntry(account, joinRequest(clientKeys, account.account), 1);
  if (deletionFixture) {
    const db = relay.store;
    db.db.run('INSERT INTO relay_accounts ("accountId", "userId", "createdAt") VALUES (?, ?, 0)', [account.account, "fixture"]);
    await db.devAppend(account.account, genesis.seq, entryHash(genesis), JSON.stringify(genesis), 1);
  } else if (signedRelay) {
    const request = webRequests(relay);
    const cookie = sessionCookie(await emailSignIn(request, auth.sent, "integration@example.test"));
    const registered = await request("/v0/accounts", genesis, { headers: { cookie } });
    if (registered.status !== 201) throw new Error(`Registration failed: ${registered.status}`);
  }
  await client.connect();
  const entries: DeviceEntry[] = signedRelay ? [] : [genesis];
  list.append(genesis);
  const acct = accountKey({ list, author: clientKeys, at: 2 });
  list.append(json(acct.entry));
  entries.push(acct.entry);
  for (const [i, m] of [machine, peer].entries()) {
    const e = addEntry(list, deviceSigner(clientKeys), joinRequest(m, account.account), 3 + i);
    list.append(json(e));
    entries.push(e);
  }
  for (const e of entries) await client.publish(e);

  if (activatedAccountKey) {
    const material = committedAccountKey(account.account, acct.material);
    const recipients = [clientKeys, machine, peer].map(device => ({ id: device.device, box: device.box.publicKey }));
    recipients.push({ id: account.account, box: account.rbox.publicKey });
    for (const recipient of recipients) {
      client.ws!.send(JSON.stringify(buildGrant(material, recipient, clientKeys, list)));
      await until(() => client.inbox.some(m => m.t === "granted" && m.to === recipient.id), 3000, "account grant");
    }
    const activation = keyActiveEntry(list, deviceSigner(clientKeys), material.key, 5);
    list.append(activation);
    await client.publish(activation);
  }

  const project: Project = { id: "prj_test", path: dir };
  const logs: string[] = [];
  const adapters: FakeRuntimeAdapter[] = [];
  const running: { bosund: Bosund; store: DaemonStore }[] = [];
  const fakeFactory: AdapterFactory = async (_info, config) => {
    const a = await FakeRuntimeAdapter.open(config);
    adapters.push(a);
    return a;
  };

  const f: Fixture = {
    dir,
    get relay() { return relay; },
    account: account.account,
    accountMaterial: acct.material,
    machine,
    peer,
    client,
    logs,
    adapters,
    project,
    newThread() {
      const nonce = b64u(crypto.getRandomValues(new Uint8Array(16)));
      return { thread: threadIdOf({ account: account.account, writer: machine.device, nonce }), nonce };
    },
    async follow(thread) {
      await until(() => client.keyrings.has(thread), 3000, "thread key grant");
      client.sub(thread);
    },
    async createThread(runtime = "fake", extra = {}) {
      const { thread, nonce } = f.newThread();
      // As a current client does, a DSH thread is created with its signed execution profile unless the test names one.
      const profile = profilesEnforced() && runtime === "dsh" && !Object.hasOwn(extra, "profile") ? { profile: "dsh_native_default" } : {};
      const r = await client.call({ op: "thread_create", thread, nonce, project: project.id, runtime, mode: "approval_required", ...profile, ...extra });
      if (r.outcome !== "accepted") throw new Error(`thread_create ${r.outcome}:${r.reason}`);
      await f.follow(thread);
      return thread;
    },
    async bosund(opts = {}) {
      const device = opts.machine ?? machine;
      const home = device.device === machine.device ? dir : join(dir, device.device);
      const store = fixtureStore(home);
      // Rebuilt from state.db on every start: list, fork evidence and thread keys survive restarts.
      const identity = new MachineIdentity(device, account.account, store.log.db);
      const bosund = new Bosund({
        ...(opts.limitClock && { limitClock: opts.limitClock }),
        ...(opts.processProof && { processProof: opts.processProof }),
        home, store, identity, openAdapter: opts.openAdapter ?? fakeFactory, projects: opts.projects ?? new StaticProjectRegistry([project]),
        ...(opts.maxRecordBytes !== undefined ? { maxRecordBytes: opts.maxRecordBytes } : {}),
        ...(opts.github && { github: opts.github }),
        ...(opts.prCheckoutFixtureRunner && { prCheckoutFixtureRunner: opts.prCheckoutFixtureRunner }),
        ...(opts.taskMcp && { taskMcp: opts.taskMcp }),
        ...(opts.now && { now: opts.now }),
        ...(opts.appendTimeoutMs !== undefined && { appendTimeoutMs: opts.appendTimeoutMs }),
        ...(deletionFixture && { threadDeletionFixture: true }),
        ...(opts.blobFetch && { blobFetch: opts.blobFetch }),
        ...(opts.snapshotProofs && { snapshotProofs: opts.snapshotProofs }),
        ...(opts.discovery && { discovery: opts.discovery }),
        ...(opts.runtimeUpdates && { runtimeUpdates: opts.runtimeUpdates }),
        ...(opts.developmentPorts && { developmentPorts: true }),
        ...(opts.terminalAccess && {
          terminalAccess: opts.terminalAccess,
          terminalFixtureAccount: { homedir: home, shell: "/bin/sh", username: "terminal-fixture" },
        }),
        ...(opts.mcpRegistrations && { mcpRegistrations: opts.mcpRegistrations }),
        ...(opts.nativeHistoryEnv && { nativeHistoryEnv: opts.nativeHistoryEnv, nativeHistoryEnabled: opts.nativeHistoryEnabled }),
        ...(opts.artifactBlobs && { artifactBlobs: opts.artifactBlobs }),
        ...(opts.isThreadArchived && { isThreadArchived: opts.isThreadArchived }),
        ...(opts.artifactIpc !== undefined && { artifactIpc: opts.artifactIpc }),
        ...(opts.onRelayReady && { onRelayReady: opts.onRelayReady }),
        ...(opts.nativeProfiles !== undefined && { nativeProfiles: opts.nativeProfiles }),
        ...(opts.taskOrchestration && { taskOrchestration: opts.taskOrchestration }),
        relay: { url: relayUrl(port), ...(!signedRelay ? { token: TOKEN } : {}) },
        log: (line) => logs.push(line),
        heartbeatMs: opts.heartbeatMs ?? 0,
        ...(opts.secretTestOptions ? { secretTestOptions: opts.secretTestOptions } : {}),
        relayBackoff: { minDelayMs: 20, maxDelayMs: 100 },
      });
      const synced = logs.filter((l) => l.startsWith("device list synced")).length;
      const drained = logs.filter((l) => l.startsWith("mailbox drained")).length;
      await bosund.start();
      running.push({ bosund, store });
      // The first thing a session does is sync the device list from the relay.
      if (opts.waitForSync !== false) await until(() => logs.filter((l) => l.startsWith("device list synced")).length > synced, 3000, "device list sync");
      if (opts.waitForDrain) await until(() => logs.filter((l) => l.startsWith("mailbox drained")).length > drained, 3000, "mailbox drained");
      return { bosund, store, identity };
    },
    async restartRelay(duringOutage, changed) {
      if (changed) Object.assign(relayOptions, changed);
      await relay.stop();
      try {
        await duringOutage?.();
      } finally {
        relay = await startReadyRelay({ ...relayOptions, port });
      }
    },
    async cleanup() {
      client.disconnect();
      for (const r of running) {
        await r.bosund.stop().catch(() => {});
        try { r.store.close(); } catch {}
      }
      try { await relay.stop(); } catch {}
      await unlisten?.();
      rmSync(dir, { recursive: true, force: true });
    },
  };
  return f;
}
