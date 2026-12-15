// Building and opening persisted records (§3.1): AEAD body, Ed25519 signature, hash chain.
import {
  canonicalBytes, ed25519Sign, ed25519Verify, genesisHash, sha256,
  xchacha20poly1305Open, xchacha20poly1305Seal,
} from "@bosun/crypto";
import { b64u, fromB64u } from "./b64.ts";
import { PROTOCOL_VERSION, type RecordBody, type RecordEnvelope, type RecordHeader } from "./types.ts";
import { parseRecordBody, parseRecordEnvelope, ProtocolError } from "./validate.ts";

const utf8Decoder = new TextDecoder();

import { validateWorkspaceRecordOwner } from "./workspace.ts";
import { parseArtifactRecord } from "./artifact.ts";
import { envelopeBytes } from "./envelopes.ts";
import { RUN_PROGRESS_MAX_BYTES, verifiedRunProgress } from "./run-progress.ts";
import { parseTaskOutputRecord, TASK_OUTPUT_ENVELOPE_BYTES } from "./task-orchestration.ts";

export interface WriterKeys { deviceId: string; signingSeed: Uint8Array }
export interface ThreadKey { id: string; key: Uint8Array }

export function headerOf(env: RecordEnvelope): RecordHeader {
  const { ct: _ct, sig: _sig, ...header } = env;
  return header;
}

/** Seals and signs one record. `prev` is the hash of the previous record (or genesis / previous epoch head). */
export function buildRecord(input: {
  thread: string; epoch: number; seq: number; prev: Uint8Array; body: RecordBody; threadKey: ThreadKey; writer: WriterKeys; nonce?: Uint8Array;
}): { envelope: RecordEnvelope; hash: Uint8Array } {
  if (input.seq < 1) throw new ProtocolError("invalid", "seq starts at 1");
  if (input.body.kind === "task_output") parseTaskOutputRecord(input.body);
  const body = input.body.kind === "artifact" ? parseArtifactRecord(input.body) : input.body;
  const nonce = input.nonce ?? crypto.getRandomValues(new Uint8Array(24));
  const header: RecordHeader = {
    v: PROTOCOL_VERSION, t: "rec", thread: input.thread, epoch: input.epoch, seq: input.seq,
    key: input.threadKey.id, prev: b64u(input.prev), author: input.writer.deviceId, nonce: b64u(nonce),
  };
  const headerBytes = canonicalBytes(header);
  const ct = xchacha20poly1305Seal(input.threadKey.key, nonce, canonicalBytes(body), headerBytes);
  const sig = ed25519Sign(input.writer.signingSeed, sha256(headerBytes, ct));
  const envelope = { ...header, ct: b64u(ct), sig: b64u(sig) };
  if (input.body.kind === "task_output" && envelopeBytes(envelope) > TASK_OUTPUT_ENVELOPE_BYTES) {
    throw new ProtocolError("too_large", "task output exceeds envelope limit");
  }
  return { envelope, hash: sha256(headerBytes, ct, sig) };
}

/** A verified record. Unknown kinds/statuses (§2) still verify and advance the cursor, rendered as "unsupported item". */
export type OpenedRecord =
  | { supported: true; envelope: RecordEnvelope; hash: Uint8Array; body: RecordBody }
  | { supported: false; envelope: RecordEnvelope; hash: Uint8Array; kind: string; item: string | null; rawBody: Record<string, unknown> };

/** The thread being read, its single authorized writer, and that thread's keyring (§3.1, §7). */
export interface OpenContext {
  thread: string;
  writer: { deviceId: string; publicKey: Uint8Array };
  /**
   * The thread's keyring (§11.3). It receives the record's epoch so a key can be refused outside the epochs it is valid
   * for (rotation, BOS-211); `Keyring.threadKeys` from @bosun/identity implements this.
   */
  threadKeys: (keyId: string, epoch: number) => Uint8Array | undefined;
}

/** Verifies thread, writer and signature, decrypts and validates the body. Throws ProtocolError on any failure. */
export function openRecord(raw: unknown, ctx: OpenContext): OpenedRecord {
  return openParsedRecord(parseRecordEnvelope(raw), ctx);
}

/** Opens an already-validated RecordEnvelope without re-running parseRecordEnvelope. */
export function openParsedRecord(envelope: RecordEnvelope, ctx: OpenContext): OpenedRecord {
  if (envelope.thread !== ctx.thread) throw new ProtocolError("wrong_thread", `record belongs to ${envelope.thread}, not ${ctx.thread}`);
  if (envelope.author !== ctx.writer.deviceId) throw new ProtocolError("wrong_writer", `${envelope.author} is not the writer of ${ctx.thread}`);
  const header = headerOf(envelope);
  const headerBytes = canonicalBytes(header);
  const ct = fromB64u(envelope.ct);
  const sig = fromB64u(envelope.sig);
  if (!ed25519Verify(ctx.writer.publicKey, sha256(headerBytes, ct), sig)) throw new ProtocolError("bad_signature", "record signature does not verify");
  const key = ctx.threadKeys(envelope.key, envelope.epoch);
  if (!key) throw new ProtocolError("missing_key", `no thread key ${envelope.key} for epoch ${envelope.epoch}`);
  let plaintext: Uint8Array;
  try {
    plaintext = xchacha20poly1305Open(key, fromB64u(envelope.nonce), ct, headerBytes);
  } catch {
    throw new ProtocolError("decrypt_failed", "record does not decrypt");
  }
  const hash = sha256(headerBytes, ct, sig);
  let value: unknown;
  try { value = JSON.parse(utf8Decoder.decode(plaintext)); } catch { throw new ProtocolError("invalid", "body is not JSON"); }
  const rawBody = value as Record<string, unknown> | null;
  if (rawBody?.kind === "run_progress") {
    const body = envelopeBytes(envelope) <= RUN_PROGRESS_MAX_BYTES ? verifiedRunProgress(rawBody) : undefined;
    if (body) return { supported: true, envelope, hash, body };
    const item = typeof rawBody.item === "string" ? rawBody.item : null;
    return { supported: false, envelope, hash, kind: "run_progress", item, rawBody: { kind: "run_progress", item } };
  }
  try {
    if (rawBody?.kind === "task_output" && envelopeBytes(envelope) > TASK_OUTPUT_ENVELOPE_BYTES) {
      throw new ProtocolError("too_large", "task output exceeds envelope limit");
    }
    const body = parseRecordBody(value);
    validateWorkspaceRecordOwner(body, ctx.thread, envelope.author);
    return { supported: true, envelope, hash, body };
  } catch (e) {
    if (e instanceof ProtocolError && (e.code === "unknown_kind" || e.code === "unknown_status")) {
      const o = value as Record<string, unknown>;
      return { supported: false, envelope, hash, kind: String(o.kind), item: typeof o.item === "string" ? o.item : null, rawBody: o };
    }
    throw e;
  }
}

export { genesisHash };
