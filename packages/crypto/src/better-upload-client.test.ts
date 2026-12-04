import { describe, expect, test } from "bun:test";
import {
  BETTER_UPLOAD_COMMIT_PATH,
  BETTER_UPLOAD_CONTENT_TYPE,
  BETTER_UPLOAD_DOWNLOAD_PATH,
  BETTER_UPLOAD_PATH,
  BETTER_UPLOAD_ROUTE,
  BetterUploadBlobClient,
  createDeviceHttpAuthHeader,
  ed25519PublicKey,
  ed25519Sign,
  ed25519Verify,
  filterSafeBetterUploadHeaders,
  httpDeviceAuthDigest,
  openBlob,
  parseDeviceHttpAuthHeader,
  sealBlob,
  sha256,
  validateBetterUploadTargetUrl,
} from "./index.ts";
import { BlobQuotaError, BlobStorageUnavailableError, BlobTransfer } from "./blob-transfer.ts";

const ACC = "acc_aaaaaaaaaaaaaaaaaaaaaaaaaa";
const DEV = "dev_bbbbbbbbbbbbbbbbbbbbbbbbbb";
const SEED = new Uint8Array(32).fill(7);
const PUB = ed25519PublicKey(SEED);

function b64u(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function fromB64u(text: string): Uint8Array {
  const padded = text.replaceAll("-", "+").replaceAll("_", "/").padEnd(Math.ceil(text.length / 4) * 4, "=");
  return Uint8Array.from(atob(padded), c => c.charCodeAt(0));
}

describe("Better Upload client & stateless Bosun-Device HTTP auth", () => {
  test("creates and parses Bosun-Device header for both raw seed and async Keychain-style signer", async () => {
    const body = new TextEncoder().encode(JSON.stringify({ blob: "test" }));
    const syncHeader = await createDeviceHttpAuthHeader({
      account: ACC,
      device: DEV,
      sign: SEED,
      method: "POST",
      path: BETTER_UPLOAD_PATH,
      origin: "https://account.bosun.test",
      body,
      ts: 1_700_000_000_000,
      nonce: "aaaaaaaaaaaaaaaaaaaaaaaa",
    });
    const asyncHeader = await createDeviceHttpAuthHeader({
      account: ACC,
      device: DEV,
      sign: async digest => ed25519Sign(SEED, digest),
      method: "POST",
      path: BETTER_UPLOAD_PATH,
      origin: "https://account.bosun.test",
      body,
      ts: 1_700_000_000_000,
      nonce: "aaaaaaaaaaaaaaaaaaaaaaaa",
    });
    expect(asyncHeader).toBe(syncHeader);

    const parsed = parseDeviceHttpAuthHeader(syncHeader);
    expect(parsed).not.toBeNull();
    expect(parsed!.account).toBe(ACC);
    expect(parsed!.device).toBe(DEV);

    const digest = httpDeviceAuthDigest({
      account: parsed!.account,
      device: parsed!.device,
      method: "POST",
      path: BETTER_UPLOAD_PATH,
      origin: "https://account.bosun.test",
      ts: parsed!.ts,
      nonce: parsed!.nonce,
      bodySha256: b64u(sha256(body)),
    });
    expect(ed25519Verify(PUB, digest, fromB64u(parsed!.sig))).toBe(true);

    // Tampering body, path, or origin invalidates signature.
    const wrongOriginDigest = httpDeviceAuthDigest({
      account: parsed!.account,
      device: parsed!.device,
      method: "POST",
      path: BETTER_UPLOAD_PATH,
      origin: "https://evil.bosun.test",
      ts: parsed!.ts,
      nonce: parsed!.nonce,
      bodySha256: b64u(sha256(body)),
    });
    expect(ed25519Verify(PUB, wrongOriginDigest, fromB64u(parsed!.sig))).toBe(false);
  });

  test("parseDeviceHttpAuthHeader rejects malformed, oversized, duplicate-key, and bad-ID headers", () => {
    expect(parseDeviceHttpAuthHeader(null)).toBeNull();
    expect(parseDeviceHttpAuthHeader("Bearer abc")).toBeNull();
    expect(parseDeviceHttpAuthHeader(`Bosun-Device ${"a".repeat(1200)}`)).toBeNull();
    const dupJson = `{"v":0,"v":0,"account":"${ACC}","device":"${DEV}","ts":1,"nonce":"aaaaaaaaaaaaaaaa","sig":"${"A".repeat(86)}"}`;
    expect(parseDeviceHttpAuthHeader(`Bosun-Device ${b64u(new TextEncoder().encode(dupJson))}`)).toBeNull();
    const badAcc = `{"v":0,"account":"not_acc","device":"${DEV}","ts":1,"nonce":"aaaaaaaaaaaaaaaa","sig":"${"A".repeat(86)}"}`;
    expect(parseDeviceHttpAuthHeader(`Bosun-Device ${b64u(new TextEncoder().encode(badAcc))}`)).toBeNull();
  });

  test("validateBetterUploadTargetUrl blocks cloud metadata SSRF, non-HTTPS, credentials, and fragments", () => {
    expect(validateBetterUploadTargetUrl("https://bucket.s3.amazonaws.com/key?X-Amz-Signature=1").hostname).toBe("bucket.s3.amazonaws.com");
    expect(() => validateBetterUploadTargetUrl("http://bucket.s3.amazonaws.com/key")).toThrow();
    expect(() => validateBetterUploadTargetUrl("https://user:pass@bucket.s3.amazonaws.com/key")).toThrow();
    expect(() => validateBetterUploadTargetUrl("https://bucket.s3.amazonaws.com/key#frag")).toThrow();
    expect(() => validateBetterUploadTargetUrl("https://169.254.169.254/latest/meta-data/")).toThrow();
    expect(() => validateBetterUploadTargetUrl("https://metadata.google.internal/computeMetadata/v1/")).toThrow();
    expect(() => validateBetterUploadTargetUrl("https://100.100.100.200/latest/")).toThrow();
    expect(() => validateBetterUploadTargetUrl("http://127.0.0.1:9000/bucket/key")).toThrow();
    expect(validateBetterUploadTargetUrl("http://127.0.0.1:9000/bucket/key", { allowInsecureLoopback: true }).port).toBe("9000");
    // Even with allowInsecureLoopback, metadata endpoints remain strictly blocked.
    expect(() => validateBetterUploadTargetUrl("http://169.254.169.254/latest/", { allowInsecureLoopback: true })).toThrow();
    expect(() => validateBetterUploadTargetUrl("http://10.0.0.5/bucket/key", { allowInsecureLoopback: true })).toThrow();
  });

  test("filterSafeBetterUploadHeaders keeps only safe S3 upload headers and blocks injection", () => {
    expect(filterSafeBetterUploadHeaders({
      "X-Amz-Acl": "private",
      "x-amz-storage-class": "STANDARD",
      "Cache-Control": "no-store",
      Authorization: "Bearer stolen",
      Cookie: "sid=1",
      "x-amz-tagging": "bad\r\nEvil: 1",
    })).toEqual({
      "x-amz-acl": "private",
      "x-amz-storage-class": "STANDARD",
      "cache-control": "no-store",
    });
  });

  test("BlobTransfer routes through POST /v0/upload + direct encrypted S3 PUT when uploadUrl is advertised", async () => {
    const plaintext = new TextEncoder().encode("secret screenshot payload");
    const calls: Array<{ method: string; url: string; auth: string | null; contentType: string | null; bodyLen: number }> = [];
    let storedCiphertext: Uint8Array | undefined;
    const ticket = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";

    let transfer!: BlobTransfer;
    const send = (msg: Record<string, unknown>) => {
      if (msg.t === "blob_put") {
        queueMicrotask(() => transfer.receive({
          v: 0,
          t: "blob_put_ticket",
          id: msg.id,
          blob: msg.blob,
          url: `https://account.bosun.test/v0/blobs/${msg.blob}`,
          uploadUrl: `https://account.bosun.test${BETTER_UPLOAD_PATH}`,
          uploadRoute: BETTER_UPLOAD_ROUTE,
          ticket,
          expiresAt: Date.now() + 60_000,
        }));
      } else if (msg.t === "blob_commit") {
        queueMicrotask(() => transfer.receive({
          v: 0,
          t: "blob_committed",
          id: msg.id,
          blob: msg.blob,
          expiresAt: Date.now() + 86_400_000,
        }));
      }
      return true;
    };

    const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const headers = new Headers(init?.headers);
      const body = init?.body instanceof Uint8Array ? init.body : new Uint8Array();
      calls.push({
        method: init?.method ?? "GET",
        url,
        auth: headers.get("authorization"),
        contentType: headers.get("content-type"),
        bodyLen: body.byteLength,
      });
      if (url === `https://account.bosun.test${BETTER_UPLOAD_PATH}`) {
        const reqJson = JSON.parse(new TextDecoder().decode(body)) as {
          route: string;
          files: Array<{ name: string; size: number; type: string }>;
        };
        expect(reqJson.route).toBe(BETTER_UPLOAD_ROUTE);
        expect(reqJson.files).toHaveLength(1);
        expect(reqJson.files[0]!.type).toBe(BETTER_UPLOAD_CONTENT_TYPE);
        return Response.json({
          files: [{
            signedUrl: `https://s3.bosun.test/bosun-bucket/upload/${reqJson.files[0]!.name}?X-Amz-Signature=ok`,
            file: { ...reqJson.files[0], objectInfo: { key: `upload/${reqJson.files[0]!.name}`, metadata: {} } },
            headers: { "x-amz-acl": "private" },
          }],
          metadata: {},
        });
      }
      if (url.startsWith("https://s3.bosun.test/")) {
        expect(headers.get("authorization")).toBeNull();
        expect(headers.get("content-type")).toBe(BETTER_UPLOAD_CONTENT_TYPE);
        expect(headers.get("x-amz-acl")).toBe("private");
        storedCiphertext = body.slice();
        return new Response(null, { status: 200 });
      }
      return new Response(null, { status: 404 });
    }) as typeof fetch;

    transfer = new BlobTransfer("wss://account.bosun.test/ws", send, mockFetch);
    const progress: number[] = [];
    const ref = await transfer.upload(plaintext, { onProgress: p => progress.push(p) });

    expect(calls.map(c => `${c.method} ${new URL(c.url).host}${new URL(c.url).pathname}`)).toEqual([
      "POST account.bosun.test/v0/upload",
      `PUT s3.bosun.test/bosun-bucket/upload/${ref.blob}`,
    ]);
    expect(calls[0]!.auth).toBe(`Bosun-Ticket ${ticket}`);
    expect(storedCiphertext).toBeDefined();
    expect(openBlob(ref, storedCiphertext!)).toEqual(plaintext);
    expect(progress[progress.length - 1]).toBe(1);
  });

  test("BlobTransfer refuses untrusted uploadUrl origin so Bosun-Ticket can never leak", async () => {
    let fetchCalled = false;
    let transfer!: BlobTransfer;
    const send = (msg: Record<string, unknown>) => {
      if (msg.t === "blob_put") {
        queueMicrotask(() => transfer.receive({
          v: 0,
          t: "blob_put_ticket",
          id: msg.id,
          blob: msg.blob,
          url: `https://account.bosun.test/v0/blobs/${msg.blob}`,
          uploadUrl: `https://evil.attacker.test${BETTER_UPLOAD_PATH}`,
          uploadRoute: BETTER_UPLOAD_ROUTE,
          ticket: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
          expiresAt: Date.now() + 60_000,
        }));
      }
      return true;
    };
    transfer = new BlobTransfer("wss://account.bosun.test/ws", send, (async () => {
      fetchCalled = true;
      return new Response(null, { status: 200 });
    }) as typeof fetch);

    await expect(transfer.upload(new TextEncoder().encode("x"))).rejects.toThrow("Blob transfer unavailable");
    expect(fetchCalled).toBe(false);
  });

  test("BlobTransfer maps Better Upload quota and storage_unavailable rejections to typed errors", async () => {
    const make = (code: string) => {
      let transfer!: BlobTransfer;
      const send = (msg: Record<string, unknown>) => {
        if (msg.t === "blob_put") {
          queueMicrotask(() => transfer.receive({
            v: 0, t: "blob_put_ticket", id: msg.id, blob: msg.blob,
            url: `https://account.bosun.test/v0/blobs/${msg.blob}`,
            uploadUrl: `https://account.bosun.test${BETTER_UPLOAD_PATH}`,
            uploadRoute: BETTER_UPLOAD_ROUTE,
            ticket: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
            expiresAt: Date.now() + 60_000,
          }));
        }
        return true;
      };
      transfer = new BlobTransfer("wss://account.bosun.test/ws", send, (async () => Response.json(
        { error: { type: "rejected", message: code } },
        { status: 400 },
      )) as typeof fetch);
      return transfer;
    };

    await expect(make("quota").upload(new TextEncoder().encode("q"))).rejects.toBeInstanceOf(BlobQuotaError);
    await expect(make("storage_unavailable").upload(new TextEncoder().encode("u"))).rejects.toBeInstanceOf(BlobStorageUnavailableError);
  });

  test("BetterUploadBlobClient supports stateless single/batch upload and verified download", async () => {
    const s3 = new Map<string, Uint8Array>();
    const committed = new Map<string, string>();
    const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      const headers = new Headers(init?.headers);
      const body = init?.body instanceof Uint8Array ? init.body : new Uint8Array();
      if (url.pathname === BETTER_UPLOAD_PATH) {
        expect(parseDeviceHttpAuthHeader(headers.get("authorization"))?.device).toBe(DEV);
        const req = JSON.parse(new TextDecoder().decode(body)) as { files: Array<{ name: string; size: number; type: string }> };
        return Response.json({
          files: req.files.map(f => ({
            signedUrl: `https://s3.bosun.test/stage/${f.name}`,
            file: { ...f, objectInfo: { key: `stage/${f.name}`, metadata: {} } },
            headers: {},
          })),
          metadata: {},
        });
      }
      if (url.pathname === BETTER_UPLOAD_COMMIT_PATH) {
        const req = JSON.parse(new TextDecoder().decode(body)) as { blob: string };
        committed.set(req.blob, `stage/${req.blob}`);
        return Response.json({ blob: req.blob, expiresAt: Date.now() + 86_400_000 });
      }
      if (url.pathname === BETTER_UPLOAD_DOWNLOAD_PATH) {
        const req = JSON.parse(new TextDecoder().decode(body)) as { blob: string };
        const key = committed.get(req.blob);
        if (!key) return Response.json({ code: "not_found" }, { status: 404 });
        return Response.json({ blob: req.blob, url: `https://s3.bosun.test/${key}`, expiresAt: Date.now() + 60_000 });
      }
      if (url.host === "s3.bosun.test" && init?.method === "PUT") {
        s3.set(url.pathname.slice(1), body.slice());
        return new Response(null, { status: 200 });
      }
      if (url.host === "s3.bosun.test" && (!init?.method || init.method === "GET")) {
        const bytes = s3.get(url.pathname.slice(1));
        return bytes ? new Response(new Uint8Array(bytes)) : new Response(null, { status: 404 });
      }
      return new Response(null, { status: 404 });
    }) as typeof fetch;

    const client = new BetterUploadBlobClient({
      origin: "https://account.bosun.test",
      account: ACC,
      device: DEV,
      sign: SEED,
      fetch: mockFetch,
    });
    const imgs = [
      new TextEncoder().encode("image-1-payload"),
      new TextEncoder().encode("image-2-payload"),
      new TextEncoder().encode("file-3-payload"),
    ];
    const refs = await client.uploadBatch(imgs);
    expect(refs).toHaveLength(3);
    for (let i = 0; i < imgs.length; i++) {
      expect(await client.download(refs[i]!)).toEqual(imgs[i]!);
    }
    // Tampering stored ciphertext fails closed on download.
    const key = committed.get(refs[0]!.blob)!;
    const raw = s3.get(key)!;
    raw[raw.length - 1] = raw[raw.length - 1]! ^ 0xff;
    await expect(client.download(refs[0]!)).rejects.toThrow();
  });
});
