// Catch-up cursor (§7): one lastAppliedSeq per (thread, epoch).
import { matchesPreviousHash } from "@bosun/crypto";
import { b64u, fromB64u } from "./b64.ts";
import type { OpenedRecord } from "./record.ts";
import { ProtocolError } from "./validate.ts";

export type Classification =
  | { action: "drop" } // seq <= lastAppliedSeq: duplicate
  | { action: "apply" } // seq == lastAppliedSeq + 1 and prev matches
  | { action: "fetch"; after: number } // gap: request after = lastAppliedSeq (exclusive)
  | { action: "chain_break" } // seq is next but prev does not match the head hash
  | { action: "enter_epoch" }; // seq 1 of epoch + 1: open it, then enterEpoch() decides (may ask to fetch the old tail)

export class ThreadCursor {
  constructor(public epoch: number, public lastAppliedSeq = 0, public headHash: Uint8Array = new Uint8Array(32)) {}

  classify(record: { epoch: number; seq: number; prev: string }): Classification {
    if (record.epoch < this.epoch) return { action: "drop" };
    // The next epoch's snapshot: whether its prev is our head, or we are still missing the old tail, is only
    // decidable from its authenticated body (upToSeq), so the caller opens it and calls enterEpoch().
    if (record.epoch === this.epoch + 1 && record.seq === 1) return { action: "enter_epoch" };
    if (record.epoch > this.epoch) return { action: "fetch", after: this.lastAppliedSeq };
    if (record.seq <= this.lastAppliedSeq) return { action: "drop" };
    if (record.seq > this.lastAppliedSeq + 1) return { action: "fetch", after: this.lastAppliedSeq };
    return matchesPreviousHash(fromB64u(record.prev), this.headHash) ? { action: "apply" } : { action: "chain_break" };
  }

  applied(seq: number, hash: Uint8Array): void {
    if (seq !== this.lastAppliedSeq + 1) throw new Error(`applied out of order: ${seq} after ${this.lastAppliedSeq}`);
    this.lastAppliedSeq = seq;
    this.headHash = hash;
  }

  /**
   * Switch to the next epoch with its opened snapshot (§7): seq 1 of epoch + 1, header prev = our head, and the
   * authenticated body says it closes exactly our epoch at our head. Throws ProtocolError otherwise.
   */
  enterEpoch(snapshot: OpenedRecord): { entered: true } | { entered: false; fetch: { epoch: number; after: number } } {
    const { envelope } = snapshot;
    if (envelope.epoch !== this.epoch + 1 || envelope.seq !== 1) throw new ProtocolError("bad_snapshot", "snapshot must be seq 1 of the next epoch");
    if (!snapshot.supported || snapshot.body.kind !== "snapshot") throw new ProtocolError("bad_snapshot", "first record of an epoch must be a snapshot");
    const d = snapshot.body.data;
    if (d.fromEpoch !== this.epoch || typeof d.upToSeq !== "number" || !Number.isSafeInteger(d.upToSeq) || typeof d.headHash !== "string" || d.headHash !== envelope.prev) {
      throw new ProtocolError("bad_snapshot", "snapshot body does not match its header");
    }
    // Ordinary catch-up: the closed epoch has records we have not applied yet. Fetch them first (§7).
    if (d.upToSeq > this.lastAppliedSeq) return { entered: false, fetch: { epoch: this.epoch, after: this.lastAppliedSeq } };
    if (d.upToSeq < this.lastAppliedSeq) throw new ProtocolError("chain_break", "snapshot closes our epoch before our head");
    if (!matchesPreviousHash(fromB64u(envelope.prev), this.headHash)) throw new ProtocolError("chain_break", "snapshot does not chain to our head");
    this.epoch = envelope.epoch;
    this.lastAppliedSeq = 1;
    this.headHash = snapshot.hash;
    return { entered: true };
  }

  /** A fresh client with no cached head starts from a verified snapshot (§7, trust rule a–b). */
  static fromSnapshot(snapshot: OpenedRecord): ThreadCursor {
    if (snapshot.envelope.seq !== 1 || !snapshot.supported || snapshot.body.kind !== "snapshot") {
      throw new ProtocolError("bad_snapshot", "a cursor can only start from an epoch's snapshot");
    }
    return new ThreadCursor(snapshot.envelope.epoch, 1, snapshot.hash);
  }
}

/** Relay-side append check (§3.1): seq = head + 1 and prev = head hash. For seq 1 of a new epoch pass the closed epoch's head. */
export function checkAppend(head: { seq: number; hash: Uint8Array }, record: { seq: number; prev: string }):
  { ok: true } | { ok: false; code: "seq_conflict" | "prev_mismatch" } {
  if (record.seq !== head.seq + 1) return { ok: false, code: "seq_conflict" };
  if (!matchesPreviousHash(fromB64u(record.prev), head.hash)) return { ok: false, code: "prev_mismatch" };
  return { ok: true };
}
