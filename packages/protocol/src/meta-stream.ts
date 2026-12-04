import { canonicalBytes, sha256 } from "@bosun/crypto";
import { b64u, fromB64u } from "./b64.ts";
import { ProtocolError } from "./validate.ts";

export type MetaStreamCursor = { seq: number; hash: string };
export const EMPTY_META_CURSOR: Readonly<MetaStreamCursor> = Object.freeze({ seq: 0, hash: b64u(new Uint8Array(32)) });
export const META_PAGE_ROWS = 16;
export const META_PAGE_BYTES = 2 * 1024 * 1024;

function fixedBase64(value: unknown, bytes: number): value is string {
  if (typeof value !== "string" || value.length !== Math.ceil(bytes * 4 / 3)) return false;
  try { return fromB64u(value).length === bytes; } catch { return false; }
}

export const isMetaDigest = (value: unknown): value is string => fixedBase64(value, 32);
export const isMetaSubscriptionId = (value: unknown): value is string => fixedBase64(value, 16);

export function parseMetaStreamCursor(value: unknown): MetaStreamCursor {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new ProtocolError("invalid", "Invalid metadata cursor");
  }
  const { seq, hash } = value as Record<string, unknown>;
  if (Object.keys(value).length !== 2 || typeof seq !== "number" || !Number.isSafeInteger(seq) || seq < 0 ||
      !isMetaDigest(hash) || (seq === 0 && hash !== EMPTY_META_CURSOR.hash)) {
    throw new ProtocolError("invalid", "Invalid metadata cursor");
  }
  return { seq, hash };
}

export function equalMetaCursor(a: MetaStreamCursor, b: MetaStreamCursor): boolean {
  return a.seq === b.seq && a.hash === b.hash;
}

export function metaEnvelopeDigest(bytes: Uint8Array): string {
  return b64u(sha256(bytes));
}

export function extendMetaCursor(account: string, thread: string, previous: MetaStreamCursor, digest: string): MetaStreamCursor {
  const seq = previous.seq + 1;
  if (!Number.isSafeInteger(seq)) throw new ProtocolError("invalid", "Metadata sequence exhausted");
  const hash = metaEnvelopeDigest(canonicalBytes(["bosun/meta-log/v0", account, thread, seq, previous.hash, digest]));
  return { seq, hash };
}
