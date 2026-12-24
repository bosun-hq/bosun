import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sealBlob } from "@bosun/crypto";
import {
  addEntry, createAccount, createDevice, DeviceList, deviceSigner, entryHash, genesisEntry, joinRequest,
  revokeEntry, signThreadDeleted, threadKey, type DeviceEntry,
} from "@bosun/identity";
import {
  b64u, buildMeta, buildRecord, EMPTY_META_CURSOR, extendMetaCursor, genesisHash, metaEnvelopeDigest, signMetaCheckpoint,
} from "@bosun/protocol";
import { BlobService, type BlobObjects } from "./blobs.ts";
import { pgQuery } from "./meta-retention.ts";
import { PgStore } from "./pg-store.ts";
import { Store } from "./store.ts";
import { testPostgresDatabase, testPostgresStore, testPostgresUrl } from "./test-postgres.ts";
import { ThreadPurge } from "./thread-purge.ts";

test("managed blob scope, in-flight copy, and exact object purge survive restart", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bosun-purge-"));
  const pg = testPostgresUrl ? await testPostgresDatabase(testPostgresUrl) : undefined;
  const open = () => pg ? testPostgresStore(pg.url) : new Store(join(dir, "relay.db"));
  let store = await open();
  let now = 1_000;
  const keys = createAccount().keys;
  const { account } = keys;
  const list = new DeviceList(account);
  const writer = createDevice("machine"), reader = createDevice("client"), stranger = createDevice("client");
  const member = { account, device: writer.device };
  const add = async (entry: DeviceEntry) => {
    list.append(entry);
    await store.devAppend(account, entry.seq, entryHash(entry), JSON.stringify(entry), now);
  };
  const rows = (statement: string, ...args: (string | number)[]) => {
    const db = store.db;
    return db instanceof Database ? db.query(statement).all(...args) : pgQuery(db, statement, ...args);
  };
  const objects = new Map<string, Uint8Array>();
  const copyStarted = Promise.withResolvers<string>();
  const releaseCopy = Promise.withResolvers<void>();
  const deleted: string[] = [];
  let loseDeleteReply = true;
  const storage: BlobObjects = {
    async put(key, bytes) { objects.set(key, bytes); },
    async copy(source, destination) {
      copyStarted.resolve(destination);
      await releaseCopy.promise;
      objects.set(destination, objects.get(source)!);
    },
    async delete(key) {
      deleted.push(key);
      objects.delete(key);
      if (loseDeleteReply) {
        loseDeleteReply = false;
        throw new Error("fixture lost DELETE response");
      }
    },
    download(key) { return `https://objects.test/${key}`; },
  };
  const blobService = () => new BlobService(store.db, {
    now: () => now, objects: storage, uploadUrl: "https://relay.test/v0/blobs/",
    managed: () => true, active: m => m.account === account && list.isActive(m.device), quotaBytes: 256,
  });
  let blobs = blobService();
  const purgeService = () => new ThreadPurge(store.db, () => now, {
    hasLease: (a, blob) => blobs.hasLease(a, blob),
    delete: storage.delete,
  });
  let purge = purgeService();
  const rpc = (t: string, fields: object, device = writer.device) =>
    blobs.handle({ account, device }, { v: 0, t, id: "fixture", ...fields });
  const upload = (ticket: Record<string, unknown>, bytes: Uint8Array) =>
    blobs.upload(new Request(String(ticket.url), {
      method: "PUT", headers: { authorization: `Bosun-Ticket ${ticket.ticket}` }, body: new Uint8Array(bytes),
    }));
  const publish = async () => {
    const plan = threadKey({ list, writer });
    const { thread, nonce } = plan.thread;
    for (const grant of plan.grants.filter(grant => grant.to !== stranger.device)) {
      if (store instanceof PgStore) {
        await store.grantWithCommit(account, thread, grant.key, grant.to, grant.author, JSON.stringify(grant), now, grant.commit);
      } else {
        store.keyCommitPut(thread, grant.key, grant.commit!);
        store.grantPut(account, thread, grant.key, grant.to, grant.author, JSON.stringify(grant), now);
      }
    }
    const rec = buildRecord({
      thread, epoch: 0, seq: 1, prev: genesisHash(),
      body: { item: "fixture", kind: "assistant_message", ts: now, status: "completed", data: { text: "synthetic" } },
      writer: { deviceId: writer.device, signingSeed: writer.sign.seed }, threadKey: { id: plan.key.key, key: plan.key.secret },
    });
    await store.append(thread, 0, 1, rec.hash, writer.device, JSON.stringify(rec.envelope), now, account);
    const marker = signThreadDeleted(list, writer, thread, nonce, { epoch: 0, seq: 1, hash: b64u(rec.hash) });
    return { marker, key: plan.key };
  };
  const encryptedFixture = (size = 0) => {
    const { reference, ciphertext } = sealBlob(new Uint8Array(size));
    return { blob: reference.blob, bytes: ciphertext.byteLength, ciphertext };
  };
  let copying: Promise<Record<string, unknown>> | undefined;
  try {
    await add(genesisEntry(keys, joinRequest(reader, account), now));
    for (const device of [writer, stranger]) {
      await add(addEntry(list, deviceSigner(reader), joinRequest(device, account), ++now));
    }
    const { marker, key: metadataKey } = await publish();
    const { marker: other } = await publish();
    const { thread } = marker;
    const pending = encryptedFixture();
    const { blob, bytes } = pending;
    const legacy = encryptedFixture();
    const exclusive = encryptedFixture(4);
    const shared = encryptedFixture();
    const insertLegacy = async ({ blob: id, bytes }: ReturnType<typeof encryptedFixture>, owner: string | null) => {
      const key = `blobs/${account}/${id}`;
      objects.set(key, new Uint8Array());
      await rows(`INSERT INTO relay_blobs (account, blob, object_key, bytes, state, device, expires, checkpoint_owner, checkpoint_only)
        VALUES (?, ?, ?, ?, 'committed', ?, ?, ${owner ? "?" : "NULL"}, ?)`, account, id, key, bytes, writer.device, now + 900_000,
        ...(owner ? [owner] : []), Number(owner !== null));
      return key;
    };
    const legacyKey = await insertLegacy(legacy, null);
    const exclusiveKey = await insertLegacy(exclusive, thread);
    const sharedKey = await insertLegacy(shared, thread);
    for (const [scope, id] of [[thread, exclusive.blob], [thread, shared.blob], [other.thread, shared.blob]]) {
      await rows("INSERT INTO meta_checkpoint_pins (account, thread, blob) VALUES (?, ?, ?)", account, scope!, id!);
    }
    await rows("INSERT INTO meta_usage (account, thread, rows, bytes) VALUES (?, ?, 2, 30), (?, ?, 3, 100), (?, '', 5, 130)",
      account, thread, account, other.thread, account);
    const value = buildMeta({
      thread, author: { deviceId: reader.device, signingSeed: reader.sign.seed },
      key: { id: metadataKey.key, key: metadataKey.secret },
      update: { field: "title", value: "synthetic", hlc: { dev: reader.device, wall: now, n: 0 } },
    });
    const envelope = JSON.stringify(value);
    const base = extendMetaCursor(account, thread, EMPTY_META_CURSOR, metaEnvelopeDigest(new TextEncoder().encode(envelope)));
    const checkpointHeader = {
      v: 0, t: "meta_checkpoint", account, thread, from: EMPTY_META_CURSOR, base,
      author: reader.device, key: metadataKey.key, ckpt: list.checkpoint(), parts: [{ blob: exclusive.blob, bytes: exclusive.bytes }],
    } as const;
    const checkpoint = signMetaCheckpoint({ ...checkpointHeader, parts: [...checkpointHeader.parts] }, reader.sign.seed);
    await rows("INSERT INTO meta_checkpoints (account, thread, seq, hash, bytes, frame) VALUES (?, ?, ?, ?, ?, ?)",
      account, thread, base.seq, base.hash, exclusive.bytes, JSON.stringify(checkpoint));
    const tail = await store.addMeta(thread, envelope, now, account);
    if (!tail || tail === "quota") throw new Error("fixture metadata was not appended");

    const replacement = sealBlob(new Uint8Array(36));
    const reservation = signMetaCheckpoint({
      ...checkpointHeader, from: base, base: tail, parts: [{ blob: replacement.reference.blob, bytes: replacement.ciphertext.byteLength }],
    }, reader.sign.seed);
    expect(await blobs.reserveMetadataCheckpoint(reservation)).toHaveProperty("expiresAt");
    const stageTicket = await rpc("blob_put", { blob: replacement.reference.blob, bytes: replacement.ciphertext.byteLength }, reader.device);
    expect(stageTicket).toHaveProperty("ticket");


    expect(await rpc("blob_put", { blob, bytes, thread }, stranger.device)).toMatchObject({ code: "invalid" });
    expect(await rpc("blob_get", { blob: legacy.blob, thread })).toMatchObject({ code: "not_found" });
    const ticket = await rpc("blob_put", { blob, bytes, thread }, reader.device);
    expect(ticket).toMatchObject({ t: "blob_put_ticket" });
    expect(await rpc("blob_put", { blob, bytes, thread })).toMatchObject({ code: "busy" });
    expect(await rpc("blob_put", { blob, bytes })).toMatchObject({ code: "invalid" });
    expect(await rpc("blob_put", { blob, bytes, thread: other.thread })).toMatchObject({ code: "invalid" });
    expect((await upload(ticket, pending.ciphertext)).status).toBe(201);
    expect(await rpc("blob_commit", { blob, thread })).toMatchObject({ code: "blob_missing" });
    copying = rpc("blob_commit", { blob, thread }, reader.device);
    const copyKey = await copyStarted.promise;
    expect(copyKey).toStartWith(`managed/blobs/${account}/${thread}/${blob}/`);

    const reserved = encryptedFixture();
    const invalidated = await rpc("blob_put", { blob: reserved.blob, bytes, thread });
    const admitted = await blobs.serialize(account, () => store.deletions.install(account, member.device, marker, JSON.stringify(marker)));
    expect(admitted.row.state).toBe("pending");
    expect((await upload(invalidated, reserved.ciphertext)).status).toBe(404);
    expect((await upload(stageTicket, replacement.ciphertext)).status).toBe(404);
    expect(await rows("SELECT CAST(charge AS INTEGER) AS charge FROM meta_blob_reservations WHERE account = ?", account))
      .toEqual([{ charge: replacement.ciphertext.byteLength - exclusive.bytes }]);
    expect(await rpc("blob_commit", { blob, thread }, reader.device)).toMatchObject({ code: "thread_deleted" });
    expect(await rpc("blob_get", { blob, thread })).toMatchObject({ code: "thread_deleted" });
    expect(await rpc("blob_touch", { blobs: [blob, shared.blob] })).toMatchObject({ blobs: [{ blob: shared.blob }] });
    await add(revokeEntry(list, deviceSigner(reader), writer.device, ++now));
    releaseCopy.resolve();
    expect(await copying).toMatchObject({ t: "rejected" });
    blobs.stop();
    purge.stop();
    await store.close();

    store = await open();
    blobs = blobService();
    purge = purgeService();
    await purge.collect();
    expect(await store.deletions.lookup(account, thread)).toMatchObject({ state: "pending" });
    expect(objects.has(copyKey)).toBe(true);
    expect(objects.has(exclusiveKey)).toBe(false);
    expect(await rows("SELECT * FROM records WHERE account = ? AND thread = ?", account, thread)).toEqual([]);
    expect(await rows("SELECT * FROM meta WHERE account = ? AND thread = ?", account, thread)).toEqual([]);
    expect(await rows("SELECT * FROM meta_checkpoints WHERE account = ? AND thread = ?", account, thread)).toEqual([]);
    expect(await rows("SELECT * FROM meta_stream WHERE account = ? AND thread = ?", account, thread)).toEqual([]);
    expect(await rows("SELECT * FROM grants WHERE account = ? AND scope = ?", account, thread)).toEqual([]);
    expect(await rows("SELECT * FROM key_commits WHERE scope = ?", thread)).toEqual([]);
    expect(await rows("SELECT thread FROM meta_checkpoint_pins WHERE account = ?", account)).toEqual([{ thread: other.thread }]);
    expect(await rows("SELECT CAST(rows AS INTEGER) AS count FROM meta_usage WHERE account = ? AND thread = ''", account))
      .toEqual([{ count: 3 }]);
    expect(await store.head(other.thread, account)).toBeDefined();
    expect(await store.head(thread, account)).toBeDefined();
    await purge.collect();
    expect(deleted).toEqual([exclusiveKey]);

    now += 241_000;
    await purge.collect();
    await purge.collect();
    expect(await store.deletions.lookup(account, thread)).toMatchObject({ state: "purged", digest: admitted.row.digest });
    expect([...objects.keys()].sort()).toEqual([legacyKey, sharedKey].sort());
    expect(await rows("SELECT * FROM thread_purge_objects")).toEqual([]);
    expect(await rows("SELECT * FROM meta_blob_reservations WHERE account = ?", account)).toEqual([]);
    expect(await rows("SELECT blob FROM relay_blobs WHERE account = ? ORDER BY blob", account))
      .toEqual([legacy.blob, shared.blob].sort().map(blob => ({ blob })));
  } finally {
    releaseCopy.resolve();
    await copying;
    blobs.stop();
    purge.stop();
    try { await store.close(); } finally {
      await pg?.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }
});
