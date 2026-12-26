/**
 * Sends one subscription per thread without exceeding what the relay accepts from an account.
 *
 * The relay cuts a connection that has too many unanswered messages, and all devices of an account share one
 * message rate. An account with hundreds of threads would lose its connection each time it opens.
 */

/** The relay's default for a connection. A newer relay names its own in `welcome`. */
const DEFAULT_LIMIT = 256;
/** Subscriptions kept free for the account's own lists and for threads the user opens. */
const RESERVED = 24;
/** The oldest supported relay allows 32 unanswered messages, and other requests need room too. */
const MAX_IN_FLIGHT = 12;
/** Each thread also costs a second request and an acknowledgement, so one device stays far below the account's 250 a second. */
const PER_SECOND = 50;
const MIN_PER_SECOND = 6;
/** After this time without another cut, requests go out twice as fast again. */
const RECOVERY_MS = 60_000;
const BURST = 40;
/** A subscription without an answer gives its place to the next one after this time. */
const ANSWER_TIMEOUT_MS = 5_000;

export interface ThreadSubscription extends Record<string, unknown> {
  t: "sub";
  thread: string;
}

export interface SubscriptionPacerOptions {
  send(message: ThreadSubscription): void;
  /** Sorts waiting threads: the higher value goes first. The later request goes first when equal. */
  rank(thread: string): number;
  /** The connection has no room for this thread until the user opens it. */
  held(thread: string): void;
  now?(): number;
}

export class SubscriptionPacer {
  private readonly waiting = new Map<string, ThreadSubscription>();
  private readonly inFlight = new Map<string, { at: number; metadata: boolean }>();
  private readonly sent = new Set<string>();
  /** Threads the user opened, the latest last. They keep their place across connections. */
  private readonly opened = new Set<string>();
  private limit = DEFAULT_LIMIT;
  private perSecond = PER_SECOND;
  private slowedAt = 0;
  private tokens = BURST;
  private refilledAt: number;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private readonly now: () => number;

  constructor(private readonly options: SubscriptionPacerOptions) {
    this.now = options.now ?? (() => performance.now());
    this.refilledAt = this.now();
  }

  /** A new connection starts without subscriptions. */
  reset(limit?: unknown): void {
    this.waiting.clear();
    this.inFlight.clear();
    this.sent.clear();
    this.limit = typeof limit === "number" && Number.isSafeInteger(limit) && limit > 0 ? limit : DEFAULT_LIMIT;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  /** The relay cut the connection for too many messages. Other devices of the account may use most of its rate. */
  slowDown(): void {
    this.perSecond = Math.max(MIN_PER_SECOND, this.perSecond / 2);
    this.slowedAt = this.refilledAt = this.now();
    this.tokens = 0;
  }

  subscribe(message: ThreadSubscription): void {
    // Another request for a thread, for example from an earlier place, replaces the one before it.
    this.inFlight.delete(message.thread);
    this.waiting.delete(message.thread);
    this.waiting.set(message.thread, message);
    // Everything queued by the same message is sorted together.
    this.schedule(0);
  }

  /** The user opened this thread, so it does not wait for the others. */
  open(thread: string): void {
    this.opened.delete(thread);
    this.opened.add(thread);
    if (this.opened.size > RESERVED / 2) this.opened.delete(this.opened.values().next().value!);
    if (this.waiting.has(thread)) this.schedule(0);
  }

  forget(thread: string): void {
    this.waiting.delete(thread);
    this.opened.delete(thread);
    if (this.inFlight.delete(thread)) this.schedule(0);
  }

  /** Whether the relay refused a thread the user opened. A new connection then takes that thread first. */
  refused(thread: string): boolean {
    this.sent.delete(thread);
    if (this.inFlight.delete(thread)) this.schedule(0);
    return this.opened.has(thread);
  }

  receive(message: Record<string, unknown>): void {
    if (typeof message.thread !== "string") return;
    const request = this.inFlight.get(message.thread);
    if (!request) return;
    const done = message.t === "meta_live" || message.t === "error" || message.t === "sub_end" ||
      (message.t === "page_end" && message.more !== true && !request.metadata);
    if (!done) return;
    this.inFlight.delete(message.thread);
    this.schedule(0);
  }

  private schedule(delay: number): void {
    if (this.waiting.size === 0) return;
    if (this.timer) {
      if (delay > 0) return;
      clearTimeout(this.timer);
    }
    this.timer = setTimeout(() => {
      this.timer = null;
      this.drain();
    }, delay);
  }

  private drain(): void {
    const now = this.now();
    if (this.perSecond < PER_SECOND && now - this.slowedAt >= RECOVERY_MS) {
      this.perSecond = Math.min(PER_SECOND, this.perSecond * 2);
      this.slowedAt = now;
    }
    this.tokens = Math.min(BURST, this.tokens + ((now - this.refilledAt) * this.perSecond) / 1000);
    this.refilledAt = now;
    let oldest = Infinity;
    for (const [thread, { at }] of this.inFlight) {
      if (now - at >= ANSWER_TIMEOUT_MS) this.inFlight.delete(thread);
      else oldest = Math.min(oldest, at);
    }
    const order = [...this.opened].reverse();
    // A thread that has its place on this connection finishes before another one starts.
    const place = (thread: string) => this.opened.has(thread) ? order.indexOf(thread) : order.length + (this.sent.has(thread) ? 0 : 1);
    const queue = [...this.waiting.keys()].reverse()
      .sort((a, b) => place(a) - place(b) || this.options.rank(b) - this.options.rank(a));
    for (const thread of queue) {
      if (!this.opened.has(thread) && !this.sent.has(thread) && this.sent.size >= this.limit - RESERVED) {
        // It keeps waiting, so opening it later still sends its request.
        this.options.held(thread);
        continue;
      }
      if (this.inFlight.size >= MAX_IN_FLIGHT) return this.schedule(Math.max(1, oldest + ANSWER_TIMEOUT_MS - now));
      if (this.tokens < 1) return this.schedule(Math.ceil(((1 - this.tokens) * 1000) / this.perSecond));
      this.tokens -= 1;
      const message = this.waiting.get(thread)!;
      this.waiting.delete(thread);
      this.sent.add(thread);
      this.inFlight.set(thread, { at: now, metadata: message.metaResume !== undefined });
      oldest = Math.min(oldest, now);
      this.options.send(message);
    }
  }
}
