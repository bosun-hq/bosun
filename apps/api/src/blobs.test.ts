import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { sealBlob } from "@bosun/crypto";
import { BlobService, s3BlobObjects, type BlobObjects } from "./blobs.ts";

import { testPostgresDatabase, testPostgresStore, testPostgresUrl } from "./test-postgres.ts";

const owner = { account: "A", device: "source" };
const reader = { account: "A", device: "reader" };
const stranger = { account: "B", device: "reader" };

async function fixture(quotaBytes = 200, retentionMs = 90 * 86_400_000) {
  const pg = testPostgresUrl && await testPostgresDatabase(testPostgresUrl);
  const store = pg && await testPostgresStore(pg.url);
  const db = store ? store.db : new Database(":memory:");
  const close = async () => {
    if (db instanceof Database) db.close();
    if (pg && store) {
      try { await store.close(); } finally { await pg.close(); }
    }
  };
  const stored = new Map<string, Uint8Array>();
  const active = new Set([owner, reader, stranger]);
  let now = 1_000;
  const objects: BlobObjects = {
    async put(key, bytes) { stored.set(key, bytes.slice()); },
    async copy(source, destination) {
      const bytes = stored.get(source);
      if (!bytes) throw new Error("source missing");
      stored.set(destination, bytes.slice());
    },
    async delete(key) { stored.delete(key); },
    download(key) { return `https://storage.test/${key}`; },
  };
  const service = () => new BlobService(db, { objects, quotaBytes, retentionMs, uploadUrl: "https://relay.test/v0/blobs/",
    active: ({ account, device }) => [...active].some(member => member.account === account && member.device === device), now: () => now });
  const blobs = service();
  const rpc = (who: typeof owner | undefined, operation: string, fields: object, target = blobs) => target.handle(who, {
    v: 0, t: operation, id: "req", ...fields,
  });
  const put = (result: Record<string, unknown>, body: BodyInit, target = blobs) => target.upload(new Request(String(result.url), {
    method: "PUT", body, headers: { Authorization: `Bosun-Ticket ${result.ticket}` },
  }));
  return { close, stored, active, objects, service, blobs, rpc, put, advance: (ms: number) => { now += ms; } };
}

test("one reservation owns ticket issuance, upload and publication of its exact verified generation", async () => {
  const f = await fixture(56);
  const releaseUpload = Promise.withResolvers<void>();
  const releaseCopy = Promise.withResolvers<void>();
  try {
    const { reference: { blob }, ciphertext } = sealBlob(new Uint8Array(20));
    const { byteLength: bytes } = ciphertext;
    const fields = { blob, bytes };
    const reserve = () => f.rpc(owner, "blob_put", fields);
    const commit = () => f.rpc(owner, "blob_commit", { blob });
    expect(await f.rpc(undefined, "blob_put", fields)).toMatchObject({ code: "invalid" });
    expect(await f.rpc(owner, "blob_put", { ...fields, account: stranger.account })).toMatchObject({ code: "invalid" });

    const original = await reserve();
    expect(original).toMatchObject({ t: "blob_put_ticket", id: "req", blob, url: `https://relay.test/v0/blobs/${blob}`, expiresAt: 901_000 });
    f.advance(1);
    const ticket = await reserve();
    expect(ticket.ticket).not.toBe(original.ticket);
    expect(ticket.expiresAt).toBe(original.expiresAt);
    expect(await commit()).toMatchObject({ code: "blob_missing" });
    expect((await f.put(original, new Uint8Array(ciphertext))).status).toBe(404);
    const other = sealBlob(new Uint8Array()).reference.blob;
    expect((await f.put({ ...ticket, url: `https://relay.test/v0/blobs/${other}` }, new Uint8Array(ciphertext))).status).toBe(404);
    expect(await f.rpc(owner, "blob_put", { blob: other, bytes: 36 })).toMatchObject({ code: "quota" });

    const started = Promise.withResolvers<void>();
    const put = f.objects.put;
    f.objects.put = async (key, body, signal) => {
      started.resolve();
      await releaseUpload.promise;
      await put(key, body, signal);
    };
    const uploading = f.put(ticket, new Uint8Array(ciphertext));
    await started.promise;
    expect((await f.put(ticket, new Uint8Array(ciphertext))).status).toBe(409);
    expect(await reserve()).toMatchObject({ code: "busy" });
    expect(await commit()).toMatchObject({ code: "busy" });
    releaseUpload.resolve();
    expect((await uploading).status).toBe(201);
    expect((await f.put(ticket, new Uint8Array(ciphertext))).status).toBe(404);
    const stage = [...f.stored.keys()][0]!;
    expect(stage).toMatch(new RegExp(`^upload/A/${blob}/[a-f0-9-]{36}$`));
    expect(f.stored.get(stage)).toEqual(ciphertext);
    const publicationTicket = await reserve();

    const copying = Promise.withResolvers<[string, string]>();
    const copy = f.objects.copy;
    f.objects.copy = async (source, destination, signal) => {
      copying.resolve([source, destination]);
      await releaseCopy.promise;
      await copy(source, destination, signal);
    };
    const committing = commit();
    const published = `blobs/A/${blob}`;
    expect(await copying.promise).toEqual([stage, published]);
    expect(await f.rpc(reader, "blob_get", { blob })).toMatchObject({ code: "not_found" });
    expect(await reserve()).toMatchObject({ code: "busy" });
    expect((await f.put(publicationTicket, new Uint8Array(ciphertext))).status).toBe(409);
    expect(await commit()).toMatchObject({ code: "busy" });
    releaseCopy.resolve();
    const committed = await committing;
    expect(committed).toMatchObject({ t: "blob_committed", id: "req", blob });
    expect(await commit()).toEqual(committed);
    expect(await reserve()).toMatchObject({ t: "blob_exists" });

    await f.blobs.collect();
    expect([...f.stored.keys()]).toEqual([published]);
    f.active.delete(owner);
    expect(await f.rpc(owner, "blob_get", { blob })).toMatchObject({ code: "invalid" });
    const reply = await f.rpc(reader, "blob_get", { blob }, f.service());
    expect(reply).toMatchObject({ t: "blob_get_url", id: "req", blob, expiresAt: 601_001 });
    expect(f.stored.get(new URL(String(reply.url)).pathname.slice(1))).toEqual(ciphertext);
    expect(await f.rpc(stranger, "blob_get", { blob })).toMatchObject({ code: "not_found" });
    expect(await f.rpc(stranger, "blob_commit", { blob })).toMatchObject({ code: "blob_missing" });
    expect(await f.rpc(stranger, "blob_touch", { blobs: [blob] })).toMatchObject({ blobs: [] });
  } finally {
    releaseUpload.resolve();
    releaseCopy.resolve();
    await f.close();
  }
});

test("wrong digest, short body and overlong stream consume the ticket and release quota", async () => {
  const f = await fixture(36);
  try {
    const { reference: { blob }, ciphertext } = sealBlob(new Uint8Array());
    const reserve = () => f.rpc(owner, "blob_put", { blob, bytes: 36 });
    const invalid = new Uint8Array(ciphertext);
    invalid[0] = 0;
    let cancelled = false;
    const oversized = new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new Uint8Array(37)); },
      cancel() { cancelled = true; },
    });
    for (const body of [invalid, invalid.subarray(1), oversized]) {
      const ticket = await reserve();
      expect(ticket.t).toBe("blob_put_ticket");
      const response = await f.put(ticket, body);
      expect(response.status).toBe(422);
      expect(await response.json()).toEqual({ code: "blob_mismatch" });
      expect(f.stored.size).toBe(0);
      expect((await f.put(ticket, new Uint8Array(ciphertext))).status).toBe(404);
      expect(await f.rpc(owner, "blob_commit", { blob })).toMatchObject({ code: "blob_missing" });
    }
    expect(cancelled).toBeTrue();
    expect(await f.rpc(owner, "blob_put", { blob: sealBlob(new Uint8Array()).reference.blob, bytes: 36 })).toMatchObject({ t: "blob_put_ticket" });
  } finally {
    await f.close();
  }
});

test("reservations and committed bytes share quota; only successful cleanup releases it", async () => {
  const f = await fixture(40, 2_000_000);
  try {
    const a = sealBlob(new Uint8Array());
    const b = sealBlob(new Uint8Array());
    const blob = a.reference.blob;
    const reserve = () => f.rpc(owner, "blob_put", { blob: b.reference.blob, bytes: 36 });
    const reservation = await f.rpc(owner, "blob_put", { blob, bytes: 36 });
    expect(await reserve()).toMatchObject({ code: "quota" });
    expect(await f.rpc(stranger, "blob_put", { blob, bytes: 36 })).toMatchObject({ t: "blob_put_ticket" });
    f.advance(900_001);
    expect((await f.put(reservation, new Uint8Array(a.ciphertext))).status).toBe(404);
    expect(await reserve()).toMatchObject({ code: "quota" });
    await f.blobs.collect();
    const retry = await reserve();
    expect((await f.put(retry, new Uint8Array(b.ciphertext))).status).toBe(201);
    const committed = await f.rpc(owner, "blob_commit", { blob: b.reference.blob });
    expect(committed.t).toBe("blob_committed");
    await f.blobs.collect();

    f.advance(1_900_000);
    expect(await f.rpc(reader, "blob_touch", { blobs: [b.reference.blob, b.reference.blob, blob] })).toMatchObject({
      blobs: [{ blob: b.reference.blob, expiresAt: Number(committed.expiresAt) + 1_900_000 }],
    });
    f.advance(100_001);
    await f.blobs.collect();
    expect(f.stored.size).toBe(1);
    f.advance(1_900_000);
    expect(await f.rpc(reader, "blob_get", { blob: b.reference.blob })).toMatchObject({ code: "not_found" });
    const remove = f.objects.delete;
    let failures = 0;
    f.objects.delete = async () => { failures++; throw new Error("temporary store outage"); };
    await f.blobs.collect();
    await f.blobs.collect();
    expect(failures).toBe(1);
    expect(await reserve()).toMatchObject({ code: "blob_missing" });
    expect(f.stored.size).toBe(1);
    f.objects.delete = remove;
    f.advance(120_000);
    await f.blobs.collect();
    expect(await reserve()).toMatchObject({ t: "blob_put_ticket" });
    expect(f.stored.size).toBe(0);
  } finally {
    await f.close();
  }
});

test("relay shutdown aborts a held upload stream and restart keeps its original reservation", async () => {
  const f = await fixture(40);
  try {
    const { reference: { blob }, ciphertext } = sealBlob(new Uint8Array());
    const reservation = await f.rpc(owner, "blob_put", { blob, bytes: 36 });
    const pulled = Promise.withResolvers<void>();
    const stream = new ReadableStream<Uint8Array>({
      pull() { pulled.resolve(); },
    });
    const upload = f.put(reservation, stream);
    await pulled.promise;
    f.blobs.stop();
    expect((await upload).ok).toBeFalse();
    const restarted = f.service();
    await restarted.collect();
    expect(f.stored.size).toBe(0);
    expect((await f.put(reservation, new Uint8Array(ciphertext), restarted)).status).toBe(404);
    expect(await f.rpc(owner, "blob_commit", { blob }, restarted)).toMatchObject({ code: "blob_missing" });
    const newTicket = await f.rpc(owner, "blob_put", { blob, bytes: 36 }, restarted);
    expect(newTicket).toMatchObject({ t: "blob_put_ticket", expiresAt: reservation.expiresAt });
  } finally {
    await f.close();
  }
});

test("restart scrubs an interrupted private storage write before reissuing a ticket", async () => {
  const f = await fixture(40);
  try {
    const { reference: { blob }, ciphertext } = sealBlob(new Uint8Array());
    const reservation = await f.rpc(owner, "blob_put", { blob, bytes: 36 });
    const write = f.objects.put;
    f.objects.put = async (key, bytes, signal) => {
      await write(key, bytes, signal);
      throw new Error("write reply lost");
    };
    expect((await f.put(reservation, new Uint8Array(ciphertext))).status).toBe(503);
    const interrupted = [...f.stored.keys()][0]!;
    f.blobs.stop();
    const restarted = f.service();
    const reserve = () => f.rpc(owner, "blob_put", { blob, bytes: 36 }, restarted);
    await restarted.collect();
    expect(await reserve()).toMatchObject({ code: "busy" });
    expect(await f.rpc(reader, "blob_get", { blob }, restarted)).toMatchObject({ code: "not_found" });
    f.advance(240_000);
    await restarted.collect();
    expect(f.stored.has(interrupted)).toBeFalse();
    expect(f.stored.size).toBe(0);
    const ticket = await reserve();
    expect(ticket).toMatchObject({ t: "blob_put_ticket", expiresAt: reservation.expiresAt });
    f.objects.put = write;
    expect((await f.put(ticket, new Uint8Array(ciphertext), restarted)).status).toBe(201);
    expect(f.stored.size).toBe(1);
    expect(f.stored.has(interrupted)).toBeFalse();
  } finally {
    await f.close();
  }
});

test("expiry waits for a concurrent put and removes the unpublished object", async () => {
  const f = await fixture(40);
  const release = Promise.withResolvers<void>();
  try {
    const { reference: { blob }, ciphertext } = sealBlob(new Uint8Array());
    const reservation = await f.rpc(owner, "blob_put", { blob, bytes: 36 });
    const put = f.objects.put;
    const writing = Promise.withResolvers<void>();
    f.objects.put = async (key, body, signal) => {
      writing.resolve();
      await release.promise;
      await put(key, body, signal);
    };
    const result = f.put(reservation, new Uint8Array(ciphertext));
    await writing.promise;
    f.advance(900_001);
    await f.blobs.collect();
    expect(await f.rpc(owner, "blob_commit", { blob })).toMatchObject({ code: "blob_missing" });
    release.resolve();
    expect((await result).status).toBe(404);
    await f.blobs.collect();
    expect(f.stored.size).toBe(0);
    expect(await f.rpc(owner, "blob_put", { blob, bytes: 36 })).toMatchObject({ t: "blob_put_ticket" });
  } finally {
    release.resolve();
    await f.close();
  }
});

test("an ambiguous copy stays private and can be retried after restart", async () => {
  const f = await fixture();
  try {
    const { reference: { blob }, ciphertext } = sealBlob(new Uint8Array());
    const ticket = await f.rpc(owner, "blob_put", { blob, bytes: 36 });
    expect((await f.put(ticket, new Uint8Array(ciphertext))).status).toBe(201);
    const stage = [...f.stored.keys()][0]!;
    const copy = f.objects.copy;
    f.objects.copy = async (source, destination, signal) => {
      await copy(source, destination, signal);
      throw new Error("copy reply lost");
    };
    expect(await f.rpc(owner, "blob_commit", { blob })).toMatchObject({ t: "rejected", id: "req", code: "invalid" });
    f.blobs.stop();
    const restarted = f.service();
    expect(await f.rpc(owner, "blob_get", { blob }, restarted)).toMatchObject({ code: "not_found" });
    expect(await f.rpc(owner, "blob_commit", { blob }, restarted)).toMatchObject({ code: "busy" });
    f.advance(240_000);
    f.objects.copy = async (source, destination, signal) => {
      expect(source).toBe(stage);
      await copy(source, destination, signal);
    };
    expect(await f.rpc(owner, "blob_commit", { blob }, restarted)).toMatchObject({ t: "blob_committed", blob });
    expect(f.stored.get(`blobs/A/${blob}`)).toEqual(ciphertext);
  } finally {
    await f.close();
  }
});

test("commit-backed ciphertext can be opened by a different device and fails closed on storage corruption", async () => {
  const { BlobTransfer } = await import("@bosun/crypto/blob-transfer");
  const f = await fixture(300_000);
  const offset = Date.now() - 1_000;
  const requests: Record<string, unknown>[] = [];
  try {
    function connect(member: typeof owner) {
      const send = (message: Record<string, unknown>) => {
        requests.push(message);
        if (!f.active.has(member)) return false;
        void f.blobs.handle(member, message).then(response => {
          if (typeof response.expiresAt === "number") response.expiresAt += offset;
          client.receive(response);
        });
        return true;
      };
      const fetchObject = async (input: string | URL | Request, init?: RequestInit) => {
        const req = new Request(input, init);
        if (req.method === "PUT") return f.blobs.upload(req);
        const bytes = f.stored.get(new URL(req.url).pathname.slice(1));
        return bytes ? new Response(new Uint8Array(bytes)) : new Response(null, { status: 404 });
      };
      const client = new BlobTransfer("wss://relay.test/ws", send, fetchObject as typeof fetch);
      return client;
    }

    const plaintext = new TextEncoder().encode("synthetic data for the source-offline acceptance");
    const reference = await connect(owner).upload(plaintext);
    expect(requests.map(msg => msg.t)).toEqual(["blob_put", "blob_commit"]);
    expect(JSON.stringify(requests)).not.toContain(reference.fileKey);
    expect(JSON.stringify(requests)).not.toContain(new TextDecoder().decode(plaintext));
    f.active.delete(owner);
    const receiver = connect(reader);
    expect(await receiver.download(reference)).toEqual(plaintext);
    const ciphertext = f.stored.get(`blobs/A/${reference.blob}`)!;
    ciphertext[ciphertext.length - 1] = ciphertext[ciphertext.length - 1]! ^ 1;
    await expect(receiver.download(reference)).rejects.toThrow(/digest/);
    await expect(connect(stranger).download(reference)).rejects.toThrow("Blob transfer unavailable");
  } finally {
    await f.close();
  }
});

test("the S3 backend signs the exact copy source and rejects embedded errors", async () => {
  const calls: { url: URL; method: string; source: string | null }[] = [];
  let copyResponse = `<?xml version="1.0" encoding="UTF-8"?>
    <CopyObjectResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><ETag>"mock"</ETag></CopyObjectResult>`;
  let headStatus = 200;
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch(req) {
      calls.push({ url: new URL(req.url), method: req.method, source: req.headers.get("x-amz-copy-source") });
      if (req.method === "HEAD") return new Response(null, { status: headStatus });
      if (req.method === "DELETE") return new Response(null, { status: 204 });
      return new Response(copyResponse);
    },
  });
  try {
    const objects = s3BlobObjects({
      bucket: "fixtures", endpoint: server.url.origin, region: "auto", accessKeyId: "test", secretAccessKey: "test", sessionToken: "fixture-session",
    });
    const source = "upload/acc/blob/exact-generation";
    const destination = "blobs/acc/blob";
    await objects.copy(source, destination, new AbortController().signal);
    const { url, method, source: signedSource } = calls[0]!;
    expect(method).toBe("PUT");
    expect(url.pathname).toBe(`/fixtures/${destination}`);
    expect(signedSource).toBe(`/fixtures/${source}`);
    expect(url.searchParams.get("X-Amz-SignedHeaders")?.split(";")).toContain("x-amz-copy-source");
    expect(url.searchParams.get("X-Amz-Expires")).toBe("120");
    copyResponse = '<?xml version="1.0"?><Error><Code>InternalError</Code></Error>';
    await expect(objects.copy(source, destination, new AbortController().signal)).rejects.toThrow("blob object copy failed");
    const signal = new AbortController().signal;
    await expect(objects.delete(destination, signal, true)).rejects.toThrow("absence could not be confirmed");
    headStatus = 404;
    await objects.delete(destination, signal, true);
    expect(calls.slice(-2).map(call => [call.method, call.url.pathname])).toEqual([
      ["DELETE", `/fixtures/${destination}`], ["HEAD", `/fixtures/${destination}`],
    ]);
  } finally {
    await server.stop(true);
  }
});

test("an in-flight delete keeps an expired published key fenced across restart", async () => {
  const f = await fixture(36, 10_000);
  const release = Promise.withResolvers<void>();
  try {
    const { reference: { blob }, ciphertext } = sealBlob(new Uint8Array());
    const fields = { blob, bytes: 36 };
    const ticket = await f.rpc(owner, "blob_put", fields);
    expect((await f.put(ticket, new Uint8Array(ciphertext))).status).toBe(201);
    expect(await f.rpc(owner, "blob_commit", { blob })).toMatchObject({ t: "blob_committed" });
    await f.blobs.collect();
    f.advance(10_001);

    const destination = `blobs/A/${blob}`;
    const started = Promise.withResolvers<void>();
    const remove = f.objects.delete;
    const deleted: string[] = [];
    f.objects.delete = async (key, signal) => {
      deleted.push(key);
      started.resolve();
      await release.promise;
      await remove(key, signal);
    };
    const cleaning = f.blobs.collect();
    await started.promise;
    const restarted = f.service();
    await restarted.collect();
    expect(deleted).toEqual([destination]);
    expect(await f.rpc(owner, "blob_put", fields, restarted)).toMatchObject({ code: "blob_missing" });
    release.resolve();
    await cleaning;
  } finally {
    release.resolve();
    await f.close();
  }
});
