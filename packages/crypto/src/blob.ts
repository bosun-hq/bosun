import { sha256, xchacha20poly1305Open, xchacha20poly1305Seal } from "./primitives.ts";

export const BLOB_CHUNK_BYTES = 65_536;
export const MAX_BLOB_PLAINTEXT_BYTES = 64 * 1024 * 1024;
export const MAX_STORAGE_ID_LENGTH = 64;
export const MAX_S3_PREFIX_BYTES = 256;
const MAGIC = new TextEncoder().encode("BSB0");
const AAD = new TextEncoder().encode("bosun/blob/v0");
const S3_DIR_DOMAIN = new TextEncoder().encode("bosun/s3-object-dir/v0\0");
const BASE32_ALPHABET = "abcdefghijklmnopqrstuvwxyz234567";
const HEADER_BYTES = 20;
const TAG_BYTES = 16;

/** This reference belongs inside an encrypted message, draft, or snapshot body (§3.6). */
export interface BlobReference {
  blob: string;
  fileKey: string;
  size: number;
  /** Optional storage identifier inside encrypted bodies. Absent = relay/server blob store. */
  storageId?: string;
}

function base32Lower(bytes: Uint8Array): string {
  let out = "";
  let buffer = 0;
  let bits = 0;
  for (const byte of bytes) {
    buffer = (buffer << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += BASE32_ALPHABET[(buffer >> bits) & 31];
    }
  }
  if (bits > 0) out += BASE32_ALPHABET[(buffer << (5 - bits)) & 31];
  return out;
}

/** Valid wire storageId syntax inside an encrypted BlobReference (§3.6): 1–64 ASCII identifier chars. */
export function isStorageId(value: unknown): value is string {
  return typeof value === "string" && value.length >= 1 && value.length <= MAX_STORAGE_ID_LENGTH &&
    /^[A-Za-z0-9_.:-]+$/.test(value);
}

/** Canonical v0 user-managed S3 storageId (`stg_` + 26 lowercase RFC 4648 base32 chars). */
export function isUserS3StorageId(value: unknown): value is string {
  return typeof value === "string" && /^stg_[a-z2-7]{26}$/.test(value);
}

/** Generates a random v0 user-managed S3 storageId. */
export function generateStorageId(): string {
  return `stg_${base32Lower(crypto.getRandomValues(new Uint8Array(17))).slice(0, 26)}`;
}

/** Validates and normalizes an optional S3 key prefix into `""` or `"<prefix>/"`. */
export function normalizeS3Prefix(raw: string): string {
  if (typeof raw !== "string") throw new TypeError("invalid S3 prefix");
  const bytes = new TextEncoder().encode(raw);
  if (bytes.byteLength > MAX_S3_PREFIX_BYTES) throw new RangeError("S3 prefix exceeds 256 bytes");
  if (raw === "") return "";
  if (/[\x00-\x1f\x7f\\]/.test(raw)) throw new RangeError("S3 prefix contains forbidden characters");
  if (raw.startsWith("/")) throw new RangeError("S3 prefix must not start with /");
  const trimmed = raw.replace(/\/+$/, "");
  if (trimmed === "") throw new RangeError("S3 prefix must not be only slashes");
  if (trimmed.includes("//")) throw new RangeError("S3 prefix must not contain empty path segments");
  const segments = trimmed.split("/");
  if (segments.some(seg => seg === "." || seg === "..")) {
    throw new RangeError("S3 prefix must not contain dot segments");
  }
  const normalized = `${trimmed}/`;
  if (new TextEncoder().encode(normalized).byteLength > MAX_S3_PREFIX_BYTES) {
    throw new RangeError("normalized S3 prefix exceeds 256 bytes");
  }
  return normalized;
}

export function isValidS3Prefix(value: unknown): value is string {
  if (typeof value !== "string") return false;
  try {
    normalizeS3Prefix(value);
    return true;
  } catch {
    return false;
  }
}

/**
 * Derives a 16-char (80-bit) account-unrelated random directory from the per-object `fileKey` (§3.6.1).
 * Deterministic for the same sealed object so PUT retries are idempotent and readers locate the key without extra metadata.
 */
export function s3ObjectDir(fileKey: string): string {
  const keyBytes = decode32(fileKey);
  return base32Lower(sha256(S3_DIR_DOMAIN, keyBytes)).slice(0, 16);
}

/** Deterministic S3 object key: `<normalizedPrefix><dir>/<blobId>` — contains no account, thread, device, or filename. */
export function s3ObjectKey(prefix: string, fileKey: string, blob: string): string {
  if (!isBlobId(blob)) throw new TypeError("invalid blob id");
  return `${normalizeS3Prefix(prefix)}${s3ObjectDir(fileKey)}/${blob}`;
}

function chunkCount(size: number): number {
  return Math.max(1, Math.ceil(size / BLOB_CHUNK_BYTES));
}

export function blobCiphertextBytes(size: number): number {
  if (!Number.isSafeInteger(size) || size < 0 || size > MAX_BLOB_PLAINTEXT_BYTES) {
    throw new RangeError("invalid blob plaintext size");
  }
  return HEADER_BYTES + size + TAG_BYTES * chunkCount(size);
}

function encode(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

/** Canonical unpadded base64url of a 32-byte BSB0 digest (or file key). */
export function isBlobId(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/.test(value);
}

function decode32(value: string): Uint8Array {
  if (!isBlobId(value)) throw new TypeError("invalid blob reference");
  const binary = atob(value.replaceAll("-", "+").replaceAll("_", "/") + "=");
  const out = new Uint8Array(32);
  for (let i = 0; i < 32; i++) out[i] = binary.charCodeAt(i);
  return out;
}

/** Encrypts a complete BSB0 object with a fresh key and nonce prefix. */
export function sealBlob(plaintext: Uint8Array, deriveKey?: (prefix: Uint8Array) => Uint8Array): { reference: BlobReference; ciphertext: Uint8Array } {
  const size = plaintext.byteLength;
  const ciphertext = new Uint8Array(blobCiphertextBytes(size));
  const prefix = crypto.getRandomValues(new Uint8Array(16));
  const key = deriveKey ? deriveKey(prefix) : crypto.getRandomValues(new Uint8Array(32));
  ciphertext.set(MAGIC);
  ciphertext.set(prefix, MAGIC.length);
  const chunks = chunkCount(size);
  const nonce = new Uint8Array(24);
  nonce.set(prefix);
  const nonceView = new DataView(nonce.buffer);
  for (let index = 0; index < chunks; index++) {
    const start = index * BLOB_CHUNK_BYTES;
    const chunk = plaintext.subarray(start, start + BLOB_CHUNK_BYTES);
    nonceView.setUint32(16, index);
    nonce[23] = index === chunks - 1 ? 1 : 0;
    const sealed = xchacha20poly1305Seal(key, nonce, chunk, AAD);
    ciphertext.set(sealed, HEADER_BYTES + index * (BLOB_CHUNK_BYTES + TAG_BYTES));
  }
  return { ciphertext, reference: { blob: encode(sha256(ciphertext)), fileKey: encode(key), size } };
}

/** Releases plaintext only after the full object and all chunks have verified. */
export function openBlob(reference: BlobReference, ciphertext: Uint8Array, opts?: { digestVerified?: boolean }): Uint8Array {
  const { blob, fileKey, size } = reference;
  const key = decode32(fileKey);
  decode32(blob);
  if (ciphertext.byteLength !== blobCiphertextBytes(size)) throw new Error("invalid blob length");
  if (!MAGIC.every((byte, index) => ciphertext[index] === byte)) throw new Error("invalid blob header");
  if (!opts?.digestVerified && encode(sha256(ciphertext)) !== blob) throw new Error("invalid blob digest");

  const prefix = ciphertext.subarray(MAGIC.length, HEADER_BYTES);
  const plaintext = new Uint8Array(size);
  const chunks = chunkCount(size);
  const nonce = new Uint8Array(24);
  nonce.set(prefix);
  const nonceView = new DataView(nonce.buffer);
  for (let index = 0; index < chunks; index++) {
    const start = index * BLOB_CHUNK_BYTES;
    const offset = HEADER_BYTES + index * (BLOB_CHUNK_BYTES + TAG_BYTES);
    const length = Math.min(BLOB_CHUNK_BYTES, size - start) + TAG_BYTES;
    nonceView.setUint32(16, index);
    nonce[23] = index === chunks - 1 ? 1 : 0;
    const chunk = xchacha20poly1305Open(key, nonce, ciphertext.subarray(offset, offset + length), AAD);
    plaintext.set(chunk, start);
  }
  return plaintext;
}
