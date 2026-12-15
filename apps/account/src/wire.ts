// Validation of the authenticated envelopes the relay stores or forwards (AGENTS.md rule 1, protocol §2–§6).
// v0 authenticated envelopes (`rec`, `frm`, `cmd`, `meta`) are closed: exactly the enumerated fields. The
// relay rejects, never strips, an envelope with an unknown top-level field or a malformed field (`invalid`),
// and stores and forwards an accepted envelope unchanged (the exact text the sender sent), so writer, relay
// and readers always hash, sign and verify the same bytes.
//
// Record, frame and meta envelope schemas are shared with the endpoints.
import { parseDeviceEntry, parseDiscovery, parseGrant, type DeviceEntry, type DiscoveryEnvelope, type GrantEnvelope } from "@bosun/identity";
import {
  canonicalBase64urlByteLength, MAX_DIRECT_BYTES, parseFrameEnvelope, parseMetaEnvelope, parseRecordEnvelope, ProtocolError, WIDTH,
  type CommandEnvelope, type FrameEnvelope, type MetaEnvelope, type RecordEnvelope,
} from "@bosun/protocol";

const ID = /^[A-Za-z0-9_.:-]{1,128}$/;
const MAX_CT = 16 * 1024 * 1024;
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const fail = (msg: string): never => { throw new ProtocolError("invalid", msg); };

function id(o: Record<string, unknown>, k: string): string {
  const v = o[k];
  return typeof v === "string" && ID.test(v) ? v : fail(`field ${k} must be an id`);
}

/** Canonical unpadded base64url; `exact` = decoded byte length, otherwise `min` bytes. */
function bin(o: Record<string, unknown>, k: string, size: { exact?: number; min?: number }): string {
  const v = o[k];
  if (typeof v !== "string" || v.length === 0) return fail(`field ${k} must be base64url`);
  const n = canonicalBase64urlByteLength(v);
  if (n < 0) fail(`field ${k} must be canonical base64url`);
  if (size.exact !== undefined && n !== size.exact) fail(`field ${k} must be ${size.exact} bytes`);
  if (size.min !== undefined && (n < size.min || n > MAX_CT)) fail(`field ${k} must be ${size.min}..${MAX_CT} bytes`);
  return v;
}

/** Checks `v`, `t` and that the envelope has no field outside `fields` (closed envelope, §2). */
function open(value: unknown, t: string, fields: readonly string[]): Record<string, unknown> {
  if (!isObj(value)) return fail("envelope must be an object");
  if (value.v !== 0) throw new ProtocolError("unsupported_version", `unsupported protocol version ${String(value.v)}`);
  if (value.t !== t) fail(`t must be ${t}`);
  for (const k of Object.keys(value)) if (!fields.includes(k)) fail(`unknown envelope field ${k}`);
  return value;
}

const SIG = { exact: WIDTH.sig };
const CT = { min: WIDTH.tag };

export const parseRecord = (value: unknown): RecordEnvelope => parseRecordEnvelope(value);

/** §5.1 command. The sealed box derives its own nonce, so `nonce` is only checked for encoding. */
export function parseCommand(value: unknown): CommandEnvelope {
  const o = open(value, "cmd", ["v", "t", "to", "from", "id", "nonce", "ct", "sig"]);
  return { v: 0, t: "cmd", to: id(o, "to"), from: id(o, "from"), id: id(o, "id"), nonce: bin(o, "nonce", {}), ct: bin(o, "ct", CT), sig: bin(o, "sig", SIG) };
}

/** §6 meta. */
export const parseMeta = (value: unknown): MetaEnvelope => parseMetaEnvelope(value);

/** §4 frame (signed by its author; readers verify the signature, the relay checks the closed shape). */
export const parseFrame = (value: unknown): FrameEnvelope => parseFrameEnvelope(value);

/** §11.2 device list entry, §11.5 discovery record, §11.3 key grant: parsers shared with clients (@bosun/identity). */
export const parseDevice = (value: unknown): DeviceEntry => parseDeviceEntry(value);
export const parseDisc = (value: unknown): DiscoveryEnvelope => parseDiscovery(value);
export const parseGrantEnv = (value: unknown): GrantEnvelope => parseGrant(value);

/**
 * Validates an authenticated envelope and returns it with the exact text to store and forward unchanged.
 * The text must equal the compact serialization of the parsed object in the sender's key order (all field
 * names are non-index keys, so JSON.parse/JSON.stringify keep source order). This rejects whitespace,
 * escapes, non-shortest numbers and duplicate keys; a duplicate key matters most, because JSON.parse keeps
 * the last value, so the earlier one would never be validated but would still be stored and forwarded.
 */
export function validated<T>(text: string, value: unknown, parse: (v: unknown) => T): { env: T; text: string } {
  const env = parse(value);
  if (JSON.stringify(value) !== text) fail("envelope must be compact JSON without duplicate keys or escapes");
  return { env, text };
}

/** Re-validates stored text (schema migration): the same rules as on the wire. */
export function validText<T>(text: string, parse: (v: unknown) => T): T | undefined {
  try { return validated(text, JSON.parse(text), parse).env; } catch { return undefined; }
}

export function isId(v: unknown): v is string { return typeof v === "string" && ID.test(v); }

export const errorCode = (e: unknown): string => (e instanceof ProtocolError ? e.code : "invalid");

/** A pressure result has already accepted the frame into the socket's bounded queue. */
export function forwardDirect(pendingBytes: number, messageBytes: number, send: () => "ok" | "pressure" | "dropped"): boolean {
  return pendingBytes + messageBytes <= 2 * MAX_DIRECT_BYTES && send() !== "dropped";
}
