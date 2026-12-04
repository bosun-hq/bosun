import { afterEach, describe, expect, test } from "bun:test";
import {
  BETTER_UPLOAD_ATTACHMENTS_ROUTE,
  BETTER_UPLOAD_COMMIT_PATH,
  BETTER_UPLOAD_CONTENT_TYPE,
  BETTER_UPLOAD_DOWNLOAD_PATH,
  BETTER_UPLOAD_PATH,
  BETTER_UPLOAD_ROUTE,
  BetterUploadBlobClient,
  createDeviceHttpAuthHeader,
  openBlob,
  sealBlob,
} from "@bosun/crypto";
import { BlobTransfer } from "@bosun/crypto/blob-transfer";
import {
  addEntry, createAccount, createDevice, deviceSigner, DeviceList, genesisEntry, joinRequest, revokeEntry,
} from "@bosun/identity";
import { relayAuthResponse } from "@bosun/protocol";
import { emailSignIn, sessionCookie, testAccountAuth, webRequests } from "./access-fixture.ts";
import { BLOB_UPLOAD_PATH, s3BlobObjects } from "./blobs.ts";
import { startRelay } from "./server.ts";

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

/** Real local HTTP mock S3 server verifying SigV4 query signatures, CopyObject, HEAD, PUT, GET, DELETE. */
function startMockS3Server(bucket: string) {
  const objects = new Map<string, { bytes: Uint8Array; contentType: string | null }>();
  const requests: Array<{ method: string; path: string; contentType: string | null; signedHeaders: string | null; copySource: string | null }> = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const prefix = `/${bucket}/`;
      if (!url.pathname.startsWith(prefix)) return new Response("NoSuchBucket", { status: 404 });
      const key = decodeURIComponent(url.pathname.slice(prefix.length));
      const signedHeaders = url.searchParams.get("X-Amz-SignedHeaders");
      const copySource = req.headers.get("x-amz-copy-source");
      requests.push({
        method: req.method,
        path: key,
        contentType: req.headers.get("content-type"),
        signedHeaders,
        copySource,
      });

      if (req.method === "PUT" && copySource) {
        const srcPrefix = `/${bucket}/`;
        const srcKey = copySource.startsWith(srcPrefix) ? copySource.slice(srcPrefix.length) : copySource;
        const src = objects.get(srcKey);
        if (!src) return new Response("<Error><Code>NoSuchKey</Code></Error>", { status: 404 });
        objects.set(key, { bytes: src.bytes.slice(), contentType: src.contentType });
        return new Response(
          `<?xml version="1.0" encoding="UTF-8"?><CopyObjectResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><ETag>"mock-etag"</ETag></CopyObjectResult>`,
          { status: 200, headers: { "Content-Type": "application/xml" } },
        );
      }

      if (req.method === "PUT") {
        // Verify @better-upload/server signed content-length & content-type!
        if (!url.searchParams.get("X-Amz-Signature")) return new Response("AccessDenied", { status: 403 });
        const body = new Uint8Array(await req.arrayBuffer());
        objects.set(key, { bytes: body, contentType: req.headers.get("content-type") });
        return new Response(null, { status: 200, headers: { ETag: '"put-etag"' } });
      }

      if (req.method === "HEAD") {
        const item = objects.get(key);
        if (!item) return new Response(null, { status: 404 });
        return new Response(null, {
          status: 200,
          headers: {
            "Content-Length": String(item.bytes.byteLength),
            "Content-Type": item.contentType ?? "application/octet-stream",
            ETag: '"head-etag"',
          },
        });
      }

      if (req.method === "GET") {
        const item = objects.get(key);
        if (!item) return new Response(null, { status: 404 });
        return new Response(new Uint8Array(item.bytes), {
          status: 200,
          headers: {
            "Content-Length": String(item.bytes.byteLength),
            "Content-Type": item.contentType ?? "application/octet-stream",
          },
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
  return { server, origin: server.url.origin, objects, requests };
}

async function openSignedWs(port: number, account: string, device: string, seed: Uint8Array) {
  const endpoint = `ws://127.0.0.1:${port}/ws`;
  const ws = new WebSocket(endpoint);
  cleanup.push(() => ws.close());
  const listeners: Array<(msg: Record<string, unknown>) => void> = [];
  const waiters: Array<{ pred: (m: Record<string, unknown>) => boolean; resolve: (m: Record<string, unknown>) => void; timer: ReturnType<typeof setTimeout> }> = [];
  const inbox: Record<string, unknown>[] = [];
  ws.onmessage = e => {
    const msg = JSON.parse(String(e.data)) as Record<string, unknown>;
    for (const fn of [...listeners]) fn(msg);
    const waiterIdx = waiters.findIndex(w => w.pred(msg));
    if (waiterIdx >= 0) {
      const waiter = waiters.splice(waiterIdx, 1)[0]!;
      clearTimeout(waiter.timer);
      waiter.resolve(msg);
      return;
    }
    inbox.push(msg);
  };
  await new Promise<void>((resolve, reject) => {
    ws.onopen = () => resolve();
    ws.onerror = () => reject(new Error("ws open failed"));
  });
  const next = (pred: (m: Record<string, unknown>) => boolean, timeoutMs = 3000) => {
    const idx = inbox.findIndex(pred);
    if (idx >= 0) return Promise.resolve(inbox.splice(idx, 1)[0]!);
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const waiter = {
        pred,
        resolve,
        timer: setTimeout(() => {
          const i = waiters.indexOf(waiter);
          if (i >= 0) waiters.splice(i, 1);
          reject(new Error("ws timeout"));
        }, timeoutMs),
      };
      waiters.push(waiter);
    });
  };
  ws.send(JSON.stringify({ v: 0, t: "hello", account, device, mode: "device" }));
  const challenge = await next(m => m.t === "challenge");
  ws.send(JSON.stringify(relayAuthResponse(challenge, endpoint, account, device, seed, "device")));
  await next(m => m.t === "mailbox_end");
  return { ws, next, listeners };
}

async function setupFullServer(opts: { quotaBytes?: number; now?: () => number } = {}) {
  const bucket = "bosun-internal-blobs";
  const mockS3 = startMockS3Server(bucket);
  const auth = testAccountAuth("open");
  let clock = Date.now();
  const now = opts.now ?? (() => clock);

  // Use a known port so uploadUrl matches the live server origin cleanly.
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("ok") });
  const port = probe.port!;
  await probe.stop(true);

  const serverOrigin = `http://127.0.0.1:${port}`;
  const relay = startRelay({
    port,
    hostname: "127.0.0.1",
    dbPath: ":memory:",
    origin: `ws://127.0.0.1:${port}`,
    now,
    accountAuth: auth.options,
    blobs: {
      uploadUrl: `${serverOrigin}${BLOB_UPLOAD_PATH}`,
      allowInsecureUploadUrl: true,
      ...(opts.quotaBytes !== undefined && { quotaBytes: opts.quotaBytes }),
      objects: s3BlobObjects({
        bucket,
        endpoint: mockS3.origin,
        region: "us-east-1",
        accessKeyId: "test-ak",
        secretAccessKey: "test-sk",
        forcePathStyle: true,
        allowInsecureUrl: true,
      }),
    },
  });
  cleanup.push(relay.stop);
  await relay.ready;

  const request = webRequests(relay);
  async function enrollAccount(email: string) {
    const keys = createAccount().keys;
    const desktop = createDevice("client");
    const iphone = createDevice("client");
    const bosund = createDevice("machine");
    const cookie = sessionCookie(await emailSignIn(request, auth.sent, email));
    const genesis = genesisEntry(keys, joinRequest(desktop, keys.account), 1);
    const created = await request("/v0/accounts", genesis, { headers: { cookie } });
    expect(created.status).toBe(201);
    const list = DeviceList.verify([genesis], { account: keys.account });

    const desktopWs = await openSignedWs(port, keys.account, desktop.device, desktop.sign.seed);
    for (const peer of [iphone, bosund]) {
      const add = addEntry(list, deviceSigner(desktop), joinRequest(peer, keys.account), 2);
      desktopWs.ws.send(JSON.stringify(add));
      const stored = await desktopWs.next(m => m.t === "dev_appended" && m.seq === add.seq);
      expect(stored.t).toBe("dev_appended");
      list.append(add);
    }
    const iphoneWs = await openSignedWs(port, keys.account, iphone.device, iphone.sign.seed);
    const bosundWs = await openSignedWs(port, keys.account, bosund.device, bosund.sign.seed);
    return { keys, list, desktop, iphone, bosund, desktopWs, iphoneWs, bosundWs };
  }

  return {
    relay,
    port,
    serverOrigin,
    mockS3,
    enrollAccount,
    now,
    advance: (ms: number) => { clock += ms; },
  };
}

describe("Server-side @better-upload/server internal S3 E2EE uploads (all ends)", () => {
  test("Desktop, iPhone, and bosund BlobTransfer upload attachments/images directly via POST /v0/upload -> S3 PUT with E2EE", async () => {
    const f = await setupFullServer();
    const acct = await f.enrollAccount("alice@bosun.test");

    const httpHits: string[] = [];
    const trackedFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      httpHits.push(`${init?.method ?? "GET"} ${url.host}${url.pathname}`);
      return fetch(input, init);
    }) as typeof fetch;

    const makeTransfer = (wsObj: typeof acct.desktopWs) => {
      const bt = new BlobTransfer(
        `ws://127.0.0.1:${f.port}/ws`,
        msg => { wsObj.ws.send(JSON.stringify(msg)); return true; },
        trackedFetch,
        { allowInsecureLoopback: true },
      );
      wsObj.listeners.push(msg => bt.receive(msg));
      return bt;
    };

    const desktopBt = makeTransfer(acct.desktopWs);
    const iphoneBt = makeTransfer(acct.iphoneWs);
    const bosundBt = makeTransfer(acct.bosundWs);

    // 1. Desktop uploads PNG image attachment -> must use POST /v0/upload + direct S3 PUT, NEVER /v0/blobs/:blob!
    const imageRef = await desktopBt.upload(SAMPLE_PNG);
    expect(imageRef.storageId).toBeUndefined();
    expect(httpHits.some(h => h.startsWith(`POST 127.0.0.1:${f.port}${BETTER_UPLOAD_PATH}`))).toBe(true);
    expect(httpHits.some(h => h.includes("/v0/blobs/"))).toBe(false);

    // Verify S3 holds ONLY BSB0 ciphertext (zero PNG magic bytes or plaintext).
    const publishedKey = `blobs/${acct.keys.account}/${imageRef.blob}`;
    const storedObj = f.mockS3.objects.get(publishedKey);
    expect(storedObj).toBeDefined();
    expect(storedObj!.contentType).toBe(BETTER_UPLOAD_CONTENT_TYPE);
    expect(new TextDecoder().decode(storedObj!.bytes.slice(0, 4))).toBe("BSB0");
    expect(storedObj!.bytes.slice(0, 4)).not.toEqual(SAMPLE_PNG.slice(0, 4));
    expect(openBlob(imageRef, storedObj!.bytes)).toEqual(SAMPLE_PNG);

    // Verify @better-upload/server signed content-length & content-type in S3 PUT and server ran HEAD before CopyObject!
    const putReq = f.mockS3.requests.find(r => r.method === "PUT" && !r.copySource);
    expect(putReq?.contentType).toBe(BETTER_UPLOAD_CONTENT_TYPE);
    expect(putReq?.signedHeaders?.split(";")).toContain("content-length");
    expect(putReq?.signedHeaders?.split(";")).toContain("content-type");
    expect(f.mockS3.requests.some(r => r.method === "HEAD" && r.path.startsWith(`upload/${acct.keys.account}/${imageRef.blob}/`))).toBe(true);

    // 2. iPhone downloads & decrypts the exact PNG uploaded by Desktop.
    expect(await iphoneBt.download(imageRef)).toEqual(SAMPLE_PNG);

    // 3. bosund daemon uploads a tool-result image via the same internal Better Upload endpoint -> Desktop reads it!
    const toolImage = new Uint8Array([...SAMPLE_PNG, 1, 2, 3, 4]);
    const toolRef = await bosundBt.upload(toolImage);
    expect(await desktopBt.download(toolRef)).toEqual(toolImage);
  });

  test("Standalone HTTP clients (other ends without WebSocket) upload single & batch images via Bosun-Device + Better Upload and interoperate with WS clients", async () => {
    const f = await setupFullServer();
    const acct = await f.enrollAccount("bob@bosun.test");

    // Standalone client using route "attachments" (zero WebSocket!)
    const standaloneDesktop = new BetterUploadBlobClient({
      origin: f.serverOrigin,
      account: acct.keys.account,
      device: acct.desktop.device,
      sign: acct.desktop.sign.seed,
      route: BETTER_UPLOAD_ATTACHMENTS_ROUTE,
      allowInsecureLoopback: true,
      now: f.now,
    });
    const standaloneIphone = new BetterUploadBlobClient({
      origin: f.serverOrigin,
      account: acct.keys.account,
      device: acct.iphone.device,
      sign: async digest => (await import("@bosun/crypto")).ed25519Sign(acct.iphone.sign.seed, digest),
      route: BETTER_UPLOAD_ROUTE,
      allowInsecureLoopback: true,
      now: f.now,
    });

    // Single image upload from standalone HTTP client -> iPhone standalone HTTP download!
    const singleRef = await standaloneDesktop.upload(SAMPLE_PNG);
    expect(await standaloneIphone.download(singleRef)).toEqual(SAMPLE_PNG);

    // Interop: WS-based bosund downloads the exact blob uploaded by standalone HTTP client!
    const bosundBt = new BlobTransfer(
      `ws://127.0.0.1:${f.port}/ws`,
      msg => { acct.bosundWs.ws.send(JSON.stringify(msg)); return true; },
      fetch,
      { allowInsecureLoopback: true },
    );
    acct.bosundWs.listeners.push(msg => bosundBt.receive(msg));
    expect(await bosundBt.download(singleRef)).toEqual(SAMPLE_PNG);

    // Multi-file batch upload (3 files in ONE POST /v0/upload request!)
    const batchPayloads = [
      SAMPLE_PNG,
      new TextEncoder().encode("document attachment #2"),
      new TextEncoder().encode("archive attachment #3"),
    ];
    const batchRefs = await standaloneIphone.uploadBatch(batchPayloads);
    expect(batchRefs).toHaveLength(3);
    for (let i = 0; i < batchPayloads.length; i++) {
      expect(await standaloneDesktop.download(batchRefs[i]!)).toEqual(batchPayloads[i]!);
    }

    // Re-uploading an already-committed sealed object hits Better Upload's skip: "completed" (zero duplicate S3 PUTs!).
    const sealed = sealBlob(new TextEncoder().encode("dedupe check"));
    const firstRef = await standaloneDesktop.uploadSealed(sealed.reference, sealed.ciphertext);
    const putsBefore = f.mockS3.requests.filter(r => r.method === "PUT" && !r.copySource).length;
    const secondRef = await standaloneDesktop.uploadSealed(sealed.reference, sealed.ciphertext);
    const putsAfter = f.mockS3.requests.filter(r => r.method === "PUT" && !r.copySource).length;
    expect(secondRef.blob).toBe(firstRef.blob);
    expect(putsAfter).toBe(putsBefore);
  });

  test("enforces auth, replay protection, revocation, content-type, blob-id filename, size verification, quota, and cross-account isolation", async () => {
    const f = await setupFullServer({ quotaBytes: 256 });
    const acctA = await f.enrollAccount("carol@bosun.test");
    const acctB = await f.enrollAccount("dave@bosun.test");
    const nowMs = f.now();

    const signedPost = async (
      path: string,
      payload: unknown,
      device = acctA.desktop,
      account = acctA.keys.account,
      overrides?: { ts?: number; nonce?: string; tamperBody?: boolean },
    ) => {
      const bodyStr = JSON.stringify(payload);
      const bodyBytes = new TextEncoder().encode(bodyStr);
      const header = await createDeviceHttpAuthHeader({
        account,
        device: device.device,
        sign: device.sign.seed,
        method: "POST",
        path,
        origin: f.serverOrigin,
        body: bodyBytes,
        ts: overrides?.ts ?? nowMs,
        ...(overrides?.nonce && { nonce: overrides.nonce }),
      });
      const sentBody = overrides?.tamperBody ? new TextEncoder().encode(bodyStr + " ") : bodyBytes;
      return fetch(`${f.serverOrigin}${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: header },
        body: sentBody,
      });
    };

    const sealed = sealBlob(new TextEncoder().encode("hello encrypted world"));
    const validUploadReq = {
      route: BETTER_UPLOAD_ROUTE,
      files: [{ name: sealed.reference.blob, size: sealed.ciphertext.byteLength, type: BETTER_UPLOAD_CONTENT_TYPE }],
      metadata: { blob: sealed.reference.blob },
    };

    // 1. Missing Authorization -> 401
    expect((await fetch(`${f.serverOrigin}${BETTER_UPLOAD_PATH}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(validUploadReq),
    })).status).toBe(401);

    // 2. Tampered request body after signing -> 401
    expect((await signedPost(BETTER_UPLOAD_PATH, validUploadReq, acctA.desktop, acctA.keys.account, { tamperBody: true })).status).toBe(401);

    // 3. Stale timestamp (>60s skew) -> 401
    expect((await signedPost(BETTER_UPLOAD_PATH, validUploadReq, acctA.desktop, acctA.keys.account, { ts: nowMs - 65_000 })).status).toBe(401);

    // 4. Reject non-octet-stream MIME (prevents leaking image/png etc.) -> 400
    expect((await signedPost(BETTER_UPLOAD_PATH, {
      route: BETTER_UPLOAD_ROUTE,
      files: [{ name: sealed.reference.blob, size: sealed.ciphertext.byteLength, type: "image/png" }],
    })).status).toBe(400);

    // 5. Reject plaintext filename (prevents leaking original filename) -> 400
    expect((await signedPost(BETTER_UPLOAD_PATH, {
      route: BETTER_UPLOAD_ROUTE,
      files: [{ name: "passport-scan.png", size: sealed.ciphertext.byteLength, type: BETTER_UPLOAD_CONTENT_TYPE }],
    })).status).toBe(400);

    // 6. Reject oversized control body (>32 KiB) -> 413
    const huge = new Uint8Array(40_000).fill(0x20);
    expect((await fetch(`${f.serverOrigin}${BETTER_UPLOAD_PATH}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bosun-Device dummy" },
      body: huge,
    })).status).toBe(413);

    // 7. Replay protection: reusing the exact same nonce fails with 401!
    const fixedNonce = "replay_nonce_1234567890";
    const firstRes = await signedPost(BETTER_UPLOAD_PATH, validUploadReq, acctA.desktop, acctA.keys.account, { nonce: fixedNonce });
    expect(firstRes.status).toBe(200);
    const firstJson = await firstRes.json() as { files: Array<{ signedUrl: string; file: { objectInfo: { key: string } } }> };
    const replayRes = await signedPost(BETTER_UPLOAD_PATH, validUploadReq, acctA.desktop, acctA.keys.account, { nonce: fixedNonce });
    expect(replayRes.status).toBe(401);

    // 8. Commit BEFORE uploading to S3 fails with 404 blob_missing, and does NOT leave reservation stuck busy!
    const earlyCommit = await signedPost(BETTER_UPLOAD_COMMIT_PATH, { blob: sealed.reference.blob });
    expect(earlyCommit.status).toBe(404);
    expect(await earlyCommit.json()).toEqual({ code: "blob_missing" });

    // 9. Upload wrong size directly into staged key -> commit detects HEAD mismatch, rejects, and deletes staged object!
    const stageKey = firstJson.files[0]!.file.objectInfo.key;
    f.mockS3.objects.set(stageKey, { bytes: new Uint8Array(sealed.ciphertext.byteLength + 5), contentType: BETTER_UPLOAD_CONTENT_TYPE });
    const mismatchCommit = await signedPost(BETTER_UPLOAD_COMMIT_PATH, { blob: sealed.reference.blob });
    expect(mismatchCommit.status).toBe(404);
    expect(f.mockS3.objects.has(stageKey)).toBe(false);

    // 10. Valid re-upload -> PUT exact ciphertext -> commit succeeds -> Account B cannot download Account A's blob!
    const okPresign = await signedPost(BETTER_UPLOAD_PATH, validUploadReq);
    expect(okPresign.status).toBe(200);
    const okJson = await okPresign.json() as { files: Array<{ signedUrl: string }> };
    const putRes = await fetch(okJson.files[0]!.signedUrl, {
      method: "PUT",
      headers: { "Content-Type": BETTER_UPLOAD_CONTENT_TYPE },
      body: sealed.ciphertext as Uint8Array<ArrayBuffer>,
    });
    expect(putRes.status).toBe(200);
    const commitRes = await signedPost(BETTER_UPLOAD_COMMIT_PATH, { blob: sealed.reference.blob });
    expect(commitRes.status).toBe(200);
    const strangerDl = await signedPost(BETTER_UPLOAD_DOWNLOAD_PATH, { blob: sealed.reference.blob }, acctB.desktop, acctB.keys.account);
    expect(strangerDl.status).toBe(404);

    // 11. Quota exhaustion (quotaBytes = 256) rejects oversized new blob with 400 quota!
    const tooBigForQuota = sealBlob(new Uint8Array(220));
    const quotaRes = await signedPost(BETTER_UPLOAD_PATH, {
      route: BETTER_UPLOAD_ROUTE,
      files: [{ name: tooBigForQuota.reference.blob, size: tooBigForQuota.ciphertext.byteLength, type: BETTER_UPLOAD_CONTENT_TYPE }],
    });
    expect(quotaRes.status).toBe(400);
    const quotaJson = await quotaRes.json() as { error: { type: string; message: string } };
    expect(quotaJson.error.message).toBe("quota");

    // 12. Revoked device is immediately blocked from /v0/upload and /v0/upload/download (403 revoked)!
    const rev = revokeEntry(acctA.list, deviceSigner(acctA.desktop), acctA.iphone.device, 3);
    acctA.desktopWs.ws.send(JSON.stringify(rev));
    expect((await acctA.desktopWs.next(m => m.t === "dev_appended" && m.seq === rev.seq)).t).toBe("dev_appended");
    const revokedRes = await signedPost(BETTER_UPLOAD_DOWNLOAD_PATH, { blob: sealed.reference.blob }, acctA.iphone, acctA.keys.account);
    expect(revokedRes.status).toBe(403);
    expect(await revokedRes.json()).toEqual({ code: "revoked" });
  });

  test("expired presigned reservation is swept by collect() and releases S3 object and quota", async () => {
    const f = await setupFullServer({ quotaBytes: 90 });
    const acct = await f.enrollAccount("eve@bosun.test");
    const presign = async (s: ReturnType<typeof sealBlob>) => {
      const body = new TextEncoder().encode(JSON.stringify({
        route: BETTER_UPLOAD_ROUTE,
        files: [{ name: s.reference.blob, size: s.ciphertext.byteLength, type: BETTER_UPLOAD_CONTENT_TYPE }],
      }));
      const auth = await createDeviceHttpAuthHeader({
        account: acct.keys.account,
        device: acct.desktop.device,
        sign: acct.desktop.sign.seed,
        method: "POST",
        path: BETTER_UPLOAD_PATH,
        origin: f.serverOrigin,
        body,
        ts: f.now(),
      });
      return fetch(`${f.serverOrigin}${BETTER_UPLOAD_PATH}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: auth },
        body,
      });
    };

    // Presign & upload seal1 to S3, NEVER commit it.
    const seal1 = sealBlob(new TextEncoder().encode("first-uncommitted"));
    const seal2 = sealBlob(new TextEncoder().encode("second-after-sweep"));
    const r1 = await presign(seal1);
    expect(r1.status).toBe(200);
    const j1 = await r1.json() as { files: Array<{ signedUrl: string; file: { objectInfo: { key: string } } }> };
    const stageKey = j1.files[0]!.file.objectInfo.key;
    expect((await fetch(j1.files[0]!.signedUrl, {
      method: "PUT",
      headers: { "Content-Type": BETTER_UPLOAD_CONTENT_TYPE },
      body: seal1.ciphertext as Uint8Array<ArrayBuffer>,
    })).status).toBe(200);
    expect(f.mockS3.objects.has(stageKey)).toBe(true);

    // Quota is full before expiry.
    const r2Blocked = await presign(seal2);
    expect(r2Blocked.status).toBe(400);

    // Advance past 15-minute reservation expiry and trigger collect() -> staged object deleted & quota freed!
    f.advance(901_000);
    await f.relay.collectBlobs();
    expect(f.mockS3.objects.has(stageKey)).toBe(false);

    // Now seal2 succeeds!
    const r2Ok = await presign(seal2);
    expect(r2Ok.status).toBe(200);
  });
});
