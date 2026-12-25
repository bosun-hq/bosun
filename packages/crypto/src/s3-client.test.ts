import { afterEach, describe, expect, test } from "bun:test";
import { openBlob, sealBlob, type UserS3StorageConfig } from "./index.ts";
import {
  buildMinimalIamPolicy, maskAccessKeyId, resolveS3ObjectUrl, S3_PROVIDER_PRESETS,
  S3ClientError, signS3Request, UserS3Client, type S3TestResult,
} from "./s3-client.ts";

interface MockS3Options {
  bucket: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  denyOps?: Set<"PUT" | "GET" | "DELETE">;
  forceRedirect?: string;
  failNextPutCount?: number;
  delayMs?: number;
  tamperGet?: boolean;
  oversizeGet?: boolean;
  clockSkew?: boolean;
  requirePathStyleMismatch?: boolean;
}

/** Minimal real HTTP S3 server that validates AWS SigV4 signatures mathematically. */
function startSigV4S3Server(opts: MockS3Options) {
  const objects = new Map<string, Uint8Array>();
  let inFlight = 0;
  let peakInFlight = 0;
  let remainingPutFails = opts.failNextPutCount ?? 0;
  const requests: { method: string; path: string; host: string }[] = [];

  const xmlError = (status: number, code: string, message: string) =>
    new Response(`<?xml version="1.0" encoding="UTF-8"?><Error><Code>${code}</Code><Message>${message}</Message></Error>`, {
      status,
      headers: { "content-type": "application/xml" },
    });

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      inFlight++;
      if (inFlight > peakInFlight) peakInFlight = inFlight;
      try {
        const url = new URL(req.url);
        requests.push({ method: req.method, path: url.pathname, host: url.host });

        if (opts.delayMs) await Bun.sleep(opts.delayMs);
        if (opts.forceRedirect) {
          return new Response(null, { status: 302, headers: { location: opts.forceRedirect } });
        }
        if (opts.requirePathStyleMismatch) {
          return xmlError(400, "PermanentRedirect", "The bucket you are attempting to access must be addressed using path-style addressing.");
        }
        if (opts.clockSkew) {
          return xmlError(403, "RequestTimeTooSkewed", "The difference between the request time and the current time is too large.");
        }

        // Verify SigV4 Authorization header
        const auth = req.headers.get("authorization") ?? "";
        const amzDate = req.headers.get("x-amz-date") ?? "";
        const payloadHash = req.headers.get("x-amz-content-sha256") ?? "";
        const match = /^AWS4-HMAC-SHA256 Credential=([^/]+)\/(\d{8})\/([^/]+)\/s3\/aws4_request, SignedHeaders=([^,]+), Signature=([0-9a-f]{64})$/.exec(auth);
        if (!match) return xmlError(403, "InvalidAccessKeyId", "Malformed authorization header");
        const [, accessKey, dateStamp, region, , signature] = match;
        if (accessKey !== opts.accessKeyId) {
          return xmlError(403, "InvalidAccessKeyId", "The AWS Access Key Id you provided does not exist.");
        }
        if (region !== opts.region) {
          return xmlError(400, "AuthorizationHeaderMalformed", `The authorization header is malformed; the region '${region}' is wrong; expecting '${opts.region}'`);
        }

        const bodyBytes = req.method === "PUT" ? new Uint8Array(await req.arrayBuffer()) : new Uint8Array(0);
        // Recompute expected signature using the server's secret and received date
        const y = Number(dateStamp!.slice(0, 4));
        const m = Number(dateStamp!.slice(4, 6)) - 1;
        const d = Number(dateStamp!.slice(6, 8));
        const hh = Number(amzDate.slice(9, 11));
        const mm = Number(amzDate.slice(11, 13));
        const ss = Number(amzDate.slice(13, 15));
        const reqDate = new Date(Date.UTC(y, m, d, hh, mm, ss));
        const expected = signS3Request({
          method: req.method as "PUT" | "GET" | "DELETE",
          url,
          region: opts.region,
          accessKeyId: opts.accessKeyId,
          secretAccessKey: opts.secretAccessKey,
          payload: bodyBytes.byteLength > 0 ? bodyBytes : undefined,
          date: reqDate,
        });
        if (expected["x-amz-content-sha256"] !== payloadHash || expected.Authorization !== auth) {
          return xmlError(403, "SignatureDoesNotMatch", "The request signature we calculated does not match the signature you provided.");
        }

        // Parse path-style /<bucket>/<key>
        const parts = url.pathname.replace(/^\/+/, "").split("/");
        const bucket = decodeURIComponent(parts[0] ?? "");
        const key = parts.slice(1).map(decodeURIComponent).join("/");
        if (bucket !== opts.bucket) {
          return xmlError(404, "NoSuchBucket", "The specified bucket does not exist");
        }
        if (opts.denyOps?.has(req.method as "PUT" | "GET" | "DELETE")) {
          return xmlError(403, "AccessDenied", "Access Denied");
        }

        if (req.method === "PUT") {
          if (remainingPutFails > 0) {
            remainingPutFails--;
            return xmlError(503, "SlowDown", "Please reduce your request rate.");
          }
          objects.set(key, bodyBytes);
          return new Response(null, { status: 200, headers: { etag: `"${signature.slice(0, 16)}"` } });
        }

        if (req.method === "GET") {
          const stored = objects.get(key);
          if (!stored) return xmlError(404, "NoSuchKey", "The specified key does not exist.");
          let payload = new Uint8Array(stored);
          if (opts.tamperGet && payload.byteLength > 25) {
            payload[payload.byteLength - 1]! ^= 0xff;
          }
          if (opts.oversizeGet) {
            const expanded = new Uint8Array(payload.byteLength + 16);
            expanded.set(payload);
            payload = expanded;
          }
          return new Response(payload, { status: 200, headers: { "content-type": "application/octet-stream" } });
        }

        if (req.method === "DELETE") {
          objects.delete(key);
          return new Response(null, { status: 204 });
        }

        return new Response(null, { status: 405 });
      } finally {
        inFlight--;
      }
    },
  });

  return {
    server,
    endpoint: `http://127.0.0.1:${server.port}`,
    objects,
    requests,
    get peakInFlight() { return peakInFlight; },
    stop() { server.stop(true); },
  };
}

function makeConfig(endpoint: string, overrides: Partial<UserS3StorageConfig> = {}): UserS3StorageConfig {
  return {
    v: 1,
    storageId: "stg_aaaaaaaaaaaaaaaaaaaaaaaaaa",
    enabled: true,
    provider: "minio",
    endpoint,
    region: "us-east-1",
    bucket: "bosun-blobs",
    prefix: "bosun/",
    accessKeyId: "AKIA_BOSUN_TEST_KEY",
    secretAccessKey: "SecretKey_NeverLeak_987654321",
    forcePathStyle: true,
    allowInsecureLocal: true,
    updatedAt: 1_760_000_000_000,
    ...overrides,
  };
}

const cleanups: (() => void)[] = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});

describe("Pure-TS SigV4 UserS3Client", () => {
  test("encrypted PUT/GET/DELETE roundtrip stores only ciphertext under account-unrelated random key", async () => {
    const s3 = startSigV4S3Server({
      bucket: "bosun-blobs",
      region: "us-east-1",
      accessKeyId: "AKIA_BOSUN_TEST_KEY",
      secretAccessKey: "SecretKey_NeverLeak_987654321",
    });
    cleanups.push(() => s3.stop());

    const client = new UserS3Client(makeConfig(s3.endpoint));
    const secretText = "PRIVATE_ATTACHMENT_PLAINTEXT_DO_NOT_LEAK_TO_S3";
    const plaintext = new TextEncoder().encode(secretText);
    const ref = await client.uploadBlob(plaintext);

    expect(ref.storageId).toBe("stg_aaaaaaaaaaaaaaaaaaaaaaaaaa");
    expect(s3.objects.size).toBe(1);
    const [storedKey, storedBytes] = [...s3.objects.entries()][0]!;
    expect(storedKey).toMatch(/^bosun\/[a-z2-7]{16}\/[A-Za-z0-9_-]{43}$/);
    expect(storedKey).not.toContain("acc_");
    expect(storedKey).not.toContain("thr_");
    expect(storedKey).not.toContain("PRIVATE");
    // Ciphertext begins with BSB0 magic and NEVER contains plaintext
    expect(new TextDecoder().decode(storedBytes.subarray(0, 4))).toBe("BSB0");
    expect(new TextDecoder("utf-8", { fatal: false }).decode(storedBytes)).not.toContain(secretText);

    const downloaded = await client.downloadBlob(ref);
    expect(downloaded).toEqual(plaintext);

    await client.deleteObject(storedKey);
    expect(s3.objects.size).toBe(0);
    // Deleting again (404) is idempotent
    await client.deleteObject(storedKey);
  });

  test("testConnection performs live 3-step PUT -> GET/verify -> DELETE and leaves bucket clean", async () => {
    const s3 = startSigV4S3Server({
      bucket: "bosun-blobs",
      region: "us-east-1",
      accessKeyId: "AKIA_BOSUN_TEST_KEY",
      secretAccessKey: "SecretKey_NeverLeak_987654321",
    });
    cleanups.push(() => s3.stop());

    const client = new UserS3Client(makeConfig(s3.endpoint));
    const snapshots: S3TestResult[] = [];
    const result = await client.testConnection({ onStep: snap => snapshots.push(snap) });

    expect(result.ok).toBe(true);
    expect(result.steps.map(s => [s.id, s.status])).toEqual([
      ["put", "passed"],
      ["get", "passed"],
      ["delete", "passed"],
    ]);
    expect(snapshots.length).toBeGreaterThanOrEqual(4);
    expect(s3.objects.size).toBe(0);
  });

  test("calls fetch the way a browser allows", async () => {
    const receivers: unknown[] = [];
    const browserFetch = function (this: unknown) {
      receivers.push(this);
      return Promise.resolve(new Response("", { status: 403 }));
    };
    const client = new UserS3Client(makeConfig("http://127.0.0.1:9999"), { fetch: browserFetch as unknown as typeof fetch });
    await client.testConnection();
    expect(receivers).toEqual([undefined]);
  });

  test("reports specific Chinese errors and never leaks credentials across all failure modes", async () => {
    const secret = "SecretKey_NeverLeak_987654321";
    const accessKey = "AKIA_BOSUN_TEST_KEY";

    // 1. Bad signature / wrong secret
    const s3Base = startSigV4S3Server({ bucket: "bosun-blobs", region: "us-east-1", accessKeyId: accessKey, secretAccessKey: secret });
    cleanups.push(() => s3Base.stop());
    const badSigClient = new UserS3Client(makeConfig(s3Base.endpoint, { secretAccessKey: "WRONG_SECRET_KEY_VALUE" }));
    const badSig = await badSigClient.testConnection();
    expect(badSig.ok).toBe(false);
    expect(badSig.code).toBe("signature_error");
    expect(badSig.error).toContain("签名");
    expect(JSON.stringify(badSig)).not.toContain("WRONG_SECRET_KEY_VALUE");
    expect(JSON.stringify(badSig)).not.toContain(accessKey);

    // 2. Missing bucket (404 NoSuchBucket)
    const badBucketClient = new UserS3Client(makeConfig(s3Base.endpoint, { bucket: "nonexistent-bucket" }));
    const badBucket = await badBucketClient.testConnection();
    expect(badBucket.ok).toBe(false);
    expect(badBucket.code).toBe("bucket_not_found");
    expect(badBucket.error).toContain("存储桶不存在");

    // 3. Wrong region
    const badRegionClient = new UserS3Client(makeConfig(s3Base.endpoint, { region: "ap-northeast-1" }));
    const badRegion = await badRegionClient.testConnection();
    expect(badRegion.ok).toBe(false);
    expect(badRegion.code).toBe("wrong_region");
    expect(badRegion.error).toContain("区域");

    // 4. AccessDenied per step: PUT, GET (cleans up test object!), DELETE
    const denyPut = startSigV4S3Server({ bucket: "bosun-blobs", region: "us-east-1", accessKeyId: accessKey, secretAccessKey: secret, denyOps: new Set(["PUT"]) });
    cleanups.push(() => denyPut.stop());
    const rPut = await new UserS3Client(makeConfig(denyPut.endpoint)).testConnection();
    expect(rPut.code).toBe("access_denied");
    expect(rPut.steps[0]?.status).toBe("failed");
    expect(rPut.error).toContain("写入权限");

    const denyGet = startSigV4S3Server({ bucket: "bosun-blobs", region: "us-east-1", accessKeyId: accessKey, secretAccessKey: secret, denyOps: new Set(["GET"]) });
    cleanups.push(() => denyGet.stop());
    const rGet = await new UserS3Client(makeConfig(denyGet.endpoint)).testConnection();
    expect(rGet.code).toBe("access_denied");
    expect(rGet.steps[0]?.status).toBe("passed");
    expect(rGet.steps[1]?.status).toBe("failed");
    expect(rGet.error).toContain("读取权限");
    // Step 2 failure triggers best-effort cleanup of probe object!
    expect(denyGet.objects.size).toBe(0);

    const denyDel = startSigV4S3Server({ bucket: "bosun-blobs", region: "us-east-1", accessKeyId: accessKey, secretAccessKey: secret, denyOps: new Set(["DELETE"]) });
    cleanups.push(() => denyDel.stop());
    const rDel = await new UserS3Client(makeConfig(denyDel.endpoint)).testConnection();
    expect(rDel.code).toBe("access_denied");
    expect(rDel.steps[1]?.status).toBe("passed");
    expect(rDel.steps[2]?.status).toBe("failed");
    expect(rDel.error).toContain("删除权限");

    // 5. Clock skew
    const skewSrv = startSigV4S3Server({ bucket: "bosun-blobs", region: "us-east-1", accessKeyId: accessKey, secretAccessKey: secret, clockSkew: true });
    cleanups.push(() => skewSrv.stop());
    const rSkew = await new UserS3Client(makeConfig(skewSrv.endpoint)).testConnection();
    expect(rSkew.code).toBe("clock_skew");

    // 6. Path-style mismatch (both server-reported and IP virtual-hosted pre-check)
    const psSrv = startSigV4S3Server({ bucket: "bosun-blobs", region: "us-east-1", accessKeyId: accessKey, secretAccessKey: secret, requirePathStyleMismatch: true });
    cleanups.push(() => psSrv.stop());
    const rPs = await new UserS3Client(makeConfig(psSrv.endpoint)).testConnection();
    expect(rPs.code).toBe("path_style_required");
    expect(() => resolveS3ObjectUrl(makeConfig(s3Base.endpoint, { forcePathStyle: false }), "a/b")).toThrow(
      expect.objectContaining({ code: "path_style_required" }),
    );

    // 7. Redirect blocked (never follows 302 to internal target)
    const redirSrv = startSigV4S3Server({ bucket: "bosun-blobs", region: "us-east-1", accessKeyId: accessKey, secretAccessKey: secret, forceRedirect: "http://169.254.169.254/latest/meta-data" });
    cleanups.push(() => redirSrv.stop());
    const rRedir = await new UserS3Client(makeConfig(redirSrv.endpoint)).testConnection();
    expect(rRedir.code).toBe("redirect_blocked");

    // 8. Timeout
    const slowSrv = startSigV4S3Server({ bucket: "bosun-blobs", region: "us-east-1", accessKeyId: accessKey, secretAccessKey: secret, delayMs: 250 });
    cleanups.push(() => slowSrv.stop());
    const rTimeout = await new UserS3Client(makeConfig(slowSrv.endpoint), { transferTimeoutMs: 50, requestTimeoutMs: 50 }).testConnection();
    expect(rTimeout.code).toBe("timeout");

    // 9. SSRF metadata IP blocked even when allowInsecureLocal === true, and HTTP blocked when flag off
    expect(() => new UserS3Client(makeConfig("http://169.254.169.254", { allowInsecureLocal: true }))).toThrow(
      expect.objectContaining({ code: "metadata_blocked" }),
    );
    expect(() => new UserS3Client(makeConfig("http://127.0.0.1:9000", { allowInsecureLocal: false }))).toThrow(
      expect.objectContaining({ code: "insecure_http" }),
    );
  });

  test("tampered ciphertext and oversized responses are rejected before releasing plaintext", async () => {
    const tampered = startSigV4S3Server({
      bucket: "bosun-blobs", region: "us-east-1",
      accessKeyId: "AKIA_BOSUN_TEST_KEY", secretAccessKey: "SecretKey_NeverLeak_987654321",
      tamperGet: true,
    });
    cleanups.push(() => tampered.stop());
    const client = new UserS3Client(makeConfig(tampered.endpoint));
    const ref = await client.uploadBlob(new TextEncoder().encode("authentic data"));
    await expect(client.downloadBlob(ref)).rejects.toMatchObject({ code: "integrity_failed" });

    const oversized = startSigV4S3Server({
      bucket: "bosun-blobs", region: "us-east-1",
      accessKeyId: "AKIA_BOSUN_TEST_KEY", secretAccessKey: "SecretKey_NeverLeak_987654321",
      oversizeGet: true,
    });
    cleanups.push(() => oversized.stop());
    const client2 = new UserS3Client(makeConfig(oversized.endpoint));
    const ref2 = await client2.uploadBlob(new TextEncoder().encode("exact size"));
    await expect(client2.downloadBlob(ref2)).rejects.toMatchObject({ code: "size_exceeded" });
  });

  test("idempotent PUT retries on 503, respects AbortSignal, and enforces max concurrency 3", async () => {
    const flaky = startSigV4S3Server({
      bucket: "bosun-blobs", region: "us-east-1",
      accessKeyId: "AKIA_BOSUN_TEST_KEY", secretAccessKey: "SecretKey_NeverLeak_987654321",
      failNextPutCount: 2,
    });
    cleanups.push(() => flaky.stop());

    const client = new UserS3Client(makeConfig(flaky.endpoint), { retryBaseMs: 5 });
    const sealed = sealBlob(new TextEncoder().encode("retryable payload"));
    const progressEvents: number[] = [];
    const ref = await client.uploadSealedBlob(sealed.reference, sealed.ciphertext, {
      onProgress: p => progressEvents.push(p),
    });
    expect(progressEvents.at(-1)).toBe(1);
    expect(flaky.objects.size).toBe(1);
    expect(openBlob(ref, [...flaky.objects.values()][0]!)).toEqual(new TextEncoder().encode("retryable payload"));

    // Abort cancellation mid-flight
    const slow = startSigV4S3Server({
      bucket: "bosun-blobs", region: "us-east-1",
      accessKeyId: "AKIA_BOSUN_TEST_KEY", secretAccessKey: "SecretKey_NeverLeak_987654321",
      delayMs: 120,
    });
    cleanups.push(() => slow.stop());
    const slowClient = new UserS3Client(makeConfig(slow.endpoint));
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 20);
    await expect(slowClient.uploadBlob(new Uint8Array([1, 2, 3]), { signal: ac.signal })).rejects.toMatchObject({ code: "aborted" });

    // Concurrency limit max 3
    const conc = startSigV4S3Server({
      bucket: "bosun-blobs", region: "us-east-1",
      accessKeyId: "AKIA_BOSUN_TEST_KEY", secretAccessKey: "SecretKey_NeverLeak_987654321",
      delayMs: 25,
    });
    cleanups.push(() => conc.stop());
    const concClient = new UserS3Client(makeConfig(conc.endpoint), { maxConcurrency: 3 });
    await Promise.all(Array.from({ length: 8 }, (_, i) => concClient.uploadBlob(new Uint8Array([i]))));
    expect(conc.peakInFlight).toBeLessThanOrEqual(3);
    expect(conc.objects.size).toBe(8);
  });

  test("IAM policy generator, presets, and access key masking", () => {
    const policy = JSON.parse(buildMinimalIamPolicy("my-bucket", "bosun/prod"));
    expect(policy.Statement).toHaveLength(1);
    expect(policy.Statement[0].Action).toEqual(["s3:PutObject", "s3:GetObject", "s3:DeleteObject"]);
    expect(policy.Statement[0].Resource).toBe("arn:aws:s3:::my-bucket/bosun/prod/*");
    expect(S3_PROVIDER_PRESETS.map(p => p.id)).toEqual(["aws", "r2", "minio", "custom"]);
    expect(maskAccessKeyId("AKIAIOSFODNN7EXAMPLE")).toBe("AKIA••••MPLE");
    expect(maskAccessKeyId("short")).toBe("已保存");
  });

  test("R1-H4: DNS lookupHost blocks domains resolving to metadata or disallowed private IPs", async () => {
    let fetchCalls = 0;
    const countingFetch = (async () => {
      fetchCalls++;
      return new Response(null, { status: 200 });
    }) as unknown as typeof fetch;

    // Public HTTPS domain resolving to AWS metadata IP MUST be blocked even if allowInsecureLocal is true
    const metaClient = new UserS3Client(
      makeConfig("https://evil.example.com", { allowInsecureLocal: true }),
      {
        fetch: countingFetch,
        lookupHost: async () => ["169.254.169.254"],
      },
    );
    await expect(metaClient.uploadBlob(new Uint8Array([1, 2, 3]))).rejects.toMatchObject({
      code: "metadata_blocked",
    });
    expect(fetchCalls).toBe(0);

    // Public HTTPS domain resolving to RFC1918 private IP MUST be blocked when allowInsecureLocal is false
    const privateClient = new UserS3Client(
      makeConfig("https://rebind.example.com", { allowInsecureLocal: false }),
      {
        fetch: countingFetch,
        lookupHost: async () => ["10.0.0.42"],
      },
    );
    await expect(privateClient.uploadBlob(new Uint8Array([1, 2, 3]))).rejects.toMatchObject({
      code: "private_address_blocked",
    });
    expect(fetchCalls).toBe(0);

    // Same private resolution IS allowed when allowInsecureLocal is true
    const allowedLocalClient = new UserS3Client(
      makeConfig("https://lan.example.com", { allowInsecureLocal: true }),
      {
        fetch: countingFetch,
        lookupHost: async () => ["10.0.0.42"],
      },
    );
    await allowedLocalClient.uploadBlob(new Uint8Array([1, 2, 3]));
    expect(fetchCalls).toBe(1);
  });

  test("R1-M1: deleteObject treats 404 as deleted ONLY when XML Code is NoSuchKey", async () => {
    const mkClient = (body: string) =>
      new UserS3Client(makeConfig("http://127.0.0.1:9999"), {
        lookupHost: async () => ["127.0.0.1"],
        fetch: (async () => new Response(body, { status: 404 })) as unknown as typeof fetch,
      });

    // Exact S3 NoSuchKey -> idempotent success
    await expect(mkClient("<Error><Code>NoSuchKey</Code></Error>").deleteObject("bosun/k")).resolves.toBeUndefined();
    // NoSuchBucket, empty body, or reverse-proxy HTML 404 -> MUST reject (never silently succeed)!
    await expect(mkClient("<Error><Code>NoSuchBucket</Code></Error>").deleteObject("bosun/k"))
      .rejects.toMatchObject({ code: "bucket_not_found" });
    await expect(mkClient("<html>404 Not Found</html>").deleteObject("bosun/k"))
      .rejects.toMatchObject({ code: "bucket_not_found" });
    await expect(mkClient("").deleteObject("bosun/k"))
      .rejects.toMatchObject({ code: "bucket_not_found" });
  });

  test("R1-L1: RFC-3986 encodes endpoint base path segments and ConcurrencyLimiter never exceeds max on handoff", async () => {
    const cfg = makeConfig("https://s3.example.com/base!a'b(c)d*e", {
      allowInsecureLocal: false,
      forcePathStyle: true,
    });
    const url = resolveS3ObjectUrl(cfg, "k/obj");
    expect(url.pathname).toBe("/base%21a%27b%28c%29d%2Ae/bosun-blobs/k/obj");
    const signed = signS3Request({
      method: "GET",
      url,
      region: "us-east-1",
      accessKeyId: "AKIA_TEST",
      secretAccessKey: "SECRET_TEST",
      date: new Date("2026-01-01T00:00:00Z"),
    });
    expect(signed.Authorization).toContain("AWS4-HMAC-SHA256");

    // Stress ConcurrencyLimiter with immediate newcomer submissions racing waiter wakeup
    let active = 0;
    let peak = 0;
    const client = new UserS3Client(makeConfig("http://127.0.0.1:9999"), {
      maxConcurrency: 2,
      lookupHost: async () => ["127.0.0.1"],
      fetch: (async () => {
        active++;
        peak = Math.max(peak, active);
        await new Promise((r) => setTimeout(r, 5));
        active--;
        return new Response(null, { status: 204 });
      }) as unknown as typeof fetch,
    });
    const tasks: Promise<void>[] = [];
    for (let i = 0; i < 20; i++) {
      tasks.push(client.deleteObject(`k/${i}`));
      if (i % 3 === 0) await Promise.resolve();
    }
    await Promise.all(tasks);
    expect(peak).toBeLessThanOrEqual(2);
  });
});
