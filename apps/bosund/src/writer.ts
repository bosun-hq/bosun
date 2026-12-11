// Thread writer and relay uplink (protocol §2, §3.1, §7).
//
// Every record goes: adapter → `ThreadWriter.write` (seal with the thread key, sign, chain to the local
// head) → size check of the exact wire envelope → event log (durable, same transaction as the projection)
// → `Uplink` (relay append, one record in flight). The local event log is the authority; the relay mirrors
// it. After a restart or reconnect the uplink resumes from its last confirmed (epoch, seq). A `seq_conflict`
// / `prev_mismatch` re-syncs: if the relay's head is a record we wrote (same hash at that seq), we continue
// after it, so nothing is appended twice; anything else means the relay and our log diverged, and the
// thread's uplink stops (logged).
//
// Size budget (#113, item 8): the candidate envelope is built and measured (compact JSON, UTF-8, headers,
// AEAD tag and base64url included) before the sequence or chain head moves. Over `MAX_ENVELOPE_BYTES`:
// - approval/question/plan/secret cards are refused: re-written `cancelled` with `reason: "record_too_large"`
//   and without a `bind`, so nobody can approve an action they could not see in full;
// - other items keep a bounded preview: the largest strings are cut (UTF-8 safe) until it fits, marked
//   `data.truncated = { originalBytes, fields }` (an encrypted blob reference replaces this once blob
//   storage exists);
// - if even that does not fit (e.g. thousands of small tokens), a small oversize stand-in is written:
//   `data = { omitted: "record_too_large", originalBytes }`.
// A pre-existing oversize record in the log pauses the uplink of its thread only (`record_too_large`,
// durable, cursor kept); other threads keep uploading. No sequence is skipped and nothing is rewritten.
import { recordHash } from "@bosun/crypto";
import {
  b64u, buildRecord, envelopeBytes, fromB64u, genesisHash, headerOf, MAX_ENVELOPE_BYTES, openRecord,
  parseRunProgress, ProtocolError, RUN_PROGRESS_MAX_BYTES, type RecordBody, type RecordEnvelope, type SnapshotProjection,
} from "@bosun/protocol";
import { jsonValue } from "./adapters/bind.ts";
import type { IdentityProvider } from "./identity.ts";
import { relayLogCode } from "./log-fields.ts";
import { MAX_REFERENCE_ENVELOPE_BYTES } from "./refs/index.ts";
import type { RelayMessage } from "./relay-client.ts";
import type { DaemonStore, WriterPosition } from "./store.ts";
import { affectsRunProgress, ThreadRunProgress } from "./run-progress.ts";
import type { ScratchPrivacy } from "./scratch/privacy.ts";
import { CODEX } from "./runtimes/codex.ts";

/** `hash(record)` (§3.1) of a stored envelope. */
export function envelopeHash(env: RecordEnvelope): Uint8Array {
  return recordHash(headerOf(env), fromB64u(env.ct), fromB64u(env.sig));
}

/** Kinds whose content must be complete to act on: never previewed, refused instead. */
const FULL_FIDELITY: ReadonlySet<string> = new Set(["approval_request", "question", "plan_review", "secret_request"]);
/** Kinds that cannot be degraded at all. */
const AUTHORITATIVE: ReadonlySet<string> = new Set(["thread", "snapshot", "user_message", "ref", "task_request", "workspace", "artifact"]);

export class RecordTooLargeError extends Error {
  constructor(readonly bytes: number) {
    super(`record of ${bytes} bytes exceeds the envelope budget`);
    this.name = "RecordTooLargeError";
  }
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** Cut `text` to at most `bytes` UTF-8 bytes without splitting a code point. */
export function cutUtf8(text: string, bytes: number): string {
  const enc = encoder.encode(text);
  if (enc.length <= bytes) return text;
  let end = Math.max(0, bytes);
  while (end > 0 && (enc[end]! & 0xc0) === 0x80) end--;
  return decoder.decode(enc.subarray(0, end));
}

type Leaf = { path: (string | number)[]; text: string };

function stringLeaves(value: unknown, path: (string | number)[] = [], out: Leaf[] = []): Leaf[] {
  if (typeof value === "string") out.push({ path, text: value });
  else if (Array.isArray(value)) value.forEach((v, i) => stringLeaves(v, [...path, i], out));
  else if (value && typeof value === "object") for (const [k, v] of Object.entries(value)) stringLeaves(v, [...path, k], out);
  return out;
}

function setAt(root: Record<string, unknown>, path: (string | number)[], text: string): void {
  let node: Record<string | number, unknown> = root;
  for (const key of path.slice(0, -1)) node = node[key] as Record<string | number, unknown>;
  node[path.at(-1)!] = text;
}

export interface WriterOptions {
  /** Envelope budget in bytes; tests lower it. Default `MAX_ENVELOPE_BYTES`. */
  maxBytes?: number;
  runProgress?: boolean;
  scratchPrivacy?: ScratchPrivacy;
}

export class ThreadWriter {
  private epoch: number;
  private seq: number;
  private head: Uint8Array;
  private retired = false;
  readonly maxBytes: number;
  readonly progress: ThreadRunProgress | undefined;
  private readonly scratchPrivacy: ScratchPrivacy | undefined;

  constructor(
    readonly thread: string,
    private readonly store: DaemonStore,
    private readonly identity: IdentityProvider,
    private readonly onAppended: (thread: string) => void,
    opts: WriterOptions = {},
  ) {
    const last = store.lastEnvelope(thread);
    this.epoch = last?.epoch ?? 0;
    this.seq = last?.seq ?? 0;
    this.head = last ? envelopeHash(last) : genesisHash();
    if (opts.runProgress) this.progress = new ThreadRunProgress(this, store);
    this.scratchPrivacy = opts.scratchPrivacy;
    this.maxBytes = Math.min(opts.maxBytes ?? MAX_ENVELOPE_BYTES, MAX_ENVELOPE_BYTES);
  }

  get deviceId(): string { return this.identity.machine.device; }

  get headSeq(): number {
    return this.seq;
  }

  position(): WriterPosition {
    return { epoch: this.epoch, seq: this.seq, hash: b64u(this.head) };
  }

  /** Check the saved boundary and every link through the current writer head. */
  verifies(position: WriterPosition): boolean {
    const end = this.position();
    let { epoch, seq, hash } = position;
    let priorEpochEnd = 0;
    if (epoch > end.epoch || (epoch === end.epoch && seq > end.seq)) return false;
    try {
      const previous = this.store.envelopeAt(this.thread, epoch, seq);
      if (seq < 1 || !previous || b64u(envelopeHash(previous)) !== hash) return false;
      while (epoch < end.epoch || seq < end.seq) {
        const page = this.store.envelopesAfter(this.thread, epoch, seq, 256);
        if (!page.length) {
          if (epoch === end.epoch || seq === 0) return false;
          priorEpochEnd = seq;
          epoch++;
          seq = 0;
          continue;
        }
        for (const { envelope } of page) {
          if (envelope.epoch !== epoch || envelope.seq !== seq + 1 || envelope.prev !== hash) return false;
          if (seq === 0) {
            const opened = openRecord(envelope, {
              thread: this.thread, writer: this.identity.list.writer(this.identity.machine.device),
              threadKeys: (key, at) => this.identity.keyForRecord(this.thread, key, at),
            });
            if (!opened.supported || opened.body.kind !== "snapshot" ||
                (opened.body.data.state as { carry?: boolean } | undefined)?.carry !== true ||
                opened.body.data.fromEpoch !== epoch - 1 || opened.body.data.upToSeq !== priorEpochEnd ||
                opened.body.data.headHash !== hash) return false;
          }
          seq++;
          hash = b64u(envelopeHash(envelope));
        }
      }
      return epoch === end.epoch && seq === end.seq && hash === end.hash;
    } catch {
      return false;
    }
  }

  retire(): void {
    this.retired = true;
  }

  /** Advance the durable journal only at a verified relay boundary. Rotation requires no state blob. */
  rotate(now: number): boolean {
    const { epoch, seq, head } = this;
    const up = this.store.uplink(this.thread);
    if (this.retired || seq === 0 || up.diverged || up.blocked || up.epoch !== epoch || up.seq !== seq) return false;
    return this.atomic(() => {
      this.identity.confirmRotation(this.thread, epoch);
      const rotation = this.identity.prepareRotation(this.thread, epoch + 1);
      if (!rotation) return this.identity.canWriteThread(this.thread);

      return this.identity.appendRotation(rotation, key => {
        const headHash = b64u(head);
        const body: RecordBody = {
          item: `snapshot:${rotation.epoch}`, kind: "snapshot", status: "completed", ts: now,
          data: {
            fromEpoch: epoch, upToSeq: seq, headHash, items: this.store.projectedItemCount(this.thread),
            state: { carry: true }, meta: { inline: [] },
          },
        };
        this.epoch = rotation.epoch;
        this.seq = 0;
        const built = this.build(body, key);
        const size = envelopeBytes(built.envelope);
        if (size > this.maxBytes) throw new RecordTooLargeError(size);
        this.append(built, body);
      });
    }, true);
  }

  /** Install a scheduled opener and any overflow notice at the same durable boundary. */
  appendScheduledSnapshot(snapshot: Awaited<ReturnType<SnapshotProjection["prepare"]>>, now: number): boolean {
    const { envelope } = snapshot;
    const ack = this.store.uplink(this.thread);
    const last = this.store.lastEnvelope(this.thread);
    if (this.retired || !last || ack.diverged || ack.blocked || ack.epoch !== this.epoch || ack.seq !== this.seq ||
        last.epoch !== this.epoch || last.seq !== this.seq || envelope.thread !== this.thread ||
        envelope.epoch !== this.epoch + 1 || envelope.seq !== 1 || envelope.prev !== b64u(this.head) ||
        envelope.prev !== b64u(envelopeHash(last)) || envelope.key !== last.key ||
        !this.identity.canWriteThread(this.thread) || envelope.key !== this.identity.threadKey(this.thread).id ||
        envelopeBytes(envelope) > this.maxBytes) return false;
    return this.atomic(() => {
      const opened = openRecord(envelope, {
        thread: this.thread, writer: this.identity.list.writer(this.identity.machine.device),
        threadKeys: (key, epoch) => this.identity.keyForRecord(this.thread, key, epoch),
      });
      if (!opened.supported || opened.body.kind !== "snapshot" || opened.body.data.fromEpoch !== last.epoch ||
          opened.body.data.upToSeq !== last.seq || opened.body.data.headHash !== envelope.prev) {
        throw new ProtocolError("bad_snapshot", "Prepared snapshot does not close the writer head");
      }
      this.epoch = envelope.epoch;
      this.append({ envelope, hash: opened.hash }, opened.body);
      if (snapshot.notice) this.write({
        item: `snapshot-notice:${envelope.epoch}`, kind: "notice", status: "completed", ts: now,
        data: { code: snapshot.notice, level: "warning", text: "Snapshot exceeds the size limit. The full history is still available." },
      });
      return true;
    }, true);
  }

  private build(body: RecordBody, key?: ReturnType<IdentityProvider["threadKey"]>) {
    if (this.retired) throw new ProtocolError("busy", "retired thread writer");
    return buildRecord({
      thread: this.thread,
      epoch: this.epoch,
      seq: this.seq + 1,
      prev: this.head,
      body,
      threadKey: key ?? this.identity.threadKey(this.thread),
      writer: { deviceId: this.identity.machine.device, signingSeed: this.identity.machine.sign.seed },
    });
  }

  /** Wire size the record would have if written now (for checking signed input before any side effect). */
  measure(body: RecordBody, reserveSequence = false): number {
    body = this.scratchPrivacy?.record(body) ?? body;
    const observed = envelopeBytes(this.build(jsonValue(body) as RecordBody).envelope);
    return reserveSequence ? observed + String(Number.MAX_SAFE_INTEGER).length - String(this.seq + 1).length : observed;
  }

  /** Append related versions and local state in one transaction, restoring the cursor on rollback. */
  atomic<T>(write: () => T, durable = false): T {
    const { epoch, seq, head } = this;
    try {
      return durable ? this.store.durable(write) : this.store.atomic(write);
    } catch (error) {
      this.epoch = epoch;
      this.seq = seq;
      this.head = head;
      throw error;
    }
  }

  /**
   * Seal, chain, size-check and durably append one item version (see the header for oversize handling).
   * Synchronous: adapters call it from `sink.record`. Throws RecordTooLargeError only for authoritative kinds.
   */
  write(body: RecordBody, commit?: () => void): RecordEnvelope {
    body = this.scratchPrivacy?.record(body) ?? body;
    const progress = this.progress;
    const envelope = !progress || !affectsRunProgress(body) ? this.writeRecord(body, commit) : this.atomic(() => {
      const previous = body.kind === "run" ? null : this.store.item(this.thread, body.item);
      progress.before(body);
      const envelope = this.writeRecord(body, commit);
      const stored = this.store.item(this.thread, body.item);
      if (stored) progress.after(stored, previous);
      return envelope;
    });
    this.scratchPrivacy?.stored(body);
    return envelope;
  }

  /** A progress budget miss has no effect on the cursor or the canonical record. */
  writeProgress(body: RecordBody): boolean {
    body = this.scratchPrivacy?.record(body) ?? body;
    const data = parseRunProgress(body);
    if (!data) return false;
    const max = Math.min(RUN_PROGRESS_MAX_BYTES, this.maxBytes);
    let stored = { ...body, data };
    let built = this.build(stored);
    if (envelopeBytes(built.envelope) > max) {
      if (data.type === "subagent") {
        const { title: _title, childItem: _childItem, ...rest } = data;
        stored = { ...body, data: rest };
      } else if (data.type === "background") {
        const { name: _name, ...rest } = data;
        stored = { ...body, data: rest };
      } else return false;
      built = this.build(stored);
      if (envelopeBytes(built.envelope) > max) return false;
    }
    this.append(built, stored);
    return true;
  }

  private writeRecord(body: RecordBody, commit?: () => void): RecordEnvelope {
    // Adapter bodies come from SDK payloads; normalize to plain JSON so JCS never sees undefined or bigint.
    const clean = jsonValue(body) as RecordBody;
    let built = this.build(clean);
    let stored = clean;
    let size = envelopeBytes(built.envelope);
    if (clean.kind === "ref" && size > MAX_REFERENCE_ENVELOPE_BYTES) throw new RecordTooLargeError(size);
    if (size <= this.maxBytes && clean.kind === "approval_request" && clean.status === "waiting" &&
        clean.native?.provider === CODEX.id && clean.data.type === "file_change") {
      // Reserve the longest Codex resolution and a future sequence and timestamp before exposing the bind.
      const maxTimestamp = Number.MAX_SAFE_INTEGER;
      const resolution = { decision: "approve_session", by: "dev_" + "a".repeat(26), at: maxTimestamp };
      size = Math.max(size, this.measure({ ...clean, status: "completed", ts: maxTimestamp,
        data: { ...clean.data, resolution } }, true));
    }
    if (size > this.maxBytes) {
      const { native, ...withoutNative } = clean;
      stored = clean.kind === "user_message" && native && this.fits(withoutNative) ? withoutNative : this.degrade(clean, size);
      built = this.build(stored);
    }
    return this.append(built, stored, commit);
  }

  private append(built: ReturnType<typeof buildRecord>, body: RecordBody, commit?: () => void): RecordEnvelope {
    if (commit) {
      this.store.atomic(() => {
        this.store.append(built.envelope, body);
        commit();
      });
    } else {
      this.store.append(built.envelope, body);
    }
    this.seq = built.envelope.seq;
    this.head = built.hash;
    // After the caller's transaction commits (thread creation writes the header inside one).
    queueMicrotask(() => this.onAppended(this.thread));
    return built.envelope;
  }

  private fits(body: RecordBody): boolean {
    return envelopeBytes(this.build(body).envelope) <= this.maxBytes;
  }

  private degrade(body: RecordBody, originalBytes: number): RecordBody {
    if (AUTHORITATIVE.has(body.kind) || (body.kind === "notice" && body.data.code === "worktree_cleaned")) throw new RecordTooLargeError(originalBytes);
    if (FULL_FIDELITY.has(body.kind)) {
      // Refuse: keep only short identifying scalars, never the bind.
      const keep: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(body.data)) {
        if (k === "bind") continue;
        if ((typeof v === "string" && v.length <= 256) || typeof v === "number" || typeof v === "boolean") keep[k] = v;
      }
      const refused = { ...body, status: "cancelled" as const, data: { ...keep, reason: "record_too_large", originalBytes } };
      if (this.fits(refused)) return refused;
      return { ...body, status: "cancelled", data: { reason: "record_too_large", originalBytes } };
    }
    const preview = this.preview(body, originalBytes);
    if (preview) return preview;
    return { ...body, data: { omitted: "record_too_large", originalBytes } };
  }

  /** Cut the largest strings (UTF-8 safe) until the envelope fits; null if strings alone cannot make it fit. */
  private preview(body: RecordBody, originalBytes: number): RecordBody | null {
    const data = structuredClone(body.data);
    const fields = new Set<string>();
    const candidate = (): RecordBody => ({
      ...body, data: { ...data, truncated: { originalBytes, fields: [...fields].sort() } },
    });
    for (let round = 0; round < 64; round++) {
      const current = candidate();
      const size = envelopeBytes(this.build(current).envelope);
      if (size <= this.maxBytes) return current;
      const leaves = stringLeaves(data).filter((l) => l.text.length > 0).sort((a, b) => encoder.encode(b.text).length - encoder.encode(a.text).length);
      const leaf = leaves[0];
      if (!leaf || encoder.encode(leaf.text).length < 64) return null;
      const leafBytes = encoder.encode(leaf.text).length;
      // Base64url grows ciphertext by 4/3 and JSON escapes can grow it further: cut a bit more than the overshoot.
      const cut = Math.ceil(((size - this.maxBytes) * 3) / 4) + 64;
      setAt(data, leaf.path, `${cutUtf8(leaf.text, Math.max(0, leafBytes - cut))}…`);
      fields.add(leaf.path.join("."));
    }
    return null;
  }
}

export interface UplinkTransport {
  readonly connected: boolean;
  sendText(text: string): boolean;
  reset(reason: string): void;
  /** Allows old outbox genesis records to wait for their outstanding writer grant. */
  canAppend?(envelope: RecordEnvelope): boolean;
  appended?(envelope: RecordEnvelope): void;
}

type Waiter = { thread: string; epoch: number; seq: number; resolve: (msg: RelayMessage | null) => void };

const RESYNC_CODES = new Set(["seq_conflict", "prev_mismatch", "epoch_closed", "epoch_mismatch"]);

export class Uplink {
  private readonly dirty = new Set<string>();
  private pumping: Promise<void> | null = null;
  private waiter: Waiter | null = null;
  /** Records sent to the relay, for tests and stats. */
  sent = 0;

  constructor(
    private readonly store: DaemonStore,
    private readonly transport: UplinkTransport,
    private readonly log: (line: string) => void,
    private readonly timeoutMs = 30_000,
  ) {}

  /** A thread has new local records. */
  kick(thread: string): void {
    this.dirty.add(thread);
    this.pump();
  }

  /** New relay session: every thread may have unsent records. */
  onSession(): void {
    for (const t of this.store.threads()) this.dirty.add(t.thread);
    this.pump();
  }

  onDisconnect(): void {
    this.settle(null);
  }

  /** `appended` / `rejected` from the relay. */
  onResponse(msg: RelayMessage): void {
    const w = this.waiter;
    if (!w) return;
    // A `rejected` for an envelope the relay could not parse carries no thread; it still answers our one in-flight record.
    const exact = msg.v === 0 && msg.thread === w.thread && msg.epoch === w.epoch && msg.seq === w.seq;
    if ((msg.t === "appended" || msg.thread !== undefined) && !exact) return;
    this.settle(msg);
  }

  /** Resolves once nothing is pending (or after `ms`), e.g. before a graceful stop. */
  async flush(ms: number): Promise<void> {
    const end = Date.now() + ms;
    while (Date.now() < end && this.transport.connected && (this.pumping || this.dirty.size > 0)) {
      await Bun.sleep(10);
    }
  }

  private settle(msg: RelayMessage | null): void {
    const w = this.waiter;
    this.waiter = null;
    w?.resolve(msg);
  }

  private pump(): void {
    if (this.pumping || !this.transport.connected) return;
    this.pumping = this.run().finally(() => {
      this.pumping = null;
      if (this.dirty.size > 0 && this.transport.connected) this.pump();
    });
  }

  private next(thread: string): { envelope: RecordEnvelope; text: string } | null {
    const up = this.store.uplink(thread);
    if (up.diverged || up.blocked) return null;
    const [same] = this.store.envelopesAfter(thread, up.epoch, up.seq, 1);
    if (same) return same;
    const [following] = this.store.envelopesAfter(thread, up.epoch + 1, 0, 1);
    return following ?? null;
  }

  private async run(): Promise<void> {
    while (this.transport.connected) {
      const thread = this.dirty.values().next().value;
      if (thread === undefined) return;
      const next = this.next(thread);
      if (!next || this.transport.canAppend?.(next.envelope) === false) {
        this.dirty.delete(thread);
        continue;
      }
      const { epoch, seq } = next.envelope;
      if (encoder.encode(next.text).length > MAX_ENVELOPE_BYTES) {
        // Written before the budget existed (or by a buggy writer): the relay would drop the socket on it.
        // Pause this thread only, durably, at this cursor; never skip it or rewrite history.
        this.store.setUplinkBlocked(thread, "record_too_large");
        this.dirty.delete(thread);
        this.log(`uplink paused thread=${thread} seq=${seq} code=record_too_large`);
        continue;
      }
      const reply = new Promise<RelayMessage | null>((resolve) => {
        this.waiter = { thread, epoch, seq, resolve };
      });
      if (!this.transport.sendText(next.text)) {
        this.settle(null);
        return;
      }
      this.sent++;
      const timer = setTimeout(() => {
        if (this.waiter?.thread === thread && this.waiter.seq === seq) {
          this.settle(null);
          this.transport.reset("append timeout");
        }
      }, this.timeoutMs);
      const msg = await reply;
      clearTimeout(timer);
      if (!msg) return; // disconnected; the next session resumes from the stored uplink head
      if (msg.t === "appended") {
        this.store.setUplink(thread, epoch, seq);
        this.transport.appended?.(next.envelope);
        continue;
      }
      this.resync(thread, msg);
    }
  }

  private resync(thread: string, msg: RelayMessage): void {
    const code = typeof msg.code === "string" ? msg.code : "unknown";
    const up = this.store.uplink(thread);
    if (RESYNC_CODES.has(code)) {
      const head = msg.head as { epoch?: unknown; seq?: unknown; hash?: unknown } | null | undefined;
      if (head === null) {
        // The relay has nothing for this thread: start over from genesis (if we had not already).
        if (up.epoch !== 0 || up.seq !== 0) {
          this.store.setUplink(thread, 0, 0);
          this.log(`uplink resync thread=${thread} relay_head=none`);
          return;
        }
      } else if (head && typeof head.epoch === "number" && typeof head.seq === "number" && typeof head.hash === "string") {
        const ours = this.store.envelopeAt(thread, head.epoch, head.seq);
        const progressed = head.epoch !== up.epoch || head.seq !== up.seq;
        if (ours && b64u(envelopeHash(ours)) === head.hash && progressed) {
          this.store.setUplink(thread, head.epoch, head.seq);
          this.log(`uplink resync thread=${thread} relay_head=${head.epoch}/${head.seq}`);
          return;
        }
      }
    }
    this.store.setDiverged(thread, true);
    this.dirty.delete(thread);
    this.log(`uplink stopped thread=${thread} code=${relayLogCode(code)}: relay and local log diverged`);
  }
}
