import { createDecipheriv, createECDH, generateKeyPairSync, hkdfSync } from "node:crypto";
import { describe, expect, test } from "bun:test";
import {
  createVapidAuthorization,
  createWebPushTransport,
  encryptWebPushPayload,
  isVapidSubject,
  parseVapidPrivateKey,
} from "./webpush.ts";

// RFC 8291 Appendix A official test vector
const RFC8291 = {
  asPrivate: "yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw",
  asPublic: "BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8",
  uaPrivate: "q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94",
  uaPublic: "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
  auth: "BTBZMqHH6r4Tts7J_aSIgg",
  salt: "DGv6ra1nlYgDCS1FRnbzlw",
  plaintext: "When I grow up, I want to be a watermelon",
  expectedBody:
    "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN",
} as const;

function decryptAes128Gcm(body: Uint8Array, uaPrivateB64u: string, authB64u: string): string {
  const buf = Buffer.from(body);
  const salt = buf.subarray(0, 16);
  const rs = buf.readUInt32BE(16);
  const idlen = buf[20]!;
  expect(rs).toBe(4096);
  expect(idlen).toBe(65);
  const asPublic = buf.subarray(21, 21 + idlen);
  const ciphertext = buf.subarray(21 + idlen, buf.length - 16);
  const authTag = buf.subarray(buf.length - 16);

  const ecdh = createECDH("prime256v1");
  ecdh.setPrivateKey(Buffer.from(uaPrivateB64u, "base64url"));
  const uaPublic = ecdh.getPublicKey();
  const shared = ecdh.computeSecret(asPublic);
  const keyInfo = Buffer.concat([Buffer.from("WebPush: info\0"), uaPublic, asPublic]);
  const ikm = Buffer.from(hkdfSync("sha256", shared, Buffer.from(authB64u, "base64url"), keyInfo, 32));
  const cek = Buffer.from(hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: aes128gcm\0"), 16));
  const nonce = Buffer.from(hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: nonce\0"), 12));

  const decipher = createDecipheriv("aes-128-gcm", cek, nonce);
  decipher.setAuthTag(authTag);
  const padded = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  let end = padded.length - 1;
  while (end >= 0 && padded[end] === 0) end--;
  expect(padded[end]).toBe(0x02);
  return padded.subarray(0, end).toString("utf8");
}

async function verifyVapidHeader(header: string, expectedAud: string, expectedSub: string, expectedExp: number) {
  const match = /^vapid t=([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+), k=([A-Za-z0-9_-]+)$/.exec(header);
  expect(match).not.toBeNull();
  const [, hdrB64, claimsB64, sigB64, pubB64] = match!;
  expect(JSON.parse(Buffer.from(hdrB64!, "base64url").toString("utf8"))).toEqual({ typ: "JWT", alg: "ES256" });
  expect(JSON.parse(Buffer.from(claimsB64!, "base64url").toString("utf8"))).toEqual({
    aud: expectedAud,
    exp: expectedExp,
    sub: expectedSub,
  });
  const sigBytes = Buffer.from(sigB64!, "base64url");
  expect(sigBytes.length).toBe(64);
  const pubBytes = Buffer.from(pubB64!, "base64url");
  expect(pubBytes.length).toBe(65);
  expect(pubBytes[0]).toBe(0x04);
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    pubBytes,
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["verify"],
  );
  const verified = await crypto.subtle.verify(
    { name: "ECDSA", hash: "SHA-256" },
    cryptoKey,
    sigBytes,
    new TextEncoder().encode(`${hdrB64}.${claimsB64}`),
  );
  expect(verified).toBe(true);
  return pubB64!;
}

describe("Web Push RFC 8291 & RFC 8292", () => {
  test("matches RFC 8291 Appendix A test vector byte-for-byte and decrypts with ua_private", () => {
    const encrypted = encryptWebPushPayload({
      plaintext: RFC8291.plaintext,
      uaPublic: RFC8291.uaPublic,
      authSecret: RFC8291.auth,
      salt: Buffer.from(RFC8291.salt, "base64url"),
      asPrivate: Buffer.from(RFC8291.asPrivate, "base64url"),
    });
    expect(encrypted.byteLength).toBe(144);
    expect(Buffer.from(encrypted.subarray(0, 16)).toString("base64url")).toBe(RFC8291.salt);
    expect(Buffer.from(encrypted.subarray(21, 86)).toString("base64url")).toBe(RFC8291.asPublic);
    expect(Buffer.from(encrypted).toString("base64url")).toBe(RFC8291.expectedBody);
    expect(decryptAes128Gcm(encrypted, RFC8291.uaPrivate, RFC8291.auth)).toBe(RFC8291.plaintext);
  });

  test("parses PKCS#8 PEM, SEC1 PEM, and raw 32-byte base64url VAPID keys and signs verifiable ES256 JWTs", async () => {
    const { privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const pkcs8 = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const sec1 = privateKey.export({ type: "sec1", format: "pem" }).toString();
    const raw = (privateKey.export({ format: "jwk" }) as { d: string }).d;

    const parsed = [parseVapidPrivateKey(pkcs8), parseVapidPrivateKey(sec1), parseVapidPrivateKey(raw)];
    expect(parsed[0]!.publicKey).toBe(parsed[1]!.publicKey);
    expect(parsed[1]!.publicKey).toBe(parsed[2]!.publicKey);

    const nowSec = 1_780_000_000;
    for (const item of parsed) {
      const authHeader = createVapidAuthorization({
        audience: "https://web.push.apple.com",
        subject: "mailto:ops@bosun.dev",
        privateKey: item.key,
        publicKey: item.publicKey,
        nowSeconds: nowSec,
      });
      const k = await verifyVapidHeader(authHeader, "https://web.push.apple.com", "mailto:ops@bosun.dev", nowSec + 3600);
      expect(k).toBe(parsed[0]!.publicKey);
    }

    const p384 = generateKeyPairSync("ec", { namedCurve: "secp384r1" }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    expect(() => parseVapidPrivateKey(p384)).toThrow();
    expect(() => parseVapidPrivateKey("not-a-key")).toThrow();
    expect(isVapidSubject("mailto:ops@bosun.dev")).toBe(true);
    expect(isVapidSubject("https://bosun.dev/contact")).toBe(true);
    expect(isVapidSubject("http://bosun.dev")).toBe(false);
    expect(isVapidSubject("mailto:bad")).toBe(false);
  });

  test("encrypts payloads per send, signs VAPID headers, and maps 201/204, 404/410, 429, 401/403, and 5xx", async () => {
    const { privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const expectedPub = parseVapidPrivateKey(pem).publicKey;
    const now = 1_780_000_000_000;
    const endpoint = "https://updates.push.services.mozilla.com/wpush/v2/sub-123";

    let nextResponse: () => Response | Promise<Response> = () => new Response(null, { status: 201 });
    let authFailures = 0;
    const requests: Array<{ url: string; init: RequestInit }> = [];

    const transport = createWebPushTransport(
      { privateKey: pem, subject: "mailto:push@bosun.dev" },
      {
        now: () => now,
        onAuthorizationFailure: () => { authFailures++; },
        async http(url, init) {
          requests.push({ url, init });
          return nextResponse();
        },
      },
    );

    const payload = JSON.stringify({ v: 0, kind: "approval", title: "Bosun", body: "A task needs your approval" });
    expect(await transport({
      endpoint, p256dh: RFC8291.uaPublic, auth: RFC8291.auth, kind: "approval", payload,
    })).toBe("accepted");

    const first = requests[0]!;
    expect(first.url).toBe(endpoint);
    expect(first.init.method).toBe("POST");
    expect(first.init.redirect).toBe("error");
    const hdrs = new Headers(first.init.headers);
    expect(hdrs.get("content-encoding")).toBe("aes128gcm");
    expect(hdrs.get("content-type")).toBe("application/octet-stream");
    expect(hdrs.get("ttl")).toBe("60");
    expect(hdrs.get("urgency")).toBe("high");
    const vapidPub = await verifyVapidHeader(
      hdrs.get("authorization")!,
      "https://updates.push.services.mozilla.com",
      "mailto:push@bosun.dev",
      now / 1000 + 3600,
    );
    expect(vapidPub).toBe(expectedPub);
    expect(decryptAes128Gcm(first.init.body as Uint8Array, RFC8291.uaPrivate, RFC8291.auth)).toBe(payload);

    // 204 Accepted + wake uses ttl=0, urgency=normal, and distinct ephemeral encryption bytes
    nextResponse = () => new Response(null, { status: 204 });
    const wakePayload = JSON.stringify({ v: 0, kind: "wake", title: "Bosun", body: "New activity in Bosun" });
    expect(await transport({
      endpoint, p256dh: RFC8291.uaPublic, auth: RFC8291.auth, kind: "wake", payload: wakePayload,
    })).toBe("accepted");
    const secondHeaders = new Headers(requests[1]!.init.headers);
    expect(secondHeaders.get("ttl")).toBe("0");
    expect(secondHeaders.get("urgency")).toBe("normal");
    expect(secondHeaders.get("authorization")).toBe(hdrs.get("authorization")); // cached per audience
    expect(decryptAes128Gcm(requests[1]!.init.body as Uint8Array, RFC8291.uaPrivate, RFC8291.auth)).toBe(wakePayload);

    // 404 and 410 -> invalid_token
    nextResponse = () => new Response("Not Found", { status: 404 });
    expect(await transport({
      endpoint, p256dh: RFC8291.uaPublic, auth: RFC8291.auth, kind: "wake", payload: wakePayload,
    })).toBe("invalid_token");

    nextResponse = () => new Response("Gone", { status: 410 });
    expect(await transport({
      endpoint, p256dh: RFC8291.uaPublic, auth: RFC8291.auth, kind: "wake", payload: wakePayload,
    })).toBe("invalid_token");

    // 429 -> rate_limited with Retry-After
    nextResponse = () => new Response("Too Many Requests", { status: 429, headers: { "retry-after": "45" } });
    expect(await transport({
      endpoint, p256dh: RFC8291.uaPublic, auth: RFC8291.auth, kind: "wake", payload: wakePayload,
    })).toEqual({ retryAfterSeconds: 45 });

    // 5xx and network error -> unavailable (retryable)
    nextResponse = () => new Response("Server Error", { status: 502 });
    expect(await transport({
      endpoint, p256dh: RFC8291.uaPublic, auth: RFC8291.auth, kind: "wake", payload: wakePayload,
    })).toBe("unavailable");

    nextResponse = () => { throw new Error("socket hangup"); };
    expect(await transport({
      endpoint, p256dh: RFC8291.uaPublic, auth: RFC8291.auth, kind: "wake", payload: wakePayload,
    })).toBe("unavailable");

    // 401 -> unavailable + auth failure callback
    nextResponse = () => new Response("Unauthorized", { status: 401 });
    expect(await transport({
      endpoint, p256dh: RFC8291.uaPublic, auth: RFC8291.auth, kind: "wake", payload: wakePayload,
    })).toBe("unavailable");
    expect(authFailures).toBe(1);

    // Private/loopback endpoints are rejected before hitting HTTP
    const countBefore = requests.length;
    expect(await transport({
      endpoint: "https://127.0.0.1/push", p256dh: RFC8291.uaPublic, auth: RFC8291.auth, kind: "wake", payload: wakePayload,
    })).toBe("unavailable");
    expect(requests.length).toBe(countBefore);
  });
});
