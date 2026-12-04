import { hkdfSha256, sha256, xchacha20poly1305Open, xchacha20poly1305Seal } from "./primitives.ts";

const utf8 = (s: string) => new TextEncoder().encode(s);
const SALT = utf8("bosun/pair/v0");
const AAD = utf8("bosun/pair-msg/v0");
const MAX_COUNTER = 0xffff_ffff_ffff_ffffn;

function nonce(counter: bigint): Uint8Array {
  if (counter > MAX_COUNTER) throw new Error("pair channel counter exhausted");
  const n = new Uint8Array(24);
  new DataView(n.buffer).setBigUint64(16, counter);
  return n;
}

/** Ordered transport, with an independent key and counter in each direction (§11.8). */
export class PairChannel {
  private readonly sendKey: Uint8Array;
  private readonly receiveKey: Uint8Array;
  private sent = 0n;
  private received = 0n;
  private closed = false;

  constructor(isk: Uint8Array, role: "joiner" | "sponsor") {
    const js = hkdfSha256(isk, SALT, utf8("joiner-to-sponsor"), 32);
    const sj = hkdfSha256(isk, SALT, utf8("sponsor-to-joiner"), 32);
    [this.sendKey, this.receiveKey] = role === "joiner" ? [js, sj] : [sj, js];
  }

  seal(plaintext: Uint8Array): Uint8Array {
    if (this.closed) throw new Error("pair channel closed");
    return xchacha20poly1305Seal(this.sendKey, nonce(this.sent++), plaintext, AAD);
  }

  open(ciphertext: Uint8Array): Uint8Array {
    if (this.closed) throw new Error("pair channel closed");
    try {
      return xchacha20poly1305Open(this.receiveKey, nonce(this.received++), ciphertext, AAD);
    } catch (error) {
      this.close();
      throw error;
    }
  }

  close(): void {
    this.closed = true;
    this.sendKey.fill(0);
    this.receiveKey.fill(0);
  }
}

export const pairShareCommitment = (share: Uint8Array): Uint8Array => sha256(utf8("bosun/pair-commit/v0"), share);

export function pairSas(isk: Uint8Array): string {
  const bytes = hkdfSha256(isk, utf8("bosun/pair-sas/v0"), utf8("sas"), 4);
  const digits = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(0) % 1_000_000;
  bytes.fill(0);
  return String(digits).padStart(6, "0");
}
