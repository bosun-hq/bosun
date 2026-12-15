// Frames (§4): ephemeral, never persisted, but signed by their author like records, so a device that only holds the
// thread key cannot inject streaming output. Readers check who may send which kind (see @bosun/identity openThreadFrame).
import { canonicalBytes, ed25519Sign, ed25519Verify, sha256, xchacha20poly1305Open, xchacha20poly1305Seal } from "@bosun/crypto";
import { b64u, canonicalBase64urlByteLength, fromB64u } from "./b64.ts";
import { PROTOCOL_VERSION, type FrameEnvelope } from "./types.ts";
import { ProtocolError, WIDTH } from "./validate.ts";

const utf8Decoder = new TextDecoder();

export const FRAME_FIELDS: ReadonlySet<string> = new Set(["v", "t", "thread", "author", "key", "nonce", "ct", "sig"]);
const ID = /^[A-Za-z0-9_.:-]{1,128}$/;
const MAX_CT = 1024 * 1024;
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function bin(o: Record<string, unknown>, k: string, exact?: number): string {
  const v = o[k];
  if (typeof v !== "string" || v.length === 0) throw new ProtocolError("invalid", `field ${k} must be base64url`);
  const n = canonicalBase64urlByteLength(v);
  if (n < 0) throw new ProtocolError("invalid", `field ${k} must be canonical base64url`);
  if (exact !== undefined ? n !== exact : n < WIDTH.tag || n > MAX_CT) throw new ProtocolError("invalid", `field ${k} has the wrong length`);
  return v;
}
function id(o: Record<string, unknown>, k: string): string {
  const v = o[k];
  if (typeof v !== "string" || !ID.test(v)) throw new ProtocolError("invalid", `field ${k} must be an id`);
  return v;
}

/** Closed v0 frame envelope (§2, §4). */
export function parseFrameEnvelope(value: unknown): FrameEnvelope {
  if (!isObj(value)) throw new ProtocolError("invalid", "frame must be an object");
  if (value.v !== 0) throw new ProtocolError("unsupported_version", `unsupported protocol version ${String(value.v)}`);
  if (value.t !== "frm") throw new ProtocolError("invalid", "t must be frm");
  for (const k of Object.keys(value)) if (!FRAME_FIELDS.has(k)) throw new ProtocolError("invalid", `unknown envelope field ${k}`);
  return {
    v: 0, t: "frm", thread: id(value, "thread"), author: id(value, "author"), key: id(value, "key"),
    nonce: bin(value, "nonce", WIDTH.nonce), ct: bin(value, "ct"), sig: bin(value, "sig", WIDTH.sig),
  };
}

export const FRAME_FRESHNESS_MS = 120_000;
export const FRAME_FUTURE_MS = 30_000;
export const FRAME_BOOT_LIMIT = 16;
export type FramePayload = { kind: string; [field: string]: unknown };
export type FrameBody = FramePayload & { at: number; fctr: { boot: string; n: number } };

type FrameInput = {
  thread: string; key: { id: string; key: Uint8Array };
  author: { deviceId: string; signingSeed: Uint8Array }; nonce?: Uint8Array;
};

/** Keep one sender across relay reconnects. A new sender gets a fresh boot ID. */
export class FrameSender {
  private readonly boot = b64u(crypto.getRandomValues(new Uint8Array(16)));
  private readonly counters = new Map<string, number>();
  private lastAt = 0;

  constructor(private readonly now = Date.now) {}

  build(input: FrameInput & { body: FramePayload }): FrameEnvelope {
    const stream = JSON.stringify([input.author.deviceId, input.thread]);
    const n = this.counters.get(stream) ?? 0;
    if (!Number.isSafeInteger(n)) throw new ProtocolError("invalid", "frame counter exhausted");
    const at = Math.max(this.lastAt, this.now());
    const frame = buildFrame({ ...input, body: { ...input.body, at, fctr: { boot: this.boot, n } } });
    this.lastAt = at;
    this.counters.set(stream, n + 1);
    return frame;
  }
}

/** Seals and signs a frame, including freshness and counter inside the ciphertext. */
export function buildFrame(input: FrameInput & { body: FrameBody }): FrameEnvelope {
  const nonce = input.nonce ?? crypto.getRandomValues(new Uint8Array(24));
  const header = { v: PROTOCOL_VERSION, t: "frm" as const, thread: input.thread, author: input.author.deviceId, key: input.key.id, nonce: b64u(nonce) };
  const headerBytes = canonicalBytes(header);
  const ct = xchacha20poly1305Seal(input.key.key, nonce, canonicalBytes(input.body), headerBytes);
  return { ...header, ct: b64u(ct), sig: b64u(ed25519Sign(input.author.signingSeed, sha256(headerBytes, ct))) };
}

export interface OpenedFrame { envelope: FrameEnvelope; body: FrameBody }

/** Verifies thread, author and signature (over sha256(JCS(header) || ct)), then decrypts under `frameKeys(key)`. */
export function openFrame(raw: unknown, ctx: {
  thread: string; author: { deviceId: string; publicKey: Uint8Array }; frameKeys: (keyId: string) => Uint8Array | undefined;
}): OpenedFrame {
  return openParsedFrame(parseFrameEnvelope(raw), ctx);
}

/** Opens an already-validated FrameEnvelope without re-running parseFrameEnvelope. */
export function openParsedFrame(env: FrameEnvelope, ctx: {
  thread: string; author: { deviceId: string; publicKey: Uint8Array }; frameKeys: (keyId: string) => Uint8Array | undefined;
}): OpenedFrame {
  if (env.thread !== ctx.thread) throw new ProtocolError("wrong_thread", `frame belongs to ${env.thread}`);
  if (env.author !== ctx.author.deviceId) throw new ProtocolError("wrong_author", `frame author is ${env.author}`);
  const { ct: _ct, sig: _sig, ...header } = env;
  const headerBytes = canonicalBytes(header);
  const ct = fromB64u(env.ct);
  if (!ed25519Verify(ctx.author.publicKey, sha256(headerBytes, ct), fromB64u(env.sig))) throw new ProtocolError("bad_signature", "frame signature does not verify");
  const key = ctx.frameKeys(env.key);
  if (!key) throw new ProtocolError("missing_key", `no current key ${env.key} for frames`);
  let plain: Uint8Array;
  try { plain = xchacha20poly1305Open(key, fromB64u(env.nonce), ct, headerBytes); } catch { throw new ProtocolError("decrypt_failed", "frame does not decrypt"); }
  let body: unknown;
  try { body = JSON.parse(utf8Decoder.decode(plain)); } catch { throw new ProtocolError("invalid", "frame body is not JSON"); }
  if (!isObj(body) || typeof body.kind !== "string") throw new ProtocolError("invalid", "frame body needs kind");
  const { kind, at, fctr } = body;
  if (typeof at !== "number" || !Number.isSafeInteger(at) || at < 0 ||
      !isObj(fctr) || Object.keys(fctr).length !== 2 ||
      typeof fctr.n !== "number" || !Number.isSafeInteger(fctr.n) || fctr.n < 0) {
    throw new ProtocolError("invalid", "frame body needs a timestamp and counter");
  }
  const boot = bin(fctr, "boot", 16);
  return { envelope: env, body: { ...body, kind, at, fctr: { boot, n: fctr.n } } };
}
