import { afterEach, expect, test } from "bun:test";
import { ed25519Verify } from "@bosun/crypto";
import {
  addEntry, createAccount, createDevice, DeviceList, deviceSigner, genesisEntry, joinRequest, newThread, revokeEntry,
  signThreadDeleted, threadKey, type ThreadDeleted,
} from "@bosun/identity";
import { b64u, fromB64u, relayAuthDigest } from "@bosun/protocol";
import { LiveSession } from "../../apps/client/src/data/live-session";
import { RecordProjection, type DeletionCommit, type ProjectionStore } from "../../apps/client/src/data/record-projection";
import { ClientIdentity } from "../../apps/client/src/identity";
import { RelayConnection, type RelayMessage } from "../../apps/client/src/net/relay-connection";
import type { RelayIssueCode } from "../../apps/client/src/net/relay-pages";

const origin = "ws://127.0.0.1:8123";
const zero = b64u(new Uint8Array(32));
const otherHash = b64u(new Uint8Array(32).fill(1));
const cleanup: (() => void)[] = [];
afterEach(() => { for (const stop of cleanup.splice(0).reverse()) stop(); });

async function until(condition: () => unknown, label: string): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (!condition()) {
    if (Date.now() >= deadline) throw new Error("Timed out waiting for " + label);
    await Bun.sleep(1);
  }
}

class Socket {
  readyState: number = WebSocket.OPEN;
  bufferedAmount = 0;
  readonly sent: RelayMessage[] = [];
  onopen?: () => void;
  onmessage?: (event: { data: string }) => void;
  onclose?: (event: { code: number }) => void;

  constructor(private readonly onSend: (socket: Socket, message: RelayMessage) => void) {}

  send(text: string): void {
    const message = JSON.parse(text) as RelayMessage;
    this.sent.push(message);
    queueMicrotask(() => {
      if (this.readyState === WebSocket.OPEN) this.onSend(this, message);
    });
  }

  receive(message: unknown): void {
    if (this.readyState === WebSocket.OPEN) this.onmessage?.({ data: JSON.stringify(message) });
  }

  close(code: number): void {
    this.readyState = WebSocket.CLOSED;
    this.onclose?.({ code });
  }

  requests() { return this.sent.filter(message => message.t === "thread_deletions"); }
  page(entries: ThreadDeleted[], head: number, query = this.requests().at(-1)!) {
    const { id, after } = query;
    this.receive({ v: 0, t: "thread_deletions_page", id, after, next: Number(after) + entries.length, head, entries });
  }
}

class Cache implements ProjectionStore {
  position = 0;
  loseCommitReply = false;
  tombstones = new Map<string, string>();
  commits: DeletionCommit[] = [];
  headers = new Map<string, unknown>();
  cursors = new Map<string, unknown[]>();

  async threadDeletionState() {
    return { after: this.position, tombstones: [...this.tombstones].map(([thread, digest]) => ({ thread, digest })) };
  }

  async commitThreadDeletions(_account: string, commit: DeletionCommit) {
    expect(commit.after).toBe(this.position);
    this.commits.push(commit);
    for (const { marker: { thread }, digest } of commit.entries) {
      this.tombstones.set(thread, digest);
      this.headers.delete(thread);
      this.cursors.delete(thread);
    }
    this.position = commit.next;
    if (this.loseCommitReply) {
      this.loseCommitReply = false;
      throw new Error("Synthetic loss of the native acknowledgment");
    }
  }

  async applyProjection() { throw new Error("Unexpected projection write"); }
  async listThreads() { return [...this.headers.values()]; }
  async threadState(thread: string) { return { cursors: this.cursors.get(thread) ?? [] }; }
  async timeline() { return []; }
  async timelineAfter() { return []; }
  async timelineAround() { return null; }
  async search() { return []; }
  async searchThread() { return []; }
}

async function fixture({ legacy = false, welcome = true }: { legacy?: boolean; welcome?: unknown } = {}) {
  const { keys } = createAccount();
  const account = keys.account;
  const reader = createDevice("client");
  const writer = createDevice("machine");
  const list = new DeviceList(account);
  list.append(genesisEntry(keys, joinRequest(reader, account), 1));
  list.append(addEntry(list, deviceSigner(reader), joinRequest(writer, account), 2));
  const marker = (hash = zero) => {
    const { thread, nonce } = newThread(account, writer.device);
    return signThreadDeleted(list, writer, thread, nonce, { epoch: 0, seq: 1, hash });
  };
  const slots = new Map([["device-signing-key", b64u(reader.sign.seed)], ["device-encryption-key", b64u(reader.box.secretKey)]]);
  let saved: string | null = null;
  const loadIdentity = () => ClientIdentity.load({
    devJoin: { enabled: true, account },
    secureStore: {
      async get(key) { return slots.get(key) ?? null; },
      async set(key, value) { slots.set(key, value); },
    },
    localStore: {
      async getSetting() { return saved; },
      async setSetting(_account, _key, value) { saved = value; },
      async acceptFrame() { throw new Error("Unexpected frame"); },
    },
  });
  const store = new Cache();
  const sockets: Socket[] = [];
  const issues: RelayIssueCode[] = [];
  const retired: string[] = [];
  const welcomeSeen: string[] = [];
  const openSocket = () => {
    const challenge = { nonce: zero, relay: origin, at: Date.now() };
    const ws = new Socket((sock, msg) => {
      const greet = () => sock.receive({ v: 0, t: "welcome", online: [], device: reader.device, threadDelete: welcome });
      if (msg.t === "hello") {
        if (legacy) greet();
        else {
          expect(msg).toMatchObject({ mode: "device", account, device: reader.device });
          sock.receive({ v: 0, t: "challenge", ...challenge });
        }
      } else if (msg.t === "auth") {
        expect(ed25519Verify(reader.sign.publicKey, relayAuthDigest(account, reader.device, challenge, "device"), fromB64u(String(msg.sig)))).toBe(true);
        greet();
      } else if (msg.t === "devs") {
        const after = Number(msg.after ?? 0);
        const entries = list.entries.slice(after);
        for (const entry of entries) sock.receive(entry);
        const { seq, hash } = list.checkpoint();
        sock.receive({ v: 0, t: "devs_end", account, after, next: seq, more: false, count: entries.length, head: { seq, hash } });
      }
    });
    sockets.push(ws);
    queueMicrotask(() => ws.onopen?.());
    return ws as unknown as WebSocket;
  };

  const makeConnection = async () => {
    const projection = new RecordProjection(store);
    const identity = await loadIdentity();
    const forget = (threads: readonly string[]) => {
      for (const thread of threads) identity.retireThreadKeys(thread);
    };
    const connection = new RelayConnection({
      url: origin, allowInsecureLoopback: true, ...(legacy && { token: "fixture" }),
      identity, projection: {
        cursor: thread => projection.cursor(thread),
        threads: () => projection.threads(),
        thread: thread => projection.thread(thread),
        subscribe: listener => projection.subscribe(listener),
        verifyRecord: () => { throw new Error("Unexpected record verification"); },
        applyRecord: () => { throw new Error("Unexpected record apply"); },
        applyFrame: () => { throw new Error("Unexpected frame apply"); },
        clearFrames: () => projection.clearFrames(),
      },
      deletions: {
        cursor: () => projection.deletionCursor(account, forget),
        isDeleted: thread => projection.isDeleted(thread),
        apply: (after, next, markers) => projection.applyDeletions(account, after, next, markers,
          (...args) => identity.verifyThreadDeletion(...args), forget),
      },
      openSocket,
      onIssue: issue => issues.push(issue.code),
      onMessage: msg => { if (msg.t === "welcome") welcomeSeen.push(msg.t); },
      minRetryMs: 5, maxRetryMs: 5, random: () => 0,
    });
    connection.subscribe(event => { if (event.type === "thread-deleted") retired.push(event.threadId); });
    cleanup.push(() => connection.stop());
    return { connection, projection, identity };
  };

  const cache = (entry: ThreadDeleted, headHash = entry.head.hash) => {
    const { thread } = entry;
    store.headers.set(thread, { id: thread, machineId: writer.device, projectId: null, header: {}, unread: 0, pinned: false, archived: false });
    store.cursors.set(thread, [{ epoch: 0, seq: 1, headHash }]);
  };

  const socket = async (index: number, requests = 1) => {
    await until(() => (sockets[index]?.requests().length ?? -1) >= requests, "deletion request");
    return sockets[index]!;
  };

  return { marker, store, cache, list, writer, reader, makeConnection, loadIdentity, openSocket, socket, issues, retired, welcomeSeen };
}

test("verified deletion replay gates commands, resumes at the committed position, and suppresses late traffic after restart", async () => {
  const f = await fixture();
  const first = f.marker();
  const second = f.marker();
  f.cache(first);
  f.cache(second);
  const { connection } = await f.makeConnection();
  connection.follow(first.thread);
  connection.follow(second.thread);
  connection.start();

  const one = await f.socket(0);
  expect(one.requests()[0]).toMatchObject({ after: 0 });
  expect(one.sent.some(msg => msg.t === "sub")).toBe(false);
  expect(f.welcomeSeen).toEqual([]);
  expect(connection.supportsThreadDeletion()).toBe(false);
  expect(connection.send({ v: 0, t: "cmd" })).toBe(false);
  one.page([first], 2);
  await f.socket(0, 2);
  expect(one.requests()[1]).toMatchObject({ id: one.requests()[0]!.id, after: 1 });
  expect(f.retired).toEqual([first.thread]);
  one.close(1006);

  const two = await f.socket(1);
  expect(two.requests()[0]).toMatchObject({ after: 1 });
  expect(two.requests()[0]!.id).not.toBe(one.requests()[0]!.id);
  two.page([second], 2);
  await until(() => connection.supportsThreadDeletion(), "deletion replay handoff");
  expect(two.sent.filter(msg => msg.t === "sub")).toEqual([]);
  expect((await connection.threads()).map(thread => thread.id)).toEqual([]);
  expect(f.retired).toEqual([first.thread, second.thread]);
  expect(connection.send({ v: 0, t: "cmd" })).toBe(true);
  connection.stop();

  const fresh = await f.makeConnection();
  fresh.connection.follow(first.thread);
  fresh.connection.start();
  const three = await f.socket(2);
  expect(three.requests()[0]).toMatchObject({ after: 2 });
  three.page([], 2);
  await until(() => fresh.connection.supportsThreadDeletion(), "restarted deletion replay handoff");
  three.receive({ v: 0, t: "rec", thread: first.thread, epoch: 0, seq: 1, prev: zero });
  three.receive(first);
  expect(fresh.projection.isDeleted(first.thread)).toBe(true);
  await expect(fresh.connection.thread(first.thread)).rejects.toMatchObject({ code: "thread_deleted" });
  expect(await fresh.projection.timeline(first.thread, 20)).toEqual([]);
  expect(three.sent.filter(msg => msg.t === "sub")).toEqual([]);
  expect(f.issues).toEqual([]);
});

test("a page with a mismatched local final head or signature erases none of its entries", async () => {
  const f = await fixture();
  const first = f.marker();
  const second = f.marker();
  const third = f.marker();
  f.cache(first);
  f.cache(second, otherHash);
  const { connection } = await f.makeConnection();
  connection.start();
  const one = await f.socket(0);
  one.page([first, second], 2);
  const two = await f.socket(1);
  expect(two.requests()[0]).toMatchObject({ after: 0 });
  two.page([first, { ...third, sig: second.sig }], 2);
  const three = await f.socket(2);
  expect(three.requests()[0]).toMatchObject({ after: 0 });
  expect(f.store.commits).toEqual([]);
  expect(f.retired).toEqual([]);
  expect(f.store.headers.has(first.thread)).toBe(true);
  expect(f.issues).toEqual(["deletion_recovery", "deletion_recovery"]);
});

test("reconnect retires an in-memory projection after the native commit reply was lost", async () => {
  const f = await fixture();
  const marker = f.marker();
  f.cache(marker);
  const { connection } = await f.makeConnection();
  expect((await connection.thread(marker.thread)).summary.id).toBe(marker.thread);
  connection.start();
  const one = await f.socket(0);
  f.store.loseCommitReply = true;
  one.page([marker], 1);
  const two = await f.socket(1);
  expect(two.requests()[0]).toMatchObject({ after: 1 });
  expect(f.retired).toEqual([marker.thread]);
  await expect(connection.thread(marker.thread)).rejects.toMatchObject({ code: "thread_deleted" });
  two.page([], 1);
  await until(() => connection.supportsThreadDeletion(), "recovered deletion cursor");
  expect(f.store.commits).toHaveLength(1);
});

test("only authenticated journal replay admits a new marker from a revoked writer without a thread key", async () => {
  const f = await fixture();
  const historical = f.marker();
  f.list.append(revokeEntry(f.list, deviceSigner(f.reader), f.writer.device, 3));
  const { connection, identity } = await f.makeConnection();
  connection.start();
  const one = await f.socket(0);
  expect(() => identity.recordContext(historical.thread)).toThrow();
  await expect(identity.verifyThreadDeletion(historical, false)).rejects.toMatchObject({ code: "revoked_device" });
  one.page([historical], 1);
  await until(() => connection.supportsThreadDeletion(), "verified historical marker");
  one.receive(historical);
  expect(f.store.position).toBe(1);
  expect(f.retired).toEqual([historical.thread]);
  expect(f.issues).toEqual([]);
});

test("a subscribed standalone marker retires locally before its ordered page, which advances the cursor once", async () => {
  const f = await fixture();
  const first = f.marker();
  f.cache(first);
  const { connection } = await f.makeConnection();
  connection.follow(first.thread);
  connection.start();
  const one = await f.socket(0);
  one.page([], 0);
  await until(() => one.sent.some(msg => msg.t === "sub"), "thread subscription");
  one.receive({ v: 0, t: "error", thread: first.thread, code: "unknown_thread" });
  expect(f.store.headers.has(first.thread)).toBe(true);
  one.receive(first);
  await until(() => f.retired.length === 1, "verified standalone marker");
  expect(f.store.position).toBe(0);
  one.page([first], 1);
  await until(() => f.store.position === 1, "journal entry for the same marker");
  expect(f.retired).toEqual([first.thread]);
  expect(f.store.commits).toHaveLength(2);
  one.page([], 0);
  await f.socket(1);
  expect(f.issues).toEqual(["deletion_recovery"]);
  expect(f.store.position).toBe(1);
});

test("legacy sockets and nonliteral welcome capabilities leave existing reads enabled without deletion replay", async () => {
  for (const options of [{ legacy: true }, { welcome: "true" }]) {
    const f = await fixture(options);
    const { connection } = await f.makeConnection();
    const marker = f.marker();
    f.cache(marker);
    connection.start();
    const one = await f.socket(0, 0);
    await until(() => connection.connection() === "connected", "legacy readiness");
    expect(one.requests()).toEqual([]);
    expect(connection.supportsThreadDeletion()).toBe(false);
    one.receive(marker);
    expect((await connection.threads()).map(thread => thread.id)).toEqual([marker.thread]);
    expect(f.retired).toEqual([]);
  }
});

test("LiveSession retires a missed thread before accepting its lingering grant and exposes only synchronized capability", async () => {
  const f = await fixture();
  const identity = await f.loadIdentity();
  const plan = threadKey({ list: f.list, writer: f.writer });
  const { thread, nonce } = plan.thread;
  const marker = signThreadDeleted(f.list, f.writer, thread, nonce, { epoch: 0, seq: 1, hash: zero });
  const oldGrant = plan.grants.find(grant => grant.to === f.reader.device)!;
  f.cache(marker);
  const live = new LiveSession({ identity, store: f.store, url: origin, allowInsecureLoopback: true, openSocket: f.openSocket });
  cleanup.push(() => live.stop());
  const retired: string[] = [];
  const stop = live.source.subscribe(event => { if (event.type === "thread-deleted") retired.push(event.threadId); });
  cleanup.push(stop);
  live.start();
  const one = await f.socket(0);
  expect(live.source.accountThreadDeletion?.()).toBe(false);
  expect(one.sent.some(msg => msg.t === "grants")).toBe(false);
  one.receive(oldGrant);
  one.page([marker], 1);
  await until(() => live.source.accountThreadDeletion?.(), "live source capability");
  one.receive(oldGrant);
  await Bun.sleep(2);
  expect(retired).toEqual([thread]);
  expect(one.sent.some(msg => msg.t === "grants")).toBe(true);
  expect(one.sent.some(msg => msg.t === "sub" && msg.thread === thread)).toBe(false);
  expect(() => identity.recordContext(thread)).toThrow();
  expect(await live.source.threads()).toEqual([]);
});
