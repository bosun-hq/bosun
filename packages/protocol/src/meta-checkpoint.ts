import {
  BLOB_CHUNK_BYTES, blobCiphertextBytes, canonicalBytes, canonicalize, ed25519Sign, ed25519Verify,
  hkdfSha256, isBlobId, openBlob, sealBlob, sha256,
} from "@bosun/crypto";
import { b64u, fromB64u } from "./b64.ts";
import { ProtocolError } from "./errors.ts";
import { isMetaDigest, metaEnvelopeDigest, parseMetaStreamCursor, type MetaStreamCursor } from "./meta-stream.ts";

import { parseMetaEnvelope } from "./meta.ts";
import type { MetaEnvelope } from "./types.ts";

export const META_CHECKPOINT_PART_PLAINTEXT_BYTES = 16 * 1024 * 1024;
export const META_CHECKPOINT_MAX_PARTS = 4;
export const META_CHECKPOINT_MAX_BYTES = 80 * 1024 * 1024;

export interface MetaCheckpointPart {
  blob: string;
  bytes: number;
}

type MetaCheckpointHeader = {
  v: 0;
  t: "meta_checkpoint";
  account: string;
  thread: string;
  from: MetaStreamCursor;
  base: MetaStreamCursor;
  author: string;
  ckpt: { account: string; seq: number; hash: string };
  key: string;
  parts: MetaCheckpointPart[];
};

export type MetaCheckpoint = MetaCheckpointHeader & { sig: string };

const id = /^[A-Za-z0-9_.:-]{1,128}$/;

function invalid(): never {
  throw new ProtocolError("invalid", "Invalid metadata checkpoint");
}

function closed(value: unknown, fields: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      Object.keys(value).length !== fields.length || fields.some(field => !Object.hasOwn(value, field))) invalid();
  return value as Record<string, unknown>;
}

function parsePart(value: unknown): MetaCheckpointPart {
  const { blob, bytes } = closed(value, ["blob", "bytes"]);
  if (!isBlobId(blob) || typeof bytes !== "number" || !Number.isSafeInteger(bytes) ||
      bytes < blobCiphertextBytes(2) || bytes > blobCiphertextBytes(META_CHECKPOINT_PART_PLAINTEXT_BYTES)) invalid();
  return { blob, bytes };
}

export function parseMetaCheckpoint(value: unknown): MetaCheckpoint {
  const frame = closed(value, ["v", "t", "account", "thread", "from", "base", "author", "ckpt", "key", "parts", "sig"]);
  const { v, t, account, thread, author, key, sig } = frame;
  if (v !== 0 || t !== "meta_checkpoint" ||
      typeof account !== "string" || typeof thread !== "string" || !id.test(thread) ||
      typeof author !== "string" || !id.test(author) || typeof key !== "string" || !id.test(key) ||
      typeof sig !== "string" || sig.length !== 86 || !Array.isArray(frame.parts) ||
      frame.parts.length < 1 || frame.parts.length > META_CHECKPOINT_MAX_PARTS) invalid();
  try {
    if (fromB64u(sig).length !== 64) invalid();
  } catch {
    invalid();
  }
  const list = closed(frame.ckpt, ["account", "seq", "hash"]);
  if (!/^acc_[a-z2-7]{26}$/.test(account) || !/^dev_[a-z2-7]{26}$/.test(author) ||
      list.account !== account || typeof list.seq !== "number" || !Number.isSafeInteger(list.seq) ||
      list.seq < 1 || !isMetaDigest(list.hash)) invalid();
  const ckpt = { account, seq: list.seq, hash: list.hash };
  const from = parseMetaStreamCursor(frame.from);
  const base = parseMetaStreamCursor(frame.base);
  const parts = Array.from(frame.parts, parsePart);
  if (base.seq <= from.seq ||
      parts.reduce((bytes, part) => bytes + part.bytes, 0) > META_CHECKPOINT_MAX_BYTES) invalid();
  return { v, t, account, thread, from, base, author, ckpt, key, parts, sig };
}

export function signMetaCheckpoint(header: MetaCheckpointHeader, seed: Uint8Array): MetaCheckpoint {
  const sig = b64u(ed25519Sign(seed, sha256(canonicalBytes(header))));
  return parseMetaCheckpoint({ ...header, sig });
}

export function verifyMetaCheckpointSignature(frame: MetaCheckpoint, publicKey: Uint8Array): void {
  const { sig, ...header } = parseMetaCheckpoint(frame);
  if (!ed25519Verify(publicKey, sha256(canonicalBytes(header)), fromB64u(sig))) {
    throw new ProtocolError("bad_signature", "Metadata checkpoint signature does not verify");
  }
}

const partInfo = new TextEncoder().encode("bosun/meta-checkpoint-part/v0");
const checkpointDecoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function partKey(threadKey: Uint8Array, prefix: Uint8Array): Uint8Array {
  if (threadKey.length !== 32) invalid();
  return hkdfSha256(threadKey, prefix, partInfo, 32);
}

export function sealMetaCheckpointPart(proofs: readonly MetaEnvelope[], threadKey: Uint8Array) {
  const plaintext = canonicalBytes(Array.from(proofs, parseMetaEnvelope));
  if (plaintext.length > META_CHECKPOINT_PART_PLAINTEXT_BYTES) invalid();
  const { reference, ciphertext } = sealBlob(plaintext, prefix => partKey(threadKey, prefix));
  return { part: { blob: reference.blob, bytes: ciphertext.length }, ciphertext };
}

export function openMetaCheckpointPart(part: MetaCheckpointPart, ciphertext: Uint8Array, threadKey: Uint8Array): MetaEnvelope[] {
  const { blob, bytes } = parsePart(part);
  if (bytes !== ciphertext.length || metaEnvelopeDigest(ciphertext) !== blob) invalid();
  // Subtract the BSB0 header and one tag for each full or partial ciphertext chunk.
  const chunks = Math.ceil((bytes - 20) / (BLOB_CHUNK_BYTES + 16));
  const size = bytes - 20 - chunks * 16;
  if (size < 2 || size > META_CHECKPOINT_PART_PLAINTEXT_BYTES) invalid();
  const fileKey = b64u(partKey(threadKey, ciphertext.subarray(4, 20)));
  const plaintext = openBlob({ blob, size, fileKey }, ciphertext, { digestVerified: true });
  const text = checkpointDecoder.decode(plaintext);
  const proofs: unknown = JSON.parse(text);
  if (!Array.isArray(proofs) || canonicalize(proofs) !== text) invalid();
  return proofs.map(parseMetaEnvelope);
}
