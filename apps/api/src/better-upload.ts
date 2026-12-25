import { handleRequest, RejectUpload, route, type Router } from "@better-upload/server";
import { aws, cloudflare, custom, minio } from "@better-upload/server/clients";
import {
  BETTER_UPLOAD_ATTACHMENTS_ROUTE,
  BETTER_UPLOAD_CONTENT_TYPE,
  BETTER_UPLOAD_MAX_BATCH,
  BETTER_UPLOAD_PATH,
  BETTER_UPLOAD_ROUTE,
  ed25519Verify,
  httpDeviceAuthDigest,
  isBlobId,
  parseDeviceHttpAuthHeader,
} from "@bosun/crypto";
import type { Cluster } from "@bosun/cluster";
import { b64u, fromB64u } from "@bosun/protocol";
import { claimNonce } from "./shared-state.ts";

export { BETTER_UPLOAD_ATTACHMENTS_ROUTE, BETTER_UPLOAD_PATH, BETTER_UPLOAD_ROUTE };
export const BETTER_UPLOAD_COMMIT_PATH = "/v0/upload/commit";
export const BETTER_UPLOAD_DOWNLOAD_PATH = "/v0/upload/download";
export const MAX_UPLOAD_CONTROL_BYTES = 32_768;
export const DEFAULT_PRESIGN_PUT_SECONDS = 120;

const DEVICE_AUTH_MAX_SKEW_MS = 60_000;
const DEVICE_AUTH_NONCE_TTL_MS = 120_000;
const DEVICE_AUTH_MAX_NONCES = 50_000;

export type BetterUploadS3Client = Router["client"];

export type BetterUploadProvider = "aws" | "cloudflare" | "minio" | "custom";

export interface BetterUploadS3Config {
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
  endpoint?: string;
  region?: string;
  provider?: BetterUploadProvider;
  forcePathStyle?: boolean;
  cloudflareAccountId?: string;
  cloudflareJurisdiction?: "eu" | "fedramp";
}

export interface BetterUploadFileRequest {
  blob: string;
  bytes: number;
}

export interface PreparedBetterUploadFile {
  blob: string;
  key: string;
  skip?: "completed";
  expiresAt: number;
}

export type PrepareBetterUploadOutcome =
  | { ok: true; files: PreparedBetterUploadFile[] }
  | { ok: false; code: string; status?: number };

export interface BetterUploadMember {
  account: string;
  device: string;
}

export type DeviceHttpAuthLookupResult =
  | { ok: true; publicKey: Uint8Array; onVerified?: () => Promise<{ ok: false; status: 429; code: string } | void> | { ok: false; status: 429; code: string } | void }
  | { ok: false; status: 401 | 403 | 429; code: string };

/**
 * Constructs a `@better-upload/server/clients` S3 client from server-side environment config.
 * Supports AWS S3, Cloudflare R2, MinIO, and any S3-compatible endpoint without heavy AWS SDKs.
 */
export function createBetterUploadS3Client(config: BetterUploadS3Config): BetterUploadS3Client {
  const { accessKeyId, secretAccessKey, sessionToken, endpoint, provider } = config;
  const region = config.region ?? Bun.env.S3_REGION ?? Bun.env.AWS_REGION ?? (provider === "cloudflare" ? "auto" : "us-east-1");

  if (provider === "cloudflare" && config.cloudflareAccountId && !endpoint && !sessionToken) {
    return cloudflare({
      accountId: config.cloudflareAccountId,
      accessKeyId,
      secretAccessKey,
      ...(config.cloudflareJurisdiction && { jurisdiction: config.cloudflareJurisdiction }),
    });
  }
  if (provider === "minio" && endpoint && !sessionToken) {
    return minio({
      endpoint,
      region,
      accessKeyId,
      secretAccessKey,
    });
  }
  if (endpoint) {
    const parsed = new URL(endpoint);
    const trimmedPath = parsed.pathname.replace(/\/+$/, "");
    const host = trimmedPath && trimmedPath !== "/" ? `${parsed.host}${trimmedPath}` : parsed.host;
    return custom({
      host,
      accessKeyId,
      secretAccessKey,
      region,
      forcePathStyle: config.forcePathStyle ?? true,
      secure: parsed.protocol === "https:",
      ...(sessionToken && { sessionToken }),
    });
  }
  return aws({
    accessKeyId,
    secretAccessKey,
    region,
    ...(sessionToken && { sessionToken }),
  });
}

/** Bounded replay-protection nonce cache for stateless `Bosun-Device` HTTP authentication. */
export class DeviceHttpAuthNonceCache {
  private readonly seen = new Map<string, number>();

  constructor(private readonly ttlMs = DEVICE_AUTH_NONCE_TTL_MS, private readonly maxEntries = DEVICE_AUTH_MAX_NONCES,
    private readonly cluster?: Cluster) {}

  /** Records a nonce once. False if this or, in a cluster, any other replica has recorded it before. */
  claim(key: string, nowMs: number): boolean | Promise<boolean> {
    if (this.cluster) return claimNonce(this.cluster, "upload", key, this.ttlMs);
    if (this.has(key, nowMs)) return false;
    this.record(key, nowMs);
    return true;
  }

  has(key: string, nowMs: number): boolean {
    const expires = this.seen.get(key);
    if (expires === undefined) return false;
    if (expires <= nowMs) {
      this.seen.delete(key);
      return false;
    }
    return true;
  }

  record(key: string, nowMs: number): void {
    if (this.seen.size >= this.maxEntries) {
      for (const [entry, expires] of this.seen) {
        if (expires <= nowMs || this.seen.size >= this.maxEntries) {
          this.seen.delete(entry);
          if (this.seen.size < this.maxEntries) break;
        }
      }
    }
    this.seen.set(key, nowMs + this.ttlMs);
  }
}

export async function verifyDeviceHttpAuth(params: {
  header: string | null;
  method: string;
  path: string;
  origin: string;
  rawBody: Uint8Array;
  now: number;
  nonces: DeviceHttpAuthNonceCache;
  lookup: (account: string, device: string) => Promise<DeviceHttpAuthLookupResult>;
}): Promise<{ ok: true; member: BetterUploadMember } | { ok: false; status: 401 | 403 | 429; code: string }> {
  const parsed = parseDeviceHttpAuthHeader(params.header);
  if (!parsed) return { ok: false, status: 401, code: "unauthorized" };
  if (Math.abs(params.now - parsed.ts) > DEVICE_AUTH_MAX_SKEW_MS) {
    return { ok: false, status: 401, code: "unauthorized" };
  }
  const nonceKey = `${parsed.account}:${parsed.device}:${parsed.nonce}`;
  if (params.nonces.has(nonceKey, params.now)) {
    return { ok: false, status: 401, code: "unauthorized" };
  }
  const looked = await params.lookup(parsed.account, parsed.device);
  if (!looked.ok) return looked;

  const bodySha256 = b64u(new Bun.CryptoHasher("sha256").update(params.rawBody).digest());
  const digest = httpDeviceAuthDigest({
    account: parsed.account,
    device: parsed.device,
    method: params.method,
    path: params.path,
    origin: params.origin,
    ts: parsed.ts,
    nonce: parsed.nonce,
    bodySha256,
  });
  let valid = false;
  try {
    valid = ed25519Verify(looked.publicKey, digest, fromB64u(parsed.sig));
  } catch {
    valid = false;
  }
  if (!valid) return { ok: false, status: 401, code: "unauthorized" };
  // Check and record in one step to close concurrent replay windows.
  if (!await params.nonces.claim(nonceKey, params.now)) {
    return { ok: false, status: 401, code: "unauthorized" };
  }
  const post = await looked.onVerified?.();
  if (post && !post.ok) return post;
  return { ok: true, member: { account: parsed.account, device: parsed.device } };
}

/** Reads an HTTP request body strictly bounded to `maxBytes`. Returns `null` if over limit. */
export async function readBoundedRequestBytes(req: Request, maxBytes = MAX_UPLOAD_CONTROL_BYTES): Promise<Uint8Array<ArrayBuffer> | null> {
  const declared = req.headers.get("content-length");
  if (declared !== null) {
    const num = Number(declared);
    if (!Number.isSafeInteger(num) || num < 0 || num > maxBytes) {
      void req.body?.cancel().catch(() => {});
      return null;
    }
  }
  if (!req.body) return new Uint8Array(0);
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) return null;
      chunks.push(value);
    }
  } finally {
    void reader.cancel().catch(() => {});
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

/**
 * Executes a `@better-upload/server` `handleRequest` against Bosun's encrypted blob upload routes
 * (`blobs` and `attachments`). Enforces:
 * - `Content-Type` strictly `application/octet-stream` (zero plaintext MIME leakage)
 * - File name strictly a valid base64url `<blob>` SHA-256 digest (zero original filename leakage)
 * - Exact BSB0 ciphertext size & account quota reservation via `prepareUpload`
 * - HTTPS-only presigned URL output (unless `allowInsecureUrl` is explicitly enabled for local tests)
 */
export async function handleBetterUploadRoute(params: {
  req: Request;
  rawBody: Uint8Array<ArrayBuffer>;
  client: BetterUploadS3Client;
  bucketName: string;
  maxFileSize: number;
  signedUrlExpiresIn?: number;
  allowInsecureUrl?: boolean;
  prepareUpload: (input: {
    files: BetterUploadFileRequest[];
    thread: string | null;
  }) => Promise<PrepareBetterUploadOutcome>;
}): Promise<Response> {
  const { req, rawBody, client, bucketName, maxFileSize, allowInsecureUrl, prepareUpload } = params;
  const expiresIn = Math.max(10, Math.min(300, Math.floor(params.signedUrlExpiresIn ?? DEFAULT_PRESIGN_PUT_SECONDS)));

  let rejectedStatus: number | undefined;
  let preparedByName = new Map<string, PreparedBetterUploadFile>();

  const buildRoute = () => route({
    multipleFiles: true,
    maxFiles: BETTER_UPLOAD_MAX_BATCH,
    maxFileSize,
    fileTypes: [BETTER_UPLOAD_CONTENT_TYPE],
    signedUrlExpiresIn: expiresIn,
    async onBeforeUpload({ files, clientMetadata }) {
      let thread: string | null = null;
      if (clientMetadata !== undefined && clientMetadata !== null) {
        if (typeof clientMetadata !== "object" || Array.isArray(clientMetadata)) {
          rejectedStatus = 400;
          throw new RejectUpload("invalid");
        }
        const meta = clientMetadata as Record<string, unknown>;
        for (const key of Object.keys(meta)) {
          if (key !== "blob" && key !== "blobs" && key !== "thread") {
            rejectedStatus = 400;
            throw new RejectUpload("invalid");
          }
        }
        if (meta.thread !== undefined && meta.thread !== null) {
          if (typeof meta.thread !== "string" || !/^thr_[a-z2-7]{26}$/.test(meta.thread)) {
            rejectedStatus = 400;
            throw new RejectUpload("invalid");
          }
          thread = meta.thread;
        }
      }

      const seen = new Set<string>();
      const requests: BetterUploadFileRequest[] = [];
      for (const file of files) {
        if (!isBlobId(file.name) || seen.has(file.name)) {
          rejectedStatus = 400;
          throw new RejectUpload("invalid");
        }
        seen.add(file.name);
        requests.push({ blob: file.name, bytes: file.size });
      }

      const outcome = await prepareUpload({ files: requests, thread });
      if (!outcome.ok) {
        rejectedStatus = outcome.status ?? 400;
        throw new RejectUpload(outcome.code);
      }
      preparedByName = new Map(outcome.files.map(entry => [entry.blob, entry]));
      return {
        metadata: { count: outcome.files.length },
        generateObjectInfo: ({ file }) => {
          const entry = preparedByName.get(file.name);
          if (!entry) throw new RejectUpload("invalid");
          return {
            key: entry.key,
            ...(entry.skip && { skip: entry.skip }),
          };
        },
      };
    },
    onAfterSignedUrl({ files }) {
      const entries = files.map(file => {
        const entry = preparedByName.get(file.name);
        return { blob: file.name, expiresAt: entry?.expiresAt ?? 0 };
      });
      return {
        metadata: {
          blobs: entries,
        },
      };
    },
  });

  const router: Router = {
    client,
    bucketName,
    routes: {
      [BETTER_UPLOAD_ROUTE]: buildRoute(),
      [BETTER_UPLOAD_ATTACHMENTS_ROUTE]: buildRoute(),
    },
  };

  // Clone request with the already-read bounded body so handleRequest can parse JSON cleanly.
  const headers = new Headers(req.headers);
  const cloned = new Request(req.url, {
    method: req.method,
    headers,
    body: rawBody,
  });

  const rawResponse = await handleRequest(cloned, router);
  const responseHeaders = new Headers(rawResponse.headers);
  responseHeaders.set("Cache-Control", "no-store");

  if (!rawResponse.ok) {
    const status = rejectedStatus ?? rawResponse.status;
    return new Response(rawResponse.body, { status, headers: responseHeaders });
  }

  // Enforce HTTPS on all presigned URLs emitted by @better-upload/server in production.
  if (!allowInsecureUrl) {
    const text = await rawResponse.text();
    try {
      const json = JSON.parse(text) as { files?: Array<{ signedUrl?: string; skip?: string }> };
      if (Array.isArray(json.files)) {
        for (const f of json.files) {
          if (f.skip === "completed") continue;
          if (typeof f.signedUrl !== "string" || new URL(f.signedUrl).protocol !== "https:") {
            return Response.json({ error: { type: "rejected", message: "invalid" } }, {
              status: 500,
              headers: { "Cache-Control": "no-store" },
            });
          }
        }
      }
      return new Response(text, { status: rawResponse.status, headers: responseHeaders });
    } catch {
      return Response.json({ error: { type: "rejected", message: "invalid" } }, {
        status: 500,
        headers: { "Cache-Control": "no-store" },
      });
    }
  }

  return new Response(rawResponse.body, { status: rawResponse.status, headers: responseHeaders });
}
