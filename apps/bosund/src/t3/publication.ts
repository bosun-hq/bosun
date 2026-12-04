import type { Database } from "bun:sqlite";
import { canonicalBytes, hkdfSha256 } from "@bosun/crypto";
import { b64u, parseRecordBody, type RecordBody } from "@bosun/protocol";
import type { IdentityProvider } from "../identity.ts";
import { NATIVE_HISTORY_PREFIX, nativeHistoryScope } from "../native-history/index.ts";
import { nativeImportNonce, type NativeImportAccountKey } from "../native-history/nonce.ts";
import type { DaemonStore } from "../store.ts";
import { isImportSuppressed } from "../eventlog.ts";
import { cutUtf8, ThreadWriter } from "../writer.ts";
import type { T3AttachmentPublication } from "./attachment-publication.ts";
import { bodyHash, omitT3AttachmentMetadata, previewT3ThreadHeader } from "./map.ts";

type Publication = {
  staged_thread: string; writer_thread: string | null; through_seq: number; published_seq: number; writer_seq: number;
};
type NativeThreadBinding = { account_key: string; nonce: string; writer_epoch: number };
export type T3AttachmentSource = { id: string; source_path: string; size: number; sha256: string };
const batchSize = 32;
const encoder = new TextEncoder();
const decoder = new TextDecoder();
const nonceDomain = encoder.encode("bosun/t3-import-thread/v0");

/** The CLI queues selected snapshot versions. The daemon advances the sealed cursor separately. */
export class T3PublicationQueue {
  constructor(private readonly db: Database) {
    db.run(`CREATE TABLE IF NOT EXISTS t3_publication (
      staged_thread TEXT PRIMARY KEY,
      writer_thread TEXT UNIQUE,
      through_seq INTEGER NOT NULL,
      published_seq INTEGER NOT NULL DEFAULT 0,
      writer_seq INTEGER NOT NULL DEFAULT 0
    ) STRICT;
    CREATE TABLE IF NOT EXISTS t3_publication_items (
      staged_thread TEXT NOT NULL,
      item TEXT NOT NULL,
      body_hash TEXT NOT NULL,
      PRIMARY KEY (staged_thread, item)
    ) STRICT, WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS t3_publication_records (
      staged_thread TEXT NOT NULL,
      seq INTEGER NOT NULL,
      payload BLOB NOT NULL,
      PRIMARY KEY (staged_thread, seq)
    ) STRICT, WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS native_history_thread_binding (
      staged_thread TEXT PRIMARY KEY,
      account_key TEXT NOT NULL,
      nonce TEXT NOT NULL,
      writer_epoch INTEGER NOT NULL DEFAULT 0
    ) STRICT, WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS t3_publication_blobs (
      staged_thread TEXT NOT NULL,
      attachment TEXT NOT NULL,
      source_path TEXT NOT NULL,
      size INTEGER NOT NULL,
      sha256 TEXT NOT NULL,
      blob TEXT,
      file_key TEXT,
      ciphertext BLOB,
      blob_scope TEXT,
      PRIMARY KEY (staged_thread, attachment)
    ) STRICT, WITHOUT ROWID`);
    if (!db.query<{ name: string }, []>("PRAGMA table_info(t3_publication_blobs)").all().some(col => col.name === "blob_scope")) {
      db.run("ALTER TABLE t3_publication_blobs ADD COLUMN blob_scope TEXT");
    }
  }

  /** Runs inside the source-claim transaction; rotation must preserve the first nonce. */
  claimNativeThread(staged: string, key: NativeImportAccountKey, source: "claude" | "codex", sessionId: string): void {
    if (!staged.startsWith(NATIVE_HISTORY_PREFIX) || key.secret.byteLength !== 32) {
      throw new Error("invalid native import identity input");
    }
    this.db.run("INSERT OR IGNORE INTO native_history_thread_binding (staged_thread, account_key, nonce) VALUES (?, ?, ?)",
      [staged, key.key, nativeImportNonce(key.secret, source, sessionId)]);
  }

  nativeThreadBinding(staged: string): NativeThreadBinding | null {
    return this.db.query<NativeThreadBinding, [string]>(
      "SELECT account_key, nonce, writer_epoch FROM native_history_thread_binding WHERE staged_thread = ?",
    ).get(staged);
  }

  /** Called inside the snapshot freshness transaction. Private staging revisions never enter this queue. */
  request(thread: string, bodies: readonly RecordBody[], attachments: Iterable<T3AttachmentSource> = []): void {
    // T3 attachment IDs identify immutable blobs. Once sealed, retry the authorized version.
    const authorize = this.db.query(`INSERT INTO t3_publication_blobs
      (staged_thread, attachment, source_path, size, sha256) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(staged_thread, attachment) DO UPDATE SET source_path = excluded.source_path,
      size = excluded.size, sha256 = excluded.sha256 WHERE t3_publication_blobs.blob IS NULL`);
    for (const file of attachments) authorize.run(thread, file.id, file.source_path, file.size, file.sha256);
    const hashes = new Map(this.db.query<{ item: string; body_hash: string }, [string]>(
      "SELECT item, body_hash FROM t3_publication_items WHERE staged_thread = ?").all(thread).map(row => [row.item, row.body_hash]));
    const before = this.db.query<{ through_seq: number }, [string]>("SELECT through_seq FROM t3_publication WHERE staged_thread = ?")
      .get(thread)?.through_seq ?? 0;
    let through = before;
    const append = this.db.query("INSERT INTO t3_publication_records VALUES (?, ?, ?)");
    const remember = this.db.query(`INSERT INTO t3_publication_items VALUES (?, ?, ?)
      ON CONFLICT(staged_thread, item) DO UPDATE SET body_hash = excluded.body_hash`);
    for (const body of bodies) {
      const hash = bodyHash(body);
      if (hashes.get(body.item) === hash) continue;
      append.run(thread, ++through, canonicalBytes(body));
      remember.run(thread, body.item, hash);
      hashes.set(body.item, hash);
    }
    if (through === before) return;
    this.db.query(`INSERT INTO t3_publication (staged_thread, through_seq) VALUES (?, ?)
      ON CONFLICT(staged_thread) DO UPDATE SET through_seq = excluded.through_seq`).run(thread, through);
  }

  pending(): Publication[] {
    return this.db.query<Publication, []>(`SELECT * FROM t3_publication
      WHERE published_seq < through_seq ORDER BY staged_thread`).all();
  }

  advance(staged: string, thread: string, seq: number, writerSeq: number, nativeEpoch?: number): void {
    this.db.query("UPDATE t3_publication SET writer_thread = ?, published_seq = ?, writer_seq = ? WHERE staged_thread = ?")
      .run(thread, seq, writerSeq, staged);
    this.db.query("DELETE FROM t3_publication_records WHERE staged_thread = ? AND seq <= ?").run(staged, seq);
    if (nativeEpoch !== undefined) this.db.run(
      "UPDATE native_history_thread_binding SET writer_epoch = ? WHERE staged_thread = ?", [nativeEpoch, staged],
    );
  }

  records(staged: string, after: number, count: number): { seq: number; payload: Uint8Array }[] {
    return this.db.query<{ seq: number; payload: Uint8Array }, [string, number, number]>(`
      SELECT seq, payload FROM t3_publication_records WHERE staged_thread = ? AND seq > ? ORDER BY seq LIMIT ?
    `).all(staged, after, count);
  }

  writerThreads(): { staged_thread: string; writer_thread: string }[] {
    return this.db.query<{ staged_thread: string; writer_thread: string }, []>(
      "SELECT staged_thread, writer_thread FROM t3_publication WHERE writer_thread IS NOT NULL").all();
  }

  writerSeq(staged: string): number | undefined {
    return this.db.query<{ writer_seq: number }, [string]>("SELECT writer_seq FROM t3_publication WHERE staged_thread = ?")
      .get(staged)?.writer_seq;
  }

  stagedSource(thread: string): string | undefined {
    return this.db.query<{ staged_thread: string }, [string]>(
      "SELECT staged_thread FROM t3_publication WHERE writer_thread = ?",
    ).get(thread)?.staged_thread;
  }

  advanceWriter(staged: string, seq: number): void {
    this.db.query("UPDATE t3_publication SET writer_seq = ? WHERE staged_thread = ?").run(seq, staged);
  }
}

function threadNonce(identity: IdentityProvider, stagedThread: string): string {
  // A relay that knows a source thread ID still cannot guess its published ID.
  return b64u(hkdfSha256(identity.machine.sign.seed, nonceDomain, encoder.encode(stagedThread), 16));
}

function remap(body: RecordBody, identity: IdentityProvider): RecordBody {
  const data = { ...body.data };
  const id = (staged: string) => identity.threadIdFor(threadNonce(identity, staged));
  if (body.kind === "thread") {
    data.machine = identity.machine.device;
    const parent = data.parent;
    if (parent && typeof parent === "object" && "thread" in parent && typeof parent.thread === "string") {
      data.parent = { ...parent, thread: id(parent.thread) };
    }
  } else if ((body.kind === "task" || body.kind === "subagent") && typeof data.childThread === "string") {
    data.childThread = id(data.childThread);
  } else if (body.kind === "user_message" && data.origin === "agent" && typeof data.from === "string") {
    data.from = id(data.from);
  }
  return { ...body, data };
}

function fitHistoricalRecord(writer: ThreadWriter, body: RecordBody): RecordBody {
  if (body.kind !== "thread" && body.kind !== "user_message") return body;
  let size = writer.measure(body);
  if (size <= writer.maxBytes) return body;
  if (body.kind === "thread") return previewT3ThreadHeader(body);
  if (typeof body.data.text !== "string") return body;
  if (body.native) {
    const { native: _native, ...withoutNative } = body;
    body = withoutNative;
    size = writer.measure(body);
    if (size <= writer.maxBytes) return body;
  }
  if (Array.isArray(body.data.attachments) &&
      writer.measure({ ...body, data: { ...body.data, text: "" } }) > writer.maxBytes) {
    body = omitT3AttachmentMetadata(body);
    size = writer.measure(body);
    if (size <= writer.maxBytes) return body;
  }
  const original = body.data.text;
  if (typeof original !== "string") return body;
  const originalBytes = encoder.encode(original).byteLength;
  let textBytes = originalBytes;
  do {
    textBytes = Math.max(0, textBytes - Math.ceil((size - writer.maxBytes) * 3 / 4) - 64);
    body = { ...body, data: { ...body.data, text: `${cutUtf8(original, textBytes)}…`,
      textTruncated: true, textBytes: body.data.textBytes ?? originalBytes } };
    size = writer.measure(body);
  } while (textBytes > 0 && size > writer.maxBytes);
  return body;
}

/** Publish authorized snapshot versions through the regular writer and grant outbox. */
export class T3Publisher {
  private readonly queue: T3PublicationQueue;

  constructor(
    private readonly store: DaemonStore,
    private readonly identity: IdentityProvider,
    private readonly writer: (thread: string) => ThreadWriter,
    private readonly onError: (error: unknown) => void,
    private readonly attachments?: T3AttachmentPublication,
    private readonly nativeHistoryAllowed: () => boolean = () => false,
    private readonly nativeHistoryHeaderAllowed: (data: Record<string, unknown>) => boolean = () => true,
  ) {
    this.queue = new T3PublicationQueue(store.log.db);
  }

  async publish(eligible: () => boolean): Promise<void> {
    const scope = { account: this.identity.account, writer: this.identity.machine.device };
    for (const request of this.queue.pending()) {
      if (!this.ownsStagedThread(request.staged_thread) || isImportSuppressed(this.store.log.db, scope, request.staged_thread)) continue;
      const native = request.staged_thread.startsWith(NATIVE_HISTORY_PREFIX);
      const binding = native ? this.queue.nativeThreadBinding(request.staged_thread) : null;
      const nonce = native ? binding?.nonce : threadNonce(this.identity, request.staged_thread);
      if (!nonce) {
        this.onError(new Error("native history publication has no thread binding"));
        continue;
      }
      const thread = this.identity.threadIdFor(nonce);
      if (request.writer_thread !== null && request.writer_thread !== thread) {
        this.onError(new Error("historical publication writer does not match its thread binding"));
        continue;
      }
      while (eligible() && (!native || this.nativeHistoryAllowed()) && request.published_seq < request.through_seq) {
        try {
          if (this.store.deletionFenced(thread) || isImportSuppressed(this.store.log.db, scope, request.staged_thread)) break;
          if (this.store.thread(thread) && !this.identity.canWriteThread(thread)) break;
          if (native && !this.allowsNativeHistory(request, thread)) break;
          const cursor = this.appendBatch(request, thread, nonce, binding);
          request.published_seq = cursor.seq;
          request.writer_seq = cursor.writerSeq;
          if (binding && cursor.writerEpoch !== undefined) binding.writer_epoch = cursor.writerEpoch;
        } catch (error) {
          this.onError(error);
          break;
        }
        // Let the daemon receive revocations, relay replies and commands between bounded writes.
        if (request.published_seq < request.through_seq) await Bun.sleep(0);
      }
      if (!eligible()) return;
    }
  }

  stagedSource(thread: string): string | undefined { return this.queue.stagedSource(thread); }

  private allowsNativeHistory(request: Publication, thread: string): boolean {
    const { staged_thread, published_seq } = request;
    if (published_seq > 0) {
      const header = this.store.item(thread, "itm_thread");
      return !!header && this.nativeHistoryHeaderAllowed(header.data);
    }
    const first = this.queue.records(staged_thread, 0, 1)[0];
    if (!first || first.seq !== 1) return false;
    return this.nativeHistoryHeaderAllowed(parseRecordBody(JSON.parse(decoder.decode(first.payload))).data);
  }

  grantCurrentClients(): void {
    for (const { staged_thread, writer_thread } of this.queue.writerThreads()) {
      if (this.ownsStagedThread(staged_thread) && this.identity.canWriteThread(writer_thread)) {
        this.identity.grantThreadClients(writer_thread);
      }
    }
  }

  nativeWriterThreads(): string[] {
    if (!this.nativeHistoryAllowed()) return [];
    const prefix = nativeHistoryScope(this.identity.account, this.identity.machine.device);
    return this.queue.writerThreads().filter(row => row.staged_thread.startsWith(prefix)).map(row => row.writer_thread);
  }

  private ownsStagedThread(staged: string): boolean {
    return !staged.startsWith(NATIVE_HISTORY_PREFIX) ||
      (this.nativeHistoryAllowed() && staged.startsWith(nativeHistoryScope(this.identity.account, this.identity.machine.device)));
  }

  async publishAttachments(eligible: () => boolean): Promise<void> {
    await this.attachments?.publish(eligible, thread => !this.identity.canWriteThread(thread),
      ({ staged_thread: staged, writer_thread: thread }, body) => {
        const writer = this.writer(thread);
        if (writer.headSeq !== this.queue.writerSeq(staged)) throw new Error("T3 attachment cursor does not match the writer head");
        writer.write(fitHistoricalRecord(writer, body));
        this.queue.advanceWriter(staged, writer.headSeq);
      });
  }

  private appendBatch(request: Publication, thread: string, nonce: string, binding: NativeThreadBinding | null):
    { seq: number; writerSeq: number; writerEpoch?: number } {
    const { published_seq: afterSeq, through_seq: through, staged_thread: staged } = request;
    const count = Math.min(batchSize, through - afterSeq);
    const rows = this.queue.records(staged, afterSeq, count);
    if (rows.length !== count) throw new Error("T3 publication staging is incomplete");
    return this.store.durable(() => {
      const writer = this.writer(thread);
      const head = binding ? this.store.lastEnvelope(thread) : null;
      const writerEpoch = binding ? head?.epoch ?? 0 : undefined;
      // A key rotation adds an epoch opener without consuming a staged native source record.
      const afterRotation = binding && writerEpoch !== undefined && writerEpoch > binding.writer_epoch &&
        writer.headSeq === 1 && this.store.item(thread, `snapshot:${writerEpoch}`)?.kind === "snapshot";
      if (!afterRotation && (writer.headSeq !== request.writer_seq ||
        (binding && writerEpoch !== binding.writer_epoch))) throw new Error("historical publication cursor does not match the writer head");
      for (const row of rows) {
        const body = remap(parseRecordBody(JSON.parse(decoder.decode(row.payload))), this.identity);
        if (row.seq === 1) {
          if (body.kind !== "thread" || body.item !== "itm_thread" || !Object.hasOwn(body.data, "importedFrom")) {
            throw new Error("T3 publication has no imported thread header");
          }
          const parent = body.data.parent;
          if (parent && typeof parent === "object" && "thread" in parent && typeof parent.thread === "string" &&
              this.store.deletionFenced(parent.thread)) throw new Error("historical parent is fenced");
          // Historical threads have an uplink cursor but no executable project or native runtime.
          this.store.createThread({ thread, runtime: "bosun", project: "", cwd: "", model: null, mode: "read_only" }, body.ts);
          this.identity.createThreadKey(thread, nonce);
        }
        writer.write(fitHistoricalRecord(writer, this.attachments?.withReferences(staged, body) ?? body));
      }
      const seq = rows.at(-1)!.seq;
      this.queue.advance(staged, thread, seq, writer.headSeq, writerEpoch);
      return { seq, writerSeq: writer.headSeq, ...(writerEpoch !== undefined && { writerEpoch }) };
    });
  }
}
