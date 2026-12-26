/**
 * Sends one subscription per thread without exceeding what the relay accepts from an account.
 *
 * The relay cuts a connection that has too many unanswered messages, and all devices of an account share one
 * message rate. An account with hundreds of threads would lose its connection each time it opens.
 *
 * One connection takes a limited number of threads and never gives a place back. An account with more of them gets
 * further connections ("lanes"), so that each thread is followed. Lane 0 is the connection itself.
 */

/** The relay's default for a connection. A newer relay names its own in `welcome`. */
const DEFAULT_LIMIT = 256;
/** Subscriptions kept free for the account's own lists and for threads the user opens. */
const RESERVED = 24;
/** Connections of one device, the first one included. */
const MAX_LANES = 8;
/** After a further connection failed, the next try waits this long. */
const LANE_RETRY_MS = 20_000;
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
  send(message: ThreadSubscription, lane: number): void;
  /** Opens a further connection. It answers with `laneOpened` or `laneFailed`. Without it, the threads beyond one connection are held. */
  openLane?(): void;
  /** Sorts waiting threads: the higher value goes first. The later request goes first when equal. */
  rank(thread: string): number;
  /** There is no room for this thread until the user opens it. */
  held(thread: string): void;
  now?(): number;
}

function subscriptionLimit(limit: unknown): number {
  return typeof limit === "number" && Number.isSafeInteger(limit) && limit > 0 ? limit : DEFAULT_LIMIT;
}

export class SubscriptionPacer {
  private readonly waiting = new Map<string, ThreadSubscription>();
  private readonly inFlight = new Map<string, { at: number; metadata: boolean }>();
  /** The lane that follows a thread. */
  private readonly sent = new Map<string, number>();
  /** How many threads each lane takes. */
  private lanes = [DEFAULT_LIMIT - RESERVED];
  private laneState: "free" | "opening" | "failed" = "free";
  private laneTimer: ReturnType<typeof setTimeout> | null = null;
  /** Threads the user opened, the latest last. They keep their place across connections. */
  private readonly opened = new Set<string>();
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
    this.lanes = [Math.max(0, subscriptionLimit(limit) - RESERVED)];
    this.laneState = "free";
    for (const timer of [this.timer, this.laneTimer]) if (timer) clearTimeout(timer);
    this.timer = this.laneTimer = null;
  }

  laneOpened(limit?: unknown): void {
    this.lanes.push(subscriptionLimit(limit));
    this.laneState = "free";
    this.schedule(0);
  }

  laneFailed(): void {
    this.laneState = "failed";
    this.laneTimer = setTimeout(() => {
      this.laneTimer = null;
      this.laneState = "free";
      this.schedule(0);
    }, LANE_RETRY_MS);
  }

  /** The lane that follows this thread. Everything about the thread goes through it. */
  laneOf(thread: string): number {
    return this.sent.get(thread) ?? 0;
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
    const canOpen = this.options.openLane !== undefined && this.lanes.length < MAX_LANES;
    const wanted = this.sent.size + [...this.waiting.keys()].filter(thread => !this.sent.has(thread)).length;
    if (canOpen && this.laneState === "free" && wanted > this.lanes.reduce((sum, places) => sum + places, 0)) {
      this.laneState = "opening";
      this.options.openLane!();
    }
    const used = this.lanes.map(() => 0);
    for (const lane of this.sent.values()) used[lane]!++;
    const order = [...this.opened].reverse();
    // A thread that has its place on this connection finishes before another one starts.
    const place = (thread: string) => this.opened.has(thread) ? order.indexOf(thread) : order.length + (this.sent.has(thread) ? 0 : 1);
    const queue = [...this.waiting.keys()].reverse()
      .sort((a, b) => place(a) - place(b) || this.options.rank(b) - this.options.rank(a));
    for (const thread of queue) {
      const free = this.lanes.findIndex((places, lane) => used[lane]! < places);
      if (!this.opened.has(thread) && !this.sent.has(thread) && free < 0) {
        // It keeps waiting, so a further lane or opening it later still sends its request.
        if (!canOpen) this.options.held(thread);
        continue;
      }
      if (this.inFlight.size >= MAX_IN_FLIGHT) return this.schedule(Math.max(1, oldest + ANSWER_TIMEOUT_MS - now));
      if (this.tokens < 1) return this.schedule(Math.ceil(((1 - this.tokens) * 1000) / this.perSecond));
      this.tokens -= 1;
      const message = this.waiting.get(thread)!;
      this.waiting.delete(thread);
      let lane = this.sent.get(thread);
      if (lane === undefined) {
        // An opened thread without a free place takes one that the first lane keeps for it.
        lane = Math.max(0, free);
        this.sent.set(thread, lane);
        used[lane]!++;
      }
      this.inFlight.set(thread, { at: now, metadata: message.metaResume !== undefined });
      oldest = Math.min(oldest, now);
      this.options.send(message, lane);
    }
  }
}
