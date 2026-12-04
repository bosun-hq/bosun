import { expect, test } from "bun:test";
import { openBlob, sealBlob, type BlobReference } from "@bosun/crypto";
import { BlobTransfer } from "@bosun/crypto/blob-transfer";
import { addEntry, buildThreadMeta, createAccount, createDevice, deviceSigner, genesisEntry, joinRequest, projectThreadMeta, revokeEntry, stageThreadMetaProofs } from "@bosun/identity";
import {
  b64u, bootstrapSnapshotProjection, EMPTY_META_CURSOR, extendMetaCursor, metaEnvelopeDigest, META_FUTURE_MS,
  openRecord, sealMetaCheckpointPart, signMetaCheckpoint, SnapshotProjection, type RecordBody,
} from "@bosun/protocol";
import { SqliteEventLog } from "./eventlog.ts";
import { MachineIdentity } from "./identity.ts";
import { SnapshotMetaReplay } from "./snapshot-meta.ts";
import type { RelayMessage } from "./relay-client.ts";
import { SnapshotMaintenance, type SnapshotProofSource } from "./snapshots.ts";
import { DaemonStore } from "./store.ts";
import { fixture, relayUrl, until } from "./testing/e2e.ts";
import { envelopeHash, ThreadWriter } from "./writer.ts";

const now = Date.now();
const day = 86_400_000;

function setup(maxBytes?: number) {
  const store = new DaemonStore(new SqliteEventLog(":memory:"));
  const { keys } = createAccount();
  const phone = createDevice("client");
  const second = createDevice("client");
  const machine = createDevice("machine");
  const identity = new MachineIdentity(machine, keys.account, store.log.db);
  identity.extendList([genesisEntry(keys, joinRequest(phone, keys.account), 1)]);
  for (const device of [second, machine]) {
    identity.extendList([addEntry(identity.list, deviceSigner(phone), joinRequest(device, keys.account), 2)]);
  }
  const nonce = b64u(new Uint8Array(16).fill(1));
  const thread = identity.threadIdFor(nonce);
  identity.createThreadKey(thread, nonce);
  store.createThread({ thread, runtime: "fake", project: "", cwd: "", model: null, mode: "default" }, now);
  const writer = new ThreadWriter(thread, store, identity, () => {}, maxBytes === undefined ? {} : { maxBytes });
  const context = {
    thread, writer: identity.list.writer(machine.device),
    threadKeys: (key: string, epoch: number) => identity.keyForRecord(thread, key, epoch),
  };
  const ack = () => {
    const head = store.lastEnvelope(thread)!;
    store.setUplink(thread, head.epoch, head.seq);
    return head;
  };
  return { store, identity, thread, writer, context, phone, second, ack };
}

function message(id: number, text = "synthetic"): RecordBody {
  return { item: `itm_${id}`, kind: "assistant_message", status: "completed", ts: now, data: { text } };
}

function encryptedBlobs() {
  const objects = new Map<string, Uint8Array>();
  return {
    async upload(bytes: Uint8Array) {
      const { ciphertext, reference } = sealBlob(bytes);
      objects.set(reference.blob, ciphertext);
      return reference;
    },
    async download(ref: BlobReference) { return openBlob(ref, objects.get(ref.blob)!); },
  };
}

test("the writer waits for an acknowledged head and complete original proofs, then leaves an idle epoch alone", async () => {
  const f = setup();
  try {
    const clock = now + day + 60_000;
    const { identity, thread, writer, store, phone, second } = f;
    const metaContext = identity.threadMetaContext(thread);
    const title = (author: typeof phone, value: string, wall: number) =>
      buildThreadMeta({ field: "title", value, hlc: { wall, n: 0, dev: author.device } }, { ...metaContext, author, headEpoch: 0 });
    const earlier = title(phone, "earlier", now);
    const original = title(phone, "latest", now + 2);
    const otherAuthor = title(second, "other author", now + 1);
    const future = title(phone, "deferred", clock + META_FUTURE_MS + 1);
    let proofs: Awaited<ReturnType<SnapshotProofSource>>;
    const targets: Parameters<SnapshotProofSource>[0][] = [];
    const work = new SnapshotMaintenance(store, identity, encryptedBlobs(), async target => {
      targets.push(target);
      return proofs;
    }, () => clock, () => {});
    const signal = new AbortController().signal;
    writer.write(message(0, "first"));
    writer.write(message(0, "replacement"));
    await work.tick([writer], signal);
    expect(targets).toEqual([]);

    const last = f.ack();
    await work.tick([writer], signal);
    expect(targets).toEqual([{ thread, epoch: 0, seq: 2, headHash: b64u(envelopeHash(last)) }]);
    expect(store.lastEnvelope(thread)).toEqual(last);

    proofs = [earlier, original, otherAuthor, future, { ...original, sig: otherAuthor.sig }];
    await work.tick([writer], signal);
    expect(openRecord(f.ack(), f.context)).toMatchObject({
      envelope: { epoch: 1, seq: 1, key: last.key, prev: b64u(envelopeHash(last)) },
      body: { data: { fromEpoch: 0, upToSeq: 2, items: 1,
        state: { inline: [message(0, "replacement")] }, meta: { inline: [earlier, original, otherAuthor, future] },
      } },
    });
    expect(projectThreadMeta(proofs, metaContext, 1, clock).fields.title?.value).toBe("latest");
    await work.tick([writer], signal);
    expect(targets).toHaveLength(2);
  } finally {
    f.store.close();
  }
});

test("a failed blob upload or stale completion never advances the writer or crosses a revocation", async () => {
  const f = setup(1_500);
  try {
    const { writer, store, identity, thread, phone, second } = f;
    for (let i = 0; i < 8; i++) writer.write(message(i, "x".repeat(500)));
    const before = f.ack();
    const committed = encryptedBlobs();
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    let unavailable = true;
    const blobs = { ...committed, async upload(bytes: Uint8Array) {
      if (unavailable) throw new Error("Fixture storage unavailable");
      started.resolve();
      await finish.promise;
      return committed.upload(bytes);
    } };
    const logs: string[] = [];
    const work = new SnapshotMaintenance(store, identity, blobs, async () => [], () => now + day + 60_000, line => logs.push(line));
    const signal = new AbortController().signal;
    await work.tick([writer], signal);
    expect(logs).toEqual([`snapshot deferred thread=${thread} error=snapshot_unavailable`]);
    expect(store.lastEnvelope(thread)).toEqual(before);

    unavailable = false;
    const inFlight = work.tick([writer], signal);
    await started.promise;
    identity.extendList([revokeEntry(identity.list, deviceSigner(phone), second.device, 3, [])]);
    expect(identity.canWriteThread(thread)).toBe(false);
    expect(writer.rotate(4)).toBe(false);
    for (const text of identity.pendingGrants()) {
      const { scope, key, to } = JSON.parse(text);
      identity.markGrantStored(scope, key, to);
    }
    expect(writer.rotate(4)).toBe(true);
    finish.resolve();
    await inFlight;
    expect(openRecord(store.lastEnvelope(thread), f.context)).toMatchObject({
      envelope: { epoch: 1, seq: 1, key: "k2", prev: b64u(envelopeHash(before)) },
      body: { kind: "snapshot", data: { state: { carry: true }, upToSeq: before.seq, meta: { inline: [] } } },
    });
    expect(store.envelopeAt(thread, 1, 2)).toBeNull();
  } finally {
    f.store.close();
  }
});

test("an acknowledged append during upload invalidates the captured head", async () => {
  const f = setup(1_500);
  try {
    for (let i = 0; i < 8; i++) f.writer.write(message(i, "x".repeat(500)));
    const head = f.ack();
    const blobs = encryptedBlobs();
    const maintenance = new SnapshotMaintenance(f.store, f.identity, {
      ...blobs,
      async upload(bytes) {
        f.writer.write(message(8));
        f.ack();
        return blobs.upload(bytes);
      },
    }, async () => [], () => now + day + 60_000, () => {});
    await maintenance.tick([f.writer], new AbortController().signal);
    expect(f.store.lastEnvelope(f.thread)).toMatchObject({ epoch: head.epoch, seq: head.seq + 1 });
  } finally {
    f.store.close();
  }
});

test("a failed overflow notice rolls back the scheduled opener and writer cursor", async () => {
  const f = setup();
  try {
    const { identity, store, thread, writer } = f;
    writer.write(message(0));
    const previous = f.ack();
    const projection = new SnapshotProjection(thread);
    await projection.apply(openRecord(previous, f.context));
    const snapshot = await projection.prepare({
      writer: { deviceId: identity.machine.device, signingSeed: identity.machine.sign.seed },
      threadKey: identity.threadKey(thread), now, maxStateBytes: 2,
    });
    expect(snapshot.notice).toBe("snapshot_too_large");
    store.log.db.run(`CREATE TEMP TRIGGER fail_notice BEFORE INSERT ON items
      WHEN new.kind = 'notice' BEGIN SELECT RAISE(ABORT, 'failed notice'); END`);
    expect(() => writer.appendScheduledSnapshot(snapshot, now)).toThrow("failed notice");
    expect(store.lastEnvelope(thread)).toEqual(previous);
    store.log.db.run("DROP TRIGGER fail_notice");
    expect(writer.appendScheduledSnapshot(snapshot, now)).toBe(true);
    expect(openRecord(store.envelopeAt(thread, 1, 1), f.context)).toMatchObject({ body: { data: { state: { carry: true } } } });
    expect(openRecord(store.envelopeAt(thread, 1, 2), f.context)).toMatchObject({ body: { data: { code: "snapshot_too_large" } } });
    expect(writer.write(message(1))).toMatchObject({ epoch: 1, seq: 3 });
  } finally {
    f.store.close();
  }
});

test("snapshot metadata replay pins its first sampled tip and discards interrupted pages", async () => {
  const f = setup();
  try {
    const { thread, identity, phone } = f;
    const account = identity.account;
    const head = { thread, epoch: 0, seq: 1, headHash: EMPTY_META_CURSOR.hash };
    const messages: RelayMessage[] = [];
    const send = (message: RelayMessage) => { messages.push(message); return true; };
    let replay = new SnapshotMetaReplay(account, send);
    const proof = (n: number) => buildThreadMeta({ field: "title", value: String(n), hlc: { wall: now, n, dev: phone.device } },
      { ...identity.threadMetaContext(thread), author: phone, headEpoch: 0 });
    const proofs = [proof(0), proof(1), proof(2)];
    const [first, tip, later] = proofs.reduce<ReturnType<typeof extendMetaCursor>[]>((positions, envelope) => {
      positions.push(extendMetaCursor(account, thread, positions.at(-1) ?? EMPTY_META_CURSOR,
        metaEnvelopeDigest(new TextEncoder().encode(JSON.stringify(envelope)))));
      return positions;
    }, []);
    const begin = (signal: AbortSignal) => {
      const pending = replay.read(head, signal);
      const { id } = messages.at(-1)!.metaResume as { id: string };
      replay.receive({ t: "page_end", thread, count: 0, more: false, head: { epoch: 0, seq: 1, hash: head.headHash } });
      replay.receive({ ...proofs[0]! });
      replay.receive({ t: "meta_page_end", thread, id, after: EMPTY_META_CURSOR, next: first, head: tip, count: 1 });
      return { pending, id };
    };

    const interrupted = new AbortController();
    const incomplete = begin(interrupted.signal);
    interrupted.abort();
    expect(await incomplete.pending).toBeUndefined();

    const complete = begin(new AbortController().signal);
    replay.receive({ ...proofs[1]! });
    replay.receive({ ...proofs[2]! });
    replay.receive({ t: "meta_page_end", thread, id: complete.id, after: first, next: later, head: later, count: 2 });
    expect(await complete.pending).toEqual(proofs.slice(0, 2));

    // Pruning after the first page ACK can replace the rest of this capture with a signed base.
    const key = identity.threadMetaContext(thread).keyring.current!;
    const { part, ciphertext } = sealMetaCheckpointPart(proofs.slice(0, 2), key.secret);
    const checkpoint = signMetaCheckpoint({
      v: 0, t: "meta_checkpoint", account, thread, from: EMPTY_META_CURSOR, base: tip!,
      author: phone.device, ckpt: identity.list.checkpoint(), key: key.key, parts: [part],
    }, phone.sign.seed);
    replay = new SnapshotMetaReplay(account, send, {
      context: () => identity.threadMetaContext(thread),
      async download() { return ciphertext; },
    });
    const pruned = begin(new AbortController().signal);
    replay.receive({ t: "meta_reset_required", thread, id: pruned.id, checkpoint });
    await until(() => messages.at(-1)?.t === "sub");
    const resumed = messages.at(-1)!.metaResume as { id: string };
    expect(resumed).toMatchObject({ after: tip, compact: true, reject: true });
    expect(resumed.id).not.toBe(pruned.id);
    replay.receive({ t: "page_end", thread, count: 0, more: false, head: { epoch: 0, seq: 1, hash: head.headHash } });
    replay.receive({ ...proofs[2]! });
    replay.receive({ t: "meta_page_end", thread, id: resumed.id, after: tip, next: later, head: later, count: 1 });
    expect(await pruned.pending).toEqual(proofs.slice(0, 2));
  } finally {
    f.store.close();
  }
});

test("daemon startup verifies the negotiated relay metadata view before scheduling a snapshot", async () => {
  const f = await fixture({ signedRelay: true });
  try {
    const initial = await f.bosund();
    const thread = await f.createThread("fake");
    await until(() => initial.store.uplink(thread).seq === 1, 3_000, "acknowledged genesis");
    await initial.bosund.stop();
    initial.store.close();

    const enabled = await f.bosund({ now: () => Date.now() + day + 60_000 });
    await until(() => enabled.store.uplink(thread).epoch === 1, 3_000, "scheduled snapshot acknowledged by relay");
    expect(f.relay.store.head(thread, f.account)).toMatchObject({ epoch: 1, seq: 1 });
  } finally {
    await f.cleanup();
  }
});

test("daemon snapshot replay rejects checkpoint data before the record leg and before key activation", async () => {
  const f = setup();
  try {
    const { thread, identity, phone } = f;
    const { account, list } = identity;
    const context = identity.threadMetaContext(thread);
    const future = context.keyring.rotate(1);
    const { part, ciphertext } = sealMetaCheckpointPart([], future.secret);
    const base = extendMetaCursor(account, thread, EMPTY_META_CURSOR,
      metaEnvelopeDigest(new TextEncoder().encode("fixture row")));
    const checkpoint = signMetaCheckpoint({
      v: 0, t: "meta_checkpoint", account, thread, from: EMPTY_META_CURSOR, base,
      author: phone.device, ckpt: list.checkpoint(), key: future.key, parts: [part],
    }, phone.sign.seed);
    const head = { thread, epoch: 0, seq: 1, headHash: EMPTY_META_CURSOR.hash };
    let id: unknown;
    let downloads = 0;
    const replay = new SnapshotMetaReplay(account, message => {
      id = (message.metaResume as Record<string, unknown>).id;
      return true;
    }, {
      context: () => context,
      async download() { downloads++; return ciphertext; },
    });
    const reset = () => replay.receive({ t: "meta_reset_required", thread, id, checkpoint });
    const early = replay.read(head, new AbortController().signal);
    reset();
    expect(await early).toBeUndefined();

    const unactivated = replay.read(head, new AbortController().signal);
    replay.receive({ t: "page_end", thread, more: false, count: 0, head: { epoch: 0, seq: 1, hash: head.headHash } });
    reset();
    expect(await unactivated).toBeUndefined();
    expect(downloads).toBe(0);
  } finally {
    f.store.close();
  }
});

test.each([false, true])("scheduled daemon snapshot recovers a pruned metadata checkpoint and retained tail (scoped: %s)", async scoped => {
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const port = probe.port!;
  await probe.stop(true);
  const objects = new Map<string, Uint8Array>();
  const blobFetch = (async (url: URL, options?: RequestInit) => {
    if (options?.method === "PUT") return fetch(new URL(url.pathname, `http://127.0.0.1:${port}`), options);
    const value = objects.get(url.pathname.slice(1));
    return value ? new Response(new Uint8Array(value)) : new Response(null, { status: 404 });
  }) as typeof fetch;
  const f = await fixture({ signedRelay: true, ...(scoped && { deletionFixture: true }), port, metaPrune: true, blobs: {
    uploadUrl: `https://127.0.0.1:${port}/v0/blobs/`,
    objects: {
      async put(key, bytes) { objects.set(key, bytes.slice()); },
      async copy(from, to) { objects.set(to, objects.get(from)!.slice()); },
      async delete(key) { objects.delete(key); },
      download(key) { return `https://objects.example/${key}`; },
    },
  } });
  try {
    const initial = await f.bosund();
    const thread = await f.createThread("fake");
    await until(() => initial.store.uplink(thread).seq === 1, 3_000, "acknowledged genesis");
    const { keys: phone, list, keyrings } = f.client;
    const keyring = keyrings.get(thread)!;
    const key = keyring.current!;
    const context = { list, keyring, author: phone, headEpoch: 0 };
    const hlc = { wall: now, n: 0, dev: phone.device };
    const original = buildThreadMeta({ field: "title", value: "Recovered title", hlc }, context);
    const tail = buildThreadMeta({ field: "pinned", value: true, hlc }, context);
    const ws = f.client.ws!;
    const send = (message: RelayMessage) => { ws.send(JSON.stringify(message)); return true; };
    send({ ...original });
    await until(() => f.relay.store.metadata.head(f.account, thread).seq === 1, 3_000, "checkpoint source row");
    const base = f.relay.store.metadata.head(f.account, thread);
    const { part, ciphertext } = sealMetaCheckpointPart([original], key.secret);
    const transfer = new BlobTransfer(relayUrl(port), message => send({ ...message, ...(scoped && { thread }) }), blobFetch);
    ws.addEventListener("message", event => transfer.receive(JSON.parse(String(event.data))));
    await transfer.uploadCiphertext(part.blob, ciphertext);
    send(signMetaCheckpoint({
      v: 0, t: "meta_checkpoint", account: f.account, thread, from: EMPTY_META_CURSOR, base,
      author: phone.device, ckpt: list.checkpoint(), key: key.key, parts: [part],
    }, phone.sign.seed));
    await until(() => f.client.inbox.some(message => message.t === "meta_checkpoint_stored"), 3_000, "metadata prune");

    const id = b64u(crypto.getRandomValues(new Uint8Array(16)));
    send({ v: 0, t: "sub", thread, epoch: 0, after: 1, metaResume: { id, after: base, compact: true, reject: true } });
    await until(() => f.client.inbox.some(message => message.t === "meta_page_end" && message.id === id));
    send({ v: 0, t: "meta_page_ack", thread, id, next: base });
    await until(() => f.client.inbox.some(message => message.t === "meta_live" && message.id === id));
    send({ v: 0, t: "meta_publish", thread, id, since: base, envelope: JSON.stringify(tail) });
    await until(() => f.relay.store.metadata.head(f.account, thread).seq === 2, 3_000, "retained metadata tail");
    await initial.bosund.stop();
    initial.store.close();

    const enabled = await f.bosund({ now: () => Date.now() + day + 60_000, blobFetch });
    await until(() => enabled.store.uplink(thread).epoch === 1, 3_000, "scheduled snapshot after metadata prune");
    const snapshot = openRecord(enabled.store.envelopeAt(thread, 1, 1), {
      thread, writer: enabled.identity.list.writer(enabled.identity.machine.device),
      threadKeys: (keyId, epoch) => enabled.identity.keyForRecord(thread, keyId, epoch),
    });
    expect(snapshot).toMatchObject({ body: { data: { meta: { inline: [original, tail] } } } });
  } finally {
    await f.cleanup();
  }
});

test("a fresh projection reads a 10k-record history from the writer's authenticated BSB0 snapshot and signed tail", async () => {
  const f = setup();
  try {
    const { identity, writer, store, thread, phone } = f;
    const snapshotAt = 9_000;
    const total = 10_000;
    for (let i = 0; i < snapshotAt; i++) writer.write(message(i));
    f.ack();
    const context = identity.threadMetaContext(thread);
    const title = buildThreadMeta({ field: "title", value: "Synthetic history", hlc: { wall: now, n: 0, dev: phone.device } },
      { ...context, author: phone, headEpoch: 0 });
    const blobs = encryptedBlobs();
    const work = new SnapshotMaintenance(store, identity, blobs, async () => [title], () => now, () => {});
    await work.tick([writer], new AbortController().signal);
    const opener = openRecord(store.envelopeAt(thread, 1, 1), f.context);
    expect(opener).toMatchObject({ body: { data: { items: snapshotAt, state: { parts: expect.any(Array) } } } });

    for (let i = snapshotAt; i < total; i++) writer.write(message(i));
    const head = store.lastEnvelope(thread)!;
    let seen = 0;
    const fresh = await bootstrapSnapshotProjection({
      thread, blobs, verifyMeta: (proofs, epoch) => stageThreadMetaProofs(proofs, context, epoch),
      async *readFrom(epoch = head.epoch) {
        expect(epoch).toBe(1);
        for (let after = 0; after < head.seq;) {
          for (const { envelope } of store.envelopesAfter(thread, epoch, after, 200)) {
            seen++;
            after = envelope.seq;
            yield openRecord(envelope, f.context);
          }
        }
      },
    });
    expect(seen).toBe(1 + total - snapshotAt);
    expect(fresh.position()).toEqual({ epoch: 1, seq: seen, headHash: b64u(envelopeHash(head)) });
    expect(fresh.items().map(item => item.item)).toEqual(Array.from({ length: total }, (_, i) => `itm_${i}`));
    expect(fresh.metaProofs()).toEqual([title]);
  } finally {
    f.store.close();
  }
}, 25_000);
