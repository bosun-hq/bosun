import { expect, test } from "bun:test";
import { createPairShortCode, parsePairShortCode } from "./index.ts";

const relay = "wss://relay.example/ws";

test("short pairing code matches the rendezvous and 60-bit big-endian secret vector", () => {
  const code = parsePairShortCode("AbCd-2345-EfGh-6723", relay);
  expect(code.relay).toBe(relay);
  expect(Buffer.from(code.rv).toString("hex")).toBe("bf7ea863fd1ebae5e6506fcd60a177bb");
  expect(Buffer.from(code.secret).toString("hex")).toBe("0d6f9d214c7f7f5b");
  expect(parsePairShortCode("abcd2345efgh6723", relay)).toEqual(code);
  expect(parsePairShortCode("abcd" + "7".repeat(12), relay).secret).toEqual(
    Uint8Array.of(15, 255, 255, 255, 255, 255, 255, 255),
  );
});

test("generated short pairing codes round trip without transmitting the issuer deadline", () => {
  const expiresAt = Date.now() + 10_000;
  const { text, code } = createPairShortCode(relay, expiresAt);
  expect(text).toMatch(/^[A-Z2-7]{4}(?:-[A-Z2-7]{4}){3}$/);
  const parsed = parsePairShortCode(text, relay);
  expect(code).toEqual({ ...parsed, expiresAt });
});

test.each([
  "abcd-2345efgh-6723", "abcd_2345_efgh_6723", "abcd2345efgh6720", " abcd2345efgh6723",
  "abcd2345efgh6723\n", "Äbcd2345efgh6723", "abcd2345efgh672",
])("rejects invalid short pairing code %j", (input) => {
  expect(() => parsePairShortCode(input, relay)).toThrow("invalid short pairing code");
});
