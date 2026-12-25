// Thread metadata (§6) uses the same encryption and signature construction as records.
import {
  canonicalBytes, canonicalize, ed25519Sign, ed25519Verify, isStorageId, sha256,
  xchacha20poly1305Open, xchacha20poly1305Seal,
} from "@bosun/crypto";
import { b64u, canonicalBase64urlByteLength, fromB64u } from "./b64.ts";
import { editDevice, readContextEdits, type ContextEdit } from "./context-edits.ts";
import { envelopeBytes, MAX_ENVELOPE_BYTES } from "./envelopes.ts";
import type { Hlc } from "./hlc.ts";
import type { MetaEnvelope } from "./types.ts";
import { ProtocolError, WIDTH } from "./validate.ts";

export const META_FUTURE_MS = 5 * 60 * 1_000;
const DRAFT_TEXT_BYTES = 65_536;
const DRAFT_LIST_ITEMS = 32;
const DRAFT_LIST_BYTES = 16_384;
const ID = /^[A-Za-z0-9_.:-]{1,128}$/;
export const THREAD_ID = /^thr_[A-Za-z0-9_-]{1,100}$/;
const META_FIELDS = ["v", "t", "thread", "author", "key", "nonce", "ct", "sig"] as const;
const loneSurrogate = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export const WORK_STATUSES = ["todo", "in_progress", "review", "done"] as const;
export type WorkStatus = (typeof WORK_STATUSES)[number];
export const TICKET_MAX = 64;
const TICKET_FORBIDDEN = /[\p{Cc}\p{Bidi_Control}]/u;

export function isWorkStatus(value: unknown): value is WorkStatus {
  return typeof value === "string" && (WORK_STATUSES as readonly string[]).includes(value);
}

export type ReadPosition = { epoch: number; seq: number };
export type DraftReference = { ref: string; label?: string };
export type DraftAttachment = { id: string; name: string; mime: string; size: number; blob: string; fileKey: string; storageId?: string };
export type MetaDraft = { text: string; refs: DraftReference[]; attachments: DraftAttachment[] };
export type TicketMark = { done: boolean; group: string | null };
export type MetaUpdate = { hlc: Hlc } & (
  | { field: "title"; value: string | null }
  | { field: "ticket"; value: string | null }
  | { field: "workStatus"; value: WorkStatus | null }
  /** The person's own group for this task inside its project. */
  | { field: "group"; value: string | null }
  | { field: "pinned" | "archived"; value: boolean }
  /** The thread on another machine that carries this one on (§5.17). */
  | { field: "movedTo"; value: string }
  | { field: "readUpTo"; value: ReadPosition }
  | { field: `draft:${string}`; value: MetaDraft | null }
  /** On a main chat: what this device changed while the machine was away (§5.18). */
  | { field: `contextEdits:${string}`; value: ContextEdit[] | null }
  /** On a main chat: what the person decided about one of its tickets, which has no thread of its own. */
  | { field: `ticketMark:${string}`; value: TicketMark | null }
);

export const TASK_GROUP_MAX = 64;
const TICKET_ID = /^tkt_[A-Za-z0-9_-]{1,64}$/;

function invalid(message: string): never {
  throw new ProtocolError("invalid", message);
}

function object(raw: unknown): Record<string, unknown> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) invalid("Expected a metadata object");
  const proto = Object.getPrototypeOf(raw);
  if (proto !== Object.prototype && proto !== null) invalid("Expected a plain metadata object");
  return raw as Record<string, unknown>;
}

function exact(raw: unknown, fields: readonly string[], optional: readonly string[] = []): Record<string, unknown> {
  const value = object(raw);
  if (fields.some(field => !Object.hasOwn(value, field)) ||
      Object.keys(value).some(field => !fields.includes(field) && !optional.includes(field))) {
    invalid("Unexpected metadata fields");
  }
  return value;
}

function id(value: unknown): string {
  if (typeof value !== "string" || !ID.test(value)) invalid("Invalid metadata id");
  return value;
}

function int(value: unknown, max = Number.MAX_SAFE_INTEGER): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > max) {
    invalid("Invalid metadata integer");
  }
  return value;
}

function string(value: unknown, max: number, units: "characters" | "bytes"): string {
  if (typeof value !== "string" || value.length > max * 2 || loneSurrogate.test(value)) invalid("Invalid metadata string");
  if ((units === "characters" ? [...value].length : encoder.encode(value).length) > max) {
    throw new ProtocolError("too_large", "Metadata string exceeds its limit");
  }
  return value;
}

function bin(value: unknown, size: number, max = size): string {
  if (typeof value !== "string" || value.length > Math.ceil(max * 4 / 3)) invalid("Invalid metadata binary field");
  const length = canonicalBase64urlByteLength(value);
  if (length < 0) invalid("Metadata binary field must be canonical base64url");
  if (length < size || length > max) invalid("Invalid metadata binary field length");
  return value;
}

/** Closed §2 envelope. Transport with access to the original text also enforces compact JSON. */
export function parseMetaEnvelope(raw: unknown): MetaEnvelope {
  const value = exact(raw, META_FIELDS);
  if (value.v !== 0) throw new ProtocolError("unsupported_version", "Unsupported metadata envelope version");
  if (value.t !== "meta") invalid("Expected a meta envelope");
  const envelope: MetaEnvelope = {
    v: 0, t: "meta", thread: id(value.thread), author: id(value.author), key: id(value.key),
    nonce: bin(value.nonce, WIDTH.nonce), ct: bin(value.ct, WIDTH.tag, MAX_ENVELOPE_BYTES), sig: bin(value.sig, WIDTH.sig),
  };
  if (envelopeBytes(envelope) > MAX_ENVELOPE_BYTES) throw new ProtocolError("too_large", "Metadata envelope exceeds its limit");
  return envelope;
}

function list<T>(raw: unknown, parse: (item: unknown) => T): T[] {
  if (!Array.isArray(raw) || raw.length > DRAFT_LIST_ITEMS) invalid("Invalid draft list");
  return Array.from(raw, parse);
}

function draft(raw: unknown): MetaDraft | null {
  if (raw === null) return null;
  const value = exact(raw, ["text", "refs", "attachments"]);
  const refs = list(value.refs, rawRef => {
    const ref = exact(rawRef, ["ref"], ["label"]);
    return { ref: id(ref.ref), ...(Object.hasOwn(ref, "label") ? { label: string(ref.label, 512, "bytes") } : {}) };
  });
  const attachments = list(value.attachments, rawAttachment => {
    const a = exact(rawAttachment, ["id", "name", "mime", "size", "blob", "fileKey"], ["storageId"]);
    if (Object.hasOwn(a, "storageId") && !isStorageId(a.storageId)) invalid("Invalid draft attachment storageId");
    return {
      id: id(a.id), name: string(a.name, 1_024, "bytes"), mime: string(a.mime, 128, "bytes"),
      size: int(a.size, 64 * 1024 * 1024), blob: bin(a.blob, 32), fileKey: bin(a.fileKey, 32),
      ...(Object.hasOwn(a, "storageId") ? { storageId: a.storageId as string } : {}),
    };
  });
  if (canonicalBytes({ refs, attachments }).length > DRAFT_LIST_BYTES) {
    throw new ProtocolError("too_large", "Draft references and attachments exceed their budget");
  }
  return { text: string(value.text, DRAFT_TEXT_BYTES, "bytes"), refs, attachments };
}

function taskGroup(raw: unknown): string | null {
  if (raw === null) return null;
  const name = string(raw, TASK_GROUP_MAX, "characters");
  if (!name.trim() || TICKET_FORBIDDEN.test(name)) invalid("Invalid metadata group");
  return name;
}

/** The clock of one update. The signature that carries it says whose it may be. */
export function parseHlc(raw: unknown): Hlc {
  const clock = exact(raw, ["wall", "n", "dev"]);
  return { wall: int(clock.wall), n: int(clock.n), dev: id(clock.dev) };
}

/** Unknown field names are ignored. Known fields, their values and the author binding are checked. */
export function parseMetaBody(raw: unknown, author: string): MetaUpdate | null {
  const { field, value, hlc: rawHlc } = exact(raw, ["field", "value", "hlc"]);
  if (typeof field !== "string") invalid("Expected a metadata field name");
  const hlc = parseHlc(rawHlc);
  if (hlc.dev !== author) throw new ProtocolError("wrong_author", "Metadata clock belongs to another device");
  switch (field) {
    case "title": return { field, value: value === null ? null : string(value, 200, "characters"), hlc };
    case "ticket": {
      if (value === null) return { field, value: null, hlc };
      const text = string(value, TICKET_MAX, "characters");
      if (!text.trim() || TICKET_FORBIDDEN.test(text)) invalid("Invalid metadata ticket");
      return { field, value: text, hlc };
    }
    case "group": return { field, value: taskGroup(value), hlc };
    case "workStatus":
      if (value !== null && !isWorkStatus(value)) invalid("Invalid metadata workStatus");
      return { field, value, hlc };
    case "pinned":
    case "archived":
      if (typeof value !== "boolean") invalid("Expected a metadata boolean");
      return { field, value, hlc };
    case "movedTo":
      if (typeof value !== "string" || !THREAD_ID.test(value)) invalid("Invalid metadata movedTo");
      return { field, value, hlc };
    case "readUpTo": {
      const position = exact(value, ["epoch", "seq"]);
      return { field, value: { epoch: int(position.epoch), seq: int(position.seq) }, hlc };
    }
    default:
      if (field.startsWith("contextEdits:")) {
        if (field !== `contextEdits:${author}`) throw new ProtocolError("wrong_author", "Context edits belong to another device");
        const edits = value === null ? null : readContextEdits(value);
        if (edits?.some(edit => editDevice(edit) !== author)) throw new ProtocolError("wrong_author", "Context edits belong to another device");
        return { field: `contextEdits:${author}`, value: edits, hlc };
      }
      if (field.startsWith("ticketMark:")) {
        const ticket = field.slice("ticketMark:".length);
        if (!TICKET_ID.test(ticket)) invalid("Invalid metadata ticketMark");
        if (value === null) return { field: `ticketMark:${ticket}`, value: null, hlc };
        const mark = exact(value, ["done", "group"]);
        if (typeof mark.done !== "boolean") invalid("Expected a metadata boolean");
        return { field: `ticketMark:${ticket}`, value: { done: mark.done, group: taskGroup(mark.group) }, hlc };
      }
      if (!field.startsWith("draft:")) return null;
      if (field !== `draft:${author}`) throw new ProtocolError("wrong_author", "Draft belongs to another device");
      return { field: `draft:${author}`, value: draft(value), hlc };
  }
}

export function buildMeta(input: {
  thread: string; key: { id: string; key: Uint8Array };
  author: { deviceId: string; signingSeed: Uint8Array }; update: MetaUpdate;
}): MetaEnvelope {
  const nonce = crypto.getRandomValues(new Uint8Array(WIDTH.nonce));
  const header = {
    v: 0 as const, t: "meta" as const, thread: id(input.thread), author: id(input.author.deviceId),
    key: id(input.key.id), nonce: b64u(nonce),
  };
  const body = parseMetaBody(input.update, header.author);
  if (!body) invalid("Unknown metadata field");
  const headerBytes = canonicalBytes(header);
  const ct = xchacha20poly1305Seal(input.key.key, nonce, canonicalBytes(body), headerBytes);
  const sig = ed25519Sign(input.author.signingSeed, sha256(headerBytes, ct));
  const envelope: MetaEnvelope = { ...header, ct: b64u(ct), sig: b64u(sig) };
  if (envelopeBytes(envelope) > MAX_ENVELOPE_BYTES) throw new ProtocolError("too_large", "Metadata envelope exceeds its limit");
  return envelope;
}

/** Authenticate before consulting the thread key. The resolver must use the verified active client list. */
export function authenticateMeta(raw: unknown, ctx: {
  thread: string; activeClientKey(author: string): Uint8Array;
}): { envelope: MetaEnvelope; open(key: Uint8Array): MetaUpdate | null } {
  const envelope = Object.freeze(parseMetaEnvelope(raw));
  if (envelope.thread !== ctx.thread) throw new ProtocolError("wrong_thread", "Metadata belongs to another thread");
  const sign = ctx.activeClientKey(envelope.author);
  const { ct: _ct, sig: _sig, ...header } = envelope;
  const headerBytes = canonicalBytes(header);
  const cipher = fromB64u(envelope.ct);
  if (!ed25519Verify(sign, sha256(headerBytes, cipher), fromB64u(envelope.sig))) {
    throw new ProtocolError("bad_signature", "Metadata signature does not verify");
  }
  return {
    envelope,
    open(key) {
      let plain: Uint8Array;
      try {
        plain = xchacha20poly1305Open(key, fromB64u(envelope.nonce), cipher, headerBytes);
      } catch {
        throw new ProtocolError("decrypt_failed", "Metadata does not decrypt");
      }
      let body: unknown;
      try {
        const text = decoder.decode(plain);
        body = JSON.parse(text);
        if (canonicalize(body) !== text) invalid("Metadata body must be canonical JSON");
      } catch {
        invalid("Metadata body must be canonical UTF-8 JSON");
      }
      return parseMetaBody(body, header.author);
    },
  };
}
