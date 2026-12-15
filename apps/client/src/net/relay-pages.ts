import type { FrameEnvelope, RecordEnvelope } from "../../../../packages/protocol/src/types";

export type RelayMessage = Record<string, unknown> & { v: 0; t: string };
export type RelayRecord = RelayMessage & Pick<RecordEnvelope, "t" | "thread" | "epoch" | "seq" | "prev">;
export type RelayFrame = RelayMessage & Pick<FrameEnvelope, "t" | "thread">;
export type RelayCheckpoint = { seq: number; hash: string };
export type RelayCursor = { epoch: number; seq: number; headHash: string };
type Position = Pick<RelayCursor, "epoch" | "seq">;
type Head = Position & RelayCheckpoint;

export type RelayIssueCode = "unauthorized" | "invalid_message" | "sync_timeout" | "record_gap" | "chain_break" | "backpressure" | "apply_failed" | "meta_recovery" | "deletion_recovery" |
  "relay_upgrade_required" | "relay_origin_mismatch";

export class RelayIssue extends Error {
  constructor(readonly code: RelayIssueCode, readonly thread?: string, readonly authenticated = false) { super(code); }
}

export const ZERO_HASH = "A".repeat(43);
export const MAX_PAGE = 200;
const AUTHENTICATED = new Set(["rec", "frm", "cmd", "meta", "dev", "disc", "grant", "thread_deleted", "thread_deletions_page"]);

export function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isSequence(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function isId(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_.:-]{1,128}$/.test(value);
}

export function isHash(value: unknown): value is string {
  // 32 bytes in canonical unpadded base64url. Only the high four bits of the final character are used.
  return typeof value === "string" && /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/.test(value);
}

export function readMessage(text: string): RelayMessage {
  let message: unknown;
  try { message = JSON.parse(text); } catch { throw new RelayIssue("invalid_message"); }
  if (!isObject(message) || message.v !== 0 || typeof message.t !== "string") throw new RelayIssue("invalid_message");
  if (AUTHENTICATED.has(message.t) && JSON.stringify(message) !== text) throw new RelayIssue("invalid_message");
  return message as RelayMessage;
}

export function isRecord(message: RelayMessage): message is RelayRecord {
  return message.t === "rec" && isId(message.thread) && isSequence(message.epoch) &&
    isSequence(message.seq) && message.seq > 0 && isHash(message.prev);
}

export function isFrame(message: RelayMessage): message is RelayFrame {
  return message.t === "frm" && isId(message.thread);
}

function positionOrder(a: Position, b: Position): number {
  return a.epoch - b.epoch || a.seq - b.seq;
}

function readHead(value: unknown, thread: string): Head | null {
  if (value === null) return null;
  if (!isObject(value) || !isSequence(value.epoch) || !isSequence(value.seq) || !value.seq || !isHash(value.hash)) {
    throw new RelayIssue("invalid_message", thread);
  }
  return { epoch: value.epoch, seq: value.seq, hash: value.hash };
}

/** Thread pages are pushed by the relay. The same cursor also guards the handoff to live. */
export class ThreadPages {
  live = false;
  recordsComplete = false;
  private start: Position | undefined;
  private count = 0;
  private nextEpoch: number | undefined;

  constructor(readonly thread: string, private cursor: RelayCursor,
    private bootstrapFrom: number | "latest" | undefined = undefined, private confirmHead = false,
    private readonly waitForMeta = false) {
    if (!isSequence(cursor.epoch) || !isSequence(cursor.seq) || !isHash(cursor.headHash) ||
        (confirmHead && (cursor.seq === 0 || bootstrapFrom !== undefined || waitForMeta)) ||
        (bootstrapFrom !== undefined && (cursor.seq !== 0 || cursor.epoch !== 0 || cursor.headHash !== ZERO_HASH))) {
      throw new RelayIssue("apply_failed", thread);
    }
  }

  get bootstrapping(): boolean {
    return this.bootstrapFrom !== undefined;
  }

  get awaitingRecoveryAnchor(): boolean { return this.confirmHead; }

  get committedEpoch(): number { return this.cursor.epoch; }

  get committedSeq(): number { return this.cursor.seq; }

  /**
   * Whether a catch-up record can safely be batched ahead of `page_end` without
   * bypassing any `accept()` invariant (`MAX_PAGE`, `nextEpoch`, `recordsComplete`,
   * sequential `seq`, or first-record `prev` hash check).
   */
  canBatchNext(record: RelayRecord, queuedCount: number, expectedSeq: number): boolean {
    if (this.live || this.confirmHead || this.bootstrapping || this.recordsComplete) return false;
    if (this.nextEpoch !== undefined) return false;
    if (this.start && record.epoch !== this.start.epoch) return false;
    if (record.epoch !== this.cursor.epoch || record.seq !== expectedSeq) return false;
    if (this.count + queuedCount >= MAX_PAGE) return false;
    if (queuedCount === 0 && record.prev !== this.cursor.headHash) return false;
    return true;
  }

  metadataHandoff(records: unknown): void {
    if (!this.waitForMeta || !this.recordsComplete || this.live) throw new RelayIssue("invalid_message", this.thread);
    const head = readHead(records, this.thread);
    if (head ? positionOrder(head, this.cursor) !== 0 || head.hash !== this.cursor.headHash : this.cursor.seq !== 0) {
      throw new RelayIssue("chain_break", this.thread);
    }
    this.live = true;
  }

  /** Validate routing and order before handing an envelope to the authenticated projection. */
  accept(record: RelayRecord): boolean {
    if (this.confirmHead) {
      if (!this.atHead(record)) throw new RelayIssue("record_gap", this.thread);
      this.start = { epoch: record.epoch, seq: record.seq - 1 };
      this.count = 1;
      return true;
    }
    if (this.live && positionOrder(record, this.cursor) <= 0) return false;
    const nextSeq = record.epoch === this.cursor.epoch && record.seq === this.cursor.seq + 1;
    const nextEpoch = record.epoch === this.cursor.epoch + 1 && record.seq === 1;
    if (this.bootstrapFrom !== undefined) {
      if (record.seq !== 1 || (this.bootstrapFrom !== "latest" && record.epoch !== this.bootstrapFrom)) {
        throw new RelayIssue("record_gap", this.thread);
      }
    } else if ((!nextSeq && !nextEpoch) || (this.nextEpoch !== undefined && record.epoch !== this.nextEpoch) ||
        (this.start && record.epoch !== this.start.epoch)) {
      throw new RelayIssue("record_gap", this.thread);
    }
    if ((!this.bootstrapping || record.epoch === 0) && record.prev !== this.cursor.headHash) {
      throw new RelayIssue("chain_break", this.thread);
    }
    if (!this.live) {
      this.recordsComplete = false;
      if (this.count === MAX_PAGE) throw new RelayIssue("invalid_message", this.thread);
      this.start ??= { epoch: record.epoch, seq: record.seq - 1 };
      this.count++;
    }
    return true;
  }

  /** A replay at the current head still needs authentication and a hash comparison. */
  atHead(record: RelayRecord): boolean {
    return positionOrder(record, this.cursor) === 0;
  }

  applied(record: RelayRecord, cursor: RelayCursor): void {
    if (cursor.epoch !== record.epoch || cursor.seq !== record.seq || !isHash(cursor.headHash)) {
      throw new RelayIssue("apply_failed", this.thread);
    }
    if (this.confirmHead && cursor.headHash !== this.cursor.headHash) throw new RelayIssue("chain_break", this.thread, true);
    this.cursor = cursor;
    this.bootstrapFrom = undefined;
    this.confirmHead = false;
  }

  end(message: RelayMessage): void {
    if (this.confirmHead) throw new RelayIssue("record_gap", this.thread);
    const { epoch, after, count, more } = message;
    if (this.live || !isSequence(epoch) || !isSequence(after) || count !== this.count || typeof more !== "boolean") {
      throw new RelayIssue("invalid_message", this.thread);
    }
    const start = { epoch, seq: after };
    const nextEpoch = epoch === this.cursor.epoch + 1 && after === 0;
    if (this.start ? positionOrder(start, this.start) !== 0 : positionOrder(start, this.cursor) !== 0 && !nextEpoch) {
      throw new RelayIssue("record_gap", this.thread);
    }
    if (this.nextEpoch !== undefined && epoch !== this.nextEpoch) throw new RelayIssue("record_gap", this.thread);

    const head = readHead(message.head, this.thread);
    if (this.bootstrapping && (epoch !== 0 || after !== 0 || head || more ||
        (this.bootstrapFrom !== "latest" && this.bootstrapFrom !== epoch))) {
      throw new RelayIssue("record_gap", this.thread);
    }
    const order = head ? positionOrder(head, this.cursor) : positionOrder({ epoch: 0, seq: 0 }, this.cursor);
    if (order < 0 || (order === 0 && head && head.hash !== this.cursor.headHash)) {
      throw new RelayIssue("chain_break", this.thread);
    }

    const pageEnd = { epoch, seq: after + this.count };
    const atHead = head ? positionOrder(pageEnd, head) === 0 : epoch === 0 && after === 0 && count === 0;
    if (more === atHead || (!atHead && (!head || positionOrder(head, pageEnd) <= 0)) ||
        (this.count === 0 && more && head?.epoch === epoch)) {
      throw new RelayIssue("invalid_message", this.thread);
    }

    // A page can be empty when the prior page ended exactly at a closed epoch's head.
    this.nextEpoch = this.count === 0 && more ? epoch + 1 : undefined;
    this.recordsComplete = !more;
    this.live = this.recordsComplete && !this.waitForMeta;
    this.bootstrapFrom = undefined;
    this.start = undefined;
    this.count = 0;
  }
}

export function devicePageEnd(message: RelayMessage, after: number, count: number): {
  next: number; more: boolean; head: RelayCheckpoint | null;
} {
  const { next, more } = message;
  if (message.after !== after || message.count !== count || count > MAX_PAGE || next !== after + count ||
      !isSequence(next) || typeof more !== "boolean" || (more && count === 0)) {
    throw new RelayIssue("invalid_message");
  }
  const value = message.head;
  let head: RelayCheckpoint | null = null;
  if (value !== null) {
    if (!isObject(value) || !isSequence(value.seq) || !value.seq || !isHash(value.hash)) {
      throw new RelayIssue("invalid_message");
    }
    head = { seq: value.seq, hash: value.hash };
  }
  // A pressured page may advertise more at head. Part B compares the final hint
  // with its verified list, including on rollback or signed fork evidence.
  if (more && (head?.seq ?? 0) < next) throw new RelayIssue("invalid_message");
  return { next, more, head };
}
