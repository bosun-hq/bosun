import { sealBlob, sha256, type BlobReference } from "@bosun/crypto";
import { BlobQuotaError } from "@bosun/crypto/blob-transfer";
import { b64u, type RecordBody } from "@bosun/protocol";
import type { ThreadBlobTransfers } from "@bosun/crypto/blob-transfer";
import type { DaemonStore } from "../store.ts";
import { readT3Attachment } from "./attachment-source.ts";

type Source = { source_path: string; sha256: string; size: number };
type StagedBlob = BlobReference & { ciphertext: Uint8Array | null; scope: string | null };
type Message = { staged_thread: string; writer_thread: string; item: string };
const attachmentId = (value: unknown): string | undefined => {
  if (!value || typeof value !== "object" || !("id" in value) || typeof value.id !== "string" ||
      !("pending" in value) || value.pending !== "upload") return undefined;
  return value.id;
};

/** Store an immutable BSB0 candidate before I/O so retries reuse its digest and key. */
export class T3AttachmentPublication {
  constructor(
    private readonly store: DaemonStore,
    private readonly transfer: Pick<ThreadBlobTransfers, "uploadSealed">,
    private readonly now: () => number,
    private readonly onError: (error: unknown) => void,
    private readonly scopeForThread: (thread: string) => string | null = () => null,
  ) {}

  private get db() { return this.store.log.db; }

  /** Original message versions also carry any references that were already committed. */
  withReferences(staged: string, body: RecordBody): RecordBody {
    if (body.kind !== "user_message" || !Array.isArray(body.data.attachments)) return body;
    let changed = false;
    const attachments = body.data.attachments.map((value: unknown) => {
      const id = attachmentId(value);
      if (!id) return value;
      const ref = this.db.query<BlobReference, [string, string]>(`SELECT blob, file_key AS fileKey, size
        FROM t3_publication_blobs WHERE staged_thread = ? AND attachment = ? AND blob IS NOT NULL AND ciphertext IS NULL`).get(staged, id);
      if (!ref) return value;
      const { pending: _pending, ...attachment } = value as Record<string, unknown>;
      changed = true;
      return { ...attachment, ...ref };
    });
    return changed ? { ...body, data: { ...body.data, attachments } } : body;
  }

  /** Scan only the latest sealed message versions from explicitly authorized history. */
  async publish(
    eligible: () => boolean,
    fenced: (thread: string) => boolean,
    write: (message: Message, body: RecordBody) => void,
  ): Promise<void> {
    if (!eligible()) return;
    this.releaseUnusedCandidate(fenced);
    const canWrite = (thread: string) => eligible() && !fenced(thread);
    const messages = this.db.query<Message, []>(`SELECT p.staged_thread, p.writer_thread, i.item
      FROM t3_publication p JOIN items i ON i.thread = p.writer_thread
      WHERE i.kind = 'user_message' AND EXISTS (
        SELECT 1 FROM json_each(i.body, '$.data.attachments') AS a
        JOIN t3_publication_blobs AS s ON s.staged_thread = p.staged_thread AND s.attachment = a.value ->> 'id'
        WHERE a.value ->> 'pending' = 'upload'
      ) ORDER BY p.staged_thread, i.seq`).all();
    for (const message of messages) {
      const { staged_thread: staged, writer_thread: thread, item } = message;
      if (!canWrite(thread)) continue;
      const current = this.store.item(thread, item);
      if (!current || !Array.isArray(current.data.attachments)) continue;
      for (const attachment of current.data.attachments) {
        if (!canWrite(thread)) break;
        const id = attachmentId(attachment);
        if (!id) continue;
        try {
          await this.upload(staged, thread, id, () => canWrite(thread));
        } catch (error) {
          this.onError(error);
        }
      }
      if (!canWrite(thread)) continue;
      try {
        this.store.durable(() => {
          const latest = this.store.item(thread, item);
          if (!latest) return;
          const updated = this.withReferences(staged, latest);
          if (updated !== latest) write(message, updated);
        });
      } catch (error) {
        this.onError(error);
      }
    }
  }

  private releaseUnusedCandidate(fenced: (thread: string) => boolean): void {
    const pending = this.db.query<{ staged_thread: string; attachment: string; writer_thread: string }, []>(`
      SELECT b.staged_thread, b.attachment, p.writer_thread FROM t3_publication_blobs b
      JOIN t3_publication p ON p.staged_thread = b.staged_thread WHERE b.ciphertext IS NOT NULL`).get();
    if (!pending) return;
    const { staged_thread: staged, writer_thread: thread, attachment } = pending;
    const current = this.db.query(`SELECT 1 FROM items i, json_each(i.body, '$.data.attachments') AS a
      WHERE i.thread = ? AND i.kind = 'user_message' AND a.value ->> 'id' = ? AND a.value ->> 'pending' = 'upload' LIMIT 1`)
      .get(thread, attachment);
    if (!current || fenced(thread)) this.releaseCandidate(staged, attachment);
  }

  private releaseCandidate(staged: string, id: string): void {
    this.store.durable(() => {
      this.db.query(`UPDATE t3_publication_blobs SET blob = NULL, file_key = NULL, ciphertext = NULL, blob_scope = NULL
        WHERE staged_thread = ? AND attachment = ? AND ciphertext IS NOT NULL`).run(staged, id);
    });
  }

  private async upload(staged: string, thread: string, id: string, eligible: () => boolean): Promise<void> {
    const existing = this.db.query<StagedBlob, [string, string]>(`SELECT blob, file_key AS fileKey, size, ciphertext, blob_scope AS scope
      FROM t3_publication_blobs WHERE staged_thread = ? AND attachment = ? AND blob IS NOT NULL`).get(staged, id);
    if (existing?.ciphertext === null) return;
    const candidate = existing ?? await this.stage(staged, thread, id, eligible);
    if (!candidate?.ciphertext || !eligible()) return;
    const { ciphertext, scope, ...reference } = candidate;
    try {
      await this.transfer.uploadSealed(reference, ciphertext, scope);
    } catch (error) {
      // A quota refusal leaves the reservation uncreated. Let smaller files try the remaining quota.
      if (error instanceof BlobQuotaError) this.releaseCandidate(staged, id);
      throw error;
    }
    if (!eligible()) return;
    this.store.durable(() => {
      this.db.query(`UPDATE t3_publication_blobs SET ciphertext = NULL WHERE staged_thread = ? AND attachment = ?`)
        .run(staged, id);
      this.db.query(`UPDATE t3_import_attachments SET uploaded_at = ? WHERE thread = ? AND attachment = ?
        AND sha256 = (SELECT sha256 FROM t3_publication_blobs WHERE staged_thread = ? AND attachment = ?)`)
        .run(this.now(), staged, id, staged, id);
    });
  }

  private async stage(staged: string, thread: string, id: string, eligible: () => boolean): Promise<StagedBlob | undefined> {
    // Retry the current object before allocating more spool space on a rejecting relay.
    if (this.db.query("SELECT 1 FROM t3_publication_blobs WHERE ciphertext IS NOT NULL LIMIT 1").get()) return;
    const source = this.db.query<Source, [string, string]>(`SELECT source_path, sha256, size
      FROM t3_publication_blobs WHERE staged_thread = ? AND attachment = ? AND blob IS NULL`)
      .get(staged, id);
    if (!source) return;
    const bytes = await readT3Attachment(source.source_path);
    if (!bytes) return;
    try {
      if (bytes.byteLength !== source.size || b64u(sha256(bytes)) !== source.sha256 || !eligible()) return;
      const { reference, ciphertext } = sealBlob(bytes);
      const scope = this.scopeForThread(thread);
      return this.store.durable(() => {
        const written = this.db.query(`UPDATE t3_publication_blobs SET blob = ?, file_key = ?, ciphertext = ?, blob_scope = ?
          WHERE staged_thread = ? AND attachment = ? AND blob IS NULL AND source_path = ? AND sha256 = ? AND size = ?
          AND NOT EXISTS (SELECT 1 FROM t3_publication_blobs WHERE ciphertext IS NOT NULL)`)
          .run(reference.blob, reference.fileKey, ciphertext, scope, staged, id, source.source_path, source.sha256, source.size);
        return written.changes === 1 ? { ...reference, ciphertext, scope } : undefined;
      });
    } finally {
      bytes.fill(0);
    }
  }
}
