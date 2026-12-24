import { canonicalBytes, ed25519Sign, sha256, xchacha20poly1305Open, xchacha20poly1305Seal } from "@bosun/crypto";
import {
  b64u,
  fromB64u,
  type Hlc,
  type MetaEnvelope,
  type MetaState,
  type MetaUpdate,
  type OpenedRecord,
  type RecordBody,
} from "@bosun/protocol";
import type { ThreadId } from "./types.ts";

// Reads and writes the parts of a move that `@bosun/protocol` does not know yet: the `thread_moved` record and the
// `movedTo` metadata field. Once it does, `openThreadRecord`, `authenticateThreadMeta` and `buildMeta` cover both, and
// this file can go.

export const THREAD_MOVED_KIND = "thread_moved";

const THREAD_ID = /^thr_[A-Za-z0-9_-]{1,128}$/;

/** The body of a verified record of a move. Null for any other kind this version does not know. */
export function movedRecordBody(opened: OpenedRecord): RecordBody | null {
  if (opened.supported || opened.kind !== THREAD_MOVED_KIND || !opened.item) return null;
  const { ts, data } = opened.rawBody;
  if (typeof ts !== "number" || typeof data !== "object" || data === null) return null;
  return { item: opened.item, kind: opened.kind as RecordBody["kind"], ts, status: "completed", data: data as Record<string, unknown> };
}

export interface MovedToUpdate {
  field: "movedTo";
  value: ThreadId;
  hlc: Hlc;
}

export const isMovedTo = (update: { field: string }): update is MovedToUpdate => update.field === "movedTo";

export const movedToOf = (state: MetaState | undefined): ThreadId | undefined =>
  (state as { movedTo?: { value: ThreadId } } | undefined)?.movedTo?.value;

const isClock = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

/** Opens an envelope whose signature and author were checked before. Null when it sets another field. */
export function openMovedTo(envelope: MetaEnvelope, key: Uint8Array): MetaUpdate | null {
  const { ct, sig: _, ...header } = envelope;
  try {
    const plain = xchacha20poly1305Open(key, fromB64u(envelope.nonce), fromB64u(ct), canonicalBytes(header));
    const { field, value, hlc } = JSON.parse(new TextDecoder().decode(plain)) as Record<string, unknown>;
    const { wall, n, dev } = hlc as Record<string, unknown>;
    if (field !== "movedTo" || typeof value !== "string" || !THREAD_ID.test(value)) return null;
    if (!isClock(wall) || !isClock(n) || dev !== envelope.author) return null;
    return { field, value, hlc: { wall, n, dev: envelope.author } } satisfies MovedToUpdate as unknown as MetaUpdate;
  } catch {
    return null;
  }
}

export function buildMovedTo(input: {
  thread: ThreadId;
  key: { id: string; key: Uint8Array };
  author: { deviceId: string; signingSeed: Uint8Array };
  update: MovedToUpdate;
}): MetaEnvelope {
  const nonce = crypto.getRandomValues(new Uint8Array(24));
  const header = {
    v: 0 as const, t: "meta" as const, thread: input.thread, author: input.author.deviceId, key: input.key.id, nonce: b64u(nonce),
  };
  const headerBytes = canonicalBytes(header);
  const { field, value, hlc } = input.update;
  const ct = xchacha20poly1305Seal(input.key.key, nonce, canonicalBytes({ field, value, hlc }), headerBytes);
  return { ...header, ct: b64u(ct), sig: b64u(ed25519Sign(input.author.signingSeed, sha256(headerBytes, ct))) };
}
