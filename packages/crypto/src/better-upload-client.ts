import { blobCiphertextBytes, isBlobId, openBlob, sealBlob, type BlobReference } from "./blob.ts";
import { canonicalBytes } from "./canonical.ts";
import { ed25519Sign, sha256 } from "./primitives.ts";
import { classifyIpAddress } from "./s3-config.ts";

export const BETTER_UPLOAD_PATH = "/v0/upload";
export const BETTER_UPLOAD_COMMIT_PATH = "/v0/upload/commit";
export const BETTER_UPLOAD_DOWNLOAD_PATH = "/v0/upload/download";
export const BETTER_UPLOAD_ROUTE = "blobs";
export const BETTER_UPLOAD_ATTACHMENTS_ROUTE = "attachments";
export const BETTER_UPLOAD_CONTENT_TYPE = "application/octet-stream";
export const BETTER_UPLOAD_MAX_BATCH = 10;

const DEVICE_AUTH_PREFIX = "Bosun-Device ";
const MAX_DEVICE_AUTH_HEADER_LEN = 1024;
const MAX_CONTROL_RESPONSE_BYTES = 65_536;
const DEFAULT_TRANSFER_MS = 300_000;
const DEFAULT_CONTROL_MS = 15_000;
const BATCH_UPLOAD_CONCURRENCY = 3;

const SAFE_PRESIGNED_PUT_HEADERS = new Set([
  "x-amz-acl",
  "x-amz-storage-class",
  "x-amz-tagging",
  "cache-control",
]);

const METADATA_HOSTNAMES = new Set([
  "metadata",
  "metadata.google.internal",
  "metadata.goog",
  "instance-data",
  "metadata.azure.com",
  "metadata.aws.internal",
]);

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function encodeB64u(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]!);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function decodeB64u(text: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]+$/.test(text) || text.length % 4 === 1) {
    throw new TypeError("invalid base64url");
  }
  const base64 = text.replaceAll("-", "+").replaceAll("_", "/");
  const binary = atob(base64.padEnd(Math.ceil(text.length / 4) * 4, "="));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  if (encodeB64u(bytes) !== text) throw new TypeError("non-canonical base64url");
  return bytes;
}

function isLoopbackHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === "localhost" || lower === "[::1]" || lower === "::1" || /^127(?:\.\d{1,3}){3}$/.test(lower);
}

export interface DeviceHttpAuthDigestInput {
  account: string;
  device: string;
  method: string;
  path: string;
  origin: string;
  ts: number;
  nonce: string;
  bodySha256: string;
}

export interface ParsedDeviceHttpAuth {
  v: 0;
  account: string;
  device: string;
  ts: number;
  nonce: string;
  sig: string;
}

/**
 * Domain-separated canonical digest for stateless Ed25519 device HTTP authentication
 * (`Authorization: Bosun-Device <token>`). Bound to origin, HTTP method, path,
 * timestamp, single-use nonce, and exact SHA-256 of the raw request body.
 */
export function httpDeviceAuthDigest(input: DeviceHttpAuthDigestInput): Uint8Array {
  return sha256(canonicalBytes({
    v: 0,
    t: "http_device_auth",
    origin: input.origin,
    method: input.method.toUpperCase(),
    path: input.path,
    account: input.account,
    device: input.device,
    ts: input.ts,
    nonce: input.nonce,
    bodySha256: input.bodySha256,
  }));
}

export type DeviceDigestSigner = Uint8Array | ((digest: Uint8Array) => Uint8Array | Promise<Uint8Array>);

export async function createDeviceHttpAuthHeader(params: {
  account: string;
  device: string;
  sign: DeviceDigestSigner;
  method: string;
  path: string;
  origin: string;
  body: Uint8Array;
  ts?: number;
  nonce?: string;
}): Promise<string> {
  const ts = params.ts ?? Date.now();
  const nonce = params.nonce ?? encodeB64u(crypto.getRandomValues(new Uint8Array(24)));
  const bodySha256 = encodeB64u(sha256(params.body));
  const digest = httpDeviceAuthDigest({
    account: params.account,
    device: params.device,
    method: params.method,
    path: params.path,
    origin: params.origin,
    ts,
    nonce,
    bodySha256,
  });
  const sigBytes = params.sign instanceof Uint8Array
    ? ed25519Sign(params.sign, digest)
    : await params.sign(digest);
  if (sigBytes.byteLength !== 64) throw new Error("invalid device signature length");
  const payload: ParsedDeviceHttpAuth = {
    v: 0,
    account: params.account,
    device: params.device,
    ts,
    nonce,
    sig: encodeB64u(sigBytes),
  };
  return `${DEVICE_AUTH_PREFIX}${encodeB64u(encoder.encode(JSON.stringify(payload)))}`;
}

const DEVICE_AUTH_FIELDS = ["v", "account", "device", "ts", "nonce", "sig"] as const;

export function parseDeviceHttpAuthHeader(header: string | null): ParsedDeviceHttpAuth | null {
  if (!header || !header.startsWith(DEVICE_AUTH_PREFIX) || header.length > MAX_DEVICE_AUTH_HEADER_LEN) {
    return null;
  }
  const token = header.slice(DEVICE_AUTH_PREFIX.length);
  if (!token) return null;
  try {
    const text = decoder.decode(decodeB64u(token));
    const parsed: unknown = JSON.parse(text);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const obj = parsed as Record<string, unknown>;
    const keys = Object.keys(obj);
    if (keys.length !== DEVICE_AUTH_FIELDS.length || !DEVICE_AUTH_FIELDS.every(f => Object.hasOwn(obj, f))) {
      return null;
    }
    // Reject duplicate keys that JSON.parse silently overwrites.
    const rawKeys = text.matchAll(/"(?:[^"\\]|\\[\s\S])*"\s*(:)?/g);
    let keyCount = 0;
    for (const match of rawKeys) if (match[1]) keyCount++;
    if (keyCount !== DEVICE_AUTH_FIELDS.length) return null;

    const { v, account, device, ts, nonce, sig } = obj;
    if (
      v !== 0 ||
      typeof account !== "string" || !/^acc_[a-z2-7]{26}$/.test(account) ||
      typeof device !== "string" || !/^dev_[a-z2-7]{26}$/.test(device) ||
      typeof ts !== "number" || !Number.isSafeInteger(ts) || ts < 0 ||
      typeof nonce !== "string" || !/^[A-Za-z0-9_-]{16,64}$/.test(nonce) ||
      typeof sig !== "string" || sig.length !== 86
    ) {
      return null;
    }
    // Verify canonical 64-byte signature encoding.
    if (decodeB64u(sig).byteLength !== 64) return null;
    return { v: 0, account, device, ts, nonce, sig };
  } catch {
    return null;
  }
}

/**
 * Validates a presigned S3 upload/download target URL returned by the server.
 * Enforces HTTPS (unless loopback HTTP is explicitly allowed for local dev/tests),
 * rejects credentials/fragments, and unconditionally blocks cloud metadata SSRF targets.
 */
export function validateBetterUploadTargetUrl(
  rawUrl: string,
  opts?: { allowInsecureLoopback?: boolean | undefined },
): URL {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error("Blob transfer unavailable");
  }
  if (url.username || url.password || url.hash) {
    throw new Error("Blob transfer unavailable");
  }
  const hostname = url.hostname.toLowerCase();
  const bareHost = hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;
  if (METADATA_HOSTNAMES.has(bareHost) || classifyIpAddress(bareHost) === "metadata") {
    throw new Error("Blob transfer unavailable");
  }
  if (url.protocol === "https:") return url;
  if (url.protocol === "http:" && opts?.allowInsecureLoopback === true && isLoopbackHost(hostname)) {
    return url;
  }
  throw new Error("Blob transfer unavailable");
}

export function filterSafeBetterUploadHeaders(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const lower = k.toLowerCase();
    if (!SAFE_PRESIGNED_PUT_HEADERS.has(lower)) continue;
    if (typeof v !== "string" || v.length === 0 || v.length > 2048 || /[\r\n\0]/.test(v)) continue;
    out[lower] = v;
  }
  return out;
}

export interface BetterUploadItem {
  blob: string;
  ciphertext: Uint8Array;
}

export interface BetterUploadProgressOptions {
  thread?: string | null;
  signal?: AbortSignal | undefined;
  onProgress?: ((progress: number) => void) | undefined;
}

export interface BetterUploadErrorInfo {
  status: number;
  code: string;
  message: string;
}

export class BetterUploadHttpError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(info: BetterUploadErrorInfo) {
    super(info.message || "Blob transfer unavailable");
    this.status = info.status;
    this.code = info.code;
  }
}

async function readBoundedJson(response: Response): Promise<Record<string, unknown> | null> {
  if (!response.body) return null;
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_CONTROL_RESPONSE_BYTES) return null;
      chunks.push(value);
    }
  } catch {
    return null;
  } finally {
    void reader.cancel().catch(() => {});
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    const parsed: unknown = JSON.parse(decoder.decode(merged));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function extractBetterUploadError(status: number, body: Record<string, unknown> | null): BetterUploadHttpError {
  if (body) {
    if (typeof body.code === "string") {
      return new BetterUploadHttpError({ status, code: body.code, message: body.code });
    }
    if (body.error && typeof body.error === "object" && !Array.isArray(body.error)) {
      const err = body.error as Record<string, unknown>;
      const type = typeof err.type === "string" ? err.type : "unavailable";
      const msg = typeof err.message === "string" ? err.message : type;
      // Map RejectUpload messages that carry our canonical server rejection codes.
      const code = type === "rejected" && /^[a-z0-9_]+$/.test(msg) ? msg : type;
      return new BetterUploadHttpError({ status, code, message: msg });
    }
  }
  return new BetterUploadHttpError({
    status,
    code: status === 404 ? "not_found" : status === 409 ? "busy" : status === 429 ? "rate_limited" : "unavailable",
    message: "Blob transfer unavailable",
  });
}

/**
 * Low-level helper speaking the exact `@better-upload/server` JSON protocol (`POST /v0/upload`)
 * followed by direct encrypted `PUT` to each presigned S3 URL.
 * Zero plaintext metadata is sent: file name is `<blob>`, type is `application/octet-stream`.
 */
export async function executeBetterUploadTransfer(params: {
  endpointUrl: URL;
  route: string;
  authHeader: string;
  items: readonly BetterUploadItem[];
  thread?: string | null | undefined;
  request: typeof fetch;
  signal: AbortSignal;
  onProgress?: ((progress: number) => void) | undefined;
  allowInsecureLoopback?: boolean | undefined;
}): Promise<{ skipped: Set<string> }> {
  const { endpointUrl, route, authHeader, items, thread, request, signal, onProgress, allowInsecureLoopback } = params;
  if (items.length === 0 || items.length > BETTER_UPLOAD_MAX_BATCH) {
    throw new BetterUploadHttpError({ status: 400, code: "invalid", message: "Invalid upload batch size" });
  }
  for (const item of items) {
    if (!isBlobId(item.blob)) {
      throw new BetterUploadHttpError({ status: 400, code: "invalid", message: "Invalid blob identifier" });
    }
  }

  const payload = {
    route,
    files: items.map(item => ({
      name: item.blob,
      size: item.ciphertext.byteLength,
      type: BETTER_UPLOAD_CONTENT_TYPE,
    })),
    metadata: {
      ...(thread ? { thread } : {}),
      ...(items.length === 1 ? { blob: items[0]!.blob } : { blobs: items.map(item => item.blob) }),
    },
  };
  const bodyBytes = encoder.encode(JSON.stringify(payload));
  onProgress?.(0.2);

  const presignRes = await request(endpointUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: authHeader,
    },
    body: bodyBytes as Uint8Array<ArrayBuffer>,
    redirect: "error",
    credentials: "omit",
    signal: AbortSignal.any([signal, AbortSignal.timeout(DEFAULT_CONTROL_MS)]),
  });
  const presignJson = await readBoundedJson(presignRes);
  if (!presignRes.ok) {
    throw extractBetterUploadError(presignRes.status, presignJson);
  }
  if (!presignJson || !Array.isArray(presignJson.files) || presignJson.files.length !== items.length) {
    throw new BetterUploadHttpError({ status: 502, code: "invalid", message: "Malformed upload presign response" });
  }

  onProgress?.(0.35);
  const skipped = new Set<string>();
  const pendingPuts: Array<{ item: BetterUploadItem; signedUrl: URL; headers: Record<string, string> }> = [];
  for (let i = 0; i < items.length; i++) {
    const item = items[i]!;
    const entry = presignJson.files[i];
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new BetterUploadHttpError({ status: 502, code: "invalid", message: "Malformed upload file entry" });
    }
    const rec = entry as Record<string, unknown>;
    if (rec.skip === "completed") {
      skipped.add(item.blob);
      continue;
    }
    if (typeof rec.signedUrl !== "string" || !rec.signedUrl) {
      throw new BetterUploadHttpError({ status: 502, code: "invalid", message: "Missing signed upload URL" });
    }
    const signedUrl = validateBetterUploadTargetUrl(rec.signedUrl, { allowInsecureLoopback });
    const headers = filterSafeBetterUploadHeaders(rec.headers);
    pendingPuts.push({ item, signedUrl, headers });
  }

  let completedCount = skipped.size;
  const totalCount = items.length;
  const updateProgress = () => {
    const ratio = totalCount > 0 ? completedCount / totalCount : 1;
    onProgress?.(0.35 + ratio * 0.5);
  };
  if (pendingPuts.length === 0) {
    onProgress?.(0.85);
    return { skipped };
  }

  // Upload encrypted ciphertext directly to S3 with bounded concurrency.
  let nextIndex = 0;
  const worker = async () => {
    while (nextIndex < pendingPuts.length) {
      const current = pendingPuts[nextIndex++]!;
      const putRes = await request(current.signedUrl, {
        method: "PUT",
        headers: {
          "Content-Type": BETTER_UPLOAD_CONTENT_TYPE,
          ...current.headers,
        },
        body: current.item.ciphertext as Uint8Array<ArrayBuffer>,
        redirect: "error",
        credentials: "omit",
        signal: AbortSignal.any([signal, AbortSignal.timeout(DEFAULT_TRANSFER_MS)]),
      });
      void putRes.body?.cancel().catch(() => {});
      if (!putRes.ok) {
        throw new BetterUploadHttpError({
          status: putRes.status,
          code: putRes.status === 403 ? "forbidden" : "upload_failed",
          message: "Direct S3 upload failed",
        });
      }
      completedCount++;
      updateProgress();
    }
  };
  const concurrency = Math.min(BATCH_UPLOAD_CONCURRENCY, pendingPuts.length);
  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  onProgress?.(0.85);
  return { skipped };
}

export interface BetterUploadBlobClientOptions {
  /** Account server origin (e.g. `https://account.example.test`). */
  origin: string;
  account: string;
  device: string;
  /** Ed25519 32-byte private seed or async device digest signer (e.g. Keychain-backed). */
  sign: DeviceDigestSigner;
  /** Route name on `/v0/upload` (default `"blobs"`, also accepts `"attachments"`). */
  route?: typeof BETTER_UPLOAD_ROUTE | typeof BETTER_UPLOAD_ATTACHMENTS_ROUTE;
  fetch?: typeof fetch;
  /** Allow loopback `http://127.0.0.1` / `http://localhost` for local dev & tests only. */
  allowInsecureLoopback?: boolean;
  now?: () => number;
}

/**
 * Universal stateless HTTP E2EE attachment & image client speaking directly to the server's
 * `@better-upload/server` endpoints (`/v0/upload`, `/v0/upload/commit`, `/v0/upload/download`).
 * Usable from desktop (macOS/Linux), iOS/Share Extension, `bosund`, CLI, or Web clients
 * without requiring an open WebSocket session.
 */
export class BetterUploadBlobClient {
  private readonly origin: string;
  private readonly route: string;
  private readonly request: typeof fetch;
  private readonly allowInsecureLoopback: boolean;
  private readonly now: () => number;

  constructor(private readonly opts: BetterUploadBlobClientOptions) {
    const parsed = new URL(opts.origin);
    if (parsed.origin !== opts.origin || parsed.username || parsed.password) {
      throw new Error("Invalid account origin");
    }
    if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && opts.allowInsecureLoopback && isLoopbackHost(parsed.hostname))) {
      throw new Error("Account origin requires HTTPS");
    }
    this.origin = parsed.origin;
    this.route = opts.route ?? BETTER_UPLOAD_ROUTE;
    const send = opts.fetch ?? fetch;
    // A browser's own `fetch` refuses to be called as a method of something else.
    this.request = ((input, init) => send(input, init)) as typeof fetch;
    this.allowInsecureLoopback = opts.allowInsecureLoopback === true;
    this.now = opts.now ?? Date.now;
  }

  /** Encrypts plaintext locally (BSB0 XChaCha20-Poly1305) and uploads via `better-upload`. */
  async upload(plaintext: Uint8Array, opts?: BetterUploadProgressOptions): Promise<BlobReference> {
    const [ref] = await this.uploadBatch([plaintext], opts);
    return ref!;
  }

  /** Encrypts and uploads multiple attachments/images in batched `better-upload` requests. */
  async uploadBatch(plaintexts: readonly Uint8Array[], opts?: BetterUploadProgressOptions): Promise<BlobReference[]> {
    if (plaintexts.length === 0) return [];
    const signal = opts?.signal ?? new AbortController().signal;
    const onProgress = opts?.onProgress;
    onProgress?.(0.05);
    const sealed = plaintexts.map(bytes => sealBlob(bytes));
    onProgress?.(0.15);

    const results: BlobReference[] = [];
    for (let offset = 0; offset < sealed.length; offset += BETTER_UPLOAD_MAX_BATCH) {
      const chunk = sealed.slice(offset, offset + BETTER_UPLOAD_MAX_BATCH);
      const items = chunk.map(s => ({ blob: s.reference.blob, ciphertext: s.ciphertext }));
      const payload = {
        route: this.route,
        files: items.map(item => ({
          name: item.blob,
          size: item.ciphertext.byteLength,
          type: BETTER_UPLOAD_CONTENT_TYPE,
        })),
        metadata: {
          ...(opts?.thread ? { thread: opts.thread } : {}),
          ...(items.length === 1 ? { blob: items[0]!.blob } : { blobs: items.map(item => item.blob) }),
        },
      };
      const authHeader = await createDeviceHttpAuthHeader({
        account: this.opts.account,
        device: this.opts.device,
        sign: this.opts.sign,
        method: "POST",
        path: BETTER_UPLOAD_PATH,
        origin: this.origin,
        body: encoder.encode(JSON.stringify(payload)),
        ts: this.now(),
      });
      await executeBetterUploadTransfer({
        endpointUrl: new URL(BETTER_UPLOAD_PATH, this.origin),
        route: this.route,
        authHeader,
        items,
        thread: opts?.thread,
        request: this.request,
        signal,
        onProgress: p => {
          const batchBase = offset / sealed.length;
          const batchSpan = chunk.length / sealed.length;
          onProgress?.(0.15 + (batchBase + batchSpan * p) * 0.7);
        },
        allowInsecureLoopback: this.allowInsecureLoopback,
      });

      for (const entry of chunk) {
        await this.commitBlob(entry.reference.blob, opts?.thread ?? null, signal);
        results.push(entry.reference);
      }
    }
    onProgress?.(1);
    return results;
  }

  /** Uploads already-sealed immutable ciphertext (verifying key & digest first). */
  async uploadSealed(reference: BlobReference, ciphertext: Uint8Array, opts?: BetterUploadProgressOptions): Promise<BlobReference> {
    openBlob(reference, ciphertext).fill(0);
    const signal = opts?.signal ?? new AbortController().signal;
    const items = [{ blob: reference.blob, ciphertext }];
    const payload = {
      route: this.route,
      files: [{ name: reference.blob, size: ciphertext.byteLength, type: BETTER_UPLOAD_CONTENT_TYPE }],
      metadata: {
        ...(opts?.thread ? { thread: opts.thread } : {}),
        blob: reference.blob,
      },
    };
    const authHeader = await createDeviceHttpAuthHeader({
      account: this.opts.account,
      device: this.opts.device,
      sign: this.opts.sign,
      method: "POST",
      path: BETTER_UPLOAD_PATH,
      origin: this.origin,
      body: encoder.encode(JSON.stringify(payload)),
      ts: this.now(),
    });
    await executeBetterUploadTransfer({
      endpointUrl: new URL(BETTER_UPLOAD_PATH, this.origin),
      route: this.route,
      authHeader,
      items,
      thread: opts?.thread,
      request: this.request,
      signal,
      onProgress: opts?.onProgress,
      allowInsecureLoopback: this.allowInsecureLoopback,
    });
    await this.commitBlob(reference.blob, opts?.thread ?? null, signal);
    opts?.onProgress?.(1);
    return reference;
  }

  /** Downloads, verifies SHA-256 + exact length + all AEAD chunk tags, and decrypts a blob. */
  async download(reference: BlobReference, opts?: BetterUploadProgressOptions): Promise<Uint8Array> {
    const ciphertext = await this.downloadCiphertext(reference.blob, blobCiphertextBytes(reference.size), opts);
    return openBlob(reference, ciphertext);
  }

  /** Downloads exact-size ciphertext via `/v0/upload/download` presigned GET URL. */
  async downloadCiphertext(blob: string, max: number, opts?: BetterUploadProgressOptions): Promise<Uint8Array> {
    if (!isBlobId(blob) || !Number.isSafeInteger(max) || max < 1) {
      throw new BetterUploadHttpError({ status: 400, code: "invalid", message: "Invalid blob request" });
    }
    const signal = opts?.signal ?? new AbortController().signal;
    const bodyBytes = encoder.encode(JSON.stringify({
      blob,
      ...(opts?.thread ? { thread: opts.thread } : {}),
    }));
    const authHeader = await createDeviceHttpAuthHeader({
      account: this.opts.account,
      device: this.opts.device,
      sign: this.opts.sign,
      method: "POST",
      path: BETTER_UPLOAD_DOWNLOAD_PATH,
      origin: this.origin,
      body: bodyBytes,
      ts: this.now(),
    });
    const res = await this.request(new URL(BETTER_UPLOAD_DOWNLOAD_PATH, this.origin), {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: authHeader },
      body: bodyBytes as Uint8Array<ArrayBuffer>,
      redirect: "error",
      credentials: "omit",
      signal: AbortSignal.any([signal, AbortSignal.timeout(DEFAULT_CONTROL_MS)]),
    });
    const json = await readBoundedJson(res);
    if (!res.ok) throw extractBetterUploadError(res.status, json);
    if (!json || json.blob !== blob || typeof json.url !== "string" || typeof json.expiresAt !== "number" ||
        !Number.isSafeInteger(json.expiresAt) || json.expiresAt <= this.now()) {
      throw new BetterUploadHttpError({ status: 502, code: "invalid", message: "Malformed download URL response" });
    }
    const targetUrl = validateBetterUploadTargetUrl(json.url, { allowInsecureLoopback: this.allowInsecureLoopback });
    const getRes = await this.request(targetUrl, {
      redirect: "error",
      credentials: "omit",
      cache: "no-store",
      signal: AbortSignal.any([signal, AbortSignal.timeout(DEFAULT_TRANSFER_MS)]),
    });
    if (getRes.status === 404 || getRes.status === 410) {
      void getRes.body?.cancel().catch(() => {});
      throw new BetterUploadHttpError({ status: getRes.status, code: "not_found", message: "Blob not found" });
    }
    if (!getRes.ok || !getRes.body) {
      void getRes.body?.cancel().catch(() => {});
      throw new BetterUploadHttpError({ status: getRes.status, code: "unavailable", message: "Blob download failed" });
    }
    const declared = getRes.headers.get("content-length");
    if (declared !== null && declared !== String(max)) {
      void getRes.body.cancel().catch(() => {});
      throw new Error("Blob integrity verification failed: content-length mismatch");
    }
    const ciphertext = new Uint8Array(max);
    const reader = getRes.body.getReader();
    let offset = 0;
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        if (value.byteLength > max - offset) {
          throw new Error("Blob integrity verification failed: response exceeds expected size");
        }
        ciphertext.set(value, offset);
        offset += value.byteLength;
        opts?.onProgress?.(Math.min(0.99, offset / max));
      }
      if (offset !== max) {
        throw new Error("Blob integrity verification failed: truncated ciphertext");
      }
      opts?.onProgress?.(1);
      return ciphertext;
    } finally {
      void reader.cancel().catch(() => {});
    }
  }

  private async commitBlob(blob: string, thread: string | null, signal: AbortSignal): Promise<{ blob: string; expiresAt: number }> {
    const bodyBytes = encoder.encode(JSON.stringify({
      blob,
      ...(thread ? { thread } : {}),
    }));
    const authHeader = await createDeviceHttpAuthHeader({
      account: this.opts.account,
      device: this.opts.device,
      sign: this.opts.sign,
      method: "POST",
      path: BETTER_UPLOAD_COMMIT_PATH,
      origin: this.origin,
      body: bodyBytes,
      ts: this.now(),
    });
    const res = await this.request(new URL(BETTER_UPLOAD_COMMIT_PATH, this.origin), {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: authHeader },
      body: bodyBytes as Uint8Array<ArrayBuffer>,
      redirect: "error",
      credentials: "omit",
      signal: AbortSignal.any([signal, AbortSignal.timeout(DEFAULT_TRANSFER_MS)]),
    });
    const json = await readBoundedJson(res);
    if (!res.ok) throw extractBetterUploadError(res.status, json);
    if (!json || json.blob !== blob || typeof json.expiresAt !== "number") {
      throw new BetterUploadHttpError({ status: 502, code: "invalid", message: "Malformed commit response" });
    }
    return { blob, expiresAt: json.expiresAt };
  }
}
