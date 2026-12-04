import { parseCommandEnvelope } from "@bosun/identity";
import type { RelayMessage } from "./relay-client.ts";

const LIMIT = 4096;
const TTL = 7 * 24 * 60 * 60_000;
type Entry = { id: string; to: string; expiresAt: number; attempts: number; retryAt: number };

/** Timing only. The existing sealed outboxes remain the source of every retry. */
export class MailboxRetry {
  private readonly entries = new Map<string, Entry>();
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly now: () => number, private readonly wake: () => void) {}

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
    return true;
  }

  settled(message: RelayMessage): void {
    if (typeof message.id !== "string") return;
    if (typeof message.to === "string") this.entries.delete(`${message.to}/${message.id}`);
    else for (const [key, entry] of this.entries) if (message.id === entry.id) this.entries.delete(key);
  }

  disconnect(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    for (const [key, entry] of this.entries) {
      if (!entry.attempts) this.entries.delete(key);
      else if (entry.retryAt === Infinity) entry.retryAt = this.now();
    }
  }

  ready(): void {
    const now = this.now();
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
