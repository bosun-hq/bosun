import { isUserS3StorageId, isValidS3Prefix, MAX_S3_PREFIX_BYTES, normalizeS3Prefix } from "./blob.ts";
import { canonicalBytes } from "./canonical.ts";

export const S3_PROVIDERS = ["aws", "r2", "minio", "custom"] as const;
export type S3Provider = (typeof S3_PROVIDERS)[number];

export const USER_S3_LIMITS = {
  maxEndpointChars: 512,
  maxRegionChars: 64,
  minBucketChars: 3,
  maxBucketChars: 63,
  maxPrefixBytes: MAX_S3_PREFIX_BYTES,
  maxAccessKeyChars: 128,
  maxSecretKeyChars: 256,
  maxStorageIdChars: 64,
  maxValueBytes: 16 * 1024,
} as const;

/** Account-synced encrypted user S3 storage configuration (§6.1 `settings.storage.s3`, v1). */
export interface UserS3StorageConfig {
  v: 1;
  storageId: string;
  enabled: boolean;
  provider: S3Provider;
  endpoint: string;
  region: string;
  bucket: string;
  prefix: string;
  accessKeyId: string;
  secretAccessKey: string;
  forcePathStyle: boolean;
  allowInsecureLocal: boolean;
  updatedAt: number;
  keyRotatedAt?: number;
}

export type S3EndpointErrorCode =
  | "invalid_endpoint"
  | "insecure_http"
  | "private_address_blocked"
  | "metadata_blocked";

export class S3EndpointError extends Error {
  constructor(readonly code: S3EndpointErrorCode, message: string) {
    super(message);
    this.name = "S3EndpointError";
  }
}

const KNOWN_FIELDS: ReadonlySet<string> = new Set([
  "v", "storageId", "enabled", "provider", "endpoint", "region", "bucket",
  "prefix", "accessKeyId", "secretAccessKey", "forcePathStyle", "allowInsecureLocal",
  "updatedAt", "keyRotatedAt",
]);

const METADATA_HOSTS: ReadonlySet<string> = new Set([
  "metadata",
  "metadata.google.internal",
  "metadata.goog",
  "instance-data",
  "metadata.azure.com",
  "metadata.aws.internal",
  "metadata.tencentyun.com",
  "metadata.aliyun.internal",
]);

const REGION_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const BUCKET_RE = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;
const PRINTABLE_NO_SPACE_RE = /^[\x21-\x7e]+$/;

function parseIpv4(host: string): [number, number, number, number] | null {
  const parts = host.split(".");
  if (parts.length !== 4) return null;
  const out: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (n < 0 || n > 255) return null;
    out.push(n);
  }
  return out as [number, number, number, number];
}

function parseIpv6Inner(rawInner: string): number[] | null {
  const inner = rawInner.toLowerCase();
  if (!inner || inner.includes("%")) return null;

  let head = inner;
  let embeddedIpv4: [number, number, number, number] | null = null;
  const lastColon = inner.lastIndexOf(":");
  if (lastColon !== -1 && inner.slice(lastColon + 1).includes(".")) {
    embeddedIpv4 = parseIpv4(inner.slice(lastColon + 1));
    if (!embeddedIpv4) return null;
    head = inner.slice(0, lastColon);
  }

  const targetGroups = embeddedIpv4 ? 6 : 8;
  const halves = head.split("::");
  if (halves.length > 2) return null;

  const parseGroups = (part: string): number[] | null => {
    if (part === "") return [];
    const groups = part.split(":");
    const nums: number[] = [];
    for (const g of groups) {
      if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
      nums.push(parseInt(g, 16));
    }
    return nums;
  };

  const left = parseGroups(halves[0]!);
  const right = halves.length === 2 ? parseGroups(halves[1]!) : [];
  if (!left || !right) return null;

  const missing = targetGroups - (left.length + right.length);
  if (halves.length === 1 ? missing !== 0 : missing < 1) return null;

  const hextets = [...left, ...new Array<number>(missing).fill(0), ...right];
  if (embeddedIpv4) {
    hextets.push((embeddedIpv4[0] << 8) | embeddedIpv4[1], (embeddedIpv4[2] << 8) | embeddedIpv4[3]);
  }
  return hextets.length === 8 ? hextets : null;
}

function parseIpv6(rawHost: string): number[] | null {
  if (!rawHost.startsWith("[") || !rawHost.endsWith("]")) return null;
  return parseIpv6Inner(rawHost.slice(1, -1));
}

function isMetadataIpv4([a, b, c, d]: [number, number, number, number]): boolean {
  if (a === 169 && b === 254) return true; // Link-local / AWS, GCP, Azure, ECS metadata
  if (a === 100 && b === 100 && c === 100 && d === 200) return true; // Alibaba Cloud metadata
  if (a === 192 && b === 0 && c === 0 && d === 192) return true; // Oracle Cloud metadata
  if (a === 0) return true; // 0.0.0.0/8 unspecified
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 benchmarking
  if (a >= 224) return true; // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved/broadcast
  return false;
}

function isPrivateOrLoopbackIpv4([a, b]: [number, number, number, number]): boolean {
  if (a === 127) return true;
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  return false;
}

function classifyIpv6(h: number[]): "metadata" | "local" | "public" {
  // Loopback ::1 (checked before ::/96)
  if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0 && h[6] === 0 && h[7] === 1) {
    return "local";
  }
  // Unspecified :: and deprecated IPv4-compatible ::/96 (other than ::1)
  if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0) {
    return "metadata";
  }
  // IPv4-translated ::ffff:0:0/96 and ::ffff:0:0:0/96 (RFC 2765)
  if (
    (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0xffff && h[5] === 0) ||
    (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0xffff && h[4] === 0 && h[5] === 0)
  ) {
    return "metadata";
  }
  // Local-use NAT64 64:ff9b:1::/48 (RFC 8215)
  if (h[0] === 0x0064 && h[1] === 0xff9b && h[2] === 0x0001) {
    return "metadata";
  }
  // 6to4 2002::/16 (embeds IPv4)
  if (h[0] === 0x2002) {
    return "metadata";
  }
  // Teredo 2001::/32 (tunnels IPv4)
  if (h[0] === 0x2001 && h[1] === 0x0000) {
    return "metadata";
  }
  // Link-local fe80::/10
  if ((h[0]! & 0xffc0) === 0xfe80) return "metadata";
  // Deprecated site-local fec0::/10
  if ((h[0]! & 0xffc0) === 0xfec0) return "metadata";
  // Multicast ff00::/8
  if ((h[0]! & 0xff00) === 0xff00) return "metadata";
  // AWS EC2 IPv6 IMDS fd00:ec2::254
  if (h[0] === 0xfd00 && h[1] === 0x0ec2 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0 && h[6] === 0 && h[7] === 0x0254) {
    return "metadata";
  }
  // IPv4-mapped ::ffff:a.b.c.d or well-known NAT64 64:ff9b::a.b.c.d
  const isMapped = h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0xffff;
  const isNat64 = h[0] === 0x0064 && h[1] === 0xff9b && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0;
  if (isMapped || isNat64) {
    const v4: [number, number, number, number] = [
      (h[6]! >> 8) & 0xff, h[6]! & 0xff, (h[7]! >> 8) & 0xff, h[7]! & 0xff,
    ];
    if (isMetadataIpv4(v4)) return "metadata";
    if (isPrivateOrLoopbackIpv4(v4)) return "local";
    return "public";
  }
  // Unique local fc00::/7
  if ((h[0]! & 0xfe00) === 0xfc00) return "local";
  return "public";
}

/** Classifies a bare IPv4 or IPv6 literal (e.g. from DNS resolution). Returns null if not an IP literal. */
export function classifyIpAddress(rawIp: string): "metadata" | "local" | "public" | null {
  const ip = rawIp.trim().toLowerCase();
  if (!ip) return null;
  if (ip.includes("%")) return "metadata"; // scoped/link-local IPv6
  const v4 = parseIpv4(ip);
  if (v4) {
    if (isMetadataIpv4(v4)) return "metadata";
    if (isPrivateOrLoopbackIpv4(v4)) return "local";
    return "public";
  }
  const inner = ip.startsWith("[") && ip.endsWith("]") ? ip.slice(1, -1) : ip;
  const v6 = parseIpv6Inner(inner);
  if (v6) return classifyIpv6(v6);
  return null;
}

function classifyHostname(rawHostname: string): "metadata" | "local" | "public" {
  const host = rawHostname.toLowerCase().replace(/\.+$/, "");
  if (!host) return "metadata";

  if (
    METADATA_HOSTS.has(host) ||
    host === "instance-data" ||
    host.startsWith("instance-data.") ||
    host.endsWith(".instance-data") ||
    host === "metadata" ||
    host.startsWith("metadata.") ||
    host.includes(".metadata.") ||
    host.endsWith(".metadata") ||
    host === "ec2.internal" ||
    host.endsWith(".ec2.internal")
  ) {
    return "metadata";
  }

  const ipv6 = parseIpv6(rawHostname);
  if (ipv6) return classifyIpv6(ipv6);

  const ipv4 = parseIpv4(host);
  if (ipv4) {
    if (isMetadataIpv4(ipv4)) return "metadata";
    if (isPrivateOrLoopbackIpv4(ipv4)) return "local";
    return "public";
  }

  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".lan") ||
    host.endsWith(".home.arpa") ||
    host.endsWith(".internal") ||
    !host.includes(".")
  ) {
    return "local";
  }

  return "public";
}

function hasUnsafeRawPathSegments(endpoint: string): boolean {
  if (endpoint.includes("\\")) return true;
  const schemeEnd = endpoint.indexOf("://");
  if (schemeEnd === -1) return false;
  const afterScheme = endpoint.slice(schemeEnd + 3);
  const pathStart = afterScheme.indexOf("/");
  if (pathStart === -1) return false;
  const rest = afterScheme.slice(pathStart);
  const endIdx = rest.search(/[?#]/);
  const rawPath = endIdx === -1 ? rest : rest.slice(0, endIdx);
  for (const seg of rawPath.split("/")) {
    if (seg === "." || seg === "..") return true;
    // Reject percent-encoded dots (%2e / %2E) or slashes (%2f / %5c) in endpoint base path
    if (/%2f|%5c/i.test(seg)) return true;
    let decoded = seg;
    try {
      decoded = decodeURIComponent(seg);
    } catch {
      return true;
    }
    if (decoded === "." || decoded === "..") return true;
  }
  return false;
}

/**
 * Validates an S3 endpoint URL under Bosun's SSRF and TLS rules (§3.6.1).
 * - Cloud metadata and link-local addresses are ALWAYS blocked, even with `allowInsecureLocal: true`.
 * - Default mode requires public `https://` only.
 * - `allowInsecureLocal: true` allows `http://` or `https://` to loopback / RFC1918 / local hosts (never public HTTP).
 */
export function validateS3EndpointUrl(endpoint: string, allowInsecureLocal: boolean): URL {
  if (typeof endpoint !== "string" || endpoint.length === 0 || endpoint.length > USER_S3_LIMITS.maxEndpointChars) {
    throw new S3EndpointError("invalid_endpoint", "Endpoint 地址无效或超出长度限制");
  }
  if (!PRINTABLE_NO_SPACE_RE.test(endpoint)) {
    throw new S3EndpointError("invalid_endpoint", "Endpoint 包含非法字符或空白");
  }
  if (hasUnsafeRawPathSegments(endpoint)) {
    throw new S3EndpointError("invalid_endpoint", "Endpoint 路径不能包含相对段或非法转义");
  }
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    throw new S3EndpointError("invalid_endpoint", "Endpoint 不是有效的 URL");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new S3EndpointError("invalid_endpoint", "Endpoint 仅支持 HTTPS 或（本地开关开启后的）HTTP 协议");
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new S3EndpointError("invalid_endpoint", "Endpoint 不能包含用户名、密码、查询参数或锚点");
  }
  if (!url.hostname || url.hostname.includes("%")) {
    throw new S3EndpointError("invalid_endpoint", "Endpoint 主机名无效");
  }
  if (url.pathname.split("/").some(seg => seg === "." || seg === "..")) {
    throw new S3EndpointError("invalid_endpoint", "Endpoint 路径不能包含相对段");
  }

  const kind = classifyHostname(url.hostname);
  if (kind === "metadata") {
    throw new S3EndpointError("metadata_blocked", "已按安全策略拒绝访问云元数据或链路本地地址");
  }
  if (url.protocol === "http:") {
    if (!allowInsecureLocal) {
      throw new S3EndpointError("insecure_http", "默认仅允许 HTTPS 地址；若连接本机或局域网 MinIO，请先勾选允许本机或局域网 HTTP");
    }
    if (kind !== "local") {
      throw new S3EndpointError("insecure_http", "公网地址必须使用 HTTPS，禁止明文 HTTP");
    }
  }
  if (kind === "local" && !allowInsecureLocal) {
    throw new S3EndpointError("private_address_blocked", "已拦截本机或局域网地址；若为局域网 MinIO，请先勾选允许本机或局域网地址");
  }
  return url;
}

function isObj(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Validates and normalizes `UserS3StorageConfig` (§6.1 `settings.storage.s3`).
 * - `strict: true` (writers): rejects unknown keys.
 * - `strict: false` (readers): ignores extra keys on `v: 1` for forward compatibility.
 */
export function parseUserS3StorageConfig(raw: unknown, opts: { strict?: boolean } = {}): UserS3StorageConfig {
  const strict = opts.strict ?? true;
  if (!isObj(raw)) throw new TypeError("user S3 config must be an object");
  if (strict) {
    for (const key of Object.keys(raw)) {
      if (!KNOWN_FIELDS.has(key)) throw new TypeError(`unknown user S3 config field: ${key}`);
    }
  }
  if (raw.v !== 1) throw new TypeError("unsupported user S3 config version");
  if (!isUserS3StorageId(raw.storageId)) throw new TypeError("invalid user S3 storageId");
  if (typeof raw.enabled !== "boolean") throw new TypeError("enabled must be a boolean");
  if (typeof raw.provider !== "string" || !(S3_PROVIDERS as readonly string[]).includes(raw.provider)) {
    throw new TypeError("invalid S3 provider");
  }
  if (typeof raw.forcePathStyle !== "boolean") throw new TypeError("forcePathStyle must be a boolean");
  if (typeof raw.allowInsecureLocal !== "boolean") throw new TypeError("allowInsecureLocal must be a boolean");

  if (typeof raw.endpoint !== "string") throw new TypeError("endpoint must be a string");
  const parsedUrl = validateS3EndpointUrl(raw.endpoint, raw.allowInsecureLocal);
  const normalizedEndpoint = `${parsedUrl.origin}${parsedUrl.pathname === "/" ? "" : parsedUrl.pathname.replace(/\/+$/, "")}`;

  if (typeof raw.region !== "string" || raw.region.length === 0 || raw.region.length > USER_S3_LIMITS.maxRegionChars || !REGION_RE.test(raw.region)) {
    throw new TypeError("invalid S3 region");
  }
  if (
    typeof raw.bucket !== "string" ||
    raw.bucket.length < USER_S3_LIMITS.minBucketChars ||
    raw.bucket.length > USER_S3_LIMITS.maxBucketChars ||
    !BUCKET_RE.test(raw.bucket) ||
    raw.bucket.includes("..")
  ) {
    throw new TypeError("invalid S3 bucket");
  }
  if (!isValidS3Prefix(raw.prefix)) throw new TypeError("invalid S3 prefix");
  const prefix = normalizeS3Prefix(raw.prefix);

  if (
    typeof raw.accessKeyId !== "string" ||
    raw.accessKeyId.length === 0 ||
    raw.accessKeyId.length > USER_S3_LIMITS.maxAccessKeyChars ||
    !PRINTABLE_NO_SPACE_RE.test(raw.accessKeyId)
  ) {
    throw new TypeError("invalid S3 accessKeyId");
  }
  if (
    typeof raw.secretAccessKey !== "string" ||
    raw.secretAccessKey.length === 0 ||
    raw.secretAccessKey.length > USER_S3_LIMITS.maxSecretKeyChars ||
    !PRINTABLE_NO_SPACE_RE.test(raw.secretAccessKey)
  ) {
    throw new TypeError("invalid S3 secretAccessKey");
  }
  if (typeof raw.updatedAt !== "number" || !Number.isSafeInteger(raw.updatedAt) || raw.updatedAt < 0) {
    throw new TypeError("invalid updatedAt");
  }
  if (raw.keyRotatedAt !== undefined && (typeof raw.keyRotatedAt !== "number" || !Number.isSafeInteger(raw.keyRotatedAt) || raw.keyRotatedAt < 0)) {
    throw new TypeError("invalid keyRotatedAt");
  }

  const config: UserS3StorageConfig = {
    v: 1,
    storageId: raw.storageId,
    enabled: raw.enabled,
    provider: raw.provider as S3Provider,
    endpoint: normalizedEndpoint,
    region: raw.region,
    bucket: raw.bucket,
    prefix,
    accessKeyId: raw.accessKeyId,
    secretAccessKey: raw.secretAccessKey,
    forcePathStyle: raw.forcePathStyle,
    allowInsecureLocal: raw.allowInsecureLocal,
    updatedAt: raw.updatedAt,
    ...(raw.keyRotatedAt !== undefined && { keyRotatedAt: raw.keyRotatedAt }),
  };

  if (canonicalBytes(config).byteLength > USER_S3_LIMITS.maxValueBytes) {
    throw new RangeError("user S3 config exceeds 16 KiB bound");
  }
  return config;
}
