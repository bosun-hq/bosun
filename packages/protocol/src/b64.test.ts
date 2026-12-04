import { expect, test } from "bun:test";
import { b64u, fromB64u } from "./b64.ts";

test("base64url remains canonical across chunk boundaries", () => {
  for (const length of [0, 1, 2, 3, 16383, 16384, 16385, 65537]) {
    const bytes = Uint8Array.from({ length }, (_, index) => (index * 31 + 255) & 255);
    expect(b64u(bytes)).toBe(Buffer.from(bytes).toString("base64url"));
    expect(fromB64u(b64u(bytes))).toEqual(bytes);
  }
  for (const noncanonical of ["_x", "_w=", "/w", "A", "a b"]) {
    expect(() => fromB64u(noncanonical)).toThrow(TypeError);
  }
});
