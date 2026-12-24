import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAccount, createDevice } from "@bosun/identity";
import {
  buildMeta, EMPTY_META_CURSOR, extendMetaCursor, metaEnvelopeDigest, sealMetaCheckpointPart, signMetaCheckpoint,
  type MetaCheckpointPart, type MetaStreamCursor,
} from "@bosun/protocol";
import { sql } from "drizzle-orm";
import { BlobService } from "./blobs.ts";
import { META_LIMITS } from "./meta-retention.ts";
import { testPostgresDatabase, testPostgresStore, testPostgresUrl } from "./test-postgres.ts";
import { Store, StoreIncompatibleError } from "./store.ts";

test("format 4 metadata is indexed in place by account and thread with its original bytes", () => {
  const dir = mkdtempSync(join(tmpdir(), "bosun-meta-migration-"));
  const path = join(dir, "relay.sqlite");
  const writer = createDevice("client");
  const thread = "thr_fixture";
  const author = { deviceId: writer.device, signingSeed: writer.sign.seed };
  const key = { id: "k1", key: new Uint8Array(32) };
  const proof = (n: number) => JSON.stringify(buildMeta({
    thread, author, key, update: { field: "title", value: `fixture ${n}`, hlc: { dev: writer.device, n, wall: 1 } },
  }));
  const digest = (text: string) => metaEnvelopeDigest(new TextEncoder().encode(text));
  let store = new Store(path);
  try {
    const first = proof(1), second = proof(2), other = proof(3);
    store.addMeta(thread, first, 1, "account_a");
    store.addMeta(thread, other, 2, "account_b");
    store.addMeta(thread, second, 3, "account_a");
    store.addMeta(thread, other, 4, null);
    store.db.exec(`
      DROP TABLE meta_checkpoints;
      DROP TABLE meta_checkpoint_pins;
      DROP TABLE meta_blob_reservations;
      DROP TABLE meta_blob_credits;
      DROP TABLE meta_blob_holds;
      DROP TABLE meta_usage;
      DROP TABLE meta_stream;
      DROP INDEX meta_account_thread_n;
      UPDATE store_meta SET value='4' WHERE key='format';
    `);
    store.close();
    store = new Store(path);
    const one = extendMetaCursor("account_a", thread, EMPTY_META_CURSOR, digest(first));
    const two = extendMetaCursor("account_a", thread, one, digest(second));
    expect(store.metadata.head("account_a", thread)).toEqual(two);
    expect(store.metadata.matches("account_a", thread, one)).toBe(true);
    expect(store.metadata.matches("account_b", thread, one)).toBe(false);
    expect([...store.metadata.page("account_a", thread, 1)]).toEqual([{ ...two, digest: digest(second), envelope: second }]);
    expect(store.metadata.receipt("account_a", thread, digest(first))).toEqual(one);
    expect([...store.metaFor(thread)]).toEqual([other]);
    store.db.run("UPDATE meta_stream SET hash=? WHERE account=? AND seq=2", [one.hash, "account_a"]);
    store.close();
    expect(() => new Store(path)).toThrow(StoreIncompatibleError);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("metadata pruning and replacement survive restart and roll back a failed transaction", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bosun-meta-retention-"));
  const path = join(dir, "relay.sqlite");
  const pg = testPostgresUrl && await testPostgresDatabase(testPostgresUrl);
  const open = async () => pg ? testPostgresStore(pg.url) : new Store(path);
  let store = await open();
  let at = 1000;
  const objects = new Map<string, Uint8Array>();
  const service = () => new BlobService(store.db, {
    now: () => at, retentionMs: 1000, quotaBytes: 76, uploadUrl: "https://relay.test/v0/blobs/",
    active: () => true,
    objects: {
      async put(key, bytes) { objects.set(key, bytes.slice()); },
      async copy(from, to) { objects.set(to, objects.get(from)!.slice()); },
      async delete(key) { objects.delete(key); },
      download(key) { return `https://storage.test/${key}`; },
    },
  });
  const { keys } = createAccount();
  const client = createDevice("client");
  const account = keys.account, thread = "thr_checkpoint", other = "thr_other";
  const member = { account, device: client.device };
  const key = new Uint8Array(32);
  const append = (scope: string, n: number) => {
    const envelope = buildMeta({
      thread: scope, author: { deviceId: client.device, signingSeed: client.sign.seed }, key: { id: "k1", key },
      update: { field: "title", value: `test ${n}`, hlc: { dev: client.device, wall: 1, n } },
    });
    const text = JSON.stringify(envelope);
    return store.addMeta(scope, text, at, account, undefined, { ...META_LIMITS, accountRows: 3 });
  };
  const sign = (from: MetaStreamCursor, base: MetaStreamCursor, part: MetaCheckpointPart) => signMetaCheckpoint({
    v: 0, t: "meta_checkpoint", account, thread, from, base, author: client.device,
    ckpt: { account, seq: 1, hash: EMPTY_META_CURSOR.hash }, key: "k1", parts: [part],
  }, client.sign.seed);
  let blobs = service();
  const rpc = (t: string, params: object) => blobs.handle(member, { v: 0, t, id: "req", ...params });
  const put = async ({ part, ciphertext }: ReturnType<typeof sealMetaCheckpointPart>) => {
    const ticket = await rpc("blob_put", part);
    expect(ticket).toMatchObject({ t: "blob_put_ticket" });
    const upload = await blobs.upload(new Request(String(ticket.url), {
      method: "PUT", body: new Uint8Array(ciphertext), headers: { Authorization: `Bosun-Ticket ${ticket.ticket}` },
    }));
    expect(upload.status).toBe(201);
    expect(await rpc("blob_commit", { blob: part.blob })).toMatchObject({ t: "blob_committed" });
  };
  const restart = async () => {
    blobs.stop();
    await store.close();
    store = await open();
    blobs = service();
  };
  try {
    const first = await append(thread, 1) as MetaStreamCursor;
    const second = await append(thread, 2) as MetaStreamCursor;
    expect(await append(other, 3)).toMatchObject({ seq: 1 });
    expect(await append(other, 4)).toBe("quota");
    const old = sealMetaCheckpointPart([], key);
    const replacement = sealMetaCheckpointPart([], key);
    const one = sign(EMPTY_META_CURSOR, first, old.part);
    const two = sign(first, second, replacement.part);
    expect(await blobs.reserveMetadataCheckpoint(one)).toMatchObject({ expiresAt: 901_000 });
    await put(old);
    await restart();
    expect(await store.metadata.checkpoint(account, thread)).toBeFalsy();
    expect(Array.from(await store.metadata.page(account, thread, 0))).toHaveLength(2);
    expect(await blobs.installMetadataCheckpoint(one, 76)).toBe("stored");
    expect(await append(other, 4)).toMatchObject({ seq: 2 }); // Pruning returned one slot to the account.
    await restart();
    expect(await store.metadata.checkpoint(account, thread)).toEqual(one);
    expect(await store.metadata.matches(account, thread, first)).toBe(true);
    expect(await store.metadata.matches(account, thread, EMPTY_META_CURSOR)).toBe(false);
    expect(await store.metadata.head(account, thread)).toEqual(second);
    at += 2000;
    await blobs.collect();
    expect(await rpc("blob_get", old.part)).toMatchObject({ code: "invalid" }); // body is closed.
    expect(await rpc("blob_get", { blob: old.part.blob })).toMatchObject({ t: "blob_get_url" });

    expect(await blobs.reserveMetadataCheckpoint(two)).toMatchObject({ expiresAt: 903_000 });
    await put(replacement);
    if (store instanceof Store) {
      store.db.run("CREATE TRIGGER fail_prune BEFORE DELETE ON meta BEGIN SELECT RAISE(ABORT, 'fixture failure'); END");
    } else {
      await store.db.execute(sql`CREATE FUNCTION fail_prune() RETURNS trigger LANGUAGE plpgsql AS
        'BEGIN RAISE EXCEPTION ''fixture failure''; END'`);
      await store.db.execute(sql`CREATE TRIGGER fail_prune BEFORE DELETE ON meta FOR EACH ROW EXECUTE FUNCTION fail_prune()`);
    }
    await expect(blobs.installMetadataCheckpoint(two, 76)).rejects.toThrow();
    await restart();
    expect(await store.metadata.checkpoint(account, thread)).toEqual(one);
    expect(await store.metadata.head(account, thread)).toEqual(second);
    expect(Array.from(await store.metadata.page(account, thread, first.seq))).toHaveLength(1);
    expect(await rpc("blob_get", { blob: old.part.blob })).toMatchObject({ t: "blob_get_url" });
    expect(await rpc("blob_touch", { blobs: [old.part.blob] })).toMatchObject({ blobs: [] });
    if (store instanceof Store) store.db.run("DROP TRIGGER fail_prune");
    else await store.db.execute(sql`DROP TRIGGER fail_prune ON meta`);

    at += 900_001;
    expect(await blobs.installMetadataCheckpoint(two, 76)).toBe("invalid");
    await blobs.collect();
    expect(await rpc("blob_get", { blob: replacement.part.blob })).toMatchObject({ code: "not_found" });
    expect(await rpc("blob_get", { blob: old.part.blob })).toMatchObject({ t: "blob_get_url" });
    expect(await blobs.reserveMetadataCheckpoint(two)).toMatchObject({ expiresAt: at + 900_000 });
    await put(replacement);
    expect(await blobs.installMetadataCheckpoint(two, 76)).toBe("stored");
    await restart();
    expect(await store.metadata.checkpoint(account, thread)).toEqual(two);
    expect(await store.metadata.head(account, thread)).toEqual(second);
    expect(Array.from(await store.metadata.page(account, thread, second.seq))).toEqual([]);
    expect(await append(thread, 5)).toMatchObject({ seq: 3 });
  } finally {
    blobs.stop();
    try { await store.close(); }
    finally {
      if (pg) await pg.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }
}, 15_000);
