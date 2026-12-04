import { expect, spyOn, test } from "bun:test";
import { BLOB_CHUNK_BYTES, MAX_BLOB_PLAINTEXT_BYTES, blobCiphertextBytes, openBlob, sealBlob, sha256 } from "./src/index.ts";

function content(size: number): Uint8Array {
  return Uint8Array.from({ length: size }, (_, index) => index % 251);
}

test("BSB0 matches independent libsodium vectors for empty and two-chunk plaintext", () => {
  const random = spyOn(crypto, "getRandomValues").mockImplementation((bytes) => {
    if (!(bytes instanceof Uint8Array)) throw new Error("unexpected random input");
    bytes.set(content(bytes.length).map((byte) => byte + (bytes.length === 16 ? 16 : 0)));
    return bytes;
  });
  try {
    for (const [size, digest] of [
      [0, "t9xMI-hldisJawbRORnFE0Golr5kXow5BX_jfapuLEU"],
      [BLOB_CHUNK_BYTES + 1, "ex5pqibpSBJbHnFg4MtxM5WmyvFJJCphBBjtBHoI49I"],
    ] as const) {
      const plain = content(size);
      const { ciphertext, reference } = sealBlob(plain);
      expect(reference).toEqual({ size, blob: digest, fileKey: "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8" });
      expect(openBlob(reference, ciphertext)).toEqual(plain);
    }
  } finally {
    random.mockRestore();
  }
});

test("blob lengths count one final tag for empty and exact-multiple inputs", () => {
  expect(blobCiphertextBytes(0)).toBe(36);
  expect(blobCiphertextBytes(BLOB_CHUNK_BYTES)).toBe(65_572);
  expect(blobCiphertextBytes(BLOB_CHUNK_BYTES + 1)).toBe(65_589);
  expect(blobCiphertextBytes(MAX_BLOB_PLAINTEXT_BYTES)).toBe(67_125_268);
  for (const size of [-1, 0.5, NaN, MAX_BLOB_PLAINTEXT_BYTES + 1]) {
    expect(() => blobCiphertextBytes(size)).toThrow(RangeError);
  }
});

test("rejects malformed references, digest changes, reordered chunks and forged final chunks", () => {
  const { reference, ciphertext } = sealBlob(content(2 * BLOB_CHUNK_BYTES));
  const fresh = sealBlob(content(2 * BLOB_CHUNK_BYTES));
  expect(fresh.reference.blob).not.toBe(reference.blob);
  expect(fresh.reference.fileKey).not.toBe(reference.fileKey);
  expect(() => openBlob({ ...reference, fileKey: reference.fileKey + "=" }, ciphertext)).toThrow();
  expect(() => openBlob({ ...reference, fileKey: fresh.reference.fileKey }, ciphertext)).toThrow();
  expect(() => openBlob(reference, ciphertext.subarray(0, -1))).toThrow(/length/);
  expect(() => openBlob(reference, new Uint8Array([...ciphertext, 0]))).toThrow(/length/);

  function rehashed(bytes: Uint8Array, size = reference.size) {
    return { ...reference, size, blob: sha256(bytes).toBase64({ alphabet: "base64url", omitPadding: true }) };
  }
  const reordered = ciphertext.slice();
  const second = 20 + BLOB_CHUNK_BYTES + 16;
  reordered.set(ciphertext.subarray(second), 20);
  reordered.set(ciphertext.subarray(20, second), second);
  expect(() => openBlob(reference, reordered)).toThrow(/digest/);
  expect(() => openBlob(rehashed(reordered), reordered)).toThrow();

  // A non-final chunk cannot pass as a complete single-chunk object, even with a new digest.
  const shortened = ciphertext.subarray(0, second);
  expect(() => openBlob(rehashed(shortened, BLOB_CHUNK_BYTES), shortened)).toThrow();
  const changed = ciphertext.slice();
  changed[changed.length - 1] = changed[changed.length - 1]! ^ 1;
  expect(() => openBlob(rehashed(changed), changed)).toThrow();
});
