import { describe, expect, test } from "bun:test";
import { canonicalBytes, ed25519PublicKey, ed25519Sign, ed25519Verify, sha256 } from "./index.ts";
import { decodeRelayAccessKey, issueRelayAccessToken, relayTransportAuthDigest, verifyRelayAccessToken, type RelayAccessClaims } from "./relay-access.ts";

const seed = new Uint8Array(32).fill(7);
const kid = "test-signer";
const keys = new Map([[kid, ed25519PublicKey(seed)]]);
const claims: RelayAccessClaims = {
  iss: "https://accounts.example",
  aud: "wss://live.example",
  account: `acc_${"a".repeat(26)}`,
  device: "dev_eh7ddx5bksrgcytl7bkai36se4",
  role: "client",
  // RFC 8032 test 1 public key.
  pub: "11qYAYKxCrfVS_7TyWQHOg7hcvPapiMlrwIaaPcHURo",
  iat: 1_600_000_000,
  exp: 1_600_000_120,
};
const verify = { issuer: claims.iss, audience: claims.aud, keys, now: claims.iat };
const protectedHeader = JSON.stringify({ alg: "Ed25519", typ: "bosun-relay-access+jwt", kid });

function rawToken(header: string | Uint8Array, payload: string): string {
  const text = `${Buffer.from(header).toString("base64url")}.${Buffer.from(payload).toString("base64url")}`;
  return `${text}.${Buffer.from(ed25519Sign(seed, Buffer.from(text))).toString("base64url")}`;
}

describe("relay access credentials", () => {
  test("binds the account, device key, origins and expiration", () => {
    const token = issueRelayAccessToken(claims, kid, seed);
    expect(verifyRelayAccessToken(token, verify)).toEqual({ ...claims, kid, publicKey: decodeRelayAccessKey(claims.pub) });
    expect(verifyRelayAccessToken(token, { ...verify, issuer: "https://other.example" })).toBeNull();
    expect(verifyRelayAccessToken(token, { ...verify, audience: "wss://other.example" })).toBeNull();
    expect(verifyRelayAccessToken(token, { ...verify, keys: new Map() })).toBeNull();
    expect(verifyRelayAccessToken(token, { ...verify, keys: new Map([[kid, new Uint8Array(32)]]) })).toBeNull();
    expect(verifyRelayAccessToken(token, { ...verify, now: claims.iat - 5 })).not.toBeNull();
    expect(verifyRelayAccessToken(token, { ...verify, now: claims.iat - 6 })).toBeNull();
    expect(verifyRelayAccessToken(token, { ...verify, now: claims.exp })).toBeNull();
  });

  test("verifies the original JSON bytes and rejects duplicates and noncanonical segments", () => {
    const payload = JSON.stringify(claims);
    const spaced = rawToken(protectedHeader, JSON.stringify(claims, null, 2));
    expect(verifyRelayAccessToken(spaced, verify)).not.toBeNull();
    const unpadded = issueRelayAccessToken(claims, kid, seed);
    const [header, body, signature] = unpadded.split(".");
    expect(verifyRelayAccessToken(`${header}=.${body}.${signature}`, verify)).toBeNull();
    expect(verifyRelayAccessToken(`${header}.${body}.${signature!.slice(0, -1)}${signature!.endsWith("A") ? "Q" : "A"}`, verify)).toBeNull();
    expect(verifyRelayAccessToken(unpadded + "x".repeat(2048), verify)).toBeNull();
    // These JSON objects all have the expected field set after JSON.parse.
    expect(verifyRelayAccessToken(rawToken(protectedHeader.replace('"kid"', `"kid":"other","k\\u0069d"`), payload), verify)).toBeNull();
    expect(verifyRelayAccessToken(rawToken(protectedHeader, `{"role":{"hidden":true},${payload.slice(1)}`), verify)).toBeNull();
    expect(verifyRelayAccessToken(rawToken(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(protectedHeader)]), payload), verify)).toBeNull();
    expect(verifyRelayAccessToken(rawToken(Buffer.concat([Buffer.from(protectedHeader.slice(0, -2)), Buffer.from([0xff, 34, 125])]), payload), verify)).toBeNull();
    expect(() => decodeRelayAccessKey(`${claims.pub.slice(0, -1)}p`)).toThrow();
  });

  test("rejects invalid claims and header fields even when correctly signed", () => {
    const signed = (overrides: Record<string, unknown>) => rawToken(protectedHeader, JSON.stringify({ ...claims, ...overrides }));
    expect(verifyRelayAccessToken(signed({ exp: claims.iat + 121 }), verify)).toBeNull();
    expect(verifyRelayAccessToken(signed({ exp: claims.exp + 0.5 }), verify)).toBeNull();
    expect(verifyRelayAccessToken(signed({ role: "admin" }), verify)).toBeNull();
    expect(verifyRelayAccessToken(signed({ extra: true }), verify)).toBeNull();
    expect(verifyRelayAccessToken(signed({ device: `dev_${"a".repeat(26)}` }), verify)).toBeNull();
    const insecure = "http://accounts.example";
    expect(verifyRelayAccessToken(signed({ iss: insecure }), { ...verify, issuer: insecure })).toBeNull();
    const withPath = `${claims.aud}/ws`;
    expect(verifyRelayAccessToken(signed({ aud: withPath }), { ...verify, audience: withPath })).toBeNull();
    expect(verifyRelayAccessToken(rawToken(protectedHeader.replace("Ed25519", "EdDSA"), JSON.stringify(claims)), verify)).toBeNull();
    expect(verifyRelayAccessToken(rawToken(`{"crit":[],${protectedHeader.slice(1)}`, JSON.stringify(claims)), verify)).toBeNull();
  });

  test("uses a separate challenge proof domain from the account socket", () => {
    const proof = { relay: claims.aud, account: claims.account, device: claims.device, nonce: "A".repeat(43), at: claims.iat * 1000 };
    const digest = relayTransportAuthDigest(proof);
    expect(Buffer.from(digest).toString("hex")).toBe("16569f015600526c7cf0a32c8cc23a934c24575e039f1daa3e63e9443b484d8a");
    const signature = ed25519Sign(seed, digest);
    const accountProof = sha256(canonicalBytes({ v: 0, t: "relay_auth", mode: "device", ...proof }));
    expect(ed25519Verify(keys.get(kid)!, accountProof, signature)).toBe(false);
  });
});
