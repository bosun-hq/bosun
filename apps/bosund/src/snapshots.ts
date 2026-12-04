import { stageThreadMetaProofs } from "@bosun/identity";
import {
  b64u, openRecord, ProtocolError, SnapshotProjection, stageSnapshot,
  type SnapshotBlobs,
} from "@bosun/protocol";
import type { IdentityProvider } from "./identity.ts";
import type { DaemonStore } from "./store.ts";
import { envelopeHash, type ThreadWriter } from "./writer.ts";

const RECORD_INTERVAL = 2_000;
const DAY_MS = 24 * 60 * 60 * 1_000;
const BLOB_TOUCH_INTERVAL_MS = 30 * DAY_MS;
const REPLAY_PAGE = 200;

export type CaptureHead = { thread: string; epoch: number; seq: number; headHash: string };
/** A complete verified metadata view for this exact record head, including retained originals from earlier snapshots.
 * Undefined defers capture. An empty iterable represents a verified empty view. The source keeps deferred proofs
 * available for metadata replay and cancels outstanding requests when the session signal aborts. */
export type SnapshotProofSource = (
  head: Readonly<CaptureHead>, signal: AbortSignal,
) => Promise<Iterable<unknown> | undefined>;

export class SnapshotMaintenance {
  private running: Promise<void> | undefined;
  private readonly lastBlobTouch = new Map<string, number>();

  constructor(
    private readonly store: DaemonStore,
    private readonly identity: IdentityProvider,
    private readonly blobs: SnapshotBlobs,
    private readonly proofs: SnapshotProofSource,
    private readonly now: () => number,
    private readonly log: (line: string) => void,
    private readonly threadBlobs?: (thread: string) => SnapshotBlobs,
    private readonly activeThreadBlobs?: (thread: string) => readonly string[],
    private readonly touchBlobs?: (thread: string, blobs: readonly string[]) => Promise<void>,
  ) {}

  tick(writers: readonly ThreadWriter[], signal: AbortSignal): Promise<void> {
    return this.running ??= this.run(writers, signal).finally(() => { this.running = undefined; });
  }

  private async renewBlobs(thread: string, force: boolean, signal: AbortSignal): Promise<void> {
    if (signal.aborted || !this.activeThreadBlobs || !this.touchBlobs) return;
    if (!this.identity.canWriteThread(thread) || !this.store.lastEnvelope(thread)) return;
    const now = this.now();
    const last = this.lastBlobTouch.get(thread);
    if (!force && last !== undefined && now - last < BLOB_TOUCH_INTERVAL_MS) return;
    const blobs = this.activeThreadBlobs(thread);
    if (!blobs.length) {
      this.lastBlobTouch.set(thread, now);
      return;
    }
    try {
      await this.touchBlobs(thread, blobs);
      this.lastBlobTouch.set(thread, now);
    } catch {
      if (!signal.aborted) this.log(`blob touch deferred thread=${thread} count=${blobs.length}`);
    }
  }

  private async run(writers: readonly ThreadWriter[], signal: AbortSignal): Promise<void> {
    for (const writer of writers) {
      if (signal.aborted || this.identity.list.frozen) return;
      let captured = false;
      try {
        captured = await this.capture(writer, signal);
      } catch (error) {
        const code = error instanceof ProtocolError ? error.code : error instanceof Error ? error.name : "unknown";
        if (!signal.aborted) this.log(`snapshot deferred thread=${writer.thread} error=${code}`);
      }
      await this.renewBlobs(writer.thread, captured, signal);
    }
  }

  private async capture(writer: ThreadWriter, signal: AbortSignal): Promise<boolean> {
    const { thread } = writer;
    const blobs = this.threadBlobs?.(thread) ?? this.blobs;
    const last = this.store.lastEnvelope(thread);
    if (!last || !this.identity.canWriteThread(thread)) return false;
    const { epoch, seq } = last;
    const count = epoch === 0 ? seq : seq - 1;
    if (!count) return false;
    const now = this.now();
    const [first] = this.store.log.readRecords(thread, { epoch, limit: 1 });
    if (!first || (count < RECORD_INTERVAL && now - first.appendedAt < DAY_MS)) return false;

    const listSeq = this.identity.list.head?.seq;
    const threadKey = this.identity.threadKey(thread);
    if (threadKey.id !== last.key) return false;
    const target = { thread, epoch, seq, headHash: b64u(envelopeHash(last)) };
    const current = () => {
      if (signal.aborted || this.identity.list.frozen || this.identity.list.head?.seq !== listSeq) return false;
      const ack = this.store.uplink(thread);
      const local = this.store.log.head(thread);
      return !ack.diverged && !ack.blocked && ack.epoch === epoch && ack.seq === seq &&
        local?.epoch === epoch && local.seq === seq && this.identity.canWriteThread(thread) &&
        this.identity.threadKey(thread).id === threadKey.id;
    };
    if (!current()) return false;
    const proofs = await this.proofs(target, signal);
    if (proofs === undefined || !current()) return false;

    const metaContext = this.identity.threadMetaContext(thread);
    const meta = new Map(stageThreadMetaProofs(proofs, metaContext, epoch).map(proof => [proof.sig, proof]));
    const device = this.identity.list.writer(this.identity.machine.device);
    const context = {
      thread, writer: device,
      threadKeys: (key: string, at: number) => this.identity.keyForRecord(thread, key, at),
    };
    const projection = new SnapshotProjection(thread);
    for (let e = 0; e <= epoch; e++) {
      let after = 0;
      while (e < epoch || after < seq) {
        const limit = e === epoch ? Math.min(REPLAY_PAGE, seq - after) : REPLAY_PAGE;
        const page = this.store.envelopesAfter(thread, e, after, limit);
        if (!page.length) break;
        for (const { envelope } of page) {
          const record = openRecord(envelope, context);
          if (record.supported && record.body.kind === "snapshot") {
            const staged = await stageSnapshot(record, blobs,
              raws => stageThreadMetaProofs(raws, metaContext, epoch));
            if ("proofs" in staged) for (const proof of staged.proofs) meta.set(proof.sig, proof);
          }
          await projection.apply(record, undefined, { replay: true });
          after = envelope.seq;
        }
        await Bun.sleep(0);
        if (!current()) return false;
      }
    }
    const position = projection.position();
    if (position.epoch !== epoch || position.seq !== seq || position.headHash !== target.headHash) return false;

    const candidate = await projection.prepare({
      writer: { deviceId: device.deviceId, signingSeed: this.identity.machine.sign.seed },
      threadKey, now, meta: [...meta.values()], maxEnvelopeBytes: writer.maxBytes,
      blobs: {
        upload: bytes => {
          if (!current()) throw new ProtocolError("snapshot_stale", "The writer head changed before part upload");
          return blobs.upload(bytes);
        },
        download: blobs.download.bind(blobs),
      },
    });
    if (current()) {
      writer.appendScheduledSnapshot(candidate, now);
      return true;
    }
    return false;
  }
}
