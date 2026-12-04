import { canonicalBytes, hmacSha256 } from "@bosun/crypto";
import { b64u } from "@bosun/protocol";
import type { NativeHistorySession } from "./index.ts";

export interface NativeImportAccountKey {
  key: string;
  secret: Uint8Array;
}

const domain = new TextEncoder().encode("bosun/import/v1\0");

export function nativeImportNonce(
  secret: Uint8Array, source: NativeHistorySession["source"], sessionId: string,
): string {
  const encoded = canonicalBytes([source, sessionId]);
  const material = new Uint8Array(domain.length + encoded.length);
  material.set(domain);
  material.set(encoded, domain.length);
  return b64u(hmacSha256(secret, material).subarray(0, 16));
}
