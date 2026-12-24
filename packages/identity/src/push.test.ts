import { describe, expect, test } from "bun:test";
import { b64u } from "@bosun/protocol";
import {
  isWebPushAuth,
  isWebPushEndpoint,
  isWebPushP256dh,
  isWebPushSubscription,
} from "./push.ts";

// Official RFC 8291 Appendix A uncompressed P-256 user-agent key and 16-byte auth secret.
const RFC8291_UA_PUBLIC = "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4";
const RFC8291_AUTH = "BTBZMqHH6r4Tts7J_aSIgg";

describe("Web Push subscription validation", () => {
  test("accepts valid HTTPS push endpoints and rejects credentials, fragments, oversize, and private/loopback hosts", () => {
    for (const valid of [
      "https://fcm.googleapis.com/fcm/send/abc123_XYZ",
      "https://updates.push.services.mozilla.com/wpush/v2/gAAAAAB",
      "https://web.push.apple.com/QBS_example-endpoint",
      "https://wns2-bl2p.notify.windows.com/w/?token=abc%3D123",
      `https://push.example.com/${"a".repeat(2048 - "https://push.example.com/".length)}`,
    ]) {
      expect(isWebPushEndpoint(valid)).toBe(true);
    }

    for (const invalid of [
      "",
      null,
      123,
      "http://fcm.googleapis.com/fcm/send/abc",
      "ws://fcm.googleapis.com/fcm/send/abc",
      "https://user:pass@fcm.googleapis.com/fcm/send/abc",
      "https://user@fcm.googleapis.com/fcm/send/abc",
      "https://fcm.googleapis.com/fcm/send/abc#frag",
      "https://fcm.googleapis.com/fcm/send/with space",
      `https://push.example.com/${"a".repeat(2049)}`,
      // Loopback and private/internal addresses (SSRF protection)
      "https://localhost/push",
      "https://localhost./push",
      "https://sub.localhost/push",
      "https://127.0.0.1/push",
      "https://127.0.0.1:8443/push",
      "https://0x7f000001/push",
      "https://2130706433/push",
      "https://[::1]/push",
      "https://[::]/push",
      "https://[::ffff:127.0.0.1]/push",
      "https://[::ffff:10.0.0.1]/push",
      "https://[::ffff:169.254.169.254]/push",
      "https://10.0.0.1/push",
      "https://172.16.0.1/push",
      "https://172.31.255.254/push",
      "https://192.168.1.1/push",
      "https://169.254.169.254/latest/meta-data/",
      "https://100.64.0.1/push",
      "https://0.0.0.0/push",
      "https://224.0.0.1/push",
      "https://[fe80::1]/push",
      "https://[fd00::1]/push",
      "https://[ff02::1]/push",
      "https://metadata/computeMetadata/v1/",
      "https://printer.local/push",
      "https://service.internal/push",
    ]) {
      expect(isWebPushEndpoint(invalid)).toBe(false);
    }
  });

  test("allowLoopback permits loopback test endpoints while still rejecting private/non-loopback HTTP hosts", () => {
    expect(isWebPushEndpoint("http://127.0.0.1:8080/push", { allowLoopback: true })).toBe(true);
    expect(isWebPushEndpoint("https://127.0.0.1:8443/push", { allowLoopback: true })).toBe(true);
    expect(isWebPushEndpoint("http://localhost:8080/push", { allowLoopback: true })).toBe(true);
    expect(isWebPushEndpoint("http://[::1]:8080/push", { allowLoopback: true })).toBe(true);
    expect(isWebPushEndpoint("http://fcm.googleapis.com/fcm/send/abc", { allowLoopback: true })).toBe(false);
    expect(isWebPushEndpoint("https://169.254.169.254/latest/meta-data/", { allowLoopback: true })).toBe(false);
    expect(isWebPushEndpoint("https://10.0.0.1/push", { allowLoopback: true })).toBe(false);
  });

  test("validates uncompressed on-curve P-256 p256dh keys and 16-byte canonical base64url auth secrets", () => {
    expect(isWebPushP256dh(RFC8291_UA_PUBLIC)).toBe(true);
    expect(isWebPushAuth(RFC8291_AUTH)).toBe(true);

    // Off-curve 65-byte buffer starting with 0x04
    const offCurve = new Uint8Array(65);
    offCurve[0] = 0x04;
    offCurve[32] = 1;
    offCurve[64] = 1;
    expect(isWebPushP256dh(b64u(offCurve))).toBe(false);

    // Compressed point (0x02 prefix, 33 bytes)
    const compressed = new Uint8Array(33);
    compressed[0] = 0x02;
    expect(isWebPushP256dh(b64u(compressed))).toBe(false);

    // Non-canonical padding or wrong lengths
    expect(isWebPushP256dh(`${RFC8291_UA_PUBLIC}=`)).toBe(false);
    expect(isWebPushP256dh(RFC8291_UA_PUBLIC.slice(0, -1))).toBe(false);
    expect(isWebPushP256dh(b64u(new Uint8Array(64)))).toBe(false);

    expect(isWebPushAuth(`${RFC8291_AUTH}==`)).toBe(false);
    expect(isWebPushAuth(b64u(new Uint8Array(15)))).toBe(false);
    expect(isWebPushAuth(b64u(new Uint8Array(17)))).toBe(false);
    expect(isWebPushAuth("non+canonical/chars==")).toBe(false);

    expect(isWebPushSubscription({
      endpoint: "https://updates.push.services.mozilla.com/wpush/v2/abc",
      p256dh: RFC8291_UA_PUBLIC,
      auth: RFC8291_AUTH,
    })).toBe(true);
    expect(isWebPushSubscription({
      endpoint: "https://updates.push.services.mozilla.com/wpush/v2/abc",
      p256dh: RFC8291_UA_PUBLIC,
      auth: RFC8291_AUTH,
      extra: true,
    })).toBe(false);
  });
});
