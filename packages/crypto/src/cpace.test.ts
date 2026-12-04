import { expect, test } from "bun:test";
import { hexToBytes } from "@noble/hashes/utils.js";
import { cpaceGenerator, pairingSessionId, startCPace } from "./cpace.ts";
import { PairChannel, pairSas } from "./pair-channel.ts";

const utf8 = (s: string) => new TextEncoder().encode(s);
const scalar = (hex: string) => BigInt(`0x${Buffer.from(hexToBytes(hex).reverse()).toString("hex")}`);

// draft-irtf-cfrg-cpace-21, Appendix B.3.1–B.3.5 (Ristretto255/SHA-512).
// https://www.ietf.org/archive/id/draft-irtf-cfrg-cpace-21.html#appendix-B.3
test("CPace matches the published initiator/responder vectors", () => {
  const prs = utf8("Password");
  const ci = hexToBytes("0b415f696e69746961746f720b425f726573706f6e646572");
  const sid = hexToBytes("7e4b4791d6a8ef019b936c79fb7f2c57");
  const additionalData = utf8("ADa");
  const responderData = utf8("ADb");
  expect(cpaceGenerator(prs, ci, sid).toBytes()).toEqual(
    hexToBytes("222b6b195fe84b1652badb6f6a3ae3d24341e7306967f0b8115b40d5698c7e56"),
  );
  const a = startCPace("initiator", prs, ci, sid, {
    scalar: scalar("da3d23700a9e5699258aef94dc060dfda5ebb61f02a5ea77fad53f4ff0976d08"), additionalData,
  });
  const b = startCPace("responder", prs, ci, sid, {
    scalar: scalar("d2316b454718c35362d83d69df6320f38578ed5984651435e2949762d900b80d"), additionalData: responderData,
  });
  expect(a.share).toEqual(hexToBytes("d6bac480f2c386c394efc7c47adb9925dcd2630b64f240c50f8d0eec482b9157"));
  expect(b.share).toEqual(hexToBytes("3ea7e0b19560d7c0b0f5734f63b955286dfa8232b5ebe63324e2d9e7433f7258"));
  const isk = hexToBytes("b69effbf61b51d56401c0f65601abe428de8206feaaf0e32198896dcae7b35cd2b38950a39dfd5d4a79164614c2984f7daa460b588c1e80c3fa2068af7900447");
  expect(a.finish(b.share, responderData)).toEqual(isk);
  expect(b.finish(a.share, additionalData)).toEqual(isk);
  expect(() => a.finish(b.share, responderData)).toThrow("consumed");
});

test("CPace rejects identity and noncanonical encodings", () => {
  for (const bad of [new Uint8Array(32), new Uint8Array(32).fill(255)]) {
    const a = startCPace("initiator", utf8("Password"), utf8("context"), new Uint8Array(16));
    expect(() => a.finish(bad)).toThrow();
    expect(() => a.finish(a.share)).toThrow("consumed");
  }
});

// Independently calculated with HKDF-SHA256 and libsodium XChaCha20-Poly1305.
test("pair channel matches directional wire vectors and rejects replay", () => {
  const isk = new Uint8Array(64).fill(17);
  const a = new PairChannel(isk, "joiner");
  const b = new PairChannel(isk, "sponsor");
  const text = utf8("pair message");
  const request = a.seal(text);
  const response = b.seal(text);
  expect(request).toEqual(hexToBytes("116536e03da7b949db69834b680d5a0e145b8ec99eaaaf84fd004b0b"));
  expect(response).toEqual(hexToBytes("2a450dbb8c13533d527e15b8c039964f18f707c85964d2273904d858"));
  expect(a.open(response)).toEqual(text);
  expect(b.open(request)).toEqual(text);
  const next = a.seal(text);
  expect(next).toEqual(hexToBytes("63739667c88fbc67cffdd1f5105db0804f6be88a27935fa1c033b0a5"));
  const nextResponse = b.seal(text);
  expect(nextResponse).toEqual(hexToBytes("77e77dd48b150e170d692ca1121e83dd4eecfb17c498be8a5c89fb7d"));
  expect(a.open(nextResponse)).toEqual(text);
  expect(pairSas(isk)).toBe("122990");
  expect(pairingSessionId(utf8("w4194303"))).toEqual(hexToBytes("b3cf1a0ffcb1cefc56b852ae83c62a67"));
  expect(b.open(next)).toEqual(text);
  expect(() => b.open(request)).toThrow();
  expect(() => b.open(a.seal(text))).toThrow("closed");
  a.close();
  expect(() => a.seal(text)).toThrow("closed");
});
