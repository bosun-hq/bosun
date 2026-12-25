import { blobCiphertextBytes, isBlobId, normalizeS3Prefix, openBlob, s3ObjectKey, sealBlob, type BlobReference } from "./blob.ts";
import { hmacSha256, sha256 } from "./primitives.ts";
import {
  classifyIpAddress, parseUserS3StorageConfig, S3EndpointError, validateS3EndpointUrl,
  type S3Provider, type UserS3StorageConfig,
} from "./s3-config.ts";

const utf8 = new TextEncoder();
const EMPTY_PAYLOAD_HASH = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
const MAX_ERROR_BODY_BYTES = 16 * 1024;
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_TRANSFER_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_CONCURRENCY = 3;
const DEFAULT_MAX_RETRIES = 2;
const DEFAULT_RETRY_BASE_MS = 250;

export interface S3ProviderPreset {
  id: S3Provider;
  label: string;
  endpointPlaceholder: string;
  defaultEndpoint: string;
  defaultRegion: string;
  forcePathStyle: boolean;
  allowInsecureLocal: boolean;
}

export const S3_PROVIDER_PRESETS: readonly S3ProviderPreset[] = [
  {
    id: "aws",
    label: "AWS S3",
    endpointPlaceholder: "https://s3.us-east-1.amazonaws.com",
    defaultEndpoint: "https://s3.us-east-1.amazonaws.com",
    defaultRegion: "us-east-1",
    forcePathStyle: false,
    allowInsecureLocal: false,
  },
  {
    id: "r2",
    label: "Cloudflare R2",
    endpointPlaceholder: "https://<account-id>.r2.cloudflarestorage.com",
    defaultEndpoint: "",
    defaultRegion: "auto",
    forcePathStyle: true,
    allowInsecureLocal: false,
  },
  {
    id: "minio",
    label: "MinIO",
    endpointPlaceholder: "https://minio.example.com",
    defaultEndpoint: "",
    defaultRegion: "us-east-1",
    forcePathStyle: true,
    allowInsecureLocal: false,
  },
  {
    id: "custom",
    label: "其他兼容 S3",
    endpointPlaceholder: "https://s3.example.com",
    defaultEndpoint: "",
    defaultRegion: "us-east-1",
    forcePathStyle: true,
    allowInsecureLocal: false,
  },
] as const;

export type S3ErrorCode =
  | "invalid_config"
  | "invalid_endpoint"
  | "insecure_http"
  | "private_address_blocked"
  | "metadata_blocked"
  | "redirect_blocked"
  | "signature_error"
  | "access_denied"
  | "bucket_not_found"
  | "object_not_found"
  | "wrong_region"
  | "path_style_required"
  | "clock_skew"
  | "tls_error"
  | "timeout"
  | "network_error"
  | "size_exceeded"
  | "integrity_failed"
  | "aborted"
  | "server_error";

export class S3ClientError extends Error {
  constructor(
    readonly code: S3ErrorCode,
    message: string,
    readonly status?: number,
    readonly retryable = false,
  ) {
    super(message);
    this.name = "S3ClientError";
  }
}

export type S3TestStepId = "put" | "get" | "delete";
export type S3TestStepStatus = "pending" | "running" | "passed" | "failed" | "skipped";

export interface S3TestStepResult {
  id: S3TestStepId;
  label: string;
  status: S3TestStepStatus;
  error?: string;
  code?: S3ErrorCode;
}

export interface S3TestResult {
  ok: boolean;
  steps: S3TestStepResult[];
  error?: string;
  code?: S3ErrorCode;
  checkedAt: number;
}

export interface S3TransferOptions {
  signal?: AbortSignal | undefined;
  onProgress?: ((progress: number) => void) | undefined;
  maxRetries?: number | undefined;
}

export type HostLookup = (hostname: string) => Promise<readonly string[]>;

export interface UserS3ClientOptions {
  fetch?: typeof fetch;
  lookupHost?: HostLookup;
  now?: () => Date;
  requestTimeoutMs?: number;
  transferTimeoutMs?: number;
  maxConcurrency?: number;
  retryBaseMs?: number;
}

let defaultLookupPromise: Promise<HostLookup | null> | undefined;

function loadDefaultLookup(): Promise<HostLookup | null> {
  if (defaultLookupPromise) return defaultLookupPromise;
  const g = globalThis as { process?: { versions?: { bun?: string; node?: string } } };
  if (!g.process?.versions?.bun && !g.process?.versions?.node) {
    defaultLookupPromise = Promise.resolve(null);
    return defaultLookupPromise;
  }
  const specifier = "node:dns/promises";
  defaultLookupPromise = import(/* @vite-ignore */ specifier)
    .then((mod: { lookup?: (host: string, opts: { all: true }) => Promise<{ address: string }[]> }) => {
      if (typeof mod?.lookup !== "function") return null;
      const lookup = mod.lookup;
      return async (hostname: string): Promise<readonly string[]> => {
        const records = await lookup(hostname, { all: true });
        return records.map(r => r.address);
      };
    })
    .catch(() => null);
  return defaultLookupPromise;
}

function toHex(bytes: Uint8Array): string {
  let out = "";
  for (const byte of bytes) out += byte.toString(16).padStart(2, "0");
  return out;
}

function blobIdToHex(blobId: string): string {
  const binary = atob(blobId.replaceAll("-", "+").replaceAll("_", "/") + "=");
  let out = "";
  for (let i = 0; i < binary.length; i++) {
    const b = binary.charCodeAt(i);
    out += (b < 16 ? "0" : "") + b.toString(16);
  }
  return out;
}

function encodeRfc3986(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, ch => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);
}

function encodeS3Path(key: string): string {
  return key.split("/").map(encodeRfc3986).join("/");
}

function encodeUriPathSegments(pathname: string): string {
  if (!pathname || pathname === "/") return "/";
  return pathname
    .split("/")
    .map(seg => {
      if (seg === "") return "";
      let decoded = seg;
      try {
        decoded = decodeURIComponent(seg);
      } catch {
        // Leave already-escaped or non-decodable segment encoded via RFC 3986.
      }
      return encodeRfc3986(decoded);
    })
    .join("/");
}

function formatAmzDate(date: Date): { amzDate: string; dateStamp: string } {
  const pad = (n: number, w = 2) => String(n).padStart(w, "0");
  const y = pad(date.getUTCFullYear(), 4);
  const m = pad(date.getUTCMonth() + 1);
  const d = pad(date.getUTCDate());
  const hh = pad(date.getUTCHours());
  const mm = pad(date.getUTCMinutes());
  const ss = pad(date.getUTCSeconds());
  const dateStamp = `${y}${m}${d}`;
  return { dateStamp, amzDate: `${dateStamp}T${hh}${mm}${ss}Z` };
}

function isIpLiteralHostname(hostname: string): boolean {
  if (hostname.startsWith("[") && hostname.endsWith("]")) return true;
  return /^\d{1,3}(?:\.\d{1,3}){3}$/.test(hostname);
}

/** Resolves the exact object URL (virtual-hosted or path-style) and re-checks endpoint SSRF rules. */
export function resolveS3ObjectUrl(
  config: Pick<UserS3StorageConfig, "endpoint" | "bucket" | "forcePathStyle" | "allowInsecureLocal">,
  objectKey: string,
): URL {
  const base = validateS3EndpointUrl(config.endpoint, config.allowInsecureLocal);
  const rawBasePath = base.pathname === "/" ? "" : base.pathname.replace(/\/+$/, "");
  const basePath = rawBasePath ? encodeUriPathSegments(rawBasePath) : "";
  const encodedKey = encodeS3Path(objectKey);

  if (config.forcePathStyle) {
    return new URL(`${base.origin}${basePath}/${encodeRfc3986(config.bucket)}/${encodedKey}`);
  }

  if (isIpLiteralHostname(base.hostname)) {
    throw new S3ClientError("path_style_required", "使用 IP 地址作为 Endpoint 时必须开启「路径风格（Path-style）」");
  }

  const hostWithPort = base.port ? `${config.bucket}.${base.hostname}:${base.port}` : `${config.bucket}.${base.hostname}`;
  const virtualOrigin = `${base.protocol}//${hostWithPort}`;
  validateS3EndpointUrl(virtualOrigin, config.allowInsecureLocal);
  return new URL(`${virtualOrigin}${basePath}/${encodedKey}`);
}

/** Produces AWS Signature Version 4 headers for an S3 HTTP request. Never logs or embeds secrets in URLs. */
export function signS3Request(params: {
  method: "PUT" | "GET" | "DELETE" | "HEAD";
  url: URL;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  payload?: Uint8Array | undefined;
  /** Precomputed lowercase hex SHA-256 of `payload` (avoids re-hashing up to 64 MiB on upload/retry). */
  payloadHashHex?: string | undefined;
  date?: Date | undefined;
}): Record<string, string> {
  const { amzDate, dateStamp } = formatAmzDate(params.date ?? new Date());
  const payloadHash = params.payloadHashHex
    ?? (params.payload && params.payload.byteLength > 0 ? toHex(sha256(params.payload)) : EMPTY_PAYLOAD_HASH);
  const host = params.url.host;
  const canonicalUri = encodeUriPathSegments(params.url.pathname || "/");
  const queryEntries = [...params.url.searchParams.entries()]
    .map(([k, v]) => [encodeRfc3986(k), encodeRfc3986(v)] as const)
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0));
  const canonicalQuery = queryEntries.map(([k, v]) => `${k}=${v}`).join("&");

  const canonicalHeaders = `host:${host}\nx-amz-content-sha256:${payloadHash}\nx-amz-date:${amzDate}\n`;
  const signedHeaders = "host;x-amz-content-sha256;x-amz-date";
  const canonicalRequest = [
    params.method,
    canonicalUri,
    canonicalQuery,
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join("\n");

  const scope = `${dateStamp}/${params.region}/s3/aws4_request`;
  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    scope,
    toHex(sha256(utf8.encode(canonicalRequest))),
  ].join("\n");

  const kDate = hmacSha256(utf8.encode(`AWS4${params.secretAccessKey}`), utf8.encode(dateStamp));
  const kRegion = hmacSha256(kDate, utf8.encode(params.region));
  const kService = hmacSha256(kRegion, utf8.encode("s3"));
  const kSigning = hmacSha256(kService, utf8.encode("aws4_request"));
  const signature = toHex(hmacSha256(kSigning, utf8.encode(stringToSign)));

  return {
    "x-amz-date": amzDate,
    "x-amz-content-sha256": payloadHash,
    Authorization: `AWS4-HMAC-SHA256 Credential=${params.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
  };
}

/** Generates a least-privilege IAM Policy JSON scoped strictly to `<bucket>/<prefix>*` (Get/Put/Delete only). */
export function buildMinimalIamPolicy(bucket: string, prefix = ""): string {
  const safeBucket = bucket.trim() || "<your-bucket>";
  let normalizedPrefix = "";
  try {
    normalizedPrefix = normalizeS3Prefix(prefix.trim());
  } catch {
    normalizedPrefix = prefix.trim().replace(/^\/+/, "");
    if (normalizedPrefix && !normalizedPrefix.endsWith("/")) normalizedPrefix += "/";
  }
  const policy = {
    Version: "2012-10-17",
    Statement: [
      {
        Sid: "BosunEncryptedBlobsOnly",
        Effect: "Allow",
        Action: [
          "s3:PutObject",
          "s3:GetObject",
          "s3:DeleteObject",
        ],
        Resource: `arn:aws:s3:::${safeBucket}/${normalizedPrefix}*`,
      },
    ],
  };
  return JSON.stringify(policy, null, 2);
}

/** Masks an Access Key ID for display after saving (never exposes full key or secret). */
export function maskAccessKeyId(accessKeyId: string): string {
  if (!accessKeyId) return "";
  if (accessKeyId.length <= 8) return "已保存";
  return `${accessKeyId.slice(0, 4)}••••${accessKeyId.slice(-4)}`;
}

async function readBoundedText(response: Response, limit: number): Promise<string> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      const take = Math.min(value.byteLength, limit - total);
      if (take > 0) {
        chunks.push(value.subarray(0, take));
        total += take;
      }
      if (total >= limit) break;
    }
  } catch {
    // Ignore error body stream failures.
  } finally {
    void reader.cancel().catch(() => {});
  }
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(combined);
}

function extractXmlTag(xml: string, tag: string): string | undefined {
  const match = new RegExp(`<${tag}>([^<]{1,256})</${tag}>`).exec(xml);
  return match?.[1]?.trim();
}

function classifyHttpFailure(
  status: number,
  xmlBody: string,
  headers: Headers,
  op: "put" | "get" | "delete",
): S3ClientError {
  if (status >= 300 && status < 400) {
    const bucketRegion = headers.get("x-amz-bucket-region");
    if (bucketRegion) {
      return new S3ClientError("wrong_region", "区域（Region）与存储桶不匹配（请检查 Region 设置）", status, false);
    }
    return new S3ClientError("redirect_blocked", "服务端返回了重定向（已按安全策略拦截），请确认 Endpoint、区域与路径风格", status, false);
  }

  const xmlCode = extractXmlTag(xmlBody, "Code") ?? "";
  const xmlMessage = extractXmlTag(xmlBody, "Message") ?? "";

  if (xmlCode === "SignatureDoesNotMatch" || xmlCode === "InvalidAccessKeyId" || xmlCode === "InvalidToken") {
    return new S3ClientError("signature_error", "Access Key 或 Secret Key 不正确（签名验证失败）", status, false);
  }
  if (xmlCode === "RequestTimeTooSkewed") {
    return new S3ClientError("clock_skew", "本机时钟与服务器时间偏差过大，请校准系统时间", status, false);
  }
  if (
    xmlCode === "AuthorizationHeaderMalformed" ||
    xmlCode === "AuthorizationQueryParametersError" ||
    xmlCode === "IllegalLocationConstraintException" ||
    xmlCode === "InvalidRegion" ||
    (xmlCode === "PermanentRedirect" && /region/i.test(xmlMessage)) ||
    /expecting\s+['"]?[a-z0-9-]+['"]?/i.test(xmlMessage)
  ) {
    return new S3ClientError("wrong_region", "区域（Region）与存储桶不匹配，请检查 Region 设置", status, false);
  }
  if (xmlCode === "PermanentRedirect" || /path[- ]?style|addressing/i.test(xmlMessage)) {
    return new S3ClientError("path_style_required", "访问方式不匹配，请尝试切换「路径风格（Path-style）」", status, false);
  }
  if (xmlCode === "NoSuchBucket") {
    return new S3ClientError("bucket_not_found", "存储桶不存在，请检查桶名与区域", status, false);
  }
  if (xmlCode === "NoSuchKey") {
    return new S3ClientError("object_not_found", "对象不存在或已删除", status, false);
  }
  if (xmlCode === "AccessDenied" || status === 403) {
    const actionHint = op === "put"
      ? "没有写入权限（请检查桶策略中的 s3:PutObject）"
      : op === "get"
        ? "没有读取权限（请检查桶策略中的 s3:GetObject）"
        : "没有删除权限（请检查桶策略中的 s3:DeleteObject）";
    return new S3ClientError("access_denied", actionHint, status, false);
  }
  if (status === 404) {
    return op === "get"
      ? new S3ClientError("object_not_found", "对象或存储桶不存在", status, false)
      : new S3ClientError("bucket_not_found", "存储桶不存在或路径风格不匹配", status, false);
  }
  if (status === 400) {
    return new S3ClientError("path_style_required", "请求被存储服务拒绝，请检查区域、桶名或路径风格设置", status, false);
  }
  if (status === 429 || status >= 500) {
    return new S3ClientError("server_error", `存储服务暂时返回错误（HTTP ${status}），请稍后重试`, status, true);
  }
  return new S3ClientError("server_error", `存储服务请求失败（HTTP ${status}）`, status, false);
}

function classifyFetchError(error: unknown, callerSignal?: AbortSignal): S3ClientError {
  if (error instanceof S3ClientError) return error;
  if (error instanceof S3EndpointError) return new S3ClientError(error.code, error.message);
  if (callerSignal?.aborted) return new S3ClientError("aborted", "传输已取消", undefined, false);
  const name = error instanceof Error ? error.name : "";
  const message = error instanceof Error ? error.message : String(error);
  const causeMessage = error instanceof Error && error.cause instanceof Error ? error.cause.message : "";
  const combined = `${name} ${message} ${causeMessage}`.toLowerCase();

  if (name === "TimeoutError" || combined.includes("timed out") || combined.includes("timeout")) {
    return new S3ClientError("timeout", "连接或传输超时，请检查网络与 Endpoint", undefined, true);
  }
  if (name === "AbortError") {
    return new S3ClientError("timeout", "请求超时或已中止", undefined, true);
  }
  if (combined.includes("redirect")) {
    return new S3ClientError("redirect_blocked", "服务端返回了重定向（已按安全策略拦截），请确认地址、区域与路径风格", undefined, false);
  }
  if (combined.includes("cert") || combined.includes("tls") || combined.includes("ssl") || combined.includes("x509")) {
    return new S3ClientError("tls_error", "TLS 证书验证失败，请检查 HTTPS 证书", undefined, false);
  }
  return new S3ClientError("network_error", "无法连接到 S3 存储服务，请检查 Endpoint 和网络连接", undefined, true);
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new S3ClientError("aborted", "传输已取消"));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(new S3ClientError("aborted", "传输已取消"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

class ConcurrencyLimiter {
  private active = 0;
  private readonly queue: (() => void)[] = [];

  constructor(private readonly max: number) {}

  async run<T>(signal: AbortSignal | undefined, fn: () => Promise<T>): Promise<T> {
    if (signal?.aborted) throw new S3ClientError("aborted", "传输已取消");
    if (this.active < this.max) {
      this.active++;
    } else {
      await new Promise<void>((resolve, reject) => {
        const wake = () => {
          signal?.removeEventListener("abort", onAbort);
          resolve();
        };
        const onAbort = () => {
          const idx = this.queue.indexOf(wake);
          if (idx >= 0) this.queue.splice(idx, 1);
          reject(new S3ClientError("aborted", "传输已取消"));
        };
        signal?.addEventListener("abort", onAbort, { once: true });
        this.queue.push(wake);
      });
    }
    try {
      if (signal?.aborted) throw new S3ClientError("aborted", "传输已取消");
      return await fn();
    } finally {
      const next = this.queue.shift();
      if (next) {
        // Direct handoff of the active slot prevents a concurrent newcomer from exceeding max.
        next();
      } else {
        this.active--;
      }
    }
  }
}

/**
 * Pure-TS AWS SigV4 S3 client for Bosun user-managed storage (§3.6.1).
 * Works in both `bosund` (Bun) and `apps/client` (NSH) with no env vars, no redirects, and strict SSRF checks.
 */
export class UserS3Client {
  readonly config: UserS3StorageConfig;
  private readonly request: typeof fetch;
  private readonly lookupHost: HostLookup | undefined;
  private readonly now: () => Date;
  private readonly requestTimeoutMs: number;
  private readonly transferTimeoutMs: number;
  private readonly retryBaseMs: number;
  private readonly limiter: ConcurrencyLimiter;

  constructor(rawConfig: UserS3StorageConfig, opts: UserS3ClientOptions = {}) {
    try {
      this.config = parseUserS3StorageConfig(rawConfig, { strict: false });
    } catch (error) {
      if (error instanceof S3EndpointError) throw new S3ClientError(error.code, error.message);
      throw new S3ClientError("invalid_config", "S3 配置无效，请检查 Endpoint、区域、桶名与密钥格式");
    }
    const send = opts.fetch ?? fetch;
    // A browser's own `fetch` refuses to be called as a method of something else.
    this.request = ((input, init) => send(input, init)) as typeof fetch;
    this.lookupHost = opts.lookupHost;
    this.now = opts.now ?? (() => new Date());
    this.requestTimeoutMs = opts.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.transferTimeoutMs = opts.transferTimeoutMs ?? DEFAULT_TRANSFER_TIMEOUT_MS;
    this.retryBaseMs = opts.retryBaseMs ?? DEFAULT_RETRY_BASE_MS;
    this.limiter = new ConcurrencyLimiter(Math.max(1, opts.maxConcurrency ?? DEFAULT_MAX_CONCURRENCY));
  }

  /** Verifies DNS-resolved IPs for non-literal hosts against metadata/private-address SSRF rules. */
  private async verifyResolvedHost(url: URL): Promise<void> {
    if (isIpLiteralHostname(url.hostname)) return;
    const lookup = this.lookupHost ?? (await loadDefaultLookup());
    if (!lookup) return;
    let addresses: readonly string[];
    try {
      addresses = await lookup(url.hostname);
    } catch {
      throw new S3ClientError("network_error", "无法解析 S3 存储服务域名，请检查 Endpoint 和网络连接", undefined, true);
    }
    if (!addresses.length) {
      throw new S3ClientError("network_error", "无法解析 S3 存储服务域名，请检查 Endpoint 和网络连接", undefined, true);
    }
    for (const ip of addresses) {
      const kind = classifyIpAddress(ip);
      if (kind === null || kind === "metadata") {
        throw new S3ClientError("metadata_blocked", "已按安全策略拒绝访问解析到云元数据或链路本地地址的域名");
      }
      if (kind === "local" && !this.config.allowInsecureLocal) {
        throw new S3ClientError("private_address_blocked", "已拦截解析到本机或局域网地址的域名；若为局域网 MinIO，请先勾选允许本机或局域网地址");
      }
      if (url.protocol === "http:" && kind !== "local") {
        throw new S3ClientError("insecure_http", "公网地址必须使用 HTTPS，禁止明文 HTTP");
      }
    }
  }

  objectKey(fileKey: string, blob: string): string {
    return s3ObjectKey(this.config.prefix, fileKey, blob);
  }

  /** Encrypts plaintext with BSB0 (`sealBlob`), uploads ciphertext via SigV4 PUT, and returns `BlobReference` with `storageId`. */
  async uploadBlob(plaintext: Uint8Array, opts: S3TransferOptions = {}): Promise<BlobReference> {
    const { ciphertext, reference } = sealBlob(plaintext);
    const key = this.objectKey(reference.fileKey, reference.blob);
    const payloadHashHex = blobIdToHex(reference.blob);
    await this.putCiphertext(key, ciphertext, opts, payloadHashHex);
    return { ...reference, storageId: this.config.storageId };
  }

  /** Idempotently retries uploading a previously sealed object after verifying its integrity locally. */
  async uploadSealedBlob(reference: BlobReference, ciphertext: Uint8Array, opts: S3TransferOptions = {}): Promise<BlobReference> {
    openBlob(reference, ciphertext).fill(0);
    const key = this.objectKey(reference.fileKey, reference.blob);
    const payloadHashHex = blobIdToHex(reference.blob);
    await this.putCiphertext(key, ciphertext, opts, payloadHashHex);
    return { ...reference, storageId: this.config.storageId };
  }

  /** Downloads ciphertext from S3 and verifies exact length, SHA-256 digest, and every AEAD chunk before releasing plaintext. */
  async downloadBlob(reference: BlobReference, opts: S3TransferOptions = {}): Promise<Uint8Array> {
    if (!isBlobId(reference.blob) || !isBlobId(reference.fileKey)) {
      throw new S3ClientError("integrity_failed", "附件引用格式无效");
    }
    const expectedBytes = blobCiphertextBytes(reference.size);
    const key = this.objectKey(reference.fileKey, reference.blob);
    const ciphertext = await this.getCiphertext(key, expectedBytes, opts);
    try {
      return openBlob(reference, ciphertext);
    } catch {
      throw new S3ClientError("integrity_failed", "下载的附件校验失败（密文可能已被篡改或损坏）");
    }
  }

  /** Idempotent SigV4 PUT of ciphertext with concurrency cap (default 3) and transient retry. */
  async putCiphertext(objectKey: string, ciphertext: Uint8Array, opts: S3TransferOptions = {}, precomputedHashHex?: string): Promise<void> {
    const maxRetries = opts.maxRetries ?? DEFAULT_MAX_RETRIES;
    const payloadHashHex = precomputedHashHex ?? (ciphertext.byteLength > 0 ? toHex(sha256(ciphertext)) : EMPTY_PAYLOAD_HASH);
    return this.limiter.run(opts.signal, async () => {
      const url = resolveS3ObjectUrl(this.config, objectKey);
      for (let attempt = 0; ; attempt++) {
        opts.onProgress?.(attempt === 0 ? 0.05 : 0.1);
        const signal = this.composeSignal(this.transferTimeoutMs, opts.signal);
        try {
          await this.verifyResolvedHost(url);
          const headers = signS3Request({
            method: "PUT",
            url,
            region: this.config.region,
            accessKeyId: this.config.accessKeyId,
            secretAccessKey: this.config.secretAccessKey,
            payload: ciphertext,
            payloadHashHex,
            date: this.now(),
          });
          const response = await this.request(url, {
            method: "PUT",
            headers: { ...headers, "content-type": "application/octet-stream" },
            body: ciphertext as Uint8Array<ArrayBuffer>,
            redirect: "error",
            credentials: "omit",
            cache: "no-store",
            signal,
          });
          if (response.status >= 200 && response.status < 300) {
            void response.body?.cancel().catch(() => {});
            opts.onProgress?.(1);
            return;
          }
          const xml = await readBoundedText(response, MAX_ERROR_BODY_BYTES);
          throw classifyHttpFailure(response.status, xml, response.headers, "put");
        } catch (error) {
          const mapped = classifyFetchError(error, opts.signal);
          if (!mapped.retryable || attempt >= maxRetries) throw mapped;
          await sleep(this.retryBaseMs * (1 << attempt), opts.signal);
        }
      }
    });
  }

  /** SigV4 GET of exact-length ciphertext with bounded reader and concurrency cap. */
  async getCiphertext(objectKey: string, expectedBytes: number, opts: S3TransferOptions = {}): Promise<Uint8Array> {
    if (!Number.isSafeInteger(expectedBytes) || expectedBytes < 1) {
      throw new S3ClientError("integrity_failed", "无效的对象字节长度");
    }
    const maxRetries = opts.maxRetries ?? DEFAULT_MAX_RETRIES;
    return this.limiter.run(opts.signal, async () => {
      const url = resolveS3ObjectUrl(this.config, objectKey);
      for (let attempt = 0; ; attempt++) {
        opts.onProgress?.(0);
        const signal = this.composeSignal(this.transferTimeoutMs, opts.signal);
        try {
          await this.verifyResolvedHost(url);
          const headers = signS3Request({
            method: "GET",
            url,
            region: this.config.region,
            accessKeyId: this.config.accessKeyId,
            secretAccessKey: this.config.secretAccessKey,
            date: this.now(),
          });
          const response = await this.request(url, {
            method: "GET",
            headers,
            redirect: "error",
            credentials: "omit",
            cache: "no-store",
            signal,
          });
          if (response.status < 200 || response.status >= 300) {
            const xml = await readBoundedText(response, MAX_ERROR_BODY_BYTES);
            throw classifyHttpFailure(response.status, xml, response.headers, "get");
          }
          const declared = response.headers.get("content-length");
          if (declared !== null && declared !== String(expectedBytes)) {
            void response.body?.cancel().catch(() => {});
            throw new S3ClientError("size_exceeded", "下载的对象大小与记录不一致");
          }
          if (!response.body) {
            throw new S3ClientError("integrity_failed", "响应体为空");
          }
          const buf = new Uint8Array(expectedBytes);
          const reader = response.body.getReader();
          let offset = 0;
          try {
            for (;;) {
              const { value, done } = await reader.read();
              if (done) break;
              if (value.byteLength > expectedBytes - offset) {
                throw new S3ClientError("size_exceeded", "下载数据超过预期上限");
              }
              buf.set(value, offset);
              offset += value.byteLength;
              opts.onProgress?.(offset / expectedBytes);
            }
          } finally {
            void reader.cancel().catch(() => {});
          }
          if (offset !== expectedBytes) {
            throw new S3ClientError("integrity_failed", "下载数据不完整");
          }
          opts.onProgress?.(1);
          return buf;
        } catch (error) {
          const mapped = classifyFetchError(error, opts.signal);
          if (!mapped.retryable || attempt >= maxRetries) throw mapped;
          await sleep(this.retryBaseMs * (1 << attempt), opts.signal);
        }
      }
    });
  }

  /** Idempotent SigV4 DELETE. Treats HTTP 200, 204, and 404 NoSuchKey as deleted. */
  async deleteObject(objectKey: string, opts: { signal?: AbortSignal | undefined } = {}): Promise<void> {
    return this.limiter.run(opts.signal, async () => {
      const url = resolveS3ObjectUrl(this.config, objectKey);
      const signal = this.composeSignal(this.requestTimeoutMs, opts.signal);
      try {
        await this.verifyResolvedHost(url);
        const headers = signS3Request({
          method: "DELETE",
          url,
          region: this.config.region,
          accessKeyId: this.config.accessKeyId,
          secretAccessKey: this.config.secretAccessKey,
          date: this.now(),
        });
        const response = await this.request(url, {
          method: "DELETE",
          headers,
          redirect: "error",
          credentials: "omit",
          cache: "no-store",
          signal,
        });
        if (response.status >= 200 && response.status < 300) {
          void response.body?.cancel().catch(() => {});
          return;
        }
        const xml = await readBoundedText(response, MAX_ERROR_BODY_BYTES);
        const xmlCode = extractXmlTag(xml, "Code");
        if (response.status === 404 && xmlCode === "NoSuchKey") return;
        throw classifyHttpFailure(response.status, xml, response.headers, "delete");
      } catch (error) {
        throw classifyFetchError(error, opts.signal);
      }
    });
  }

  /**
   * Real 3-step connection probe:
   * 1) PUT small encrypted test object
   * 2) GET & verify decryption byte-for-byte
   * 3) DELETE test object
   */
  async testConnection(opts: {
    signal?: AbortSignal | undefined;
    onStep?: ((snapshot: S3TestResult) => void) | undefined;
  } = {}): Promise<S3TestResult> {
    const steps: S3TestStepResult[] = [
      { id: "put", label: "写入加密测试对象", status: "pending" },
      { id: "get", label: "读取并校验解密", status: "pending" },
      { id: "delete", label: "删除测试对象", status: "pending" },
    ];
    const emit = (ok: boolean, error?: string, code?: S3ErrorCode): S3TestResult => {
      const snap: S3TestResult = {
        ok,
        steps: steps.map(s => ({ ...s })),
        ...(error && { error }),
        ...(code && { code }),
        checkedAt: this.now().getTime(),
      };
      opts.onStep?.(snap);
      return snap;
    };

    const probePlaintext = utf8.encode(`bosun-s3-probe:${crypto.randomUUID()}`);
    const { ciphertext, reference } = sealBlob(probePlaintext);
    const probeKey = this.objectKey(reference.fileKey, reference.blob);
    let uploaded = false;

    // Step 1: PUT
    steps[0]!.status = "running";
    emit(false);
    try {
      await this.putCiphertext(probeKey, ciphertext, { signal: opts.signal, maxRetries: 0 });
      uploaded = true;
      steps[0]!.status = "passed";
      emit(false);
    } catch (error) {
      const mapped = classifyFetchError(error, opts.signal);
      steps[0]!.status = "failed";
      steps[0]!.error = mapped.message;
      steps[0]!.code = mapped.code;
      steps[1]!.status = "skipped";
      steps[2]!.status = "skipped";
      return emit(false, mapped.message, mapped.code);
    }

    // Step 2: GET + decrypt verify
    steps[1]!.status = "running";
    emit(false);
    try {
      const downloaded = await this.getCiphertext(probeKey, ciphertext.byteLength, { signal: opts.signal, maxRetries: 0 });
      let decrypted: Uint8Array;
      try {
        decrypted = openBlob(reference, downloaded);
      } catch {
        throw new S3ClientError("integrity_failed", "读取测试对象后解密校验失败");
      }
      if (decrypted.byteLength !== probePlaintext.byteLength || !decrypted.every((b, i) => b === probePlaintext[i])) {
        throw new S3ClientError("integrity_failed", "读取测试对象内容与写入不一致");
      }
      steps[1]!.status = "passed";
      emit(false);
    } catch (error) {
      const mapped = classifyFetchError(error, opts.signal);
      steps[1]!.status = "failed";
      steps[1]!.error = mapped.message;
      steps[1]!.code = mapped.code;
      steps[2]!.status = "skipped";
      if (uploaded) {
        await this.deleteObject(probeKey, { signal: opts.signal }).catch(() => {});
      }
      return emit(false, mapped.message, mapped.code);
    }

    // Step 3: DELETE
    steps[2]!.status = "running";
    emit(false);
    try {
      await this.deleteObject(probeKey, { signal: opts.signal });
      steps[2]!.status = "passed";
      return emit(true);
    } catch (error) {
      const mapped = classifyFetchError(error, opts.signal);
      steps[2]!.status = "failed";
      steps[2]!.error = mapped.message;
      steps[2]!.code = mapped.code;
      return emit(false, mapped.message, mapped.code);
    }
  }

  private composeSignal(timeoutMs: number, caller?: AbortSignal): AbortSignal {
    const timeout = AbortSignal.timeout(timeoutMs);
    return caller ? AbortSignal.any([caller, timeout]) : timeout;
  }
}
