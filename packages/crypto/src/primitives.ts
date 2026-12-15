import { chacha20poly1305, xchacha20poly1305 } from "@noble/ciphers/chacha.js";
import { ed25519, x25519 } from "@noble/curves/ed25519.js";
import { argon2idAsync } from "@noble/hashes/argon2.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { hmac } from "@noble/hashes/hmac.js";
import { sha256 as nobleSha256 } from "@noble/hashes/sha2.js";

/** Native Rust (NSH QuickJS) or platform crypto acceleration hooks. */
export interface NativeCryptoBackend {
  ed25519PublicKey(seed: Uint8Array): Uint8Array;
  ed25519Sign(seed: Uint8Array, message: Uint8Array): Uint8Array;
  ed25519Verify(publicKey: Uint8Array, message: Uint8Array, signature: Uint8Array): boolean;
  x25519PublicKey(secretKey: Uint8Array): Uint8Array;
  x25519SharedSecret(secretKey: Uint8Array, peerPublicKey: Uint8Array): Uint8Array;
  xchacha20poly1305Seal(key: Uint8Array, nonce: Uint8Array, plaintext: Uint8Array, aad?: Uint8Array | null): Uint8Array;
  xchacha20poly1305Open(key: Uint8Array, nonce: Uint8Array, ciphertext: Uint8Array, aad?: Uint8Array | null): Uint8Array;
  chacha20poly1305Seal(key: Uint8Array, nonce: Uint8Array, plaintext: Uint8Array, aad: Uint8Array): Uint8Array;
  sha256(data: Uint8Array): Uint8Array;
  hmacSha256(key: Uint8Array, message: Uint8Array): Uint8Array;
  hkdfSha256(ikm: Uint8Array, salt: Uint8Array, info: Uint8Array, length: number): Uint8Array;
  sealBox?(recipientPublicKey: Uint8Array, plaintext: Uint8Array): Uint8Array;
  openSealedBox?(recipientSecretKey: Uint8Array, sealed: Uint8Array): Uint8Array;
  clearCaches?(): void;
}

let nativeBackend: NativeCryptoBackend | null = null;

/** Registers a native crypto backend (e.g., `bosun/native` Rust extension on NSH QuickJS). */
export function registerNativeCrypto(backend: NativeCryptoBackend | null): void {
  nativeBackend = backend;
}

export function getNativeCrypto(): NativeCryptoBackend | null {
  return nativeBackend;
}

// ---------------------------------------------------------------------------
// Bun / Node native BoringSSL acceleration (loaded dynamically so QuickJS
// bundles never reference `node:crypto` at compile time).
// ---------------------------------------------------------------------------

type NodeKeyObject = { export(opts: { format: "der"; type: "spki" }): Uint8Array };
type NodeCryptoLike = {
  createHash(alg: string): { update(data: Uint8Array): unknown; digest(): Uint8Array };
  createHmac(alg: string, key: Uint8Array): { update(data: Uint8Array): unknown; digest(): Uint8Array };
  hkdfSync(digest: string, ikm: Uint8Array, salt: Uint8Array, info: Uint8Array, keylen: number): ArrayBuffer;
  createPrivateKey(input: { key: Uint8Array; format: "der"; type: "pkcs8" }): NodeKeyObject;
  createPublicKey(input: { key: Uint8Array; format: "der"; type: "spki" } | NodeKeyObject): NodeKeyObject;
  sign(algorithm: null, data: Uint8Array, key: NodeKeyObject): Uint8Array;
  verify(algorithm: null, data: Uint8Array, key: NodeKeyObject, signature: Uint8Array): boolean;
  diffieHellman(opts: { privateKey: NodeKeyObject; publicKey: NodeKeyObject }): Uint8Array;
};

type BunCryptoHasherCtor = new (alg: string, key?: Uint8Array) => {
  update(data: Uint8Array): unknown;
  digest(): Uint8Array;
};

const g = globalThis as Record<string, unknown>;
const bunGlobal = g.Bun as { CryptoHasher?: BunCryptoHasherCtor } | undefined;
const BunHasher: BunCryptoHasherCtor | null = typeof bunGlobal?.CryptoHasher === "function" ? bunGlobal.CryptoHasher : null;

const nodeCrypto: NodeCryptoLike | null = (() => {
  try {
    const proc = g.process as { getBuiltinModule?: (id: string) => unknown } | undefined;
    if (typeof proc?.getBuiltinModule === "function") {
      const mod = proc.getBuiltinModule("node:crypto") as NodeCryptoLike | undefined;
      if (mod && typeof mod.verify === "function" && typeof mod.diffieHellman === "function") {
        return mod;
      }
    }
  } catch {
    // Non-Node/Bun runtime (e.g. NSH QuickJS).
  }
  return null;
})();

const ED25519_PKCS8_PREFIX = new Uint8Array([0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20]);
const ED25519_SPKI_PREFIX = new Uint8Array([0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00]);
const X25519_PKCS8_PREFIX = new Uint8Array([0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x6e, 0x04, 0x22, 0x04, 0x20]);
const X25519_SPKI_PREFIX = new Uint8Array([0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x6e, 0x03, 0x21, 0x00]);

// The 8 small-order Ed25519 points (canonical y-coordinates, sign bit cleared).
// Rejecting these alongside BoringSSL's cofactorless verification matches RFC 8032 / zip215: false.
const ED25519_SMALL_ORDER_Y: readonly Uint8Array[] = [
  new Uint8Array([0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]),
  new Uint8Array([0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]),
  new Uint8Array([0x26, 0xe8, 0x95, 0x8f, 0xc2, 0xb2, 0x27, 0xb0, 0x45, 0xc3, 0xf4, 0x89, 0xf2, 0xef, 0x98, 0xf0, 0xd5, 0xdf, 0xac, 0x05, 0xd3, 0xc6, 0x33, 0x39, 0xb1, 0x38, 0x02, 0x88, 0x6d, 0x53, 0xfc, 0x05]),
  new Uint8Array([0xc7, 0x17, 0x6a, 0x70, 0x3d, 0x4d, 0xd8, 0x4f, 0xba, 0x3c, 0x0b, 0x76, 0x0d, 0x10, 0x67, 0x0f, 0x2a, 0x20, 0x53, 0xfa, 0x2c, 0x39, 0xcc, 0xc6, 0x4e, 0xc7, 0xfd, 0x77, 0x92, 0xac, 0x03, 0x7a]),
  new Uint8Array([0xec, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x7f]),
];

// Reject non-canonical Ed25519 field elements y >= p = 2^255 - 19 (little-endian, sign bit masked).
// BoringSSL/OpenSSL ED25519_verify reduces y >= p mod p, which would accept p+1 ≡ 1 (identity).
function isNonCanonicalEd25519Point(bytes: Uint8Array): boolean {
  if ((bytes[31]! & 0x7f) !== 0x7f || bytes[0]! < 0xed) return false;
  for (let i = 1; i < 31; i++) {
    if (bytes[i] !== 0xff) return false;
  }
  return true;
}

function isSmallOrderEd25519Point(bytes: Uint8Array): boolean {
  const b0 = bytes[0];
  if (b0 !== 0x00 && b0 !== 0x01 && b0 !== 0x26 && b0 !== 0xc7 && b0 !== 0xec) return false;
  for (let p = 0; p < ED25519_SMALL_ORDER_Y.length; p++) {
    const target = ED25519_SMALL_ORDER_Y[p]!;
    if (target[0] !== b0) continue;
    let match = true;
    for (let i = 1; i < 31; i++) {
      if (bytes[i] !== target[i]) { match = false; break; }
    }
    if (match && (bytes[31]! & 0x7f) === target[31]) return true;
  }
  return false;
}

const KEY_CACHE_MAX = 256;
const edPubCache = new Map<string, NodeKeyObject | null>();
// Keyed by SHA-256(seed) (never raw plaintext seed hex); cleared on sign-out via clearCryptoCaches().
const edPrivCache = new Map<string, NodeKeyObject>();
const xPubCache = new Map<string, NodeKeyObject>();

/** Clears cached KeyObject handles (call on account sign-out / device reset). */
export function clearCryptoCaches(): void {
  edPrivCache.clear();
  edPubCache.clear();
  xPubCache.clear();
  nativeBackend?.clearCaches?.();
}

function keyHex32(bytes: Uint8Array): string {
  // Fast 32-byte key cache string via 4-byte uint32 hex chunks (no per-byte alloc).
  let out = "";
  for (let i = 0; i < 32; i++) {
    const b = bytes[i]!;
    out += (b < 16 ? "0" : "") + b.toString(16);
  }
  return out;
}

function wrapDer(prefix: Uint8Array, body: Uint8Array): Uint8Array {
  const buf = new Uint8Array(prefix.length + body.length);
  buf.set(prefix, 0);
  buf.set(body, prefix.length);
  return buf;
}

function cachePut<V>(cache: Map<string, V>, k: string, v: V): V {
  if (cache.size >= KEY_CACHE_MAX) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(k, v);
  return v;
}

function getEd25519PubKeyObj(publicKey: Uint8Array): NodeKeyObject | null {
  const k = keyHex32(publicKey);
  const cached = edPubCache.get(k);
  if (cached !== undefined) return cached;
  if (isNonCanonicalEd25519Point(publicKey) || isSmallOrderEd25519Point(publicKey)) {
    return cachePut(edPubCache, k, null);
  }
  try {
    const obj = nodeCrypto!.createPublicKey({ key: wrapDer(ED25519_SPKI_PREFIX, publicKey), format: "der", type: "spki" });
    return cachePut(edPubCache, k, obj);
  } catch {
    return cachePut(edPubCache, k, null);
  }
}

function getEd25519PrivKeyObj(seed: Uint8Array): NodeKeyObject {
  const k = keyHex32(sha256(seed));
  const cached = edPrivCache.get(k);
  if (cached) return cached;
  const der = wrapDer(ED25519_PKCS8_PREFIX, seed);
  try {
    const obj = nodeCrypto!.createPrivateKey({ key: der, format: "der", type: "pkcs8" });
    return cachePut(edPrivCache, k, obj);
  } finally {
    der.fill(0);
  }
}

function createX25519PrivKeyObj(secret: Uint8Array): NodeKeyObject {
  // Never cache X25519 private keys so ephemeral sealed-box and recovery secrets can be zeroized.
  const der = wrapDer(X25519_PKCS8_PREFIX, secret);
  try {
    return nodeCrypto!.createPrivateKey({ key: der, format: "der", type: "pkcs8" });
  } finally {
    der.fill(0);
  }
}

function getX25519PubKeyObj(pub: Uint8Array): NodeKeyObject {
  const k = keyHex32(pub);
  const cached = xPubCache.get(k);
  if (cached) return cached;
  const obj = nodeCrypto!.createPublicKey({ key: wrapDer(X25519_SPKI_PREFIX, pub), format: "der", type: "spki" });
  return cachePut(xPubCache, k, obj);
}

function asUint8Array(buf: Uint8Array): Uint8Array {
  if (buf.constructor === Uint8Array) return buf;
  return buf.byteLength < buf.buffer.byteLength
    ? new Uint8Array(buf)
    : new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
}

export function x25519PublicKey(secretKey: Uint8Array): Uint8Array {
  if (nativeBackend) return nativeBackend.x25519PublicKey(secretKey);
  if (nodeCrypto && secretKey.length === 32) {
    const priv = createX25519PrivKeyObj(secretKey);
    const spki = nodeCrypto.createPublicKey(priv).export({ format: "der", type: "spki" });
    return new Uint8Array(spki.buffer, spki.byteOffset + spki.byteLength - 32, 32).slice();
  }
  return x25519.getPublicKey(secretKey);
}

/** Raw RFC 7748 shared secret. Derive application keys using a KDF. */
export function x25519SharedSecret(secretKey: Uint8Array, peerPublicKey: Uint8Array): Uint8Array {
  if (nativeBackend) return nativeBackend.x25519SharedSecret(secretKey, peerPublicKey);
  if (nodeCrypto && secretKey.length === 32 && peerPublicKey.length === 32) {
    const out = asUint8Array(nodeCrypto.diffieHellman({
      privateKey: createX25519PrivKeyObj(secretKey),
      publicKey: getX25519PubKeyObj(peerPublicKey),
    }));
    let acc = 0;
    for (let i = 0; i < out.length; i++) acc |= out[i]!;
    if (acc === 0) throw new Error("Invalid X25519 shared secret");
    return out;
  }
  return x25519.getSharedSecret(secretKey, peerPublicKey);
}

/** The signing key input is a 32-byte Ed25519 seed. */
export function ed25519PublicKey(seed: Uint8Array): Uint8Array {
  if (nativeBackend) return nativeBackend.ed25519PublicKey(seed);
  if (nodeCrypto && seed.length === 32) {
    const priv = getEd25519PrivKeyObj(seed);
    const spki = nodeCrypto.createPublicKey(priv).export({ format: "der", type: "spki" });
    return new Uint8Array(spki.buffer, spki.byteOffset + spki.byteLength - 32, 32).slice();
  }
  return ed25519.getPublicKey(seed);
}

export function ed25519Sign(seed: Uint8Array, message: Uint8Array): Uint8Array {
  if (nativeBackend) return nativeBackend.ed25519Sign(seed, message);
  if (nodeCrypto && seed.length === 32) {
    return asUint8Array(nodeCrypto.sign(null, message, getEd25519PrivKeyObj(seed)));
  }
  return ed25519.sign(message, seed);
}

export function ed25519Verify(publicKey: Uint8Array, message: Uint8Array, signature: Uint8Array): boolean {
  if (publicKey.length !== 32 || signature.length !== 64) return false;
  // Enforce uniform strict RFC 8032 / ed25519-dalek verify_strict rules across all runtimes:
  // reject non-canonical y >= p and small-order points for both publicKey (A) and signature[0..32] (R).
  if (
    isNonCanonicalEd25519Point(publicKey) ||
    isSmallOrderEd25519Point(publicKey) ||
    isNonCanonicalEd25519Point(signature) ||
    isSmallOrderEd25519Point(signature)
  ) {
    return false;
  }
  if (nativeBackend) return nativeBackend.ed25519Verify(publicKey, message, signature);
  if (nodeCrypto) {
    const pubObj = getEd25519PubKeyObj(publicKey);
    if (!pubObj) return false;
    try {
      return nodeCrypto.verify(null, message, pubObj, signature);
    } catch {
      return false;
    }
  }
  return ed25519.verify(signature, message, publicKey, { zip215: false });
}

/** Seal with a 32-byte key and a fresh 24-byte nonce. Returns ciphertext || tag. */
export function xchacha20poly1305Seal(
  key: Uint8Array, nonce: Uint8Array, plaintext: Uint8Array, aad?: Uint8Array,
): Uint8Array {
  if (nativeBackend) return nativeBackend.xchacha20poly1305Seal(key, nonce, plaintext, aad ?? null);
  return xchacha20poly1305(key, nonce, aad).encrypt(plaintext);
}

/** Throws on authentication failure. */
export function xchacha20poly1305Open(
  key: Uint8Array, nonce: Uint8Array, ciphertext: Uint8Array, aad?: Uint8Array,
): Uint8Array {
  if (nativeBackend) return nativeBackend.xchacha20poly1305Open(key, nonce, ciphertext, aad ?? null);
  return xchacha20poly1305(key, nonce, aad).decrypt(ciphertext);
}

export function hkdfSha256(
  inputKeyMaterial: Uint8Array, salt: Uint8Array, info: Uint8Array, length: number,
): Uint8Array {
  if (nativeBackend) return nativeBackend.hkdfSha256(inputKeyMaterial, salt, info, length);
  if (nodeCrypto && typeof nodeCrypto.hkdfSync === "function") {
    return new Uint8Array(nodeCrypto.hkdfSync("sha256", inputKeyMaterial, salt, info, length));
  }
  return hkdf(nobleSha256, inputKeyMaterial, salt, info, length);
}

export function hmacSha256(key: Uint8Array, message: Uint8Array): Uint8Array {
  if (nativeBackend) return nativeBackend.hmacSha256(key, message);
  if (BunHasher) {
    const h = new BunHasher("sha256", key);
    h.update(message);
    return asUint8Array(h.digest());
  }
  if (nodeCrypto) {
    const h = nodeCrypto.createHmac("sha256", key);
    h.update(message);
    return asUint8Array(h.digest());
  }
  return hmac(nobleSha256, key, message);
}

export function sha256(...parts: Uint8Array[]): Uint8Array {
  if (nativeBackend) {
    if (parts.length === 1) return nativeBackend.sha256(parts[0]!);
    let total = 0;
    for (let i = 0; i < parts.length; i++) total += parts[i]!.byteLength;
    const joined = new Uint8Array(total);
    let offset = 0;
    for (let i = 0; i < parts.length; i++) {
      joined.set(parts[i]!, offset);
      offset += parts[i]!.byteLength;
    }
    return nativeBackend.sha256(joined);
  }
  if (BunHasher) {
    const hash = new BunHasher("sha256");
    for (let i = 0; i < parts.length; i++) hash.update(parts[i]!);
    return asUint8Array(hash.digest());
  }
  if (nodeCrypto) {
    const hash = nodeCrypto.createHash("sha256");
    for (let i = 0; i < parts.length; i++) hash.update(parts[i]!);
    return asUint8Array(hash.digest());
  }
  const hash = nobleSha256.create();
  for (const part of parts) hash.update(part);
  return hash.digest();
}

/** IETF ChaCha20-Poly1305, interoperable with CryptoKit's 12-byte-nonce ChaChaPoly. */
export function chacha20poly1305Seal(
  key: Uint8Array, nonce: Uint8Array, plaintext: Uint8Array, aad: Uint8Array,
): Uint8Array {
  if (nativeBackend) return nativeBackend.chacha20poly1305Seal(key, nonce, plaintext, aad);
  return chacha20poly1305(key, nonce, aad).encrypt(plaintext);
}

/** Memory-hard Argon2id KDF (RFC 9106) for zero-knowledge recovery passphrase wrapping. */
export function argon2idKey(
  passphrase: Uint8Array | string,
  salt: Uint8Array,
  opts: { m: number; t: number; p: number; dkLen?: number },
): Promise<Uint8Array> {
  if (salt.length < 16) throw new RangeError("Argon2id salt must be at least 16 bytes");
  const { m, t, p, dkLen = 32 } = opts;
  if (!Number.isSafeInteger(m) || m < 16_384 || m > 262_144) throw new RangeError("Argon2id memory cost out of bounds");
  if (!Number.isSafeInteger(t) || t < 2 || t > 10) throw new RangeError("Argon2id time cost out of bounds");
  if (!Number.isSafeInteger(p) || p < 1 || p > 4) throw new RangeError("Argon2id parallelism out of bounds");
  if (!Number.isSafeInteger(dkLen) || dkLen < 16 || dkLen > 64) throw new RangeError("Argon2id output length out of bounds");
  return argon2idAsync(passphrase, salt, { m, t, p, dkLen });
}
