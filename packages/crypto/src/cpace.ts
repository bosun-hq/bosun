// draft-irtf-cfrg-cpace-21, CPACE-RISTR255-SHA512, initiator/responder mode.
import { ristretto255, ristretto255_hasher } from "@noble/curves/ed25519.js";
import { sha512 } from "@noble/hashes/sha2.js";
import { concatBytes } from "@noble/hashes/utils.js";

const utf8 = (s: string) => new TextEncoder().encode(s);
const DSI = utf8("CPaceRistretto255");
const DSI_ISK = utf8("CPaceRistretto255_ISK");
const EMPTY = new Uint8Array();
const Point = ristretto255.Point;

function lengthPrefix(length: number): Uint8Array {
  const prefix: number[] = [];
  while (length >= 128) {
    prefix.push((length % 128) + 128);
    length = Math.floor(length / 128);
  }
  prefix.push(length);
  return Uint8Array.from(prefix);
}

/** Appendix A.1: length-value concatenation, with unsigned LEB128 lengths. */
function lv(...fields: Uint8Array[]): Uint8Array {
  return concatBytes(...fields.flatMap((field) => [lengthPrefix(field.length), field]));
}

export function cpaceGenerator(prs: Uint8Array, ci: Uint8Array, sid: Uint8Array) {
  const prefixSize = 1 + DSI.length + lengthPrefix(prs.length).length + prs.length;
  const padding = Math.max(0, sha512.blockLen - 1 - prefixSize);
  const input = lv(DSI, prs, new Uint8Array(padding), ci, sid);
  const uniform = sha512(input);
  try {
    // Noble 2.x calls the raw 64-byte hash_to_ristretto255 map deriveToCurve.
    return ristretto255_hasher.deriveToCurve!(uniform);
  } finally {
    input.fill(0);
    uniform.fill(0);
  }
}

export type CPaceRole = "initiator" | "responder";

export function startCPace(
  role: CPaceRole, prs: Uint8Array, ci: Uint8Array, sid: Uint8Array,
  options: { additionalData?: Uint8Array; scalar?: bigint } = {},
) {
  // Rejection sampling of exactly the draft's 252-bit little-endian scalars.
  function scalar252(): bigint {
    const bytes = crypto.getRandomValues(new Uint8Array(32));
    bytes[31]! &= 15;
    let result = 0n;
    for (let i = bytes.length - 1; i >= 0; i--) result = (result << 8n) | BigInt(bytes[i]!);
    bytes.fill(0);
    return result;
  }

  let scalar = options.scalar ?? scalar252();
  while (scalar === 0n && options.scalar === undefined) scalar = scalar252();
  const generator = cpaceGenerator(prs, ci, sid);
  if (generator.equals(Point.ZERO)) throw new Error("CPace generator is the identity");
  const ownShare = generator.multiply(scalar).toBytes();
  const ownAD = options.additionalData?.slice() ?? EMPTY;
  const sessionId = sid.slice();

  return {
    share: ownShare.slice(),
    finish(peerShare: Uint8Array, peerAD = EMPTY): Uint8Array {
      if (scalar === 0n) throw new Error("CPace exchange already consumed");
      try {
        const peer = Point.fromBytes(peerShare);
        if (peer.equals(Point.ZERO)) throw new Error("CPace share is the identity");
        const shared = peer.multiply(scalar).toBytes();
        const fields = role === "initiator" ? [ownShare, ownAD, peerShare, peerAD] : [peerShare, peerAD, ownShare, ownAD];
        const input = lv(DSI_ISK, sessionId, shared, ...fields);
        try {
          return sha512(input);
        } finally {
          shared.fill(0);
          input.fill(0);
        }
      } finally {
        scalar = 0n;
      }
    },
    dispose(): void {
      // JavaScript bigint is immutable. Drop the reference when a handshake is interrupted or completed.
      scalar = 0n;
    },
  };
}

export function pairingSessionId(rv: Uint8Array): Uint8Array {
  return sha512.create().update(utf8("bosun/pair-sid/v0")).update(rv).digest().slice(0, 16);
}
