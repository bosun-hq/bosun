import { afterEach, expect, test } from "bun:test";
import {
  BETTER_UPLOAD_ATTACHMENTS_ROUTE,
  BETTER_UPLOAD_CONTENT_TYPE,
  BETTER_UPLOAD_PATH,
  BetterUploadBlobClient,
  type BlobReference,
} from "@bosun/crypto";
import { signS3Request } from "@bosun/crypto/s3-client";
import { b64u } from "@bosun/protocol";
import { addEntry, createDevice, deviceSigner, joinRequest } from "@bosun/identity";
import { join } from "node:path";
import { BLOB_UPLOAD_PATH, s3BlobObjects } from "../../apps/account/src/blobs.ts";
import { openCodexAdapter } from "../../apps/bosund/src/adapters/codex/index.ts";
import { fixture, until } from "../../apps/bosund/src/testing/e2e.ts";
import { LiveSession } from "../../apps/client/src/data/live-session.ts";
import type { ProjectionStore } from "../../apps/client/src/data/record-projection.ts";
import type { PendingAttachment } from "../../apps/client/src/data/types.ts";
import { ClientIdentity } from "../../apps/client/src/identity";
import { testFrameReplayStore } from "../../packages/identity/src/frame-replay.fixture.ts";

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

const SAMPLE_PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x02, 0x00, 0x00, 0x00, 0x02,
  0x08, 0x02, 0x00, 0x00, 0x00, 0xfd, 0xd4, 0x9a,
  0x73, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e,
  0x44, 0xae, 0x42, 0x60, 0x82,
]);

/** Mock S3 server for internal `@better-upload/server` bucket (query-signed PUT/HEAD/GET/Copy/DELETE). */
function startInternalMockS3(bucket: string) {
  const objects = new Map<string, Uint8Array>();
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const prefix = `/${bucket}/`;
      if (!url.pathname.startsWith(prefix)) return new Response("NoSuchBucket", { status: 404 });
      const key = decodeURIComponent(url.pathname.slice(prefix.length));
      const copySource = req.headers.get("x-amz-copy-source");
      if (req.method === "PUT" && copySource) {
        const srcKey = copySource.startsWith(prefix) ? copySource.slice(prefix.length) : copySource;
        const src = objects.get(srcKey);
        if (!src) return new Response("<Error><Code>NoSuchKey</Code></Error>", { status: 404 });
        objects.set(key, src.slice());
        return new Response(
          `<?xml version="1.0" encoding="UTF-8"?><CopyObjectResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><ETag>"copy"</ETag></CopyObjectResult>`,
          { status: 200, headers: { "Content-Type": "application/xml" } },
        );
      }
      if (req.method === "PUT") {
        if (!url.searchParams.get("X-Amz-Signature")) return new Response("AccessDenied", { status: 403 });
        objects.set(key, new Uint8Array(await req.arrayBuffer()));
        return new Response(null, { status: 200 });
      }
      if (req.method === "HEAD") {
        const bytes = objects.get(key);
        if (!bytes) return new Response(null, { status: 404 });
        return new Response(null, { status: 200, headers: { "Content-Length": String(bytes.byteLength) } });
      }
      if (req.method === "GET") {
        const bytes = objects.get(key);
        if (!bytes) return new Response(null, { status: 404 });
        return new Response(new Uint8Array(bytes), {
          status: 200,
          headers: { "Content-Length": String(bytes.byteLength), "Content-Type": BETTER_UPLOAD_CONTENT_TYPE },
        });
      }
      if (req.method === "DELETE") {
        objects.delete(key);
        return new Response(null, { status: 204 });
      }
      return new Response(null, { status: 405 });
    },
  });
  cleanup.push(() => server.stop(true));
  return { origin: server.url.origin, objects };
}

/** Mock S3 server for user's External S3 bucket (header-signed AWS SigV4). */
function startExternalMockS3(opts: { bucket: string; region: string; accessKeyId: string; secretAccessKey: string }) {
  const objects = new Map<string, Uint8Array>();
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const auth = req.headers.get("authorization") ?? "";
      const amzDate = req.headers.get("x-amz-date") ?? "";
      const payloadHash = req.headers.get("x-amz-content-sha256") ?? "";
      const match = /^AWS4-HMAC-SHA256 Credential=([^/]+)\/(\d{8})\/([^/]+)\/s3\/aws4_request, SignedHeaders=([^,]+), Signature=([0-9a-f]{64})$/.exec(auth);
      if (!match) return new Response("Forbidden", { status: 403 });
      const [, ak, dateStamp, region] = match;
      if (ak !== opts.accessKeyId || region !== opts.region) return new Response("Forbidden", { status: 403 });
      const body = req.method === "PUT" ? new Uint8Array(await req.arrayBuffer()) : new Uint8Array(0);
      const reqDate = new Date(Date.UTC(
        Number(dateStamp!.slice(0, 4)),
        Number(dateStamp!.slice(4, 6)) - 1,
        Number(dateStamp!.slice(6, 8)),
        Number(amzDate.slice(9, 11)),
        Number(amzDate.slice(11, 13)),
        Number(amzDate.slice(13, 15)),
      ));
      const expected = signS3Request({
        method: req.method as "PUT" | "GET" | "DELETE",
        url,
        region: opts.region,
        accessKeyId: opts.accessKeyId,
        secretAccessKey: opts.secretAccessKey,
        payload: body.byteLength > 0 ? body : undefined,
        date: reqDate,
      });
      if (expected["x-amz-content-sha256"] !== payloadHash || expected.Authorization !== auth) {
        return new Response("Forbidden", { status: 403 });
      }
      const parts = url.pathname.replace(/^\/+/, "").split("/");
      const bucket = decodeURIComponent(parts[0] ?? "");
      const key = parts.slice(1).map(decodeURIComponent).join("/");
      if (bucket !== opts.bucket) return new Response("NoSuchBucket", { status: 404 });
      if (req.method === "PUT") { objects.set(key, body); return new Response(null, { status: 200 }); }
      if (req.method === "GET") {
        const stored = objects.get(key);
        return stored ? new Response(new Uint8Array(stored), { status: 200, headers: { "Content-Length": String(stored.byteLength) } }) : new Response(null, { status: 404 });
      }
      if (req.method === "DELETE") { objects.delete(key); return new Response(null, { status: 204 }); }
      return new Response(null, { status: 405 });
    },
  });
  cleanup.push(() => server.stop(true));
  return { origin: server.url.origin, objects };
}

test("a separately enrolled client retries the full download of a multi-megabyte Codex tool image", async () => {
  const bucket = "codex-image-fixture";
  const s3 = startInternalMockS3(bucket);
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const port = probe.port!;
  await probe.stop();
  const wire: { direction: string; message: Record<string, unknown> }[] = [];
  const f = await fixture({ signedRelay: true, deletionFixture: true, port, observeFrame: (direction, raw) => {
    wire.push({ direction, message: JSON.parse(raw) });
  }, blobs: {
    uploadUrl: `http://127.0.0.1:${port}${BLOB_UPLOAD_PATH}`, allowInsecureUploadUrl: true,
    objects: s3BlobObjects({ bucket, endpoint: s3.origin, accessKeyId: "fixture-id", secretAccessKey: "fixture-key",
      forcePathStyle: true, allowInsecureUrl: true }),
  } });
  cleanup.push(f.cleanup);
  const reader = createDevice("client");
  const entry = addEntry(f.client.list, deviceSigner(f.client.keys), joinRequest(reader, f.account), 10);
  f.client.list.append(entry);
  await f.client.publish(entry);

  // Add a valid ancillary PNG chunk so the fixture exercises both the large
  // Codex notification and a multi-chunk encrypted object.
  const chunk = Buffer.alloc(3 * 1024 * 1024, "a");
  chunk.writeUInt32BE(chunk.length - 12);
  chunk.write("tEXtFixture\0", 4);
  chunk.writeUInt32BE(Bun.hash.crc32(chunk.subarray(4, -4)), chunk.length - 4);
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAYAAAD0In+KAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
  const image = Buffer.concat([png.subarray(0, -12), chunk, png.subarray(-12)]);
  const imagePath = join(f.dir, "result.b64");
  await Bun.write(imagePath, image.toString("base64"));
  const serverScript = join(f.dir, "codex-image-fixture.ts");
  await Bun.write(serverScript, `
    const result = await Bun.file(${JSON.stringify(imagePath)}).text();
    const send = message => process.stdout.write(JSON.stringify({jsonrpc:"2.0", ...message}) + "\\n");
    const reply = (id, result) => send({id, result});
    const threadId = "fixture-thread", turnId = "fixture-turn";
    const notify = (method, params) => send({method, params:{threadId, turnId, ...params}});
    for await (const line of console) {
      const {id, method} = JSON.parse(line);
      if (method === "initialize") reply(id, {serverInfo:{name:"fixture",version:"0.172.0"}, capabilities:{}});
      else if (method === "thread/start") reply(id, {thread:{id:threadId}});
      else if (method === "turn/start") {
        reply(id, {turn:{id:turnId,status:"inProgress"}});
        notify("item/started", {item:{type:"imageGeneration",id:"fixture-image",status:"in_progress",result:""}});
        notify("item/completed", {item:{type:"imageGeneration",id:"fixture-image",status:"completed",result,savedPath:"/native/fixture.png"}});
        notify("turn/completed", {turn:{id:turnId,status:"completed"}});
      } else if (id !== undefined) reply(id, {});
    }
  `);
  const uploadRequests: string[] = [];
  const { store: daemon } = await f.bosund({
    openAdapter: (_info, config) => openCodexAdapter({ ...config, argv: [process.execPath, serverScript] }),
    blobFetch: (async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input);
      uploadRequests.push(`${init?.method ?? "GET"} ${url.pathname}`);
      return fetch(input, init);
    }) as typeof fetch,
  });
  const thread = await f.createThread("codex");
  expect((await f.client.call({ op: "send", thread, text: "Generate a test image", delivery: "new" })).outcome).toBe("accepted");
  const item = "codex:fixture-image";
  await until(() => Array.isArray(daemon.item(thread, item)?.data.attachments), 8000, "committed Codex tool image");

  const records = new Map<string, NonNullable<Parameters<ProjectionStore["applyProjection"]>[0]["records"]>[number]>();
  const store: ProjectionStore = {
    async applyProjection(batch) { for (const row of batch.records ?? []) records.set(row.itemId, row); },
    async listThreads() { return []; },
    async threadState() { return { cursors: [] }; },
    async timeline() { return [...records.values()].reverse(); },
    async timelineAfter() { return []; },
    async timelineAround() { return null; },
    async search() { return []; },
    async searchThread() { return []; },
    async threadDeletionState() { return { after: 0, tombstones: [] }; },
    async commitThreadDeletions() { throw new Error("Unexpected tombstone"); },
  };
  const slots = new Map([["device-signing-key", b64u(reader.sign.seed)], ["device-encryption-key", b64u(reader.box.secretKey)]]);
  const settings = new Map<string, string>();
  const acceptFrame = testFrameReplayStore();
  const identity = await ClientIdentity.load({ devJoin: { enabled: true, account: f.account },
    secureStore: { async get(key) { return slots.get(key) ?? null; }, async set(key, value) { slots.set(key, value); } },
    localStore: {
      async getSetting(account, key) { return settings.get(`${account}:${key}`) ?? null; },
      async setSetting(account, key, value) {
        if (value === null) settings.delete(`${account}:${key}`);
        else settings.set(`${account}:${key}`, value);
      },
      async acceptFrame(thread, author, boot, n, at, now) { return acceptFrame({ thread, author, boot, n, at, now }); },
    },
  });
  const downloadCacheModes: (RequestCache | undefined)[] = [];
  const live = new LiveSession({ identity, store, url: `ws://127.0.0.1:${port}/ws`, allowInsecureLoopback: true,
    blobFetch: (async (input, init) => {
      downloadCacheModes.push(init?.cache);
      if (downloadCacheModes.length === 1) return new Response(null, { status: 503 });
      return fetch(input, init);
    }) as typeof fetch,
  });
  cleanup.push(() => live.stop());
  live.start();
  await until(() => live.source.connection() === "connected" && Array.isArray(records.get(item)?.item.data.attachments),
    8000, "second device replayed the attachment reference");
  const row = records.get(item)!;
  const attachments = row.item.data.attachments as { id: string; blob: string }[];
  expect(attachments).toHaveLength(1);
  const { id, blob } = attachments[0]!;
  expect(uploadRequests).toContain(`POST ${BETTER_UPLOAD_PATH}`);
  const committed = wire.findIndex(({ direction, message }) => direction === "sent" && message.t === "blob_committed" && message.blob === blob);
  const published = wire.findIndex(({ direction, message }) => direction === "received" && message.t === "rec" && message.thread === thread && message.seq === row.seq);
  expect(committed).toBeGreaterThanOrEqual(0);
  expect(published).toBeGreaterThan(committed);
  expect([...s3.objects.keys()].some(path => path.startsWith("managed/blobs/") && path.includes(blob))).toBe(true);
  await expect(live.source.readAttachment(thread, item, id)).rejects.toMatchObject({
    stage: "https_download", code: "attachment_not_synced",
  });
  const fetched = await live.source.readAttachment(thread, item, id);
  expect(Buffer.from(fetched.bytes).equals(image)).toBe(true);
  const requests = wire.filter(({ direction, message }) => direction === "received" && message.t === "blob_get" &&
    message.blob === blob && message.thread === thread);
  expect(requests).toHaveLength(2);
  expect(requests[1]!.message.id).not.toBe(requests[0]!.message.id);
  expect(downloadCacheModes).toEqual(["no-store", "no-store"]);
});

test("full-stack LiveSession + bosund + standalone HTTP client upload via @better-upload/server and toggle seamlessly to/from External S3", async () => {
  const internalS3 = startInternalMockS3("bosun-internal");
  const externalS3 = startExternalMockS3({
    bucket: "user-external",
    region: "us-east-1",
    accessKeyId: "ext-ak",
    secretAccessKey: "ext-sk-secret-value",
  });

  // Allocate port beforehand so server uploadUrl matches the real live HTTP origin.
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("ok") });
  const port = probe.port!;
  await probe.stop(true);
  const serverOrigin = `http://127.0.0.1:${port}`;

  const f = await fixture({
    signedRelay: true,
    activatedAccountKey: true,
    port,
    blobs: {
      uploadUrl: `${serverOrigin}${BLOB_UPLOAD_PATH}`,
      allowInsecureUploadUrl: true,
      objects: s3BlobObjects({
        bucket: "bosun-internal",
        endpoint: internalS3.origin,
        region: "us-east-1",
        accessKeyId: "int-ak",
        secretAccessKey: "int-sk",
        forcePathStyle: true,
        allowInsecureUrl: true,
      }),
    },
  });
  cleanup.push(f.cleanup);

  const clientHits: string[] = [];
  const daemonHits: string[] = [];
  const track = (log: string[]) => (async (input: RequestInfo | URL, init?: RequestInit) => {
    const u = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    log.push(`${init?.method ?? "GET"} ${u.host}${u.pathname}`);
    return fetch(input, init);
  }) as typeof fetch;

  const { bosund } = await f.bosund({ blobFetch: track(daemonHits) });
  const thread = await f.createThread();

  // Boot a real LiveSession using f.client's enrolled identity.
  const settingMap = new Map<string, string>();
  const setSettingValue = (account: string | null, key: string, value: string | null) => {
    const k = `${account ?? ""}:${key}`;
    if (value === null) settingMap.delete(k);
    else settingMap.set(k, value);
  };
  const batches: Parameters<ProjectionStore["applyProjection"]>[0][] = [];
  const store: ProjectionStore = {
    async applyProjection(batch) { batches.push(batch); },
    async listThreads() { return batches.flatMap(batch => batch.threads ?? []); },
    async threadState(id) {
      return { cursors: batches.flatMap(batch => batch.cursors ?? []).filter(cursor => cursor.threadId === id) };
    },
    async timeline() { return []; },
    async timelineAfter() { return []; },
    async timelineAround() { return null; },
    async search() { return []; },
    async searchThread() { return []; },
    async getSetting(account, key) { return settingMap.get(`${account}:${key}`) ?? null; },
  };
  const secure = new Map([
    ["device-signing-key", b64u(f.client.keys.sign.seed)],
    ["device-encryption-key", b64u(f.client.keys.box.secretKey)],
  ]);
  const acceptFrame = testFrameReplayStore();
  const identity = await ClientIdentity.load({
    devJoin: { enabled: true, account: f.account },
    secureStore: { async get(k) { return secure.get(k) ?? null; }, async set(k, v) { secure.set(k, v); } },
    localStore: {
      async getSetting(account, key) { return settingMap.get(`${account ?? ""}:${key}`) ?? null; },
      async setSetting(account, key, value) { setSettingValue(account, key, value); },
      async acceptFrame(thr, author, boot, n, at, now) { return acceptFrame({ thread: thr, author, boot, n, at, now }); },
    },
  });
  f.client.disconnect();

  const live = new LiveSession({
    identity,
    store,
    url: `ws://127.0.0.1:${port}/ws`,
    allowInsecureLoopback: true,
    blobFetch: track(clientHits),
  });
  cleanup.push(() => live.stop());
  live.start();
  await until(() => live.source.connection?.() === "connected" && live.source.storage?.status().ready === true);

  // 1. Default mode: External S3 toggle is OFF -> storage mode is "server" (internal @better-upload/server).
  expect(live.source.storage!.status().mode).toBe("server");
  const uploads: PendingAttachment[] = [];
  live.source.subscribe(ev => { if (ev.type === "upload") uploads.push(ev.attachment); });

  const pendingPng: PendingAttachment = {
    id: "att_desktop_png",
    name: "screenshot.png",
    mime: "image/png",
    bytes: SAMPLE_PNG.byteLength,
    kind: "image",
    status: "uploading",
    picked: new Blob([SAMPLE_PNG], { type: "image/png" }),
  };
  await live.source.uploadAttachment(thread, pendingPng);
  const doneDesktop = uploads.find(u => u.id === "att_desktop_png" && u.status === "encrypted");
  expect(doneDesktop?.committed).toBeDefined();
  expect(doneDesktop!.committed!.storageId).toBeUndefined();
  // Confirm Desktop/iPhone upload went directly through POST /v0/upload (@better-upload/server), NOT legacy /v0/blobs/!
  expect(clientHits.some(h => h.startsWith(`POST 127.0.0.1:${port}${BETTER_UPLOAD_PATH}`))).toBe(true);
  expect(clientHits.some(h => h.includes("/v0/blobs/"))).toBe(false);
  expect(externalS3.objects.size).toBe(0);

  // bosund downloads & decrypts the exact PNG uploaded by LiveSession via internal Better Upload!
  expect(await bosund.downloadAttachmentBlob(thread, doneDesktop!.committed!)).toEqual(SAMPLE_PNG);

  // 2. bosund uploads a tool-result image -> also goes directly through POST /v0/upload (@better-upload/server)!
  const runtimePng = new Uint8Array([...SAMPLE_PNG, 9, 8, 7]);
  const runtimeRef = await bosund.uploadAttachmentBlob(thread, runtimePng);
  expect(runtimeRef.storageId).toBeUndefined();
  expect(daemonHits.some(h => h.startsWith(`POST 127.0.0.1:${port}${BETTER_UPLOAD_PATH}`))).toBe(true);
  expect(daemonHits.some(h => h.includes("/v0/blobs/"))).toBe(false);

  // 3. Standalone HTTP client ("other end", zero WebSocket) uploads via Bosun-Device + Better Upload -> bosund decrypts!
  const otherEnd = new BetterUploadBlobClient({
    origin: serverOrigin,
    account: f.account,
    device: f.client.keys.device,
    sign: f.client.keys.sign.seed,
    route: BETTER_UPLOAD_ATTACHMENTS_ROUTE,
    allowInsecureLoopback: true,
  });
  const otherPng = new Uint8Array([...SAMPLE_PNG, 42, 43]);
  const otherRef = await otherEnd.upload(otherPng);
  expect(await bosund.downloadAttachmentBlob(thread, otherRef)).toEqual(otherPng);

  // 4. User toggles External S3 ON in Settings -> syncs to bosund -> new uploads go to External S3 bucket!
  await live.source.storage!.saveConfig({
    provider: "minio",
    endpoint: externalS3.origin,
    region: "us-east-1",
    bucket: "user-external",
    prefix: "bosun-e2e",
    accessKeyId: "ext-ak",
    secretAccessKey: "ext-sk-secret-value",
    forcePathStyle: true,
    allowInsecureLocal: true,
  });
  await until(() => live.source.storage!.status().mode === "user_s3");
  await until(() => bosund["userS3"].activeUploadClient() !== undefined);

  const clientBetterUploadBefore = clientHits.filter(h => h.includes(BETTER_UPLOAD_PATH)).length;
  const pendingExternal: PendingAttachment = {
    id: "att_ext_png",
    name: "external.png",
    mime: "image/png",
    bytes: SAMPLE_PNG.byteLength,
    kind: "image",
    status: "uploading",
    picked: new Blob([SAMPLE_PNG], { type: "image/png" }),
  };
  await live.source.uploadAttachment(thread, pendingExternal);
  const doneExternal = uploads.find(u => u.id === "att_ext_png" && u.status === "encrypted");
  expect(doneExternal?.committed?.storageId).toMatch(/^stg_[a-z2-7]{26}$/);
  expect(clientHits.filter(h => h.includes(BETTER_UPLOAD_PATH)).length).toBe(clientBetterUploadBefore);
  expect(await bosund.downloadAttachmentBlob(thread, doneExternal!.committed!)).toEqual(SAMPLE_PNG);

  // 5. User toggles External S3 OFF -> syncs to bosund -> uploads seamlessly return to server Better Upload,
  // while BOTH the earlier External S3 attachment AND internal attachments stay 100% readable!
  await live.source.storage!.setEnabled(false);
  await until(() => live.source.storage!.status().mode === "user_s3_paused");
  await until(() => bosund["userS3"].activeUploadClient() === undefined);

  const backToInternalRef: BlobReference = await bosund.uploadAttachmentBlob(thread, runtimePng);
  expect(backToInternalRef.storageId).toBeUndefined();
  expect(await bosund.downloadAttachmentBlob(thread, doneExternal!.committed!)).toEqual(SAMPLE_PNG);
  expect(await bosund.downloadAttachmentBlob(thread, backToInternalRef)).toEqual(runtimePng);
});
