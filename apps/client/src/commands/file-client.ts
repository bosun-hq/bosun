import { ProtocolError, type CommandEnvelope } from "@bosun/protocol";
import { FILE_REPLY_TIMEOUT_MS, FileResultCollector, type FileRequest, type VerifiedFileResult } from "./file-results";
import type { MailboxRetries } from "./mailbox-retries";

type PendingLane = "list" | "read";

type PendingRead = {
  target: string;
  lane: PendingLane;
  collector: FileResultCollector;
  deadline: number;
  onProgress?: ((loadedBytes: number, totalBytes?: number) => void) | undefined;
  fail(error: unknown): void;
  finish(value: VerifiedFileResult): void;
};

const MAX_PENDING_READS_PER_MACHINE = 2;
const MAX_PENDING_LISTS_PER_MACHINE = 1;

export class FileCommandClient {
  private readonly pending = new Map<string, PendingRead>();

  constructor(private readonly send: (envelope: CommandEnvelope) => boolean, private readonly retries?: MailboxRetries) {}

  private countPending(target: string, lane: PendingLane): number {
    let count = 0;
    for (const entry of this.pending.values()) {
      if (entry.target === target && entry.lane === lane) count++;
    }
    return count;
  }

  request(
    envelope: CommandEnvelope,
    body: FileRequest,
    signal?: AbortSignal,
    onProgress?: (loadedBytes: number, totalBytes?: number) => void,
  ): Promise<VerifiedFileResult> {
    if (signal?.aborted) return Promise.reject(new ProtocolError("cancelled", "File read cancelled"));
    const lane: PendingLane = body.op === "fs.listTree" ? "list" : "read";
    const limit = lane === "list" ? MAX_PENDING_LISTS_PER_MACHINE : MAX_PENDING_READS_PER_MACHINE;
    if (this.countPending(envelope.to, lane) >= limit) {
      return Promise.reject(new ProtocolError("busy", "Too many file reads"));
    }
    const collector = new FileResultCollector(envelope, body);
    const deadline = Date.now() + FILE_REPLY_TIMEOUT_MS;
    if (this.retries && !this.retries.add(envelope, deadline)) {
      return Promise.reject(new ProtocolError("mailbox_full", "The local mailbox retry queue is full"));
    }
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        this.pending.delete(envelope.id);
        this.retries?.release(envelope.id);
        collector.clear();
      };
      const fail = (error: unknown) => { cleanup(); reject(error); };
      const abort = () => fail(new ProtocolError("cancelled", "File read cancelled"));
      const timer = setTimeout(() => {
        if (this.retries?.refused(envelope.id)) return fail(new ProtocolError("mailbox_full", "The recipient mailbox is full"));
        this.expire(envelope.id);
      }, FILE_REPLY_TIMEOUT_MS);
      this.pending.set(envelope.id, {
        collector, target: envelope.to, lane, deadline, onProgress, fail, finish: (value) => { cleanup(); resolve(value); },
      });
      signal?.addEventListener("abort", abort, { once: true });
      try {
        if (!this.send(envelope)) fail(new ProtocolError("not_sent", "Relay did not accept the file read"));
      } catch (error) { fail(error); }
    });
  }

  receiveMailbox({ id, to, t, duplicate }: Record<string, unknown>): void {
    if (typeof id !== "string" || typeof to !== "string" || this.pending.get(id)?.target !== to) return;
    if (t === "queued" && typeof duplicate === "boolean") this.retries?.release(id);
  }

  /** Check a verified sender and request before accepting the sender's checkpoint. */
  expects(envelope: CommandEnvelope, body: Record<string, unknown>): boolean | undefined {
    const pending = this.lookup(body);
    return pending?.collector.matches(envelope, body);
  }

  /** Undefined means the reply belongs to another command or a closed request. */
  receive(envelope: CommandEnvelope, body: Record<string, unknown>): "handled" | "drop" | undefined {
    const pending = this.lookup(body);
    if (!pending) return;
    if (Date.now() >= pending.deadline) {
      pending.fail(new ProtocolError("expired", "File result expired"));
      return "drop";
    }
    try {
      const result = pending.collector.accept(envelope, body);
      if (result === "drop") return result;
      if (result === "staged") {
        const { loadedBytes, totalBytes } = pending.collector.progress();
        pending.onProgress?.(loadedBytes, totalBytes);
      } else {
        pending.onProgress?.(result.bytes.length, result.bytes.length);
        pending.finish(result);
      }
    } catch (error) {
      pending.fail(error);
    }
    return "handled";
  }

  rejectCheckpoint(envelope: CommandEnvelope, body: Record<string, unknown>, error: unknown): void {
    const pending = this.lookup(body);
    if (pending?.collector.matches(envelope, body)) pending.fail(error);
  }

  expire(id: string): void {
    this.pending.get(id)?.fail(new ProtocolError("expired", "File result expired"));
  }

  cancel(error: ProtocolError): void {
    for (const pending of this.pending.values()) pending.fail(error);
  }

  private lookup(body: Record<string, unknown>): PendingRead | undefined {
    return typeof body.replyTo === "string" ? this.pending.get(body.replyTo) : undefined;
  }
}
