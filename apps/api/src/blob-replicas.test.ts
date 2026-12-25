// Two services with their own connection pools stand for two replicas on one PostgreSQL database.
import { afterEach, describe, expect, test } from "bun:test";
import { sealBlob } from "@bosun/crypto";
import { BlobService, type BlobObjects } from "./blobs.ts";
import { pgQuery } from "./meta-retention.ts";
import { testPostgresDatabase, testPostgresStore, testPostgresUrl } from "./test-postgres.ts";
import { ThreadPurge } from "./thread-purge.ts";

const cleanup: (() => unknown)[] = [];
afterEach(async () => { for (const work of cleanup.splice(0).reverse()) await work(); });
const owner = { account: "A", device: "source" };

async function fixture(quotaBytes = 10_000) {
  const database = await testPostgresDatabase(testPostgresUrl!);
  cleanup.push(() => database.close());
  const objects = new Map<string, Uint8Array>();
  const deleted: string[] = [], copies: string[] = [];
  const clock = { now: 1_000_000 };
  const storage: BlobObjects = {
    async put(key, bytes) { objects.set(key, bytes); },
    async copy(source, destination) { copies.push(destination); objects.set(destination, objects.get(source)!); },
    async delete(key) { deleted.push(key); await Bun.sleep(2); objects.delete(key); },
    download: key => `https://objects.test/${key}`,
  };
  const replicas = await Promise.all([0, 1].map(async () => {
    const store = await testPostgresStore(database.url);
    cleanup.push(() => store.close());
    const own = { ...storage };
    const blobs = new BlobService(store.db, {
      objects: own, quotaBytes, replicated: true, uploadUrl: "https://api.test/v0/blobs/", active: () => true, now: () => clock.now,
    });
    const rpc = (t: string, fields: object) => blobs.handle(owner, { v: 0, t, id: "x", ...fields });
    const upload = (ticket: Record<string, unknown>, body: BodyInit) => blobs.upload(new Request(String(ticket.url), {
      method: "PUT", body, headers: { Authorization: `Bosun-Ticket ${ticket.ticket}` },
    }));
    const purge = new ThreadPurge(store.db, () => clock.now, {
      hasLease: (account, blob) => blobs.hasLease(account, blob), delete: (key, signal) => own.delete(key, signal),
    });
    return { store, blobs, objects: own, rpc, upload, purge };
  }));
  const [a, b] = replicas as [typeof replicas[0], typeof replicas[0]];
  const rows = (statement: string, ...args: (string | number)[]) =>
    pgQuery<Record<string, unknown>>(a.store.db, statement, ...args);
  const sealed = (size = 20) => {
    const { reference: { blob }, ciphertext } = sealBlob(crypto.getRandomValues(new Uint8Array(size)));
    return { blob, bytes: ciphertext.byteLength, body: new Uint8Array(ciphertext) };
  };
  const ready = async () => {
    const item = sealed();
    expect((await a.upload(await a.rpc("blob_put", { blob: item.blob, bytes: item.bytes }), item.body)).status).toBe(201);
    return item;
  };
  return { a, b, clock, deleted, copies, stored: objects, rows, sealed, ready };
}

/** Makes the next call of an object store method wait. */
function pause(objects: BlobObjects, method: "put" | "copy") {
  const started = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  const original = objects[method] as (...args: unknown[]) => Promise<void>;
  objects[method] = (async (...args: unknown[]) => { started.resolve(); await resume.promise; return original(...args); }) as never;
  cleanup.push(() => resume.resolve());
  return { started: started.promise, resume: resume.resolve };
}

describe.skipIf(!testPostgresUrl)("attachments with two replicas", () => {
  test("another replica leaves an upload alone, before and during the object write", async () => {
    const f = await fixture();
    const { blob, bytes, body } = f.sealed();
    const ticket = await f.a.rpc("blob_put", { blob, bytes });
    const reading = Promise.withResolvers<void>(), rest = Promise.withResolvers<void>();
    const write = pause(f.a.objects, "put");
    const uploading = f.a.upload(ticket, new ReadableStream<Uint8Array>({
      async pull(controller) {
        reading.resolve();
        await rest.promise;
        controller.enqueue(body);
        controller.close();
      },
      // Without this the stream asks for its first part before the upload has begun.
    }, { highWaterMark: 0 }));
    await reading.promise;
    const undisturbed = async () => {
      await f.b.blobs.collect();
      expect(await f.b.rpc("blob_put", { blob, bytes })).toMatchObject({ code: "busy" });
      expect(await f.b.rpc("blob_commit", { blob })).toMatchObject({ code: "busy" });
      expect((await f.b.upload(ticket, body)).status).toBe(409);
      expect(await f.rows("SELECT state FROM relay_blobs")).toEqual([{ state: "uploading" }]);
    };
    await undisturbed();
    rest.resolve();
    await write.started;
    await undisturbed();
    write.resume();
    expect((await uploading).status).toBe(201);
    expect(await f.b.rpc("blob_commit", { blob })).toMatchObject({ t: "blob_committed" });
    await Promise.all([f.a.blobs.collect(), f.b.blobs.collect()]);
    expect([...f.stored.keys()]).toEqual([`blobs/A/${blob}`]);
    expect(f.deleted).toHaveLength(1);
  });

  test("the upload of a dead replica is reset, and that replica can change nothing afterwards", async () => {
    const f = await fixture();
    const { blob, bytes, body } = f.sealed();
    const write = pause(f.a.objects, "put");
    const uploading = f.a.upload(await f.a.rpc("blob_put", { blob, bytes }), body);
    await write.started;
    f.clock.now += 241_000;
    await f.b.blobs.collect();
    expect(await f.rows("SELECT state, object_key FROM relay_blobs")).toEqual([{ state: "reserved", object_key: "" }]);
    expect((await f.b.upload(await f.b.rpc("blob_put", { blob, bytes }), body)).status).toBe(201);
    const before = await f.rows("SELECT * FROM relay_blobs");
    write.resume();
    expect((await uploading).status).toBe(404);
    expect(await f.rows("SELECT * FROM relay_blobs")).toEqual(before);
    expect(await f.b.rpc("blob_commit", { blob })).toMatchObject({ t: "blob_committed" });
  });

  test("two uploads with one ticket on different replicas have one winner", async () => {
    const f = await fixture();
    const { blob, bytes, body } = f.sealed();
    const ticket = await f.a.rpc("blob_put", { blob, bytes });
    const statuses = (await Promise.all([f.a.upload(ticket, body), f.b.upload(ticket, body)])).map(({ status }) => status);
    expect(statuses.filter(status => status === 201)).toHaveLength(1);
    expect(await f.rows("SELECT state FROM relay_blobs")).toEqual([{ state: "ready" }]);
  });

  test("concurrent commits copy once", async () => {
    const f = await fixture();
    const { blob } = await f.ready();
    const replies = await Promise.all(Array.from({ length: 8 }, (_, i) => (i % 2 ? f.a : f.b).rpc("blob_commit", { blob })));
    expect(f.copies).toHaveLength(1);
    expect(replies.some(reply => reply.t === "blob_committed")).toBe(true);
    for (const reply of replies) expect(["busy", undefined]).toContain(reply.code as string | undefined);
  });

  test("a commit that outlives its claim cannot bring a deleted blob back", async () => {
    const f = await fixture();
    const { blob } = await f.ready();
    const copy = pause(f.a.objects, "copy");
    const committing = f.a.rpc("blob_commit", { blob });
    await copy.started;
    f.clock.now += 200_000;
    await f.b.blobs.collect();
    expect(await f.rows("SELECT state FROM relay_blobs")).toEqual([{ state: "ready" }]);
    f.clock.now += 800_000;
    await f.b.blobs.collect();
    expect(await f.rows("SELECT 1 FROM relay_blobs")).toEqual([]);
    copy.resume();
    expect(await committing).toMatchObject({ code: "blob_missing" });
    expect(await f.rows("SELECT 1 FROM relay_blobs")).toEqual([]);
  });

  test("both collectors together delete every expired object once", async () => {
    const f = await fixture();
    for (let i = 0; i < 12; i++) await f.ready();
    const keys = [...f.stored.keys()].sort();
    f.clock.now += 1_000_000;
    await Promise.all([f.a.blobs.collect(), f.b.blobs.collect()]);
    expect(f.deleted.toSorted()).toEqual(keys);
    expect(await f.rows("SELECT 1 FROM relay_blobs")).toEqual([]);
  });

  test("the quota holds when both replicas reserve at once", async () => {
    const f = await fixture(200);
    const replies = await Promise.all(Array.from({ length: 10 }, (_, i) => {
      const { blob, bytes } = f.sealed();
      return (i % 2 ? f.a : f.b).rpc("blob_put", { blob, bytes });
    }));
    expect(replies.filter(reply => reply.t === "blob_put_ticket")).toHaveLength(3);
    expect(replies.filter(reply => reply.code === "quota")).toHaveLength(7);
  });

  test("two replicas purge a deleted thread once, also when a third replica starts meanwhile", async () => {
    const f = await fixture();
    const keys: string[] = [];
    for (let thread = 0; thread < 4; thread++) {
      await f.rows(`INSERT INTO thread_deletion_journal (account, position, thread, digest, marker, state, purge_phase)
        VALUES ('A', ?, ?, '', '', 'pending', 2) RETURNING 1`, thread + 1, `t${thread}`);
      for (let i = 0; i < 5; i++) {
        const key = `managed/${thread}/${i}`;
        keys.push(key);
        f.stored.set(key, new Uint8Array());
        await f.rows("INSERT INTO thread_purge_objects VALUES ('A', ?, ?, ?, ?) RETURNING 1", `t${thread}`, `b${i}`, key, i === 4 ? f.clock.now + 5000 : 0);
      }
    }
    const both = () => Promise.all([f.a.purge.collect(), f.b.purge.collect(), new ThreadPurge(f.b.store.db, () => f.clock.now).reconcile()]);
    await both();
    // An object that another replica may still write is left for later, and its thread stays pending.
    expect(f.deleted.toSorted()).toEqual(keys.filter(key => !key.endsWith("/4")).sort());
    expect(await f.rows("SELECT 1 FROM thread_deletion_journal WHERE state = 'pending'")).toHaveLength(4);
    f.clock.now += 6000;
    await both();
    expect(f.deleted.toSorted()).toEqual(keys.sort());
    expect(await f.rows("SELECT 1 FROM thread_deletion_journal WHERE state <> 'purged'")).toEqual([]);
  });

  test("a replica retries a purge whose first attempt never finished", async () => {
    const f = await fixture();
    await f.rows(`INSERT INTO thread_deletion_journal (account, position, thread, digest, marker, state, purge_phase)
      VALUES ('A', 1, 't', '', '', 'pending', 2) RETURNING 1`);
    await f.rows("INSERT INTO thread_purge_objects VALUES ('A', 't', 'b', 'k', 0) RETURNING 1");
    f.a.objects.delete = async () => { throw new Error("connection lost"); };
    await f.a.purge.collect();
    await f.b.purge.collect();
    expect(f.deleted).toEqual([]);
    f.clock.now += 120_001;
    await f.b.purge.collect();
    expect(f.deleted).toEqual(["k"]);
  });
});
