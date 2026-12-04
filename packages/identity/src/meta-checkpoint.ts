import {
  b64u, equalMetaCursor, openMetaCheckpointPart, parseMetaCheckpoint, ProtocolError,
  verifyMetaCheckpointSignature, type MetaEnvelope, type MetaStreamCursor,
} from "@bosun/protocol";
import { DeviceList } from "./device-list.ts";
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
  const historical = DeviceList.verify(list.entries.slice(0, checkpoint.ckpt.seq), { account: list.account });
  historical.requireActive(checkpoint.author, "client");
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
