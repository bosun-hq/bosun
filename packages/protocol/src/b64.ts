// Canonical, unpadded base64url (protocol §2).
// Fast native Buffer path on Bun/Node; zero-regex lookup-table path on QuickJS.

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
const DECODE = new Int8Array(128).fill(-1);
for (let i = 0; i < ALPHABET.length; i++) DECODE[ALPHABET.charCodeAt(i)] = i;

type NodeBufferCtor = {
  from(input: ArrayBufferLike, byteOffset: number, byteLength: number): { toString(encoding: string): string };
  from(input: string, encoding: string): Uint8Array;
};

const NodeBuffer: NodeBufferCtor | null = (() => {
  const buf = (globalThis as { Buffer?: NodeBufferCtor }).Buffer;
  if (typeof buf?.from !== "function") return null;
  // Feature-test "base64url": NSH QuickJS (LLRT) installs globalThis.Buffer without base64url support.
  try {
    const sample = new Uint8Array([0xfb, 0xff]);
    const enc = buf.from(sample.buffer, 0, 2).toString("base64url");
    if (enc !== "-_8") return null;
    const dec = buf.from("-_8", "base64url");
    if (dec.length !== 2 || dec[0] !== 0xfb || dec[1] !== 0xff) return null;
    return buf;
  } catch {
    return null;
  }
})();

/**
 * Validates canonical unpadded base64url in O(N) without allocating any buffer.
 * Returns the exact decoded byte length, or -1 if `text` is invalid or non-canonical.
 */
export function canonicalBase64urlByteLength(text: string): number {
  const len = text.length;
  const rem = len & 3;
  if (rem === 1) return -1;
  for (let i = 0; i < len; i++) {
    const code = text.charCodeAt(i);
    if (code >= 128 || DECODE[code]! < 0) return -1;
  }
  if (rem === 2) {
    // 12 bits encode 1 byte (8 bits) + 4 trailing bits that must all be 0.
    if ((DECODE[text.charCodeAt(len - 1)]! & 0x0f) !== 0) return -1;
    return ((len >> 2) * 3) + 1;
  }
  if (rem === 3) {
    // 18 bits encode 2 bytes (16 bits) + 2 trailing bits that must all be 0.
    if ((DECODE[text.charCodeAt(len - 1)]! & 0x03) !== 0) return -1;
    return ((len >> 2) * 3) + 2;
  }
  return (len >> 2) * 3;
}

export function b64u(bytes: Uint8Array): string {
  if (bytes.byteLength === 0) return "";
  if (NodeBuffer) {
    return NodeBuffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64url");
  }
  const len = bytes.length;
  const chunks: string[] = [];
  let out = "";
  let i = 0;
  for (; i + 2 < len; i += 3) {
    const n = (bytes[i]! << 16) | (bytes[i + 1]! << 8) | bytes[i + 2]!;
    out += ALPHABET[(n >>> 18) & 63]! + ALPHABET[(n >>> 12) & 63]! + ALPHABET[(n >>> 6) & 63]! + ALPHABET[n & 63]!;
    if (out.length >= 16384) {
      chunks.push(out);
      out = "";
    }
  }
  if (i < len) {
    const a = bytes[i]!;
    if (i + 1 < len) {
      const b = bytes[i + 1]!;
      out += ALPHABET[a >>> 2]! + ALPHABET[((a & 3) << 4) | (b >>> 4)]! + ALPHABET[(b & 15) << 2]!;
    } else {
      out += ALPHABET[a >>> 2]! + ALPHABET[(a & 3) << 4]!;
    }
  }
  if (chunks.length === 0) return out;
  if (out) chunks.push(out);
  return chunks.join("");
}

export function fromB64u(text: string): Uint8Array {
  const outLen = canonicalBase64urlByteLength(text);
  if (outLen < 0) throw new TypeError("non-canonical base64url");
  if (outLen === 0) return new Uint8Array(0);
  if (NodeBuffer) {
    const buf = NodeBuffer.from(text, "base64url");
    // Avoid retaining Node/Bun's shared 8 KiB Buffer slab for small keys/hashes.
    return buf.byteLength < buf.buffer.byteLength
      ? new Uint8Array(buf)
      : new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  }
  const out = new Uint8Array(outLen);
  const len = text.length;
  const fullEnd = len & ~3;
  let o = 0;
  for (let i = 0; i < fullEnd; i += 4) {
    const n = (DECODE[text.charCodeAt(i)]! << 18)
      | (DECODE[text.charCodeAt(i + 1)]! << 12)
      | (DECODE[text.charCodeAt(i + 2)]! << 6)
      | DECODE[text.charCodeAt(i + 3)]!;
    out[o++] = (n >>> 16) & 0xff;
    out[o++] = (n >>> 8) & 0xff;
    out[o++] = n & 0xff;
  }
  const rem = len - fullEnd;
  if (rem === 2) {
    const n = (DECODE[text.charCodeAt(fullEnd)]! << 6) | DECODE[text.charCodeAt(fullEnd + 1)]!;
    out[o] = (n >>> 4) & 0xff;
  } else if (rem === 3) {
    const n = (DECODE[text.charCodeAt(fullEnd)]! << 12)
      | (DECODE[text.charCodeAt(fullEnd + 1)]! << 6)
      | DECODE[text.charCodeAt(fullEnd + 2)]!;
    out[o++] = (n >>> 10) & 0xff;
    out[o] = (n >>> 2) & 0xff;
  }
  return out;
}
