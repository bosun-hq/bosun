import type { CommandEnvelope } from "@bosun/protocol";

const RECIPIENT_LIMIT = 32;
const TOTAL_BYTES = 4 * 1024 * 1024;
const MAX_DELAY_MS = 30_000;

type Pending = {
  envelope: CommandEnvelope;
  deadline: number;
  charge: number;
  delay: number;
  refused: boolean;
  untilQueued: boolean;
  timer?: ReturnType<typeof setTimeout>;
};

/** Retain exact sealed bytes until custody is confirmed, then release the retry slot. */
export class MailboxRetries {
  private readonly pending = new Map<string, Pending>();
  private readonly recipientCounts = new Map<string, number>();
  private bytes = 0;

  constructor(private readonly send: (envelope: CommandEnvelope) => boolean) {}

  add(envelope: CommandEnvelope, deadline: number, journaled = false, untilQueued = false): boolean {
    if (this.pending.has(envelope.id)) return false;
    // Envelope fields use ASCII. An existing durable journal owns its own admission limits.
    const charge = journaled ? 0 : JSON.stringify(envelope).length;
    const count = this.recipientCounts.get(envelope.to) ?? 0;
    if (charge && (count >= RECIPIENT_LIMIT || this.bytes + charge > TOTAL_BYTES)) return false;
    this.pending.set(envelope.id, { envelope, deadline, charge, delay: 1000, refused: false, untilQueued });
    if (charge) this.recipientCounts.set(envelope.to, count + 1);
    this.bytes += charge;
    return true;
  }

  refuse(id: string, to: unknown): boolean {
    const pending = this.pending.get(id);
    if (!pending || pending.envelope.to !== to) return false;
    pending.refused = true;
    this.schedule(pending);
    return true;
  }

  refused(id: string): boolean {
    return this.pending.get(id)?.refused === true;
  }

  awaitingReceipt(id: string): void {
    const pending = this.pending.get(id);
    if (pending?.untilQueued) this.schedule(pending);
  }

  release(id: string): void {
    const pending = this.pending.get(id);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.pending.delete(id);
    if (!pending.charge) return;
    const recipient = pending.envelope.to;
    const count = this.recipientCounts.get(recipient)!;
    if (count === 1) this.recipientCounts.delete(recipient);
    else this.recipientCounts.set(recipient, count - 1);
    this.bytes -= pending.charge;
  }

  private schedule(pending: Pending): void {
    if (pending.timer) return;
    const delay = Math.min(MAX_DELAY_MS, Math.round(pending.delay * (1 + Math.random())));
    if (Date.now() + delay >= pending.deadline) return;
    pending.delay = Math.min(MAX_DELAY_MS, pending.delay * 2);
    pending.timer = setTimeout(() => {
      delete pending.timer;
      if (Date.now() >= pending.deadline || this.pending.get(pending.envelope.id) !== pending) return;
      // After a send has entered the transport, receipt loss is uncertain again.
      pending.refused = false;
      try {
        if (this.send(pending.envelope)) {
          if (pending.untilQueued && this.pending.get(pending.envelope.id) === pending) this.schedule(pending);
          return;
        }
      } catch { /* The connection may be between ready account sessions. */ }
      if (this.pending.get(pending.envelope.id) !== pending) return;
      pending.refused = true;
      this.schedule(pending);
    }, delay);
    (pending.timer as { unref?: () => void }).unref?.();
  }
}
