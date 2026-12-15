import {
  b64u, equalMetaCursor, openMetaCheckpointPart, parseMetaCheckpoint, ProtocolError,
  verifyMetaCheckpointSignature, type MetaEnvelope, type MetaStreamCursor,
} from "@bosun/protocol";
import type { ThreadMetaContext } from "./meta.ts";

/** Authenticate the signed base and its opaque parts before any original proofs enter a reader. */
export async function verifyMetadataCheckpoint(
  raw: unknown, context: ThreadMetaContext, after: MetaStreamCursor, headEpoch: number,
  download: (blob: string, bytes: number) => Promise<Uint8Array>,
): Promise<{ base: MetaStreamCursor; proofs: MetaEnvelope[] }> {
  const checkpoint = parseMetaCheckpoint(raw);
  const { list, keyring } = context;
  list.requireOpen();
  if (checkpoint.account !== list.account || checkpoint.thread !== keyring.scope ||
      checkpoint.base.seq <= after.seq ||
      (checkpoint.from.seq === after.seq && !equalMetaCursor(checkpoint.from, after))) {
    throw new ProtocolError("meta_recovery", "Metadata checkpoint does not extend this subscription");
  }
  const signer = list.requireKnown(checkpoint.author);
  verifyMetaCheckpointSignature(checkpoint, signer.sign);
  const known = list.hashAt(checkpoint.ckpt.seq);
  if (!known || b64u(known) !== checkpoint.ckpt.hash) {
    throw new ProtocolError("meta_recovery", "Metadata checkpoint does not bind to the verified device list");
  }
  // The verified DeviceList already carries each device's exact role, addedSeq, and revokedSeq;
  // checking historical active client membership at ckpt.seq is O(1) without re-verifying from genesis.
  if (signer.addedSeq > checkpoint.ckpt.seq) {
    throw new ProtocolError("unknown_device", `unknown device ${checkpoint.author}`);
  }
  if (signer.role !== "client") {
    throw new ProtocolError("not_client", `${checkpoint.author} is a ${signer.role}, not a client`);
  }
  if (signer.revokedSeq !== undefined && signer.revokedSeq <= checkpoint.ckpt.seq) {
    throw new ProtocolError("revoked_device", `${checkpoint.author} was revoked at seq ${signer.revokedSeq}`);
  }
  const key = keyring.get(checkpoint.key);
  if (!key || key.fromEpoch > headEpoch) {
    throw new ProtocolError("missing_key", "The verified record cursor does not cover the metadata checkpoint key");
  }
  const proofs: MetaEnvelope[] = [];
  for (const part of checkpoint.parts) {
    const bytes = await download(part.blob, part.bytes);
    proofs.push(...openMetaCheckpointPart(part, bytes, key.secret));
  }
  list.requireOpen();
  return { base: checkpoint.base, proofs };
}
