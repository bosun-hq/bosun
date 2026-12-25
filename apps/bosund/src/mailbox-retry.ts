import { parseCommandEnvelope } from "@bosun/identity";
import type { RelayMessage } from "./relay-client.ts";

const LIMIT = 4096;
/** The relay closes a connection that has too much unanswered, so a long backlog goes out in parts. */
const WINDOW = 16;
const TTL = 7 * 24 * 60 * 60_000;
type Entry = { id: string; to: string; expiresAt: number; attempts: number; retryAt: number };

const isUnanswered = (entry: Entry) => entry.attempts === 0 || entry.retryAt === Infinity;

/** Timing only. The existing sealed outboxes remain the source of every retry. */
export class MailboxRetry {
  private readonly entries = new Map<string, Entry>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private heldBack = false;

  constructor(private readonly now: () => number,
    /** Sends the outboxes again. False if it cannot do that yet. */
    private readonly wake: () => boolean | void) {}

  send(text: string, write: () => boolean): boolean {
    let ref: { id: string; to: string };
    try { ref = parseCommandEnvelope(JSON.parse(text)); } catch { return false; }
    const now = this.now();
    const key = `${ref.to}/${ref.id}`;
    const existing = this.entries.get(key);
    if (existing && (now >= existing.expiresAt || now < existing.retryAt)) return false;
    if (!existing && this.entries.size >= LIMIT) return false;
    if (!write()) return false;
    if (existing) {
      if (existing.attempts > 0) existing.retryAt = Infinity;
    } else {
      this.entries.set(key, { ...ref, expiresAt: now + TTL, attempts: 0, retryAt: 0 });
    }
    return true;
  }

  /** Sends part of a backlog through `send`, which has to call the method above. What does not fit now is sent by `wake`, after the relay answered for the earlier part. */
  sendBacklog(texts: Iterable<string>, send: (text: string) => boolean): void {
    let room = WINDOW - this.unanswered();
    for (const text of texts) {
      if (room <= 0) { this.heldBack = true; return; }
      let ref: { id: string; to: string };
      try { ref = parseCommandEnvelope(JSON.parse(text)); } catch { continue; }
      const entry = this.entries.get(`${ref.to}/${ref.id}`);
      if (entry && isUnanswered(entry)) continue;
      if (send(text)) room--;
    }
  }

  private unanswered(): number {
    let count = 0;
    for (const entry of this.entries.values()) if (isUnanswered(entry)) count++;
    return count;
  }

  private continueBacklog(): void {
    if (!this.heldBack || this.unanswered() > WINDOW / 2) return;
    this.heldBack = false;
    if (this.wake() === false) this.heldBack = true;
  }

  refused(message: RelayMessage): boolean {
    if (message.v !== 0 || message.t !== "error" || message.code !== "mailbox_full" ||
        typeof message.id !== "string" || typeof message.to !== "string") return false;
    const entry = this.entries.get(`${message.to}/${message.id}`);
    if (!entry) return false;
    const now = this.now();
    if (entry.retryAt > now && entry.retryAt !== Infinity) return true;
    const cap = Math.min(30_000, 1000 * 2 ** entry.attempts);
    entry.attempts++;
    entry.retryAt = now + 1000 + Math.floor(Math.random() * (cap - 999));
    this.schedule(now);
    this.continueBacklog();
    return true;
  }

  settled(message: RelayMessage): void {
    if (typeof message.id !== "string") return;
    if (typeof message.to === "string") this.entries.delete(`${message.to}/${message.id}`);
    else for (const [key, entry] of this.entries) if (message.id === entry.id) this.entries.delete(key);
    this.continueBacklog();
  }

  disconnect(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.heldBack = false;
    for (const [key, entry] of this.entries) {
      if (!entry.attempts) this.entries.delete(key);
      else if (entry.retryAt === Infinity) entry.retryAt = this.now();
    }
  }

  ready(): void {
    const now = this.now();
    this.continueBacklog();
    if ([...this.entries.values()].some(entry => entry.attempts > 0 && entry.retryAt <= now && entry.expiresAt > now)) this.wake();
    this.schedule(now);
  }

  prune(): void {
    const now = this.now();
    for (const [key, entry] of this.entries) if (now >= entry.expiresAt) this.entries.delete(key);
  }

  private schedule(now: number): void {
    clearTimeout(this.timer);
    let next = Infinity;
    for (const entry of this.entries.values()) {
      if (entry.attempts > 0 && entry.retryAt > now && entry.retryAt < entry.expiresAt) next = Math.min(next, entry.retryAt);
    }
    if (next !== Infinity) {
      this.timer = setTimeout(() => { this.wake(); this.schedule(this.now()); }, next - now);
      this.timer.unref();
    }
  }
}
