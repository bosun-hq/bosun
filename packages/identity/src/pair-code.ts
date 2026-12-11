import { sha256 } from "@bosun/crypto";
import { b64u, fromB64u, isRelayLoopback } from "@bosun/protocol";
import words from "./bip39-english.json" with { type: "json" }; // BIP-39 English list (bitcoin/bips, MIT).
import { base32 } from "./ids.ts";
import { fail, randomBytes } from "./wire.ts";

export const PAIR_TTL_MS = 300_000;

export interface PairCode {
  relay: string;
  rv: Uint8Array;
  secret: Uint8Array;
  /** Issuer's Unix-millisecond deadline. Entered short and six-word codes do not carry it. */
  expiresAt?: number;
}

export function pairRelayUrl(relay: string): string {
  let url: URL;
  try { url = new URL(relay); } catch { return fail("invalid pairing relay URL"); }
  if (!/^wss?:$/.test(url.protocol) || url.username || url.password || url.hash || relay.trim() !== relay) {
    fail("invalid pairing relay URL");
  }
  return relay;
}

export function createQrCode(relay: string, expiresAt = Date.now() + PAIR_TTL_MS): PairCode & { expiresAt: number } {
  return { relay: pairRelayUrl(relay), rv: randomBytes(16), secret: randomBytes(32), expiresAt };
}

export function formatPairQr(code: PairCode & { expiresAt: number }): string {
  if (code.rv.length !== 16 || code.secret.length !== 32) fail("invalid QR pairing code");
  return `bosun://join?v=0&r=${encodeURIComponent(pairRelayUrl(code.relay))}&p=${b64u(code.rv)}&s=${b64u(code.secret)}&x=${Math.floor(code.expiresAt / 1000)}`;
}

export function parsePairQr(text: string, now = Date.now()): PairCode & { expiresAt: number } {
  let uri: URL;
  try { uri = new URL(text); } catch { return fail("invalid pairing URI"); }
  const params = uri.searchParams;
  const fields = ["v", "r", "p", "s", "x"];
  if (uri.protocol !== "bosun:" || uri.host !== "join" || uri.pathname || uri.username || uri.password || uri.hash ||
      params.size !== fields.length || fields.some((field) => params.getAll(field).length !== 1) || params.get("v") !== "0") {
    return fail("invalid pairing URI");
  }
  const relay = pairRelayUrl(params.get("r")!);
  const rv = fromB64u(params.get("p")!);
  const secret = fromB64u(params.get("s")!);
  const expiry = params.get("x")!;
  const expiresAt = Number(expiry) * 1000;
  if (rv.length !== 16 || secret.length !== 32 || !/^\d+$/.test(expiry) || !Number.isSafeInteger(expiresAt)) {
    return fail("invalid QR pairing code");
  }
  if (expiresAt <= now) return fail("pairing code expired", "expired");
  return { relay, rv, secret, expiresAt };
}

function defaultRelayForOrigin(origin: URL): string {
  const protocol = origin.protocol === "https:" ? "wss:" : "ws:";
  return `${protocol}//${origin.host}/ws`;
}

function validateMachinePairOrigin(origin: string): URL {
  let url: URL;
  try { url = new URL(origin); } catch { return fail("invalid machine pairing origin"); }
  const allowedProtocol = url.protocol === "https:" || (url.protocol === "http:" && isRelayLoopback(url.hostname));
  if (!allowedProtocol || url.username || url.password || url.search || url.hash ||
      (url.pathname !== "/" && url.pathname !== "") || origin.trim() !== origin) {
    return fail("invalid machine pairing origin");
  }
  return url;
}

/**
 * Formats a Universal Link QR URL for `bosun login`.
 * The 256-bit pairing secret stays exclusively in `#fragment` so HTTP servers never observe it.
 */
export function formatMachinePairUrl(origin: string, code: PairCode & { expiresAt: number }): string {
  if (code.rv.length !== 16 || code.secret.length !== 32 || !Number.isSafeInteger(code.expiresAt)) {
    fail("invalid QR pairing code");
  }
  const originUrl = validateMachinePairOrigin(origin);
  const relay = pairRelayUrl(code.relay);
  const defaultRelay = defaultRelayForOrigin(originUrl);
  const fragment = new URLSearchParams({
    v: "1",
    p: b64u(code.rv),
    s: b64u(code.secret),
    x: String(Math.floor(code.expiresAt / 1000)),
  });
  if (relay !== defaultRelay) fragment.set("r", relay);
  return `${originUrl.origin}/m/pair#${fragment.toString()}`;
}

export function parseMachinePairUrl(text: string, now = Date.now()): PairCode & { expiresAt: number } {
  let uri: URL;
  try { uri = new URL(text); } catch { return fail("invalid pairing URI"); }
  const allowedProtocol = uri.protocol === "https:" || (uri.protocol === "http:" && isRelayLoopback(uri.hostname));
  if (!allowedProtocol || uri.pathname !== "/m/pair" || uri.username || uri.password || uri.search || !uri.hash.startsWith("#")) {
    return fail("invalid pairing URI");
  }
  const params = new URLSearchParams(uri.hash.slice(1));
  const required = ["v", "p", "s", "x"];
  const allowed = new Set(["v", "p", "s", "x", "r"]);
  const keys = [...params.keys()];
  if (keys.some((key) => !allowed.has(key) || params.getAll(key).length !== 1) ||
      required.some((field) => !params.has(field)) || params.get("v") !== "1") {
    return fail("invalid pairing URI");
  }
  const relay = params.has("r") ? pairRelayUrl(params.get("r")!) : defaultRelayForOrigin(uri);
  const rv = fromB64u(params.get("p")!);
  const secret = fromB64u(params.get("s")!);
  const expiry = params.get("x")!;
  const expiresAt = Number(expiry) * 1000;
  if (rv.length !== 16 || secret.length !== 32 || !/^\d+$/.test(expiry) || !Number.isSafeInteger(expiresAt)) {
    return fail("invalid QR pairing code");
  }
  if (expiresAt <= now) return fail("pairing code expired", "expired");
  return { relay, rv, secret, expiresAt };
}

const wordIndexes = new Map(words.map((word, index) => [word, index]));
const encoder = new TextEncoder();

export function parsePairWords(text: string, relay: string): PairCode {
  const parts = text.trim().toLowerCase().split(/\s+/);
  if (parts.length !== 6) return fail("a pairing code has six words");
  const indexes = parts.map((part) => {
    const index = wordIndexes.get(part);
    return index ?? fail("unknown pairing word");
  });
  const w = indexes[0]! * 2048 + indexes[1]!;
  let value = indexes.slice(2).reduce((acc, n) => acc * 2048 + n, 0);
  const secret = new Uint8Array(6);
  for (let i = secret.length - 1; i >= 0; i--) {
    secret[i] = value % 256;
    value = Math.floor(value / 256);
  }
  return { relay: pairRelayUrl(relay), rv: encoder.encode(`w${w}`), secret };
}

export function createWordCode(relay: string, expiresAt = Date.now() + PAIR_TTL_MS): {
  words: string; code: PairCode & { expiresAt: number };
} {
  const random = new Uint16Array(6);
  crypto.getRandomValues(random);
  const phrase = Array.from(random, (index) => words[index & 2047]!).join(" ");
  random.fill(0);
  return { words: phrase, code: { ...parsePairWords(phrase, relay), expiresAt } };
}

const shortCodeAlphabet = "abcdefghijklmnopqrstuvwxyz234567";

export function parsePairShortCode(text: string, relay: string): PairCode {
  const valid = (text.length === 16 && /^[A-Za-z2-7]{16}$/.test(text))
    || (text.length === 19 && /^[A-Za-z2-7]{4}(?:-[A-Za-z2-7]{4}){3}$/.test(text));
  if (!valid) return fail("invalid short pairing code");
  const url = pairRelayUrl(relay);
  const raw = text.toLowerCase().replaceAll("-", "");
  const rv = sha256(encoder.encode("bosun/pair-short-rv/v0:" + raw.slice(0, 4))).slice(0, 16);
  let value = 0n;
  for (const symbol of raw.slice(4)) {
    value = (value << 5n) | BigInt(shortCodeAlphabet.indexOf(symbol));
  }
  const secret = new Uint8Array(8);
  new DataView(secret.buffer).setBigUint64(0, value, false);
  return { relay: url, rv, secret };
}

export function createPairShortCode(relay: string, expiresAt = Date.now() + PAIR_TTL_MS): {
  text: string; code: PairCode & { expiresAt: number };
} {
  const entropy = randomBytes(10);
  try {
    const text = base32(entropy).toUpperCase().match(/.{4}/g)!.join("-");
    return { text, code: { ...parsePairShortCode(text, relay), expiresAt } };
  } finally {
    entropy.fill(0);
  }
}
