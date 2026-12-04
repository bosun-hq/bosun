import { expect, test } from "bun:test";
import { createFcmTransport } from "./fcm.ts";

test("uses one OAuth exchange for concurrent sends and forwards only fixed fields and sealed bytes", async () => {
  const now = 1780000000000;
  const key = await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"],
  );
  const pem = Buffer.from(await crypto.subtle.exportKey("pkcs8", key.privateKey)).toString("base64");
  const email = "push@example-app.iam.gserviceaccount.com";
  const messages: unknown[] = [];
  let exchanges = 0;
  let status = 200;
  let error: unknown;
  const transport = await createFcmTransport({
    type: "service_account", project_id: "example-app", client_email: email,
    private_key: `-----BEGIN PRIVATE KEY-----\n${pem}\n-----END PRIVATE KEY-----\n`,
    token_uri: "https://invalid.example/path",
  }, {
    now: () => now,
    async http(url, init) {
      expect(init.redirect).toBe("error");
      if (url === "https://oauth2.googleapis.com/token") {
        exchanges++;
        const body = init.body as URLSearchParams;
        expect(body.get("grant_type")).toBe("urn:ietf:params:oauth:grant-type:jwt-bearer");
        const [header, payload, signature] = body.get("assertion")!.split(".");
        expect(JSON.parse(Buffer.from(payload!, "base64url").toString())).toEqual({
          iss: email, scope: "https://www.googleapis.com/auth/firebase.messaging", aud: url,
          iat: now / 1000, exp: now / 1000 + 3600,
        });
        expect(await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key.publicKey, Buffer.from(signature!, "base64url"),
          new TextEncoder().encode(`${header}.${payload}`))).toBe(true);
        return Response.json({ access_token: "example-access", expires_in: 3600 });
      }
      expect(url).toBe("https://fcm.googleapis.com/v1/projects/example-app/messages:send");
      expect(new Headers(init.headers).get("authorization")).toBe("Bearer example-access");
      messages.push(JSON.parse(init.body as string));
      return Response.json(error ?? {}, { status, headers: { "retry-after": "90" } });
    },
  });
  const token = "registration:one";
  const sealed = Buffer.alloc(2688, 255).toString("base64url");
  expect(await Promise.all([
    transport({ token, kind: "activity", sealed }), transport({ token, kind: "approval" }),
  ])).toEqual(["accepted", "accepted"]);
  expect(exchanges).toBe(1);
  expect(messages).toEqual(expect.arrayContaining([
    { message: { token, data: { v: "0", kind: "activity", sealed },
      android: { ttl: "0s", priority: "NORMAL", collapse_key: "bosun-activity" } } },
    { message: { token, data: { v: "0", kind: "approval" }, android: { ttl: "60s", priority: "HIGH" } } },
  ]));
  status = 404;
  expect(await transport({ token, kind: "wake" })).toBe("unavailable");
  error = { error: { details: [{
    "@type": "type.googleapis.com/google.firebase.fcm.v1.FcmError", errorCode: "UNREGISTERED",
  }] } };
  expect(await transport({ token, kind: "wake" })).toBe("invalid_token");
  status = 400;
  error = { error: { details: [
    { "@type": "type.googleapis.com/google.firebase.fcm.v1.FcmError", errorCode: "INVALID_ARGUMENT" },
    { "@type": "type.googleapis.com/google.rpc.BadRequest", fieldViolations: [{ field: "message.token" }] },
  ] } };
  expect(await transport({ token, kind: "wake" })).toBe("invalid_token");
  error = { error: { details: [
    { "@type": "type.googleapis.com/google.firebase.fcm.v1.FcmError", errorCode: "INVALID_ARGUMENT" },
    { "@type": "type.googleapis.com/google.rpc.BadRequest", fieldViolations: [{ field: "message.data" }] },
  ] } };
  expect(await transport({ token, kind: "wake" })).toBe("unavailable");
  status = 429;
  expect(await transport({ token, kind: "wake" })).toEqual({ retryAfterSeconds: 90 });
  status = 401;
  expect(await transport({ token, kind: "wake" })).toBe("unavailable");
  status = 200;
  expect(await transport({ token, kind: "wake" })).toBe("accepted");
  expect(exchanges).toBe(2);
});
