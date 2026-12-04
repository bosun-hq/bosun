import {
  b64u, EMPTY_META_CURSOR, equalMetaCursor, extendMetaCursor, META_PAGE_BYTES, META_PAGE_ROWS,
  metaEnvelopeDigest, parseMetaEnvelope, parseMetaStreamCursor, type MetaEnvelope, type MetaStreamCursor,
} from "@bosun/protocol";
import { verifyMetadataCheckpoint, type ThreadMetaContext } from "@bosun/identity";
import type { RelayMessage } from "./relay-client.ts";
import type { CaptureHead } from "./snapshots.ts";

const encoder = new TextEncoder();

type Compaction = {
  context(thread: string): ThreadMetaContext;
  download(thread: string, blob: string, bytes: number, signal: AbortSignal): Promise<Uint8Array>;
};

export class SnapshotMetaReplay {
  private receivePage: ((message: RelayMessage) => void) | undefined;

  constructor(
    private readonly account: string,
    private readonly send: (message: RelayMessage) => boolean,
    private readonly compaction?: Compaction,
  ) {}

  receive(message: RelayMessage): void {
    this.receivePage?.(message);
  }

  read(head: Readonly<CaptureHead>, session: AbortSignal): Promise<MetaEnvelope[] | undefined> {
    if (session.aborted || this.receivePage) return Promise.resolve(undefined);
    const { thread, epoch, seq, headHash } = head;
    const signal = AbortSignal.any([session, AbortSignal.timeout(30_000)]);
    return new Promise(resolve => {
      let id: string;
      let cursor = EMPTY_META_CURSOR;
      let next = cursor;
      let target: MetaStreamCursor | undefined;
      let previousSample: MetaStreamCursor | undefined;
      let confirmed = false;
      let recovering = false;
      let finished = false;
      let count = 0;
      let bytes = 0;
      let checkpointProofs: MetaEnvelope[] = [];
      const rows: { at: MetaStreamCursor; envelope: MetaEnvelope }[] = [];
      const finish = (proofs?: MetaEnvelope[]) => {
        if (finished) return;
        finished = true;
        this.receivePage = undefined;
        signal.removeEventListener("abort", abort);
        resolve(proofs);
      };
      const abort = () => finish();
      const subscribe = () => {
        confirmed = false;
        id = b64u(crypto.getRandomValues(new Uint8Array(16)));
        const compact = this.compaction && { compact: true, reject: true };
        if (!this.send({ v: 0, t: "sub", thread, epoch, after: seq, metaResume: { id, after: cursor, ...compact } })) finish();
      };
      const recover = async (raw: unknown, compaction: Compaction) => {
        const { base, proofs } = await verifyMetadataCheckpoint(raw, compaction.context(thread), cursor, epoch,
          (blob, bytes) => compaction.download(thread, blob, bytes, signal));
        if (finished) return;
        // Once sampled, the capture tip is fixed. A newer base cannot prove its missing prefix separately.
        if (target && (base.seq > target.seq || (base.seq === target.seq && !equalMetaCursor(base, target)))) {
          return finish();
        }
        cursor = next = base;
        checkpointProofs = proofs;
        rows.length = 0;
        count = bytes = 0;
        recovering = false;
        subscribe();
      };
      signal.addEventListener("abort", abort, { once: true });
      this.receivePage = message => {
        if (message.thread !== thread || recovering) return;
        try {
          if (message.t === "page_end") {
            const remote = message.head as Record<string, unknown> | null;
            if (message.more !== false || message.count !== 0 || remote?.epoch !== epoch ||
                remote.seq !== seq || remote.hash !== headHash) return finish();
            confirmed = true;
          } else if (message.t === "meta") {
            if (!confirmed) return finish();
            const envelope = parseMetaEnvelope(message);
            const encoded = encoder.encode(JSON.stringify(message));
            bytes += encoded.length;
            if (++count > META_PAGE_ROWS || bytes > META_PAGE_BYTES) return finish();
            next = extendMetaCursor(this.account, thread, next, metaEnvelopeDigest(encoded));
            rows.push({ at: next, envelope });
          } else if (message.t === "meta_page_end" && message.id === id) {
            const sample = parseMetaStreamCursor(message.head);
            if (!confirmed || message.count !== count ||
                !equalMetaCursor(parseMetaStreamCursor(message.after), cursor) ||
                !equalMetaCursor(parseMetaStreamCursor(message.next), next) ||
                sample.seq < next.seq || (sample.seq === next.seq && !equalMetaCursor(sample, next)) ||
                (previousSample && (sample.seq < previousSample.seq ||
                  (sample.seq === previousSample.seq && !equalMetaCursor(sample, previousSample)))) ||
                (!count && !equalMetaCursor(sample, next))) return finish();
            target ??= sample;
            previousSample = sample;
            if (next.seq >= target.seq) {
              const tip = cursor.seq === target.seq ? cursor : rows.find(row => row.at.seq === target!.seq)?.at;
              if (!tip || !equalMetaCursor(tip, target)) return finish();
              if (!this.send({ v: 0, t: "meta_page_ack", thread, id, next })) return finish();
              return finish([...checkpointProofs, ...rows.filter(row => row.at.seq <= target!.seq).map(row => row.envelope)]);
            }
            cursor = next;
            count = bytes = 0;
            if (!this.send({ v: 0, t: "meta_page_ack", thread, id, next })) finish();
          } else if (message.t === "meta_reset_required" && message.id === id) {
            if (!confirmed || count || !this.compaction || !message.checkpoint) return finish();
            recovering = true;
            void recover(message.checkpoint, this.compaction).catch(() => finish());
          } else if (message.t === "error") {
            finish();
          }
        } catch {
          finish();
        }
      };
      subscribe();
    });
  }
}
