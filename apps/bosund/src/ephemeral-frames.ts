import type { FramePayload } from "@bosun/protocol";

export type FrameScope = { thread: string; epoch: number; key: string };
type Pending = { scope: FrameScope; body: FramePayload };
type Stream = {
  item: string; part: string; through: number; prefix: string | undefined; bytes: number;
  blocked: boolean; scope: FrameScope;
};

const MAX_PREFIX_BYTES = 64 * 1024;
const MAX_BUFFER_BYTES = 4 * 1024 * 1024;
const MAX_ENTRIES = 128;

export class EphemeralFrames {
  private readonly streams = new Map<string, Stream>();
  private readonly progress = new Map<string, Pending>();
  private bytes = 0;

  offer(scope: FrameScope, body: FramePayload, send: (frame: Pending) => boolean): void {
    const frame = { scope, body };
    if (body.kind === "heartbeat" && typeof body.run === "string") {
      const id = JSON.stringify([scope.thread, scope.epoch, scope.key, body.run]);
      this.progress.delete(id);
      if (send(frame)) return;
      if (this.progress.size >= MAX_ENTRIES) this.progress.delete(this.progress.keys().next().value!);
      this.progress.set(id, frame);
      return;
    }
    if (body.kind !== "delta" || typeof body.item !== "string" || typeof body.part !== "string" || typeof body.text !== "string" ||
        typeof body.idx !== "number" || !Number.isSafeInteger(body.idx + 1) || body.idx < 0) {
      send(frame);
      return;
    }
    const id = JSON.stringify([scope.thread, scope.epoch, scope.key, body.item, body.part]);
    const prior = this.streams.get(id);
    if (prior && body.idx <= prior.through) { send(frame); return; }
    const bytes = Buffer.byteLength(body.text);
    const complete = body.idx === 0 || (prior?.prefix !== undefined && body.idx === prior.through + 1);
    const nextBytes = (prior?.bytes ?? 0) + bytes;
    const prefix = complete && nextBytes <= MAX_PREFIX_BYTES ? (prior?.prefix ?? "") + body.text : undefined;
    if (prior) this.deleteStream(id, prior);
    const stream: Stream = { scope, item: body.item, part: body.part, through: body.idx,
      prefix, bytes: prefix === undefined ? 0 : nextBytes, blocked: prior?.blocked ?? false };
    while (this.streams.size && (this.streams.size >= MAX_ENTRIES || this.bytes + stream.bytes > MAX_BUFFER_BYTES)) {
      const [oldest, entry] = this.streams.entries().next().value!;
      this.deleteStream(oldest, entry);
    }
    this.streams.set(id, stream);
    this.bytes += stream.bytes;
    if (stream.blocked) {
      if (prefix !== undefined) stream.blocked = !send(this.snapshot(stream));
    } else stream.blocked = !send(frame);
  }

  flush(send: (frame: Pending) => boolean): void {
    for (const [id, frame] of this.progress) {
      if (!send(frame)) return;
      this.progress.delete(id);
    }
    for (const stream of this.streams.values()) {
      if (!stream.blocked || stream.prefix === undefined) continue;
      if (!send(this.snapshot(stream))) return;
      stream.blocked = false;
    }
  }

  get pending(): boolean {
    return this.progress.size > 0 || [...this.streams.values()].some(stream => stream.blocked && stream.prefix !== undefined);
  }

  removeThread(thread: string): void {
    for (const [id, stream] of this.streams) if (stream.scope.thread === thread) this.deleteStream(id, stream);
    for (const [id, frame] of this.progress) if (frame.scope.thread === thread) this.progress.delete(id);
  }

  clear(): void { this.streams.clear(); this.progress.clear(); this.bytes = 0; }

  private snapshot(stream: Stream): Pending {
    const { scope, item, part, through, prefix } = stream;
    return { scope, body: { kind: "delta_snapshot", item, part, through, text: prefix! } };
  }

  private deleteStream(id: string, stream: Stream): void {
    this.streams.delete(id);
    this.bytes -= stream.bytes;
  }
}
