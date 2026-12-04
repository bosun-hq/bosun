import { expect, test } from "bun:test";
import { ed25519PublicKey } from "@bosun/crypto";
import {
  EMPTY_META_CURSOR, buildMeta, extendMetaCursor, metaEnvelopeDigest, openMetaCheckpointPart,
  parseMetaCheckpoint, sealMetaCheckpointPart, signMetaCheckpoint, verifyMetaCheckpointSignature,
} from "./index.ts";

const seed = new Uint8Array(32).fill(1);
const key = new Uint8Array(32).fill(2);
const account = "acc_" + "a".repeat(26);
const author = "dev_" + "b".repeat(26);
const thread = "thr_checkpoint";

test("a checkpoint signs its cursor, device-list binding and ordered opaque descriptors", () => {
  const { part } = sealMetaCheckpointPart([], key);
  const base = extendMetaCursor(account, thread, EMPTY_META_CURSOR, part.blob);
  const frame = signMetaCheckpoint({
    v: 0, t: "meta_checkpoint", account, thread, author, key: "k1",
    from: EMPTY_META_CURSOR, base, ckpt: { account, seq: 1, hash: part.blob }, parts: [part],
  }, seed);
  const publicKey = ed25519PublicKey(seed);
  expect(parseMetaCheckpoint(JSON.parse(JSON.stringify(frame)))).toEqual(frame);
  expect(() => verifyMetaCheckpointSignature(frame, publicKey)).not.toThrow();
  expect(() => verifyMetaCheckpointSignature({ ...frame, base: { ...base, seq: 2 } }, publicKey)).toThrow();
  expect(() => parseMetaCheckpoint({ ...frame, from: base })).toThrow();
  expect(() => parseMetaCheckpoint({ ...frame, ckpt: { ...frame.ckpt, account: author } })).toThrow();
  expect(() => parseMetaCheckpoint({ ...frame, parts: [{ ...part, fileKey: part.blob }] })).toThrow();
});

test("checkpoint parts preserve signed proofs across chunks and reject altered objects", () => {
  const proofs = Array.from({ length: 8 }, (_, n) => buildMeta({
    thread, author: { deviceId: author, signingSeed: seed }, key: { id: "k1", key },
    update: { field: `draft:${author}`, value: { text: "x".repeat(10_000), refs: [], attachments: [] }, hlc: { dev: author, n: n + 1, wall: 1 } },
  }));
  const { part, ciphertext } = sealMetaCheckpointPart(proofs, key);
  expect(openMetaCheckpointPart(part, ciphertext, key)).toEqual(proofs);
  const empty = sealMetaCheckpointPart([], key);
  expect(openMetaCheckpointPart(empty.part, empty.ciphertext, key)).toEqual([]);
  expect(sealMetaCheckpointPart([], key).part.blob).not.toBe(empty.part.blob);
  expect(() => openMetaCheckpointPart(part, ciphertext, seed)).toThrow();
  expect(() => openMetaCheckpointPart(part, ciphertext.subarray(0, -1), key)).toThrow();
  const last = ciphertext.length - 1;
  ciphertext[last] = ciphertext[last]! ^ 1;
  expect(() => openMetaCheckpointPart(part, ciphertext, key)).toThrow();
  expect(() => openMetaCheckpointPart({ ...part, blob: metaEnvelopeDigest(ciphertext) }, ciphertext, key)).toThrow();
});
