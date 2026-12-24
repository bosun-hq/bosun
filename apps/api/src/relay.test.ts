import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import type { Socket } from "bun";
import { mkdtempSync, rmSync } from "node:fs"; // no Bun-native temp dir helper
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ed25519PublicKey, openBlob, sealBlob } from "@bosun/crypto";
import { b64u, bootstrapSnapshotProjection, buildRecord, genesisHash, openRecord, SnapshotProjection, type RecordBody, type SnapshotBlobs } from "@bosun/protocol";
import { InProcessActorHost, type ActorHost } from "./actor.ts";
import { sql } from "drizzle-orm";
import { startRelay, serveRelay } from "./server.ts";
import { PgStore } from "./pg-store.ts";
import { testPostgresDatabase, testPostgresStore, testPostgresUrl } from "./test-postgres.ts";
import { MAILBOX_MAX_BYTES, MAILBOX_MAX_COUNT, STORE_FORMAT, StoreIncompatibleError } from "./store.ts";

const writer = { deviceId: "dev_mm", signingSeed: new Uint8Array(32).fill(3) };
const intruder = { deviceId: "dev_other", signingSeed: new Uint8Array(32).fill(5) };
const threadKey = { id: "k1", key: new Uint8Array(32).fill(4) };
const body = (n: number): RecordBody => ({ item: `i${n}`, kind: "assistant_message", ts: n, status: "completed", data: { text: `m${n}` } });
const bytes = (n: number, fill = 7) => b64u(new Uint8Array(n).fill(fill));

let cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => { for (const f of cleanup.splice(0).reverse()) await f(); });

type RelayOpts = Partial<Parameters<typeof startRelay>[0]>;

function sqliteRelay(extra: RelayOpts = {}) {
  const dir = mkdtempSync(join(tmpdir(), "bosun-relay-"));
  const r = startRelay({ dbPath: join(dir, "relay.db"), hostname: "127.0.0.1", devToken: "t0ken", ...extra });
  cleanup.push(async () => { await r.stop(); rmSync(dir, { recursive: true, force: true }); });
  return r;
}

/** Restart tests reopen the same database; ordinary tests each create an isolated fixture. */
async function relayFixture() {
  if (!testPostgresUrl) {
    const { dbPath } = tempDb();
    return (opts: RelayOpts = {}) => sqliteRelay({ dbPath, ...opts });
  }
  const database = await testPostgresDatabase(testPostgresUrl);
  cleanup.push(database.close);
  return async (opts: RelayOpts = {}) => {
    const store = await testPostgresStore(database.url);
    const r = serveRelay({ dbPath: ":memory:", hostname: "127.0.0.1", devToken: "t0ken", ...opts }, store);
    cleanup.push(r.stop);
    await r.ready;
    return { ...r, store };
  };
}

async function relay(opts: RelayOpts = {}) {
  return testPostgresUrl ? (await relayFixture())(opts) : sqliteRelay(opts);
}

async function storedEnvelopes(store: ReturnType<typeof startRelay>["store"] | PgStore, table: "records" | "mailbox") {
  if (store instanceof PgStore) {
    return store.db.execute<{ envelope: string }>(sql`SELECT envelope FROM ${sql.identifier(table)}`);
  }
  return store.db.query<{ envelope: string }, []>(`SELECT envelope FROM ${table}`).all();
}

type Msg = Record<string, unknown>;
class Client {
  ws: WebSocket;
  log: Msg[] = []; // every message, in arrival order
  raw: string[] = []; // every message text, as received
  inbox: Msg[] = [];
  waiters: { pred: (m: Msg) => boolean; resolve: (m: Msg) => void }[] = [];
  closed?: { code: number; reason: string };
  readonly closeEvent: Promise<CloseEvent>;
  constructor(port: number) {
    this.ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    this.closeEvent = new Promise((resolve) => {
      this.ws.onclose = (event) => {
        this.closed = { code: event.code, reason: event.reason };
        resolve(event);
      };
    });
    this.ws.onmessage = (e) => {
      this.raw.push(String(e.data));
      const m = JSON.parse(String(e.data));
      this.log.push(m);
      const i = this.waiters.findIndex((w) => w.pred(m));
      if (i >= 0) this.waiters.splice(i, 1)[0]!.resolve(m); else this.inbox.push(m);
    };
    cleanup.push(() => this.ws.close());
  }
  open() { return new Promise<void>((r) => (this.ws.readyState === 1 ? r() : (this.ws.onopen = () => r()))); }
  send(m: unknown) { this.ws.send(JSON.stringify(m)); }
  next(pred: (m: Msg) => boolean, ms = 3000) {
    const i = this.inbox.findIndex(pred);
    if (i >= 0) return Promise.resolve(this.inbox.splice(i, 1)[0]!);
    return new Promise<Msg>((resolve, reject) => {
      const w = { pred, resolve: (msg: Msg) => { clearTimeout(timer); resolve(msg); } };
      this.waiters.push(w);
      const timer = setTimeout(() => {
        this.waiters.splice(this.waiters.indexOf(w), 1);
        reject(new Error("timeout"));
      }, ms);
    });
  }
  async hello(device: string) { await this.open(); this.send({ v: 0, t: "hello", device, token: "t0ken" }); return this.next((m) => m.t === "welcome"); }
  async connect(device: string) { await this.hello(device); return this.next((m) => m.t === "mailbox_end"); }
}

function records(n: number, opts: { epoch?: number; prev?: Uint8Array; from?: number; by?: typeof writer } = {}) {
  let prev = opts.prev ?? genesisHash();
  const from = opts.from ?? 1;
  return Array.from({ length: n }, (_, i) => {
    const seq = from + i;
    const r = buildRecord({ thread: "thr_1", epoch: opts.epoch ?? 0, seq, prev, body: body(seq), threadKey, writer: opts.by ?? writer });
    prev = r.hash;
    return r;
  });
}
const snapshot = (prev: Uint8Array, by = writer) =>
  buildRecord({ thread: "thr_1", epoch: 1, seq: 1, prev, body: { ...body(99), kind: "snapshot" }, threadKey, writer: by });
const cmd = (id: string, to = "dev_vm", from = "dev_mm") => ({ v: 0, t: "cmd", to, from, id, nonce: bytes(24), ct: bytes(64), sig: bytes(64) });

async function appendAll(w: Client, envs: { envelope: { epoch: number; seq: number } }[]) {
  for (const x of envs) {
    w.send(x.envelope);
    await w.next((m) => m.t === "appended" && m.epoch === x.envelope.epoch && m.seq === x.envelope.seq);
  }
}

test("fresh subscriber loads a 10,000-record thread using a BSB0 snapshot and its tail", async () => {
  const r = await relay();
  const thread = "thr_snapshot";
  const rotatedKey = { id: "k2", key: new Uint8Array(32).fill(8) };
  const source = new SnapshotProjection(thread);
  const context = {
    thread, writer: { deviceId: writer.deviceId, publicKey: ed25519PublicKey(writer.signingSeed) },
    threadKeys: (id: string, epoch: number) => epoch === 0 && id === threadKey.id ? threadKey.key
      : epoch === 1 && id === rotatedKey.id ? rotatedKey.key : undefined,
  };
  const projected = new Map<string, RecordBody>();
  let prev = genesisHash();
  // Seed the long retained epoch directly to keep the fixture independent of upload pacing.
  for (let seq = 1; seq <= 9_749; seq++) {
    const base = body(seq % 11 === 0 ? seq - 1 : seq);
    const version = { ...base, ts: seq, data: { text: `message ${seq} ${"x".repeat(140)}` } };
    const rec = buildRecord({ thread, writer, threadKey, epoch: 0, seq, prev, body: version });
    await r.store.append(thread, 0, seq, rec.hash, writer.deviceId, JSON.stringify(rec.envelope), seq);
    await source.apply(openRecord(rec.envelope, context));
    projected.set(version.item, version);
    prev = rec.hash;
  }

  const objects = new Map<string, Uint8Array>();
  const blobs: SnapshotBlobs = {
    upload: async (plaintext) => {
      const { reference, ciphertext } = sealBlob(plaintext);
      objects.set(reference.blob, ciphertext);
      return reference;
    },
    download: async (reference) => openBlob(reference, objects.get(reference.blob)!),
  };
  const snapshot = await source.prepare({ writer, threadKey: rotatedKey, now: 10_000, blobs, maxPartBytes: 512 * 1024 });
  expect(objects.size).toBeGreaterThan(1);
  const writerSocket = new Client(r.port!);
  await writerSocket.connect(writer.deviceId);
  await appendAll(writerSocket, [snapshot]);
  prev = snapshot.hash;
  for (let seq = 2; seq <= 251; seq++) {
    const version = body(seq === 2 ? 1 : 9_749 + seq);
    const rec = buildRecord({ thread, writer, threadKey: rotatedKey, epoch: 1, seq, prev, body: version });
    await appendAll(writerSocket, [rec]);
    projected.set(version.item, version);
    prev = rec.hash;
  }

  const subscriber = new Client(r.port!);
  await subscriber.connect("dev_fresh");
  subscriber.send({ v: 0, t: "sub", thread });
  await subscriber.next(m => m.t === "page_end" && m.more === false);
  const messages = subscriber.log.filter(m => m.t === "rec");
  expect(messages).toHaveLength(251);
  expect(subscriber.log.filter(m => m.t === "page_end")).toMatchObject([
    { epoch: 1, after: 0, count: 200, more: true },
    { epoch: 1, after: 200, count: 51, more: false },
  ]);
  expect(messages[0]).toEqual({ ...snapshot.envelope });
  const freshContext = { ...context, threadKeys: (id: string, epoch: number) =>
    epoch === 1 && id === rotatedKey.id ? rotatedKey.key : undefined };
  const fresh = await bootstrapSnapshotProjection({
    thread, blobs,
    async *readFrom(epoch) {
      expect(epoch).toBeUndefined();
      for (const raw of messages) yield openRecord(raw, freshContext);
    },
  });
  expect(fresh.position()).toEqual({ epoch: 1, seq: 251, headHash: b64u(prev) });
  expect(fresh.items()).toEqual([...projected.values()]);
}, 90_000); // Signing and verifying the full fixture takes longer on shared CI CPUs.

test("rejects a client without the token", async () => {
  const r = await relay();
  const c = new Client(r.port!);
  await c.open();
  c.send({ v: 0, t: "hello", device: "dev_x", token: "wrong" });
  expect((await c.next((m) => m.t === "error")).code).toBe("unauthorized");
  expect(await c.closeEvent).toMatchObject({ code: 4401, reason: "unauthorized" });
});

test("rejects unsupported versions before and after admission without changing the session version", async () => {
  const r = await relay();
  const newClient = new Client(r.port!);
  await newClient.open();
  newClient.send({ v: 1, t: "hello", device: "dev_version", token: "t0ken" });
  expect(await newClient.next(m => m.t === "error")).toMatchObject({ v: 0, code: "unsupported_version" });
  expect(await newClient.closeEvent).toMatchObject({ code: 4401 });

  const admitted = new Client(r.port!);
  await admitted.connect("dev_version");
  admitted.send({ v: 1, t: "sub", thread: "thr_version" });
  expect(await admitted.next(m => m.t === "error")).toMatchObject({ v: 0, code: "unsupported_version" });
  admitted.send({ v: 0, t: "sub", thread: "thr_version" });
  expect(await admitted.next(m => m.t === "page_end")).toMatchObject({ v: 0, count: 0 });
});

test("appends in order, rejects conflicts, fans out live, and pages catch-up to the head", async () => {
  const r = await relay({ pageSize: 2 });
  const w = new Client(r.port!), s = new Client(r.port!);
  await w.connect("dev_mm"); await s.connect("dev_phone");
  s.send({ v: 0, t: "sub", thread: "thr_1", epoch: 0, after: 0 });
  expect((await s.next((m) => m.t === "page_end")).more).toBe(false);
  const rs = records(3);
  w.send(rs[0]!.envelope);
  expect((await w.next((m) => m.t === "appended")).seq).toBe(1);
  expect((await s.next((m) => m.t === "rec")).seq).toBe(1);
  w.send(rs[2]!.envelope); // gap
  expect((await w.next((m) => m.t === "rejected")).code).toBe("seq_conflict");
  await appendAll(w, rs.slice(1));
  // a new device catches up with after = lastAppliedSeq; the relay sends every page itself
  const late = new Client(r.port!);
  await late.connect("dev_mac");
  late.send({ v: 0, t: "sub", thread: "thr_1", epoch: 0, after: 0 });
  const last = await late.next((m) => m.t === "page_end" && m.more === false);
  expect((last.head as { seq: number }).seq).toBe(3);
  expect(late.log.filter((m) => m.t === "rec").map((m) => m.seq)).toEqual([1, 2, 3]);
  expect(late.log.filter((m) => m.t === "page_end").map((m) => m.more)).toEqual([true, false]);
});

test("epoch switch chains to the previous head and closes the old epoch", async () => {
  const r = await relay();
  const w = new Client(r.port!);
  await w.connect("dev_mm");
  const rs = records(2);
  await appendAll(w, rs);
  w.send(snapshot(rs[1]!.hash).envelope);
  expect((await w.next((m) => m.t === "appended" && m.epoch === 1)).seq).toBe(1);
  w.send(records(1, { from: 3, prev: rs[1]!.hash })[0]!.envelope);
  expect((await w.next((m) => m.t === "rejected")).code).toBe("epoch_closed");
});

// ---- finding 1: authenticated envelopes are closed; accepted ones are stored and forwarded unchanged ----

test("stores and forwards a valid envelope byte-for-byte, and rejects unknown or malformed fields without storing them", async () => {
  const r = await relay();
  const w = new Client(r.port!), s = new Client(r.port!);
  await w.connect("dev_mm"); await s.connect("dev_phone");
  s.send({ v: 0, t: "sub", thread: "thr_1", meta: true });
  await s.next((m) => m.t === "page_end");
  const [r1, r2] = records(2);
  const recCount = async () => (await storedEnvelopes(r.store, "records")).length;

  // unknown top-level fields are rejected, never stripped
  w.send({ ...r1!.envelope, title: "secret plaintext" });
  const rej = await w.next((m) => m.t === "rejected");
  expect(rej.code).toBe("invalid");
  expect(await recCount()).toBe(0);
  // duplicate keys (JSON.parse keeps the last) and non-compact text are rejected too
  const compact = JSON.stringify(r1!.envelope);
  w.ws.send(compact.replace('{"v":0,', '{"v":0,"ct":"c2VjcmV0IHBsYWludGV4dA",'));
  expect((await w.next((m) => m.t === "rejected")).code).toBe("invalid");
  w.ws.send(JSON.stringify(r1!.envelope, null, 1));
  expect((await w.next((m) => m.t === "rejected")).code).toBe("invalid");
  // same length as the compact text, but not equal to it: `1e5` for 100000 saves the bytes three spaces add
  const sameLength = JSON.stringify({ ...r1!.envelope, seq: 100000 }).replace('"seq":100000', '"seq" : 1e5 ');
  expect(sameLength.length).toBe(JSON.stringify({ ...r1!.envelope, seq: 100000 }).length);
  w.ws.send(sameLength);
  expect((await w.next((m) => m.t === "rejected")).code).toBe("invalid");
  expect(await recCount()).toBe(0);

  // a valid envelope (any key order) is stored and fanned out exactly as sent
  const reordered = `{"sig":"${r1!.envelope.sig}",${compact.slice(1).replace(`,"sig":"${r1!.envelope.sig}"`, "")}`;
  expect(JSON.parse(reordered)).toEqual(r1!.envelope);
  w.ws.send(reordered);
  await w.next((m) => m.t === "appended");
  await s.next((m) => m.t === "rec");
  const stored = await storedEnvelopes(r.store, "records");
  expect(stored.map((x) => x.envelope)).toEqual([reordered]);
  expect(s.raw.filter((x) => x.includes('"t":"rec"'))).toEqual([reordered]);

  for (const bad of [{ ...r2!.envelope, seq: "2" }, { ...r2!.envelope, sig: "AA" }, { ...r2!.envelope, ct: undefined }, { ...r2!.envelope, nonce: `${r2!.envelope.nonce}=` }]) {
    w.send(bad);
    expect((await w.next((m) => m.t === "rejected")).code).toBe("invalid");
  }
  expect((await r.store.head("thr_1"))!.seq).toBe(1);

  // meta: unknown field rejected and not stored or fanned out; valid one stored and forwarded unchanged
  const meta = { v: 0, t: "meta", thread: "thr_1", author: "dev_mm", key: "k1", nonce: bytes(24), ct: bytes(32), sig: bytes(64) };
  w.send({ ...meta, field: "title" });
  expect((await w.next((m) => m.t === "error")).code).toBe("invalid");
  expect([...await r.store.metaFor("thr_1")]).toEqual([]);
  w.send(meta);
  await s.next((m) => m.t === "meta");
  expect([...await r.store.metaFor("thr_1")]).toEqual([JSON.stringify(meta)]);

  // frames
  const frm = { v: 0, t: "frm", thread: "thr_1", author: "dev_mm", key: "k1", nonce: bytes(24), ct: bytes(32), sig: bytes(64) };
  w.send({ ...frm, text: "leak" });
  expect((await w.next((m) => m.t === "error")).code).toBe("invalid");
  w.send({ ...frm, nonce: "AA" });
  expect((await w.next((m) => m.t === "error")).code).toBe("invalid");
  w.send(frm);
  await s.next((m) => m.t === "frm");
  expect(s.raw.filter((x) => x.includes('"t":"frm"'))).toEqual([JSON.stringify(frm)]);

  // commands
  const mailboxCount = async () => (await storedEnvelopes(r.store, "mailbox")).length;
  w.send({ ...cmd("cmd_x"), body: "leak" });
  expect((await w.next((m) => m.t === "error")).code).toBe("invalid");
  w.send({ ...cmd("cmd_y"), sig: "AA" });
  expect((await w.next((m) => m.t === "error")).code).toBe("invalid");
  expect(await mailboxCount()).toBe(0);
  w.send(cmd("cmd_z", "dev_vm", "dev_someone_else"));
  expect((await w.next((m) => m.t === "error")).code).toBe("from_mismatch");
  w.send(cmd("cmd_ok"));
  await w.next((m) => m.t === "queued");
  expect((await storedEnvelopes(r.store, "mailbox")).map((x) => x.envelope)).toEqual([JSON.stringify(cmd("cmd_ok"))]);
});

// ---- finding 2: appends are bound to the socket and to the thread's pinned writer ----

test("only the thread's genesis writer can append, including epoch switches", async () => {
  const r = await relay();
  const w = new Client(r.port!), o = new Client(r.port!);
  await w.connect("dev_mm"); await o.connect("dev_other");
  const rs = records(2);
  // dev_other cannot present a record authored by dev_mm
  o.send(rs[0]!.envelope);
  expect((await o.next((m) => m.t === "rejected")).code).toBe("author_mismatch");
  await appendAll(w, rs);
  expect((await r.store.head("thr_1"))!.writer).toBe("dev_mm");
  // a well-formed, correctly chained record signed by another device is not the writer's
  o.send(records(1, { from: 3, prev: rs[1]!.hash, by: intruder })[0]!.envelope);
  const rej = await o.next((m) => m.t === "rejected");
  expect(rej.code).toBe("not_writer");
  expect((rej.head as { seq: number }).seq).toBe(2);
  o.send(snapshot(rs[1]!.hash, intruder).envelope);
  expect((await o.next((m) => m.t === "rejected")).code).toBe("not_writer");
  expect(await r.store.head("thr_1")).toMatchObject({ epoch: 0, seq: 2 });
  // the writer itself still advances
  w.send(snapshot(rs[1]!.hash).envelope);
  expect((await w.next((m) => m.t === "appended")).epoch).toBe(1);
});

// ---- finding 3: no live record overtakes catch-up ----

test("appends during a slow multi-page catch-up arrive in order with no gaps, across an epoch switch", async () => {
  const w0 = { c: undefined as Client | undefined };
  const initial = records(6);
  const more = records(3, { from: 7, prev: initial[5]!.hash });
  const snap = snapshot(more[2]!.hash);
  const e1 = records(2, { epoch: 1, from: 2, prev: snap.hash });
  let pauses = 0;
  const r = await relay({
    pageSize: 2,
    async catchUpPause() {
      pauses++;
      // Between pages, while the subscriber is behind, the writer keeps appending.
      if (pauses === 1) await appendAll(w0.c!, more);
      if (pauses === 3) await appendAll(w0.c!, [snap, e1[0]!]);
      if (pauses === 5) { w0.c!.send(e1[1]!.envelope); } // races the next page
      await Bun.sleep(5);
    },
  });
  const w = new Client(r.port!);
  w0.c = w;
  await w.connect("dev_mm");
  await appendAll(w, initial);
  const s = new Client(r.port!);
  await s.connect("dev_phone");
  s.send({ v: 0, t: "sub", thread: "thr_1", epoch: 0, after: 0 });
  await s.next((m) => m.t === "rec" && m.epoch === 1 && m.seq === 3, 5000);
  await Bun.sleep(30);
  const got = s.log.filter((m) => m.t === "rec").map((m) => `${m.epoch}:${m.seq}`);
  expect(got).toEqual([...Array.from({ length: 9 }, (_, i) => `0:${i + 1}`), "1:1", "1:2", "1:3"]);
  expect(pauses).toBeGreaterThanOrEqual(5);
  const ends = s.log.filter((m) => m.t === "page_end");
  expect(ends.at(-1)!.more).toBe(false);
  expect(ends.slice(0, -1).every((m) => m.more === true)).toBe(true);
});

// ---- finding 4: mailbox ordering, end-of-drain signal, durable revoke proof ----

test("mailbox delivers queued commands FIFO on connect, then mailbox_end, then live arrivals", async () => {
  let clock = 10_000;
  const r = await relay({ now: () => clock });
  const parent = new Client(r.port!);
  await parent.connect("dev_mm");
  parent.send(cmd("cmd_spawn"));
  expect((await parent.next((m) => m.t === "queued")).duplicate).toBe(false);
  clock = 5_000; // wall clock rolled back: FIFO must still follow enqueue order
  parent.send(cmd("cmd_cancel"));
  await parent.next((m) => m.t === "queued");
  const vm = new Client(r.port!);
  const end = await vm.connect("dev_vm");
  expect(end.count).toBe(2);
  expect(vm.log.map((m) => (m.t === "cmd" ? m.id : m.t)).filter((t) => t !== "presence")).toEqual(["welcome", "cmd_spawn", "cmd_cancel", "mailbox_end"]);
  parent.send(cmd("cmd_live"));
  await vm.next((m) => m.t === "cmd" && m.id === "cmd_live");
  expect(vm.log.filter((m) => m.t === "cmd").map((m) => m.id)).toEqual(["cmd_spawn", "cmd_cancel", "cmd_live"]);
  vm.send({ v: 0, t: "ack", id: "cmd_spawn" });
  expect((await vm.next((m) => m.t === "acked")).ok).toBe(true);
  // unacked commands are redelivered on reconnect, acked ones are not
  vm.ws.close();
  const vm2 = new Client(r.port!);
  expect((await vm2.connect("dev_vm")).count).toBe(2);
  expect(vm2.log.filter((m) => m.t === "cmd").map((m) => m.id)).toEqual(["cmd_cancel", "cmd_live"]);
});

test("mailbox enforces count under concurrent admissions after deduplication", async () => {
  const now = 1000;
  const ttl = 7 * 86_400_000;
  const r = await relay({ now: () => now });
  function enqueue(i: number) {
    const env = cmd(`cmd_${i}`);
    return r.store.enqueue("", env.id, env.to, env.from, JSON.stringify(env), now, ttl);
  }
  for (let i = 0; i < MAILBOX_MAX_COUNT - 1; i++) expect((await enqueue(i)).result).toBe("queued");
  const last = await Promise.all([enqueue(MAILBOX_MAX_COUNT - 1), enqueue(MAILBOX_MAX_COUNT)]);
  expect(last.map(row => row.result).sort()).toEqual(["mailbox_full", "queued"]);
  const sender = new Client(r.port!);
  await sender.connect("dev_mm");
  sender.send(cmd("cmd_0"));
  expect(await sender.next(m => m.t === "queued")).toMatchObject({ id: "cmd_0", duplicate: true });
  sender.send(cmd("cmd_retry"));
  expect(await sender.next(m => m.id === "cmd_retry")).toEqual({ v: 0, t: "error", code: "mailbox_full", id: "cmd_retry", to: "dev_vm" });
  const rows = await r.store.pending("dev_vm", now);
  expect(rows.length).toBe(MAILBOX_MAX_COUNT);
  const first = rows[0]!;
  await r.store.markDelivered([first.n], now);
  expect((await enqueue(MAILBOX_MAX_COUNT + 1)).result).toBe("mailbox_full");
  await r.store.ack("", first.id, "dev_vm", null, now);
  sender.send(cmd("cmd_retry"));
  expect(await sender.next(m => m.t === "queued")).toMatchObject({ id: "cmd_retry", duplicate: false });
  expect((await enqueue(0)).result).toBe("duplicate");
}, 30_000);

test("mailbox counts exact UTF-8 bytes and releases expired capacity without cleaning up rows", async () => {
  const r = await relay({ now: () => 0 });
  const ttl = 7 * 86_400_000;
  const chunk = "é".repeat(512 * 1024);
  const target = "dev_vm";
  const account = "box-test";
  const sender = "dev_mm";
  const chunks = MAILBOX_MAX_BYTES / Buffer.byteLength(chunk);
  for (let i = 0; i < chunks; i++) {
    expect((await r.store.enqueue(account, `cmd_${i}`, target, sender, chunk, 0, ttl)).result).toBe("queued");
  }
  expect((await r.store.enqueue(account, "cmd_next", target, sender, "x", ttl - 1, ttl)).result).toBe("mailbox_full");
  expect((await r.store.enqueue(account, "cmd_next", "dev_other", sender, "x", ttl - 1, ttl)).result).toBe("queued");
  expect((await r.store.enqueue(account, "cmd_next", target, sender, "x", ttl, ttl)).result).toBe("queued");
  expect((await r.store.pending(target, ttl, account)).map(item => item.id)).toEqual(["cmd_next"]);
}, 30_000);

test("a revoked command stays revoked: retries do not resurrect it and the target never receives it", async () => {
  const r = await relay();
  const parent = new Client(r.port!);
  await parent.connect("dev_mm");
  parent.send(cmd("cmd_spawn"));
  await parent.next((m) => m.t === "queued");
  parent.send(cmd("cmd_cancel"));
  await parent.next((m) => m.t === "queued");
  parent.send({ v: 0, t: "revoke", id: "cmd_spawn" });
  expect((await parent.next((m) => m.t === "revoke_result")).result).toBe("revoked");
  // a retry with the original id (e.g. a redelivered outbox entry) answers revoked instead of re-queueing
  parent.send(cmd("cmd_spawn"));
  expect(await parent.next((m) => m.t === "queued")).toMatchObject({ duplicate: true, revoked: true });
  parent.send({ v: 0, t: "revoke", id: "cmd_spawn" });
  expect((await parent.next((m) => m.t === "revoke_result")).result).toBe("revoked");
  const tombstone = r.store instanceof PgStore
    ? (await r.store.db.execute<{ envelope: string }>(sql`SELECT envelope FROM mailbox WHERE id = 'cmd_spawn'`))[0]
    : r.store.db.query<{ envelope: string }, [string]>("SELECT envelope FROM mailbox WHERE id = ?").get("cmd_spawn");
  expect(tombstone?.envelope).toBe("");
  const vm = new Client(r.port!);
  expect((await vm.connect("dev_vm")).count).toBe(1);
  expect(vm.log.filter((m) => m.t === "cmd").map((m) => m.id)).toEqual(["cmd_cancel"]);
  parent.send({ v: 0, t: "revoke", id: "cmd_cancel" });
  expect((await parent.next((m) => m.t === "revoke_result")).result).toBe("already_delivered");
});

test("the delivery marker survives a relay restart, so a delivered command can never be revoked", async () => {
  const reopen = await relayFixture();
  const r1 = await reopen();
  const parent = new Client(r1.port!);
  await parent.connect("dev_mm");
  parent.send(cmd("cmd_spawn"));
  await parent.next((m) => m.t === "queued");
  const vm = new Client(r1.port!);
  await vm.connect("dev_vm");
  expect(vm.log.some((m) => m.t === "cmd" && m.id === "cmd_spawn")).toBe(true);
  await r1.stop();
  const r2 = await reopen();
  const parent2 = new Client(r2.port!);
  await parent2.connect("dev_mm");
  parent2.send({ v: 0, t: "revoke", id: "cmd_spawn" });
  expect((await parent2.next((m) => m.t === "revoke_result")).result).toBe("already_delivered");
});

test("frames are forwarded to subscribers but not stored; presence is broadcast", async () => {
  const r = await relay();
  const a = new Client(r.port!), b = new Client(r.port!);
  await a.connect("dev_mm"); await b.connect("dev_phone");
  expect((await a.next((m) => m.t === "presence" && m.device === "dev_phone")).online).toBe(true);
  b.send({ v: 0, t: "sub", thread: "thr_1" });
  await b.next((m) => m.t === "page_end");
  a.send({ v: 0, t: "frm", thread: "thr_1", author: "dev_mm", key: "k1", nonce: bytes(24), ct: bytes(32), sig: bytes(64) });
  expect((await b.next((m) => m.t === "frm")).thread).toBe("thr_1");
  b.ws.close();
  expect((await a.next((m) => m.t === "presence" && m.device === "dev_phone")).online).toBe(false);
});

test("stop closes sockets with 1012 (service restart)", async () => {
  const r = await relay();
  const c = new Client(r.port!);
  const idle = new Client(r.port!);
  await c.connect("dev_mm");
  await idle.open();
  await r.stop();
  const events = await Promise.all([c.closeEvent, idle.closeEvent]);
  expect(events.map((event) => event.code)).toEqual([1012, 1012]);
});

const relayHttp = (port: number, path: string) => fetch(`http://127.0.0.1:${port}${path}`);
const metrics = async (port: number) => (await relayHttp(port, "/metrics")).text();

function holdThreadWrites() {
  const actor = new InProcessActorHost();
  const entered = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  const actors: ActorHost = {
    run(key, task) {
      return actor.run(key, async () => {
        if (key === "thr:thr_1") {
          entered.resolve();
          await released.promise;
        }
        return task();
      });
    },
  };
  return { actors, entered: entered.promise, release: released.resolve };
}

test("shutdown rejects new work, drains admitted writes, and preserves the exact head on restart", async () => {
  const reopen = await relayFixture();
  const gate = holdThreadWrites();
  const r = await reopen({ actors: gate.actors });
  // Register after the relay cleanup so a failed assertion cannot leave its actor blocked.
  cleanup.push(gate.release);
  const w = new Client(r.port!);
  await w.connect("dev_mm");
  const [first, second] = records(2);
  w.send(first!.envelope);
  await gate.entered;

  const stopped = r.stop();
  expect(r.stop()).toBe(stopped);
  const health = await relayHttp(r.port!, "/health");
  expect(health.status).toBe(503);
  await health.text();
  w.send(second!.envelope);
  const wsEndpoint = await relayHttp(r.port!, "/ws");
  expect(wsEndpoint.status).toBe(503);
  await wsEndpoint.text();
  expect(await r.store.head("thr_1")).toBeUndefined();

  gate.release();
  expect((await w.next((m) => m.t === "appended")).seq).toBe(1);
  await stopped;
  const restarted = await reopen();
  expect((await restarted.store.head("thr_1"))?.hash).toEqual(first!.hash);
  expect((await restarted.store.head("thr_1"))?.seq).toBe(1);
});

test("connection and message rate limits apply across devices using the same token", async () => {
  const r = await relay({ maxConnections: 3, maxTokenConnections: 2, messageBurst: 3, messagesPerSecond: 0.01 });
  const port = r.port!;
  const badUpgrade = await relayHttp(port, "/ws");
  expect(badUpgrade.status).toBe(400);
  expect(await badUpgrade.text()).toBe("upgrade failed");
  const a = new Client(port), b = new Client(port), excess = new Client(port);
  await Promise.all([a.connect("dev_a"), b.connect("dev_b"), excess.open()]);
  const unavailable = await relayHttp(port, "/ws");
  expect(unavailable.status).toBe(503);
  await unavailable.text();
  excess.send({ v: 0, t: "hello", token: "t0ken", device: "dev_c" });
  expect(await excess.closeEvent).toMatchObject({ code: 1013, reason: "token connection limit" });

  a.send({ v: 0, t: "sub", thread: "thr_a" });
  await a.next((m) => m.t === "page_end");
  b.send({ v: 0, t: "sub", thread: "thr_b" });
  expect(await b.closeEvent).toMatchObject({ code: 1013, reason: "message rate limit" });
  const reconnect = new Client(port);
  await reconnect.open();
  reconnect.send({ v: 0, t: "hello", token: "t0ken", device: "dev_b" });
  expect(await reconnect.closeEvent).toMatchObject({ code: 1013, reason: "message rate limit" });
  const snapshot = await metrics(port);
  expect(snapshot).toContain("bosun_relay_connection_limit_total 2\n");
  expect(snapshot).toContain("bosun_relay_rate_limit_total 2\n");
  expect(snapshot).toContain("bosun_relay_authenticated_connections 1\n");
});

test("bounds pending writes per socket without losing an already admitted append", async () => {
  const gate = holdThreadWrites();
  const r = await relay({ actors: gate.actors, maxPendingMessages: 1 });
  cleanup.push(gate.release);
  const w = new Client(r.port!);
  await w.connect("dev_mm");
  const [first, second] = records(2);
  w.send(first!.envelope);
  await gate.entered;
  w.send(second!.envelope);
  expect(await w.closeEvent).toMatchObject({ code: 1013, reason: "pending message limit" });
  gate.release();
  await waitUntil(async () => (await r.store.head("thr_1"))?.seq === 1);
  expect((await r.store.head("thr_1"))?.hash).toEqual(first!.hash);
});

test("rejects excess thread and account subscriptions while existing subscriptions stay live", async () => {
  const r = await relay({ maxSubscriptions: 1 });
  const c = new Client(r.port!), w = new Client(r.port!);
  await Promise.all([c.connect("dev_phone"), w.connect("dev_mm")]);
  for (let i = 0; i < 2; i++) {
    c.send({ v: 0, t: "sub", thread: "thr_1" });
    await c.next((m) => m.t === "page_end");
  }
  const account = `acc_${"a".repeat(26)}`;
  const targets = [{ request: "sub", thread: "thr_excess" }, { request: "devs", account }, { request: "discs", account }];
  for (const { request, ...scope } of targets) {
    c.send({ v: 0, t: request, ...scope });
    expect(await c.next((m) => m.t === "error")).toEqual({ v: 0, t: "error", code: "subscription_limit", request, ...scope });
  }
  await appendAll(w, records(1));
  expect(await c.next((m) => m.t === "rec")).toMatchObject({ thread: "thr_1", seq: 1 });
  expect(c.log.filter((m) => ["page_end", "devs_end", "discs_end"].includes(String(m.t)))).toHaveLength(2);
  expect(await metrics(r.port!)).toContain("bosun_relay_subscription_limit_total 3\n");
});

test("device list and discovery share one subscription slot", async () => {
  const r = await relay({ maxSubscriptions: 1 });
  const c = new Client(r.port!);
  await c.connect("dev_phone");
  const account = `acc_${"a".repeat(26)}`;
  c.send({ v: 0, t: "devs", account });
  await c.next((m) => m.t === "devs_end");
  c.send({ v: 0, t: "discs", account });
  await c.next((m) => m.t === "discs_end");
  c.send({ v: 0, t: "sub", thread: "thr_excess" });
  expect(await c.next((m) => m.t === "error")).toMatchObject({ code: "subscription_limit", thread: "thr_excess" });
  expect(c.closed).toBeUndefined();
});

async function waitUntil(testCondition: () => boolean | Promise<boolean>) {
  const deadline = performance.now() + 3000;
  while (!(await testCondition())) {
    if (performance.now() >= deadline) throw new Error("condition timed out");
    await Bun.sleep(5);
  }
}

interface LossLink {
  client: Socket<LossLink>;
  upstream?: Socket<LossLink>;
  pending: Buffer[];
  downstream: Buffer[];
  dropped: number;
}

/** Local TCP proxy with optional downstream pacing and independently blackholed directions. */
function lossProxy(relayPort: number, downstreamBytesPerSecond?: number) {
  const links = new Set<LossLink>();
  const fault = { toClient: false, toRelay: false };
  let downstreamStalled = false;
  function forward(dest: Socket<LossLink>, data: Buffer, drop: boolean) {
    if (drop) dest.data.dropped += data.length;
    else if (dest.write(data) !== data.length) dest.terminate();
  }
  const listener = Bun.listen<LossLink>({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      open(client) {
        const link: LossLink = { client, pending: [], downstream: [], dropped: 0 };
        client.data = link;
        links.add(link);
        void Bun.connect({
          hostname: "127.0.0.1",
          port: relayPort,
          data: link,
          socket: {
            open(upstream) {
              if (!links.has(link)) return upstream.terminate();
              link.upstream = upstream;
              for (const chunk of link.pending.splice(0)) forward(upstream, chunk, fault.toRelay);
            },
            data(upstream, data) {
              const { client, downstream } = upstream.data;
              if (!downstreamBytesPerSecond || fault.toClient) return forward(client, data, fault.toClient);
              // Propagate throttling back to the relay instead of buffering the entire catch-up in the proxy.
              upstream.pause();
              downstream.push(Buffer.from(data));
            },
            close(upstream) { upstream.data.client.end(); },
          },
        }).catch(() => { client.terminate(); });
      },
      data(client, data) {
        const link = client.data;
        if (link.upstream) forward(link.upstream, data, fault.toRelay);
        else link.pending.push(Buffer.from(data));
      },
      close(client) {
        links.delete(client.data);
        client.data.upstream?.terminate();
      },
    },
  });
  const tickMs = 25;
  const pacing = downstreamBytesPerSecond && setInterval(() => {
    if (downstreamStalled) return;
    for (const { client, upstream, downstream } of links) {
      if (!downstream.length) continue;
      let budget = Math.floor(downstreamBytesPerSecond * tickMs / 1000);
      while (budget > 0 && downstream.length) {
        const chunk = downstream[0]!;
        const sent = client.write(chunk, 0, Math.min(budget, chunk.length));
        if (sent <= 0) break;
        budget -= sent;
        if (sent === chunk.length) downstream.shift();
        else downstream[0] = chunk.subarray(sent);
      }
      if (!downstream.length) upstream?.resume();
    }
  }, tickMs);
  cleanup.push(() => {
    if (pacing) clearInterval(pacing);
    listener.stop(true);
  });
  function stallDownstream() {
    downstreamStalled = true;
    for (const { upstream } of links) upstream?.pause();
  }
  return { port: listener.port, links, fault, stallDownstream };
}

test("times out idle handshakes and missing pongs while responsive sockets stay open", async () => {
  const r = await relay({ helloTimeoutMs: 300, heartbeatIntervalMs: 75, heartbeatTimeoutMs: 125 });
  const proxy = lossProxy(r.port!);
  const healthy = new Client(r.port!), unauthenticated = new Client(r.port!), blackholed = new Client(proxy.port);
  await Promise.all([healthy.connect("dev_healthy"), unauthenticated.open(), blackholed.connect("dev_blackholed")]);
  proxy.fault.toRelay = true;
  expect(await blackholed.closeEvent).toMatchObject({ code: 1001, reason: "heartbeat timeout" });
  expect(await unauthenticated.closeEvent).toMatchObject({ code: 1008, reason: "hello timeout" });
  healthy.send({ v: 0, t: "sub", thread: "thr_private" });
  await healthy.next((m) => m.t === "page_end");
  const health = await relayHttp(r.port!, "/health");
  expect(await health.text()).toBe("ok");
  const snapshot = await metrics(r.port!);
  expect(snapshot).toMatch(/^(bosun_relay_[a-z_]+ \d+\n)+$/);
  expect(snapshot).toContain("bosun_relay_hello_timeout_total 1\n");
  expect(snapshot).toContain("bosun_relay_heartbeat_timeout_total 1\n");
});

test("an inbound application message shows liveness when a pong is lost", async () => {
  const heartbeatTimeoutMs = 600;
  const r = await relay({ heartbeatIntervalMs: 75, heartbeatTimeoutMs });
  const proxy = lossProxy(r.port!);
  const c = new Client(proxy.port);
  await c.connect("dev_phone");
  proxy.fault.toRelay = true;
  await waitUntil(() => [...proxy.links].some((link) => link.dropped > 0));
  proxy.fault.toRelay = false;
  c.send({ v: 0, t: "sub", thread: "thr_1" });
  await c.next((m) => m.t === "page_end");
  await Bun.sleep(heartbeatTimeoutMs + 75);
  expect(c.closed).toBeUndefined();
  expect(await metrics(r.port!)).toContain("bosun_relay_heartbeat_timeout_total 0\n");
});

test.skipIf(Bun.env.BOSUN_RELAY_SOAK !== "1")("many clients resume without gaps after repeated packet loss", async () => {
  const rounds = 20;
  const peerCount = 24;
  const all = records(1 + rounds * 4);
  // All simulated devices share a development token. Budget the writer's hello
  // and appends plus one hello and subscription per reader connection so this
  // transport test measures packet loss independently of the host's speed.
  const accountMessageBurst = 1 + all.length + (rounds + 1) * peerCount * 2;
  const r = await relay({ pageSize: 2, accountMessageBurst });
  const proxy = lossProxy(r.port!);
  const w = new Client(r.port!);
  await w.connect("dev_mm");
  const peers = Array.from({ length: peerCount }, (_, i) => ({ device: `dev_peer_${i}`, after: 0 }));
  async function connectAll(head: number) {
    return Promise.all(peers.map(async (peer) => {
      const c = new Client(proxy.port);
      await c.connect(peer.device);
      c.send({ v: 0, t: "sub", thread: "thr_1", after: peer.after });
      await c.next((m) => m.t === "page_end" && m.more === false);
      expect(c.log.filter((m) => m.t === "rec")).toEqual(all.slice(peer.after, head).map((r) => ({ ...r.envelope })));
      peer.after = head;
      return c;
    }));
  }

  await appendAll(w, all.slice(0, 1));
  let readers = await connectAll(1);
  for (let round = 0; round < rounds; round++) {
    const start = 1 + 4 * round;
    const links = [...proxy.links];
    expect(links).toHaveLength(peerCount);
    proxy.fault.toClient = true;
    await appendAll(w, all.slice(start, start + 2));
    await waitUntil(() => links.every((link) => link.dropped > 0));
    for (const link of links) link.client.terminate();
    expect((await Promise.all(readers.map((c) => c.closeEvent))).every((event) => event.code === 1006)).toBe(true);
    await waitUntil(() => proxy.links.size === 0);
    proxy.fault.toClient = false;

    await appendAll(w, all.slice(start + 2, start + 3));
    readers = await connectAll(start + 3);
    await appendAll(w, all.slice(start + 3, start + 4));
    await Promise.all(readers.map(async (c, i) => {
      const live = await c.next((m) => m.t === "rec" && m.seq === start + 4);
      expect(live).toEqual({ ...all[start + 3]!.envelope });
      peers[i]!.after = start + 4;
    }));
  }
  const snapshot = await metrics(r.port!);
  expect(snapshot).toContain("bosun_relay_handler_errors_total 0\n");
  expect(snapshot).toContain("bosun_relay_rate_limit_total 0\n");
  expect(snapshot).toContain("bosun_relay_connection_limit_total 0\n");
}, 30_000);

// ---- store format: no migration; an old or invalid database is refused untouched ----

/** A database as the first relay skeleton (baa3982) wrote it: no format stamp, raw wire text, an extra plaintext field. */
function legacyDb(dbPath: string) {
  const old = new Database(dbPath, { create: true });
  old.run("CREATE TABLE records (thread TEXT NOT NULL, epoch INTEGER NOT NULL, seq INTEGER NOT NULL, hash BLOB NOT NULL, envelope TEXT NOT NULL, received_at INTEGER NOT NULL, PRIMARY KEY (thread, epoch, seq))");
  old.run("CREATE TABLE heads (thread TEXT PRIMARY KEY, epoch INTEGER NOT NULL, seq INTEGER NOT NULL, hash BLOB NOT NULL)");
  old.run("CREATE TABLE mailbox (id TEXT PRIMARY KEY, recipient TEXT NOT NULL, sender TEXT NOT NULL, envelope TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, delivered_at INTEGER, acked_at INTEGER)");
  old.run("CREATE TABLE meta (thread TEXT NOT NULL, n INTEGER PRIMARY KEY AUTOINCREMENT, envelope TEXT NOT NULL, received_at INTEGER NOT NULL)");
  const [r1] = records(1);
  old.query("INSERT INTO records VALUES ('thr_1', 0, 1, ?, ?, 0)").run(r1!.hash, JSON.stringify({ ...r1!.envelope, title: "secret plaintext" }));
  old.query("INSERT INTO heads VALUES ('thr_1', 0, 1, ?)").run(r1!.hash);
  old.close();
}

function tempDb() {
  const dir = mkdtempSync(join(tmpdir(), "bosun-relay-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return { dir, dbPath: join(dir, "relay.db") };
}
/** Database file contents. `-shm` is SQLite's WAL shared-memory index, which any reader rewrites; it holds no data. */
const snapshotDir = async (dir: string) => {
  const names = [...new Bun.Glob("*").scanSync(dir)].filter((n) => !n.endsWith("-shm")).sort();
  return Promise.all(names.map(async (n) => [n, Bun.hash(await Bun.file(join(dir, n)).arrayBuffer()).toString()]));
};

test("a database that predates the store format is refused and left untouched", async () => {
  const { dir, dbPath } = tempDb();
  legacyDb(dbPath);
  const before = await snapshotDir(dir);
  let err: unknown;
  try { await startRelay({ dbPath, devToken: "t0ken" }).stop(); } catch (e) { err = e; }
  expect(err).toBeInstanceOf(StoreIncompatibleError);
  expect((err as StoreIncompatibleError).detail).toEqual({ reason: "unversioned", found: null, expected: STORE_FORMAT, invalid: { records: 0, meta: 0, commands: 0, devices: 0, discovery: 0, grants: 0 } });
  expect(await snapshotDir(dir)).toEqual(before);
});

test("an unknown store format is refused and left untouched", async () => {
  const { dir, dbPath } = tempDb();
  const r = sqliteRelay({ dbPath });
  r.store.db.run("UPDATE store_meta SET value = '999' WHERE key = 'format'");
  await r.stop();
  const before = await snapshotDir(dir);
  expect(() => startRelay({ dbPath, devToken: "t0ken" })).toThrow(
    expect.objectContaining({ detail: expect.objectContaining({ reason: "format_mismatch", found: 999 }) }),
  );
  expect(await snapshotDir(dir)).toEqual(before);
});

test("a stamped database with a row that fails the current rules is refused and left untouched", async () => {
  const { dir, dbPath } = tempDb();
  const r = startRelay({ dbPath, devToken: "t0ken" });
  const w = new Client(r.port!);
  await w.connect("dev_mm");
  await appendAll(w, records(2));
  await r.stop();
  const db = new Database(dbPath);
  db.query("UPDATE records SET envelope = ? WHERE seq = 2").run(JSON.stringify({ ...records(2)[1]!.envelope, title: "secret" }));
  db.query("INSERT INTO mailbox (account, id, recipient, sender, envelope, created_at, expires_at) VALUES ('', 'cmd_1', 'dev_vm', 'dev_mm', '{}', 0, 9e15)").run();
  db.close();
  const before = await snapshotDir(dir);
  let err: unknown;
  try { await startRelay({ dbPath, devToken: "t0ken" }).stop(); } catch (e) { err = e; }
  expect((err as StoreIncompatibleError).detail).toEqual({ reason: "invalid_rows", found: STORE_FORMAT, expected: STORE_FORMAT, invalid: { records: 1, meta: 0, commands: 1, devices: 0, discovery: 0, grants: 0 } });
  expect(await snapshotDir(dir)).toEqual(before);
});

test("a fresh database is stamped with the current format and starts again after a restart", async () => {
  const { dbPath } = tempDb();
  const r1 = startRelay({ dbPath, devToken: "t0ken" });
  expect(r1.store.db.query<{ value: string }, []>("SELECT value FROM store_meta WHERE key = 'format'").get()!.value).toBe(String(STORE_FORMAT));
  const w = new Client(r1.port!);
  await w.connect("dev_mm");
  await appendAll(w, records(1));
  await r1.stop();
  const r2 = startRelay({ dbPath, devToken: "t0ken" });
  cleanup.push(r2.stop);
  expect(r2.store.head("thr_1")!.seq).toBe(1);
});

test("main exits non-zero with a store_incompatible line (counts only) on an old database", async () => {
  const { dbPath } = tempDb();
  legacyDb(dbPath);
  const tokenFile = `${dbPath}.token`;
  await Bun.write(tokenFile, "t0ken");
  const proc = Bun.spawn([process.execPath, join(import.meta.dir, "main.ts")], {
    env: { ...Bun.env, BOSUN_SHARED_TOKEN_RELAY: "1", BOSUN_ACCOUNT_DEV_TOKEN_FILE: tokenFile, BOSUN_ACCOUNT_SQLITE_PATH: dbPath, PORT: "0" }, stdout: "pipe", stderr: "pipe",
  });
  const [code, err] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
  expect(code).not.toBe(0);
  const line = JSON.parse(err.trim().split("\n").at(-1)!);
  expect(line).toMatchObject({ ev: "store_incompatible", reason: "unversioned" });
  expect(err).not.toContain("secret");
  expect(err).not.toContain("thr_1");
});

test("checkpoints the WAL periodically and truncates it on clean shutdown", async () => {
  const { dbPath } = tempDb();
  const r = sqliteRelay({ dbPath, checkpointIntervalMs: 20 });
  const w = new Client(r.port!);
  await w.connect("dev_mm");
  await appendAll(w, records(1));
  using observer = new Database(dbPath, { readonly: true });
  expect(observer.query("SELECT seq FROM heads").get()).toEqual({ seq: 1 });
  expect(r.store.db.query("PRAGMA journal_mode").get()).toEqual({ journal_mode: "wal" });
  expect(r.store.db.query("PRAGMA synchronous").get()).toEqual({ synchronous: 2 });
  expect(Bun.file(dbPath + "-wal").size).toBeGreaterThan(0);
  const count = async () => Number(/bosun_relay_checkpoints_total (\d+)/.exec(await metrics(r.port!))?.[1]);
  const before = await count();
  await waitUntil(async () => await count() > before);
  await r.stop();
  expect(await Bun.file(dbPath + "-wal").exists()).toBe(true);
  expect(Bun.file(dbPath + "-wal").size).toBe(0);
  expect(observer.query("SELECT seq FROM heads").get()).toEqual({ seq: 1 });
});

test("recovers acknowledged records and mailbox delivery markers after SIGKILL", async () => {
  const { dbPath } = tempDb();
  const tokenFile = `${dbPath}.token`;
  await Bun.write(tokenFile, "t0ken");
  const proc = Bun.spawn([process.execPath, join(import.meta.dir, "main.ts")], {
    env: { ...Bun.env, BOSUN_SHARED_TOKEN_RELAY: "1", BOSUN_ACCOUNT_DEV_TOKEN_FILE: tokenFile, BOSUN_ACCOUNT_SQLITE_PATH: dbPath, PORT: "0" }, stdout: "pipe",
  });
  cleanup.push(async () => { proc.kill("SIGKILL"); await proc.exited; });
  const stdout = proc.stdout.getReader();
  const decoder = new TextDecoder();
  let firstLine = "";
  try {
    while (!firstLine.includes("\n")) {
      const chunk = await stdout.read();
      if (chunk.done) throw new Error("relay exited before listening");
      firstLine += decoder.decode(chunk.value, { stream: true });
    }
  } finally {
    stdout.releaseLock();
  }
  const { port } = JSON.parse(firstLine.split("\n")[0]!) as { port: number };
  const w = new Client(port), recipient = new Client(port);
  await Promise.all([w.connect("dev_mm"), recipient.connect("dev_vm")]);
  const written = records(3);
  await appendAll(w, written);
  w.send(cmd("cmd_crash"));
  await w.next((m) => m.t === "queued");
  await recipient.next((m) => m.t === "cmd" && m.id === "cmd_crash");
  proc.kill("SIGKILL");
  await proc.exited;
  expect(proc.signalCode).toBe("SIGKILL");
  expect(Bun.file(dbPath + "-wal").size).toBeGreaterThan(0);

  const recovered = sqliteRelay({ dbPath, pageSize: 2 });
  const reader = new Client(recovered.port!), sender = new Client(recovered.port!);
  await Promise.all([reader.connect("dev_vm"), sender.connect("dev_mm")]);
  expect(reader.log.filter((m) => m.t === "cmd").map((m) => m.id)).toEqual(["cmd_crash"]);
  sender.send({ v: 0, t: "revoke", id: "cmd_crash" });
  expect(await sender.next((m) => m.t === "revoke_result")).toMatchObject({ result: "already_delivered" });
  reader.send({ v: 0, t: "sub", thread: "thr_1", after: 1 });
  expect(await reader.next((m) => m.t === "page_end" && !m.more)).toMatchObject({
    head: { epoch: 0, seq: 3, hash: b64u(written[2]!.hash) },
  });
  expect(reader.log.filter((m) => m.t === "rec")).toEqual(written.slice(1).map((r) => ({ ...r.envelope })));
});

// ---- re-review: backpressure never drops a record, page_end or mailbox_end ----

const bigBody = (n: number): RecordBody => ({ ...body(n), data: { text: "x".repeat(32 * 1024) } });

function largeRecords(count: number) {
  let prev = genesisHash();
  return Array.from({ length: count }, (_, i) => {
    const x = buildRecord({ thread: "thr_1", epoch: 0, seq: i + 1, prev, body: bigBody(i + 1), threadKey, writer });
    prev = x.hash;
    return x;
  });
}

async function assertThrottledCatchUp(count: number, kibPerSecond: number, catchUpTimeoutMs: number, heartbeatIntervalMs = 20_000) {
  const r = await relay({ heartbeatIntervalMs });
  const proxy = lossProxy(r.port!, kibPerSecond * 1024);
  const seed = new Client(r.port!);
  await seed.connect("dev_mm");
  const all = largeRecords(count);
  await appendAll(seed, all);
  seed.ws.close();
  await seed.closeEvent;

  const reader = new Client(proxy.port);
  await reader.connect("dev_phone");
  const started = performance.now();
  reader.send({ v: 0, t: "sub", thread: "thr_1" });
  const disconnected = reader.closeEvent.then(({ code, reason }) => {
    throw new Error(`throttled reader closed with ${code} ${reason}`);
  });
  await Promise.race([
    reader.next((m) => m.t === "page_end" && m.more === false, catchUpTimeoutMs).catch((cause) => {
      throw new Error("timed out waiting for the last catch-up page", { cause });
    }),
    disconnected,
  ]);
  expect(performance.now() - started).toBeGreaterThan(heartbeatIntervalMs);
  expect(reader.log.some((m) => m.t === "page_end" && m.more === true)).toBe(true);
  expect(reader.log.filter((m) => m.t === "rec")).toEqual(all.map((r) => ({ ...r.envelope })));

  const writerClient = new Client(r.port!);
  await writerClient.connect("dev_mm");
  const seq = count + 1;
  const live = records(1, { from: seq, prev: all.at(-1)!.hash })[0]!;
  await appendAll(writerClient, [live]);
  const received = await Promise.race([
    reader.next((m) => m.t === "rec" && m.seq === seq, 10_000).catch((cause) => {
      throw new Error("timed out waiting for the live record after catch-up", { cause });
    }),
    disconnected,
  ]);
  expect(received).toEqual({ ...live.envelope });
  expect(await metrics(r.port!)).toContain("bosun_relay_heartbeat_timeout_total 0\n");
}

test("a throttled reader catches up past a heartbeat interval and stays live", async () => {
  // Fewer than one nominal page, so a non-final page proves the relay hit send backpressure.
  await assertThrottledCatchUp(96, 320, 25_000, 6000);
}, 40_000);

test.skipIf(Bun.env.BOSUN_RELAY_SOAK !== "1")("a 256 KiB/s reader catches up on 300 large records without a heartbeat disconnect", async () => {
  await assertThrottledCatchUp(300, 256, 85_000);
}, 105_000);

test("a stalled catch-up times out and releases its connection slot", async () => {
  const r = await relay({ maxTokenConnections: 2, heartbeatIntervalMs: 500, heartbeatTimeoutMs: 1000 });
  const proxy = lossProxy(r.port!, 256 * 1024);
  const w = new Client(r.port!);
  await w.connect("dev_mm");
  await appendAll(w, largeRecords(300));
  const reader = new Client(proxy.port);
  await reader.connect("dev_phone");
  reader.send({ v: 0, t: "sub", thread: "thr_1" });
  await reader.next((m) => m.t === "rec" && m.seq === 4);
  const before = await metrics(r.port!);
  expect(before).toContain("bosun_relay_authenticated_connections 2\n");
  expect(before).toContain("bosun_relay_heartbeat_timeout_total 0\n");
  expect(reader.closed).toBeUndefined();
  // Keep the TCP connection open and stop reading so the relay's buffered writes cannot drain.
  proxy.stallDownstream();
  await waitUntil(async () => {
    const snapshot = await metrics(r.port!);
    return snapshot.includes("bosun_relay_heartbeat_timeout_total 1\n")
      && snapshot.includes("bosun_relay_authenticated_connections 1\n");
  });
  const replacement = new Client(r.port!);
  await replacement.connect("dev_replacement");
}, 10_000);

test("a large catch-up under backpressure delivers every record and every page_end", async () => {
  const r = await relay({ pageSize: 64, backpressureLimit: 64 * 1024 });
  const w = new Client(r.port!);
  await w.connect("dev_mm");
  const all = largeRecords(180);
  await appendAll(w, all);
  const s = new Client(r.port!);
  await s.connect("dev_phone");
  s.send({ v: 0, t: "sub", thread: "thr_1", epoch: 0, after: 0 });
  await s.next((m) => m.t === "page_end" && m.more === false, 15000);
  expect(s.closed).toBeUndefined();
  expect(s.log.filter((m) => m.t === "rec").map((m) => m.seq)).toEqual(Array.from({ length: 180 }, (_, i) => i + 1));
  const ends = s.log.filter((m) => m.t === "page_end");
  expect(ends.length).toBeGreaterThanOrEqual(3);
  expect(ends.reduce((n, m) => n + (m.count as number), 0)).toBe(180);
  // and the subscriber is live afterwards
  w.send(buildRecord({ thread: "thr_1", epoch: 0, seq: 181, prev: all.at(-1)!.hash, body: body(181), threadKey, writer }).envelope);
  expect((await s.next((m) => m.t === "rec" && m.seq === 181)).seq).toBe(181);
}, 30000);

test("a large mailbox drain under backpressure delivers every command before mailbox_end", async () => {
  const r = await relay({ backpressureLimit: 64 * 1024 });
  const parent = new Client(r.port!);
  await parent.connect("dev_mm");
  const ids = Array.from({ length: 150 }, (_, i) => `cmd_${i}`);
  for (const id of ids) {
    parent.send({ ...cmd(id), ct: bytes(96 * 1024, 9) });
    await parent.next((m) => m.t === "queued" && m.id === id);
  }
  const vm = new Client(r.port!);
  const end = await vm.connect("dev_vm");
  expect(end.count).toBe(150);
  expect(vm.closed).toBeUndefined();
  expect(vm.log.filter((m) => m.t === "cmd").map((m) => m.id)).toEqual(ids);
}, 30000);
