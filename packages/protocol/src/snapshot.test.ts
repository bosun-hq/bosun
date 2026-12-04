import { expect, spyOn, test } from "bun:test";
import { canonicalBytes, ed25519PublicKey, openBlob, sealBlob, type BlobReference } from "@bosun/crypto";
import { b64u, bootstrapSnapshotProjection, buildRecord, genesisHash, openRecord, SnapshotProjection, type MetaEnvelope, type OpenedRecord, type RecordBody, type SnapshotBlobs } from "./index.ts";

const thread = "thr_snapshot";
const writer = { deviceId: "dev_writer", signingSeed: new Uint8Array(32).fill(3) };
const threadKey = { id: "k0", key: new Uint8Array(32).fill(4) };
const nextKey = { id: "k1", key: new Uint8Array(32).fill(5) };
const context = {
  thread, writer: { deviceId: writer.deviceId, publicKey: ed25519PublicKey(writer.signingSeed) },
  threadKeys: (id: string, epoch: number) => epoch === 0 && id === threadKey.id ? threadKey.key
    : epoch === 1 && id === nextKey.id ? nextKey.key : undefined,
};
const item = (id: string, text: string): RecordBody => ({
  item: id, kind: "assistant_message", status: "completed", ts: 1, data: { text },
});
const snapshotInput = { writer, threadKey: nextKey, now: 1 };
const genesis = (body: RecordBody) => buildRecord({ thread, writer, threadKey, body, epoch: 0, seq: 1, prev: genesisHash() });

test("reasoning snapshots preserve the first terminal duration across a future status and a late update", async () => {
  const thought: RecordBody = { item: "thought", kind: "reasoning", status: "cancelled", ts: 1,
    data: { text: null, summary: [], durationMs: 1250 } };
  const first = genesis(thought);
  const future = buildRecord({ thread, writer, threadKey, epoch: 0, seq: 2, prev: first.hash,
    body: { ...thought, status: "future" as RecordBody["status"], data: {} } });
  const late = buildRecord({ thread, writer, threadKey, epoch: 0, seq: 3, prev: future.hash,
    body: { ...thought, status: "completed", data: { ...thought.data, summary: ["Late text"], durationMs: 3000 } } });
  const history = new SnapshotProjection(thread);
  for (const record of [first, future, late]) await history.apply(openRecord(record.envelope, context));
  const snapshot = await history.prepare(snapshotInput);
  const fresh = new SnapshotProjection(thread);
  await fresh.apply(openRecord(snapshot.envelope, context));
  expect(fresh.items()).toMatchObject([{ kind: "reasoning", data: { summary: ["Late text"], durationMs: 1250 } }]);
});

function fixtureBlobs() {
  const objects = new Map<string, Uint8Array>();
  const blobs: SnapshotBlobs = {
    upload: async (plaintext) => {
      const { reference, ciphertext } = sealBlob(plaintext);
      objects.set(reference.blob, ciphertext);
      return reference;
    },
    download: async (reference) => {
      const ciphertext = objects.get(reference.blob);
      if (!ciphertext) throw new Error("Missing blob");
      return openBlob(reference, ciphertext);
    },
  };
  return { blobs, objects };
}

test("inline snapshots carry normal record data and use the new epoch key", async () => {
  const history = new SnapshotProjection(thread);
  const first = genesis(item("z", "initial"));
  let prev = first.hash;
  await history.apply(openRecord(first.envelope, context));
  for (const [seq, data] of [item("a", "second"), item("z", "updated")].entries()) {
    const record = buildRecord({ thread, writer, threadKey, body: data, epoch: 0, seq: seq + 2, prev });
    await history.apply(openRecord(record.envelope, context));
    prev = record.hash;
  }
  const snapshot = await history.prepare(snapshotInput);
  expect(snapshot.envelope).toMatchObject({ epoch: 1, seq: 1, prev: b64u(prev), key: nextKey.id });
  const freshContext = { ...context, threadKeys: (id: string, epoch: number) => epoch === 1 && id === nextKey.id ? nextKey.key : undefined };
  expect(() => openRecord(first.envelope, freshContext)).toThrow(expect.objectContaining({ code: "missing_key" }));
  const opened = openRecord(snapshot.envelope, freshContext);
  expect(opened).toMatchObject({ body: { kind: "snapshot", data: {
    fromEpoch: 0, upToSeq: 3, headHash: b64u(prev), items: 2,
    state: { inline: [item("z", "updated"), item("a", "second")] },
  } } });
  const fresh = new SnapshotProjection(thread);
  await fresh.apply(opened);
  await history.apply(opened);
  expect(fresh.items()).toEqual(history.items());
  expect(fresh.position()).toEqual(history.position());
});

test("expired snapshot can be replayed from genesis without advancing an unseeded cursor", async () => {
  const first = genesis(item("one", "x".repeat(2_000)));
  const history = new SnapshotProjection(thread);
  await history.apply(openRecord(first.envelope, context));
  const { blobs, objects } = fixtureBlobs();
  const snapshot = await history.prepare({ ...snapshotInput, blobs, maxEnvelopeBytes: 900 });
  const [digest, ciphertext] = [...objects.entries()][0]!;
  const opened = openRecord(snapshot.envelope, context);
  const fresh = new SnapshotProjection(thread);
  const initial = fresh.position();
  const last = ciphertext.length - 1;
  ciphertext[last] = ciphertext[last]! ^ 1;
  await expect(fresh.apply(opened, blobs)).rejects.toMatchObject({ code: "snapshot_unavailable" });
  expect(fresh.position()).toEqual(initial);
  objects.delete(digest);
  await expect(fresh.apply(opened, blobs)).rejects.toMatchObject({ code: "snapshot_unavailable" });
  expect(fresh.position()).toEqual(initial);
  expect(fresh.items()).toEqual([]);
  await fresh.apply(openRecord(first.envelope, context));
  await fresh.apply(opened, blobs, { replay: true });
  expect(fresh.items()).toEqual(history.items());
  expect(fresh.position()).toMatchObject({ epoch: 1, seq: 1 });
});

test("oversize state produces a carry checkpoint and notice before upload", async () => {
  const first = genesis(item("one", "x".repeat(2_000)));
  const history = new SnapshotProjection(thread);
  await history.apply(openRecord(first.envelope, context));
  const head = history.position();
  const { blobs, objects } = fixtureBlobs();
  const prepared = await history.prepare({ ...snapshotInput, blobs, maxEnvelopeBytes: 900, maxStateBytes: 1_000 });
  expect(prepared.notice).toBe("snapshot_too_large");
  expect(openRecord(prepared.envelope, context)).toMatchObject({ body: { data: {
    items: 1, state: { carry: true }, meta: { inline: [] },
  } } });
  expect(objects.size).toBe(0);
  expect(history.position()).toEqual(head);
  const tail = buildRecord({ thread, writer, threadKey, body: item("two", "tail"), epoch: 0, seq: 2, prev: first.hash });
  await history.apply(openRecord(tail.envelope, context));
  expect(history.position()).toMatchObject({ epoch: 0, seq: 2 });
});

test("snapshot rejects malformed boundaries and item state without adopting machine-supplied meta", async () => {
  const first = genesis(item("a", "first"));
  const fake = (data: RecordBody["data"]) => openRecord(buildRecord({
    thread, writer, threadKey: nextKey, epoch: 1, seq: 1, prev: first.hash,
    body: { item: "snapshot", kind: "snapshot", status: "completed", ts: 1, data: {
      fromEpoch: 0, upToSeq: 1, headHash: b64u(first.hash), meta: { inline: [] }, ...data,
    } },
  }).envelope, context);
  const original = item("a", "first");
  const projection = new SnapshotProjection(thread);
  const caughtUp = new SnapshotProjection(thread);
  await caughtUp.apply(openRecord(first.envelope, context));
  const cached = caughtUp.position();
  for (const [data, code] of [
    [{ items: 1, state: { inline: [original] }, headHash: b64u(genesisHash()) }, "bad_snapshot"],
    [{ items: 1, state: { inline: [] } }, "snapshot_corrupt"],
    [{ items: 2, state: { inline: [original, original] } }, "snapshot_corrupt"],
    [{ items: 1, state: { inline: [{ ...original, kind: "snapshot" }] } }, "snapshot_corrupt"],
    [{ items: 1, state: { inline: [original], carry: true } }, "snapshot_corrupt"],
    [{ items: 1, state: { inline: [original] }, meta: { title: { value: "forged" } } }, "snapshot_corrupt"],
    [{ items: 1, state: { inline: [original] }, meta: { inline: [{ field: "title", value: "forged" }] } }, "snapshot_corrupt"],
    [{ items: 1, state: { carry: true }, meta: { inline: [fixtureMeta("dev_a")] } }, "snapshot_corrupt"],
  ] as const) {
    const snapshot = fake(data);
    await expect(projection.apply(snapshot)).rejects.toMatchObject({ code });
    await expect(caughtUp.apply(snapshot)).rejects.toMatchObject({ code });
    expect(projection.position().seq).toBe(0);
    expect(caughtUp.position()).toEqual(cached);
  }
  await projection.apply(fake({ items: 1, state: { inline: [original] } }));
  expect(projection.items()).toEqual([original]);
});

test("unknown latest versions replace actionable items and survive snapshot bootstrap", async () => {
  const first = genesis({ item: "approval", kind: "approval_request", status: "waiting", ts: 1, data: {} });
  const update = buildRecord({ thread, writer, threadKey, epoch: 0, seq: 2, prev: first.hash,
    body: { item: "approval", kind: "approval_request", status: "future_status", ts: 2, data: {} } as unknown as RecordBody,
  });
  const source = new SnapshotProjection(thread);
  await source.apply(openRecord(first.envelope, context));
  await source.apply(openRecord(update.envelope, context));
  const snapshot = await source.prepare(snapshotInput);
  const fresh = new SnapshotProjection(thread);
  await fresh.apply(openRecord(snapshot.envelope, context));
  expect(source.items()).toEqual([{ item: "approval", kind: "unsupported", originalKind: "approval_request" }]);
  expect(fresh.items()).toEqual(source.items());
});

test("applied records and snapshots own their verified body and hash", async () => {
  const first = genesis(item("a", "signed"));
  const opened = openRecord(first.envelope, context);
  if (!opened.supported) throw new Error("Unexpected unsupported fixture");
  const source = new SnapshotProjection(thread);
  await source.apply(opened);
  opened.body.data.text = "mutated";
  opened.hash.fill(0);
  expect(source.position().headHash).toBe(b64u(first.hash));
  expect(source.items()).toEqual([item("a", "signed")]);

  const snapshot = await source.prepare(snapshotInput);
  const seed = openRecord(snapshot.envelope, context);
  if (!seed.supported) throw new Error("Unexpected unsupported fixture");
  const fresh = new SnapshotProjection(thread);
  await fresh.apply(seed);
  (seed.body.data.state as { inline: RecordBody[] }).inline[0]!.data.text = "mutated";
  seed.hash.fill(0);
  expect(fresh.position().headHash).toBe(b64u(snapshot.hash));
  expect(fresh.items()).toEqual([item("a", "signed")]);
});

const fixtureMeta = (author: string, size = 80): MetaEnvelope => ({
  v: 0, t: "meta", author, thread, key: nextKey.id,
  nonce: b64u(new Uint8Array(24)), ct: b64u(new Uint8Array(size)), sig: b64u(new Uint8Array(64)),
});

test("state and meta parts are independently canonical with declared totals and atomic staged proofs", async () => {
  const source = new SnapshotProjection(thread);
  const rows = Array.from({ length: 3 }, (_, i) => item(`i${i}`, "😀".repeat(75)));
  let prev = genesisHash();
  for (const [i, body] of rows.entries()) {
    const record = buildRecord({ thread, writer, threadKey, body, epoch: 0, seq: i + 1, prev });
    await source.apply(openRecord(record.envelope, context));
    prev = record.hash;
  }
  const meta = [fixtureMeta("dev_a", 235), fixtureMeta("dev_b", 235)];
  const { blobs, objects } = fixtureBlobs();
  const prepared = await source.prepare({ ...snapshotInput, meta, blobs, maxPartBytes: 600, maxEnvelopeBytes: 1_450 });
  const opened = openRecord(prepared.envelope, context);
  if (!opened.supported) throw new Error("Expected a snapshot");
  const state = opened.body.data.state as { items: number; bytes: number; parts: BlobReference[] };
  const proofs = opened.body.data.meta as { parts: BlobReference[] };
  expect(state.parts).toHaveLength(3);
  expect(proofs.parts).toHaveLength(2);
  expect(state.items).toBe(rows.length);
  expect(state.bytes).toBe(state.parts.reduce((sum, part) => sum + part.size, 0));
  for (const [i, part] of state.parts.entries()) expect(openBlob(part, objects.get(part.blob)!)).toEqual(canonicalBytes([rows[i]]));
  for (const [i, part] of proofs.parts.entries()) expect(openBlob(part, objects.get(part.blob)!)).toEqual(canonicalBytes([meta[i]]));

  let verifications = 0;
  const verifyMeta = (input: readonly MetaEnvelope[], epoch: number) => {
    expect(input).toEqual(meta);
    expect(epoch).toBe(1);
    verifications++;
    return input.slice(0, 1);
  };
  const target = new SnapshotProjection(thread);
  const missing = proofs.parts[1]!;
  const bytes = objects.get(missing.blob)!;
  objects.delete(missing.blob);
  await expect(target.apply(opened, blobs, { verifyMeta })).rejects.toMatchObject({ code: "snapshot_unavailable" });
  expect(target.position().seq).toBe(0);
  expect(target.items()).toEqual([]);
  expect(target.metaProofs()).toEqual([]);
  expect(verifications).toBe(0);
  objects.set(missing.blob, bytes);

  await expect(target.apply(opened, blobs)).rejects.toMatchObject({ code: "snapshot_unavailable" });
  await target.apply(opened, blobs, { verifyMeta });
  expect(target.items()).toEqual(rows);
  expect(target.metaProofs()).toEqual(meta.slice(0, 1));
  expect(verifications).toBe(1);
});

test("multipart reader rejects count and byte mismatches, duplicates and noncanonical arrays", async () => {
  const row = item("a", "initial");
  const first = genesis(row);
  const { blobs, objects } = fixtureBlobs();
  const commit = (plaintext: Uint8Array) => {
    const { reference, ciphertext } = sealBlob(plaintext);
    objects.set(reference.blob, ciphertext);
    return reference;
  };
  const good = commit(canonicalBytes([row]));
  const duplicated = commit(canonicalBytes([row]));
  const noncanonical = commit(new TextEncoder().encode(` ${JSON.stringify([row])}`));
  const invalid = [
    { parts: [good], items: 1, bytes: good.size + 1 },
    { parts: [good], items: 2, bytes: good.size },
    { parts: [good, duplicated], items: 1, bytes: good.size + duplicated.size },
    { parts: [noncanonical], items: 1, bytes: noncanonical.size },
    { parts: Array.from({ length: 17 }, () => good), items: 17, bytes: 17 * good.size },
  ];
  const fresh = new SnapshotProjection(thread);
  for (const state of invalid) {
    const opened = openRecord(buildRecord({ thread, writer, threadKey: nextKey, epoch: 1, seq: 1, prev: first.hash,
      body: { item: "snapshot", kind: "snapshot", status: "completed", ts: 1, data: {
        fromEpoch: 0, upToSeq: 1, headHash: b64u(first.hash), items: state.items, state, meta: { inline: [] },
      } },
    }).envelope, context);
    await expect(fresh.apply(opened, blobs)).rejects.toMatchObject({ code: "snapshot_corrupt" });
    expect(fresh.position().seq).toBe(0);
  }
});

test("bootstrap retries older epochs on corrupt meta, missing state and rotation carry", async () => {
  const first = genesis(item("a", "x".repeat(1_200)));
  const source = new SnapshotProjection(thread);
  const { blobs, objects } = fixtureBlobs();
  const anyEpoch = { ...context, threadKeys: (id: string) => id === threadKey.id ? threadKey.key : nextKey.key };
  const log: OpenedRecord[] = [openRecord(first.envelope, anyEpoch)];
  await source.apply(log[0]!);
  const prepare = async (args: Parameters<SnapshotProjection["prepare"]>[0]) => {
    const result = await source.prepare(args);
    const opened = openRecord(result.envelope, anyEpoch);
    log.push(opened);
    await source.apply(opened, blobs, { replay: true });
    return result;
  };
  await prepare({ ...snapshotInput, blobs, maxEnvelopeBytes: 900 });
  objects.clear();
  await prepare({ ...snapshotInput, blobs, meta: [fixtureMeta("dev_a", 320)], maxEnvelopeBytes: 1_050 });
  const meta = log[2]!.supported ? log[2]!.body.data.meta as { parts: BlobReference[] } : undefined;
  expect(meta?.parts).toHaveLength(1);
  const damaged = objects.get(meta!.parts[0]!.blob)!;
  damaged[damaged.length - 1] = damaged.at(-1)! ^ 1;
  const outage: SnapshotBlobs = {
    upload: async () => { throw new Error("offline"); },
    download: async () => { throw new Error("offline"); },
  };
  const rotation = await prepare({ ...snapshotInput, rotation: true, blobs: outage });
  expect(rotation.notice).toBeUndefined();
  expect(log[3]).toMatchObject({ body: { data: { state: { carry: true }, meta: { inline: [] } } } });
  const tail = buildRecord({ thread, writer, threadKey: nextKey, epoch: 3, seq: 2, prev: rotation.hash, body: item("b", "after rotation") });
  log.push(openRecord(tail.envelope, anyEpoch));

  const attempts: (number | undefined)[] = [];
  const fresh = await bootstrapSnapshotProjection({
    thread, blobs,
    async *readFrom(epoch) {
      attempts.push(epoch);
      for (const record of log) if (record.envelope.epoch >= (epoch ?? 3)) yield record;
    },
  });
  expect(attempts).toEqual([undefined, 2, 1, 0]);
  expect(fresh.items()).toEqual([item("a", "x".repeat(1_200)), item("b", "after rotation")]);
  expect(fresh.position()).toEqual({ epoch: 3, seq: 2, headHash: b64u(tail.hash) });
});

test.each(["state", "meta"] as const)("a stalled %s part falls back without retrying its download", async part => {
  const first = genesis(item("a", "x".repeat(1_200)));
  const prior = openRecord(first.envelope, context);
  const source = new SnapshotProjection(thread);
  await source.apply(prior);
  const { blobs } = fixtureBlobs();
  const prepared = await source.prepare({
    ...snapshotInput, blobs, meta: [fixtureMeta("dev_a", 320)], maxEnvelopeBytes: 1_050,
  });
  const opener = openRecord(prepared.envelope, context);
  if (!opener.supported) throw new Error("Expected a supported snapshot");
  const { parts } = opener.body.data[part] as { parts: BlobReference[] };
  expect(parts).toHaveLength(1);
  const stalled = parts[0]!.blob;
  const abort = new AbortController();
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  const timer = spyOn(AbortSignal, "timeout").mockImplementation(ms => ms === 30_000 ? abort.signal : timeout(ms));
  let stalls = 0;
  try {
    const attempts: (number | undefined)[] = [];
    const fresh = await bootstrapSnapshotProjection({
      thread,
      blobs: { ...blobs, download: async ref => {
        if (ref.blob !== stalled) return blobs.download(ref);
        stalls++;
        queueMicrotask(() => abort.abort());
        return new Promise<Uint8Array>(() => {});
      } },
      async *readFrom(epoch) {
        attempts.push(epoch);
        if (epoch === 0) yield prior;
        yield opener;
      },
    });
    expect(attempts).toEqual([undefined, 0]);
    expect(stalls).toBe(1);
    expect(fresh.items()).toEqual(source.items());
    expect(fresh.position()).toMatchObject({ epoch: 1, seq: 1 });
  } finally {
    timer.mockRestore();
  }
});

test("proof overflow chooses carry before committing any part", async () => {
  const source = new SnapshotProjection(thread);
  await source.apply(openRecord(genesis(item("a", "a")).envelope, context));
  const { blobs, objects } = fixtureBlobs();
  const meta = Array.from({ length: 5 }, (_, i) => fixtureMeta(`dev_${i}`, 235));
  const snapshot = await source.prepare({ ...snapshotInput, meta, blobs, maxPartBytes: 600 });
  expect(snapshot.notice).toBe("snapshot_too_large");
  expect(objects.size).toBe(0);
  expect(openRecord(snapshot.envelope, context)).toMatchObject({ body: { data: {
    state: { carry: true }, meta: { inline: [] },
  } } });
});

test("asynchronous proof staging cannot replace a projection that advanced meanwhile", async () => {
  const first = genesis(item("a", "initial"));
  const source = new SnapshotProjection(thread);
  await source.apply(openRecord(first.envelope, context));
  const proof = fixtureMeta("dev_a");
  const snapshot = await source.prepare({ ...snapshotInput, meta: [proof] });
  const fresh = new SnapshotProjection(thread);
  let release!: (proofs: MetaEnvelope[]) => void;
  const staging = fresh.apply(openRecord(snapshot.envelope, context), undefined, {
    verifyMeta: () => new Promise(resolve => { release = resolve; }),
  });
  await fresh.apply(openRecord(first.envelope, context));
  release([proof]);
  await expect(staging).rejects.toMatchObject({ code: "snapshot_stale" });
  expect(fresh.position()).toEqual(source.position());
  expect(fresh.items()).toEqual(source.items());
  expect(fresh.metaProofs()).toEqual([]);
});

test("later snapshots cannot erase or duplicate an accepted signed client proof", async () => {
  const source = new SnapshotProjection(thread);
  await source.apply(openRecord(genesis(item("a", "initial")).envelope, context));
  const proof = fixtureMeta("dev_a");
  const anyEpoch = { ...context, threadKeys: (id: string) => id === threadKey.id ? threadKey.key : nextKey.key };
  const target = new SnapshotProjection(thread);
  const verifyMeta = (proofs: readonly MetaEnvelope[]) => proofs;
  for (const meta of [[proof], [proof], []]) {
    const snapshot = await source.prepare({ ...snapshotInput, meta });
    const opened = openRecord(snapshot.envelope, anyEpoch);
    await source.apply(opened, undefined, { replay: true });
    await target.apply(opened, undefined, { verifyMeta });
    expect(target.metaProofs()).toEqual([proof]);
  }
  expect(target.position().epoch).toBe(3);
});
