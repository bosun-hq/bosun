// Validation helpers for the identity wire objects (§11). Same rules as the v0 envelopes (§2): closed field sets,
// canonical unpadded base64url with exact widths, safe non-negative integers. Every network entry point uses them.
import { canonicalBytes, ed25519Sign, ed25519Verify, sha256 } from "@bosun/crypto";
import { canonicalBase64urlByteLength, fromB64u, ProtocolError } from "@bosun/protocol";

const utf8Decoder = new TextDecoder();

export const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
export const fail = (message: string, code = "invalid"): never => { throw new ProtocolError(code, message); };

const MAX_CT = 1024 * 1024;
const ID = /^[A-Za-z0-9_.:-]{1,128}$/;

/** Checks `v`, `t` and that the object has exactly the allowed fields (closed envelope, §2). */
export function closed(value: unknown, t: string, allowed: readonly string[]): Record<string, unknown> {
  if (!isObj(value)) return fail(`${t} must be an object`);
  if (value.v !== 0) throw new ProtocolError("unsupported_version", `unsupported protocol version ${String(value.v)}`);
  if (value.t !== t) fail(`t must be ${t}`);
  for (const k of Object.keys(value)) if (!allowed.includes(k)) fail(`unknown ${t} field ${k}`);
  for (const k of allowed) if (!(k in value)) fail(`${t} is missing ${k}`);
  return value;
}

export function str(o: Record<string, unknown>, k: string, test: (v: unknown) => boolean = (v) => typeof v === "string" && ID.test(v)): string {
  const v = o[k];
  if (typeof v !== "string" || !test(v)) fail(`field ${k} is malformed`);
  return v as string;
}

export function int(o: Record<string, unknown>, k: string, min = 0): number {
  const v = o[k];
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v < min) fail(`field ${k} must be an integer >= ${min}`);
  return v as number;
}

/** Canonical base64url of exactly `width` bytes, or at least `min` (and at most 1 MiB) bytes. */
export function bin(o: Record<string, unknown>, k: string, size: { exact: number } | { min: number }): string {
  const v = o[k];
  if (typeof v !== "string" || v.length === 0) return fail(`field ${k} must be base64url`);
  const n = canonicalBase64urlByteLength(v);
  if (n < 0) fail(`field ${k} must be canonical base64url`);
  if ("exact" in size ? n !== size.exact : n < size.min || n > MAX_CT) fail(`field ${k} has the wrong length`);
  return v;
}

/** sha256(JCS(header) || ct) — the digest every signed envelope signs (§3.1, §5.1, §11). */
export const signingDigest = (header: unknown, ct?: Uint8Array): Uint8Array =>
  ct ? sha256(canonicalBytes(header), ct) : sha256(canonicalBytes(header));

export const sign = (seed: Uint8Array, header: unknown, ct?: Uint8Array): Uint8Array => ed25519Sign(seed, signingDigest(header, ct));
export const verify = (publicKey: Uint8Array, header: unknown, sig: string, ct?: Uint8Array): boolean =>
  ed25519Verify(publicKey, signingDigest(header, ct), fromB64u(sig));

export function without<T extends object, K extends keyof T & string>(o: T, ...keys: K[]): Omit<T, K> {
  const copy: Record<string, unknown> = { ...(o as Record<string, unknown>) };
  for (const k of keys) delete copy[k];
  return copy as Omit<T, K>;
}

export const randomBytes = (n: number): Uint8Array => crypto.getRandomValues(new Uint8Array(n));

export function parseJson(bytes: Uint8Array, what: string): unknown {
  try { return JSON.parse(utf8Decoder.decode(bytes)); } catch { return fail(`${what} is not JSON`); }
}

/** Constant-time comparison of two byte strings. */
export function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a[i]! ^ b[i]!;
  return d === 0;
}
