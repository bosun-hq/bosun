// Protocol §11.10. Recovery and device authentication use separate signed statements.
import { canonicalBytes, ed25519Sign, sha256 } from "@bosun/crypto";
import { b64u, fromB64u } from "./b64.ts";

export interface RelayChallenge {
  nonce: string;
  relay: string;
  at: number;
}

export type RelayAuthMode = "device" | "recovery";

export function relayAuthDigest(account: string, device: string, challenge: RelayChallenge, mode: RelayAuthMode): Uint8Array {
  const { nonce, relay, at } = challenge;
  return sha256(canonicalBytes(mode === "device"
    ? { v: 0, t: "relay_auth", relay, account, device, mode, nonce, at }
    : { v: 0, t: "relay_recovery_auth", relay, account, nonce, at }));
}

export function relayAuthResponse(
  message: Record<string, unknown>, endpoint: string, account: string, device: string, seed: Uint8Array,
  mode: RelayAuthMode = "device",
): { v: 0; t: "auth"; sig: string } {
  const { nonce, relay, at } = message;
  if (message.v !== 0 || message.t !== "challenge" || typeof nonce !== "string" || fromB64u(nonce).length !== 32 ||
      relay !== new URL(endpoint).origin || typeof at !== "number" || !Number.isSafeInteger(at) || at < 0) {
    throw new Error("invalid relay challenge");
  }
  return { v: 0, t: "auth", sig: b64u(ed25519Sign(seed, relayAuthDigest(account, device, { nonce, relay, at }, mode))) };
}

/** Hostnames are normalized by URL before this check. */
export function isRelayLoopback(hostname: string): boolean {
  return hostname === "localhost" || hostname === "[::1]" || /^127(?:\.\d{1,3}){3}$/.test(hostname);
}
