import { sql } from "drizzle-orm";
import type { BunSQLDatabase } from "drizzle-orm/bun-sql";
import { InProcessActorHost } from "./actor.ts";
import { migrateBlobStorage } from "./sqlite-blob-schema.ts";
import { Database } from "bun:sqlite";
import { BLOB_CHUNK_BYTES, MAX_BLOB_PLAINTEXT_BYTES, blobCiphertextBytes, isBlobId } from "@bosun/crypto";
import { b64u, type MetaCheckpoint } from "@bosun/protocol";
import { AwsClient } from "aws4fetch";
import {
  blobUsage, cancelCheckpoint, creditedBlob, expireCheckpointReservation, installCheckpoint, pgOperation,
  lockAccountStorage, pgQuery, pinnedBlob, reserveCheckpoint, sqliteOperation, type PgExecutor,
} from "./meta-retention.ts";
import {
  BETTER_UPLOAD_COMMIT_PATH,
  BETTER_UPLOAD_DOWNLOAD_PATH,
  BETTER_UPLOAD_PATH,
  BETTER_UPLOAD_ROUTE,
  DEFAULT_PRESIGN_PUT_SECONDS,
  MAX_UPLOAD_CONTROL_BYTES,
  createBetterUploadS3Client,
  handleBetterUploadRoute,
  readBoundedRequestBytes,
  type BetterUploadFileRequest,
  type BetterUploadMember,
  type BetterUploadProvider,
  type BetterUploadS3Client,
  type PrepareBetterUploadOutcome,
  type PreparedBetterUploadFile,
} from "./better-upload.ts";

export { BETTER_UPLOAD_COMMIT_PATH, BETTER_UPLOAD_DOWNLOAD_PATH, BETTER_UPLOAD_PATH, BETTER_UPLOAD_ROUTE };

export const MAX_BLOB_UPLOAD_BYTES = blobCiphertextBytes(MAX_BLOB_PLAINTEXT_BYTES);
const RESERVATION_MS = 900_000;
const GET_URL_MS = 600_000;
const STORE_WRITE_TIMEOUT_MS = 120_000;
// A disconnected request can still finish remotely. Keep its keys fenced through
// the internal PUT URL lifetime and a second window for traffic admitted by the store.
const STORE_WRITE_GRACE_MS = 2 * STORE_WRITE_TIMEOUT_MS;
const DELETE_RETRY_MS = 120_000;
const DEFAULT_RETENTION_MS = 90 * 86_400_000;
export const BLOB_UPLOAD_PATH = "/v0/blobs/";
/** Uploads that one process buffers at a time. The limit protects its memory, so each replica has its own. */
const MAX_UPLOADS = 2;
// How long an upload claim lasts without renewal, and when it is renewed. Replicas compare it with their own
// clocks, so the difference between the two must exceed the clock skew.
const UPLOAD_CLAIM_MS = 90_000;
const UPLOAD_RENEW_MS = 20_000;
// The object store accepts a signed write until its timeout after signing. Do not start one with less room than that.
const STORE_WRITE_START_MS = 60_000;

export interface BlobObjects {
  put(key: string, bytes: Uint8Array<ArrayBuffer>, signal: AbortSignal): Promise<void>;
  copy(source: string, destination: string, signal: AbortSignal): Promise<void>;
  /** A confirmed delete resolves only when the exact key is absent from the active store. */
  delete(key: string, signal: AbortSignal, confirmAbsence?: boolean): Promise<void>;
  download(key: string, expiresIn: number): string;
  /** Optional HEAD check used to verify direct-to-S3 presigned uploads before commit. */
  head?(key: string, signal: AbortSignal): Promise<{ contentLength: number } | null>;
  /** Optional `@better-upload/server` S3 backend enabling direct-to-S3 uploads via `/v0/upload`. */
  betterUpload?: {
    client: BetterUploadS3Client;
    bucketName: string;
    allowInsecureUrl?: boolean;
  };
}

export type DeviceHttpAuthenticator = (
  req: Request,
  rawBody: Uint8Array<ArrayBuffer>,
  path: string,
) => Promise<{ ok: true; member: BetterUploadMember } | { ok: false; status: 401 | 403 | 429; code: string }>;

interface Member { account: string; device: string }

interface Row extends Record<string, string | number | boolean | null> {
  account: string;
  blob: string;
  object_key: string;
  published_key: string | null;
  bytes: number;
  state: "reserved" | "presigned" | "uploading" | "ready" | "committed" | "deleting";
  ticket: string | null;
  device: string;
  expires: number;
  cleanup_after: number;
  checkpoint_stage: string | null;
  checkpoint_only: number;
  thread: string | null;
  purge_thread: string | null;
  pinned: boolean | number;
  credited: boolean | number;
}

export interface BlobOptions {
  objects: BlobObjects;
  uploadUrl: string;
  /** Allow loopback `http://127.0.0.1` / `http://localhost` upload URLs in local dev/tests only. */
  allowInsecureUploadUrl?: boolean;
  quotaBytes?: number;
  retentionMs?: number;
  now?: () => number;
  managed?: (account: string) => boolean;
  /** Other replicas serve the same database. Upload claims then need a lifetime of their own. */
  replicated?: boolean;
  active: (member: Member) => boolean | Promise<boolean>;
}

export const BLOB_OPERATIONS = new Set(["blob_put", "blob_commit", "blob_get", "blob_touch"]);

function validLength(bytes: number): boolean {
  if (!Number.isSafeInteger(bytes) || bytes < 36 || bytes > MAX_BLOB_UPLOAD_BYTES) return false;
  const chunks = Math.max(1, Math.ceil((bytes - 20) / (BLOB_CHUNK_BYTES + 16)));
  const size = bytes - 20 - 16 * chunks;
  return size >= 0 && blobCiphertextBytes(size) === bytes;
}

function ticketHash(value: string): string {
  return b64u(new Bun.CryptoHasher("sha256").update(value).digest());
}

const reservationKey = ({ account, blob }: { account: string; blob: string }) => `${account}/${blob}`;

function isLoopbackHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === "localhost" || lower === "[::1]" || lower === "::1" || /^127(?:\.\d{1,3}){3}$/.test(lower);
}

/**
 * Persists object keys before writes, so that any process can clean up a generation without ever serving it.
 *
 * `cleanup_after` is the claim on a row's objects. Whoever writes or deletes them first moves it into the future with a
 * conditional update, and every later step requires the value that this holder wrote. A claim can only be taken once
 * the previous value has passed, so a new value is always larger and a holder that lost its claim changes nothing.
 * `leases` lets one process see its own claims without a query. Replicas depend on the column alone.
 */
export class BlobService {
  private readonly now: () => number;
  private readonly quota: number;
  private readonly retention: number;
  private readonly betterUploadUrl: string | undefined;
  readonly uploadOrigin: string;
  private readonly leases = new Set<string>();
  private readonly stopping = new AbortController();
  private uploads = 0;
  private sweep: Promise<void> | undefined;

  private readonly actors = new InProcessActorHost();

  constructor(private readonly db: Database | BunSQLDatabase, private readonly opts: BlobOptions) {
    this.now = opts.now ?? Date.now;
    this.quota = opts.quotaBytes ?? 10 * 1024 ** 3;
    this.retention = opts.retentionMs ?? DEFAULT_RETENTION_MS;
    const upload = new URL(opts.uploadUrl);
    const validScheme = upload.protocol === "https:" ||
      (opts.allowInsecureUploadUrl === true && upload.protocol === "http:" && isLoopbackHost(upload.hostname));
    if (!validScheme || upload.pathname !== BLOB_UPLOAD_PATH || upload.search || upload.hash || upload.username || upload.password ||
        !Number.isSafeInteger(this.quota) || this.quota < 1 || !Number.isSafeInteger(this.retention) || this.retention < 1) {
      throw new Error("invalid relay blob configuration");
    }
    this.uploadOrigin = upload.origin;
    this.betterUploadUrl = opts.objects.betterUpload ? new URL(BETTER_UPLOAD_PATH, upload).href : undefined;
    if (db instanceof Database) migrateBlobStorage(db);
  }

  hasBetterUpload(): boolean {
    return !!this.opts.objects.betterUpload;
  }

  private checkpointTransaction<T>(
    account: string, operation: () => Parameters<typeof sqliteOperation<T>>[1], lockMetadata = false,
  ): Promise<T> {
    return this.actors.run(account, () => {
      const db = this.db;
      if (db instanceof Database) return db.transaction(() => sqliteOperation(db, operation())).immediate();
      return db.transaction(async tx => {
        if (lockMetadata) await lockAccountStorage(tx, account);
        else await this.lockQuota(tx, account);
        return pgOperation(tx, operation());
      });
    });
  }

  private async lockQuota(db: PgExecutor, account: string) {
    await db.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${"bosun:blob:" + account}, 0))`);
  }

  private async expireReservation(db: Database | PgExecutor, account: string, at: number) {
    const operation = expireCheckpointReservation(account, at);
    if (db instanceof Database) {
      db.transaction(() => sqliteOperation(db, operation)).immediate();
    } else {
      // The request transaction already holds the account quota lock.
      await pgOperation(db, operation);
    }
  }

  reserveMetadataCheckpoint(checkpoint: MetaCheckpoint) {
    return this.checkpointTransaction(checkpoint.account, () => {
      const at = this.now();
      return reserveCheckpoint(checkpoint, at, at + RESERVATION_MS, this.quota);
    }, true);
  }

  cancelMetadataCheckpoint(checkpoint: MetaCheckpoint) {
    return this.checkpointTransaction(checkpoint.account, () => cancelCheckpoint(checkpoint));
  }

  installMetadataCheckpoint(checkpoint: MetaCheckpoint, accountLimit: number) {
    return this.checkpointTransaction(checkpoint.account,
      () => installCheckpoint(checkpoint, this.now(), this.retention, accountLimit, this.db instanceof Database), true);
  }

  /** Orders operations of this process. Transactions take the account's advisory locks to order those of all replicas. */
  serialize<T>(account: string, operation: () => T | Promise<T>): Promise<T> {
    return this.actors.run(account, operation);
  }

  /**
   * Whether this process still works on the blob. For other replicas the purge relies on `cleanup_after`: the deletion
   * marker copies it to `retry_at` of every object, and makes every later step of the holder fail.
   */
  hasLease(account: string, blob: string) {
    return this.leases.has(reservationKey({ account, blob }));
  }

  private async scopedAccess(db: Database | PgExecutor, member: Member, thread: string) {
    if ((await this.query(db, "SELECT 1 FROM thread_deletion_journal WHERE account = ? AND thread = ?",
      member.account, thread)).length) return "thread_deleted";
    const writer = db instanceof Database ? "json_extract(envelope, '$.writer')" : "envelope::jsonb ->> 'writer'";
    const epoch = db instanceof Database ? "json_extract(envelope, '$.fromEpoch') = 0" : "envelope::jsonb -> 'fromEpoch' = '0'::jsonb";
    const [pin] = await this.query<{ author: string }>(db, `SELECT author FROM grants
      WHERE account = ? AND scope = ? AND key = 'k1' AND recipient = author AND ${writer} = author AND ${epoch} LIMIT 1`,
      member.account, thread);
    if (!pin) return "invalid";
    if (pin.author === member.device) return;
    if (!(await this.query(db, "SELECT 1 FROM grants WHERE account = ? AND scope = ? AND recipient = ? LIMIT 1",
      member.account, thread, member.device)).length) return "invalid";
  }

  async handle(member: Member | undefined, msg: Record<string, unknown>): Promise<Record<string, unknown>> {
    const id = typeof msg.id === "string" && msg.id.length >= 1 && msg.id.length <= 128 ? msg.id : undefined;
    const reply = (t: string, body: Record<string, unknown> = {}) => ({ v: 0, t, ...(id === undefined ? {} : { id }), ...body });
    const reject = (code: string) => reply("rejected", { code });
    if (!id || !member || msg.v !== 0 || this.stopping.signal.aborted) return reject("invalid");
    const op = msg.t;
    if (typeof op !== "string" || !BLOB_OPERATIONS.has(op)) return reject("invalid");
    const fields = ["v", "t", "id", "thread", op === "blob_touch" ? "blobs" : "blob"];
    if (op === "blob_put") fields.push("bytes");
    if (Object.keys(msg).some(key => !fields.includes(key))) return reject("invalid");
    const { account, device } = member;
    let thread: string | null = null;
    if ("thread" in msg) {
      if (this.opts.managed?.(account) !== true || typeof msg.thread !== "string" || !/^thr_[a-z2-7]{26}$/.test(msg.thread)) return reject("invalid");
      thread = msg.thread;
    }

    const result = await this.serialize(account, async () => {
      const prepared = await this.transaction(async db => {
        if (!(db instanceof Database)) await lockAccountStorage(db, account);
        if (!await this.opts.active(member)) return reject("invalid");
        if (typeof thread === "string") {
          const denied = await this.scopedAccess(db, member, thread);
          if (denied) return reject(denied);
        }
        const at = this.now();
        if (op === "blob_touch") {
          if (!Array.isArray(msg.blobs) || msg.blobs.length > 256 || !msg.blobs.every(isBlobId)) return reject("invalid");
          await this.expireReservation(db, account, at);
          const uniqueBlobs = [...new Set(msg.blobs as string[])];
          if (!uniqueBlobs.length) return reply("blob_touched", { blobs: [] });
          const expiresAt = at + this.retention;
          const scope = thread === null ? "thread IS NULL" : "thread = ?";
          const placeholders = uniqueBlobs.map(() => "?").join(", ");
          const touched = await this.query<{ blob: string; expires: number }>(db, `UPDATE relay_blobs
            SET expires = ${db instanceof Database ? "MAX" : "GREATEST"}(expires, ?), checkpoint_only = 0
            WHERE account = ? AND blob IN (${placeholders}) AND state = 'committed' AND checkpoint_stage IS NULL
            AND purge_thread IS NULL AND (expires > ? OR ${pinnedBlob}) AND NOT ${creditedBlob}
            AND ${scope} RETURNING blob, expires`,
            expiresAt, account, ...uniqueBlobs, at, ...(typeof thread === "string" ? [thread] : []));
          const touchedByBlob = new Map(touched.map(r => [r.blob, Number(r.expires)]));
          const blobs = uniqueBlobs
            .filter(blob => touchedByBlob.has(blob))
            .map(blob => ({ blob, expiresAt: touchedByBlob.get(blob)! }));
          return reply("blob_touched", { blobs });
        }

        const { blob } = msg;
        if (!isBlobId(blob)) return reject("invalid");
        if (op === "blob_put") await this.expireReservation(db, account, at);
        const row = await this.find(account, blob, db);
        if (row && (row.thread !== thread || row.purge_thread !== null)) {
          return reject(op === "blob_get" ? "not_found" : op === "blob_commit" ? "blob_missing" : "invalid");
        }
        if (op === "blob_get") {
          if (row?.state !== "committed" || (!row.pinned && row.expires <= at) ||
              (row.checkpoint_stage && row.device !== device)) return reject("not_found");
          const seconds = Math.floor((row.pinned ? GET_URL_MS : Math.min(row.expires - at, GET_URL_MS)) / 1000);
          if (seconds < 1) return reject("not_found");
          try {
            return reply("blob_get_url", { blob, url: this.opts.objects.download(row.published_key ?? row.object_key, seconds), expiresAt: at + seconds * 1000 });
          } catch {
            return reject("invalid");
          }
        }
        if (row && ((!row.pinned && row.expires <= at) || row.state === "deleting")) return reject("blob_missing");
        const originalUploaderRequired = row && (row.thread !== null || row.checkpoint_stage !== null) && row.device !== device;
        if (op === "blob_commit") {
          if (!row || originalUploaderRequired) return reject("blob_missing");
          if (row.state === "committed") return reply("blob_committed", { blob, expiresAt: row.pinned ? Math.max(row.expires, at + GET_URL_MS) : row.expires });
          if (this.busy(row, at)) return reject("busy");
          if (row.state !== "ready" && row.state !== "presigned") return reject("blob_missing");
          if (row.state === "presigned" && (!row.object_key || !this.opts.objects.head)) return reject("blob_missing");
          const lease = reservationKey(row);
          const destination = row.published_key ?? (row.thread
            ? `managed/blobs/${account}/${row.thread}/${blob}/${crypto.randomUUID()}`
            : `blobs/${lease}`);
          if (!await this.hold(row, at + STORE_WRITE_GRACE_MS, { set: ["published_key = ?", destination], db })) {
            return reject("blob_missing");
          }
          return { lease, copy: async () => {
            const expiresAt = await this.publish(row, member, destination);
            return typeof expiresAt === "number" ? reply("blob_committed", { blob, expiresAt }) : reject(expiresAt);
          } };
        }

        const { bytes } = msg;
        if (typeof bytes !== "number" || !validLength(bytes)) return reject("too_large");
        if (!row && this.hasLease(account, blob)) return reject("busy");
        if (row && row.bytes !== bytes) return reject("invalid");
        if (row?.credited || (row?.checkpoint_stage && originalUploaderRequired)) return reject("busy");
        if (row?.state === "committed") {
          const renew = !row.checkpoint_stage && (row.checkpoint_only || row.expires <= at);
          const expiresAt = renew ? Math.max(row.expires, at + this.retention) : row.expires;
          if (renew) await this.updateIn(db, row, "expires = ?, checkpoint_only = 0", expiresAt);
          return reply("blob_exists", { blob, expiresAt });
        }
        if (row && (originalUploaderRequired || this.busy(row, at))) return reject("busy");
        const ticket = b64u(crypto.getRandomValues(new Uint8Array(32)));
        const expiresAt = row?.expires ?? at + RESERVATION_MS;
        if (row) {
          if (!await this.updateIn(db, row, "ticket = ?, device = ?", ticketHash(ticket), device)) return reject("blob_missing");
        } else {
          if ((await this.query(db, "SELECT 1 FROM thread_purge_objects WHERE account = ? AND blob = ? LIMIT 1", account, blob)).length) {
            return reject("busy");
          }
          const [usage] = await this.query<{ bytes: number; pending: number }>(db, blobUsage, account, account, account);
          if (Number(usage!.bytes) + bytes > this.quota || Number(usage!.pending) >= 64) return reject("quota");
          const created = await this.query(db, `INSERT INTO relay_blobs (account, blob, object_key, bytes, state, ticket, device, expires, thread)
            SELECT ?, ?, '', ?, 'reserved', ?, ?, ?, ? WHERE NOT EXISTS (
              SELECT 1 FROM thread_deletion_journal WHERE account = ? AND thread = ?
            ) RETURNING blob`, account, blob, bytes, ticketHash(ticket), device, expiresAt, thread, account, thread);
          if (!created.length) return reject("thread_deleted");
        }
        return reply("blob_put_ticket", {
          blob,
          url: new URL(blob, this.opts.uploadUrl).href,
          ...(this.betterUploadUrl ? { uploadUrl: this.betterUploadUrl, uploadRoute: BETTER_UPLOAD_ROUTE } : {}),
          ticket,
          expiresAt,
        });
      });
      if ("copy" in prepared && typeof prepared.copy === "function") {
        this.leases.add(prepared.lease);
        return prepared.copy;
      }
      return prepared;
    });
    return typeof result === "function" ? result() : result;
  }

  async upload(req: Request): Promise<Response> {
    const response = (status: number, code?: string) => {
      const init = { status, headers: { "Cache-Control": "no-store" } };
      return code ? Response.json({ code }, init) : new Response(null, init);
    };
    if (this.stopping.signal.aborted) return response(503);
    if (req.method !== "PUT") return response(405);
    const auth = req.headers.get("authorization");
    const ticket = auth?.startsWith("Bosun-Ticket ") ? auth.slice("Bosun-Ticket ".length) : undefined;
    const { pathname, search } = new URL(req.url);
    const blob = pathname.startsWith(BLOB_UPLOAD_PATH) ? pathname.slice(BLOB_UPLOAD_PATH.length) : undefined;
    if (search || !isBlobId(ticket) || !isBlobId(blob)) return response(404);
    const hash = ticketHash(ticket);
    const [stored] = await this.query<Row>(this.db, "SELECT * FROM relay_blobs WHERE ticket = ? AND blob = ?", hash, blob);
    if (!stored) return response(404);
    const claimed = await this.serialize(stored.account, async () => {
      const row = await this.find(stored.account, blob);
      if (!row || row.ticket !== hash || row.purge_thread !== null || row.expires <= this.now() ||
          !await this.opts.active(row) || (row.thread && await this.scopedAccess(this.db, row, row.thread))) return response(404);
      if (this.busy(row, this.now())) return response(409, "busy");
      if (this.uploads >= MAX_UPLOADS) return response(503);
      this.uploads++;
      try {
        // Without renewal another replica may reset the upload. A single process keeps it for as long as it lives.
        const until = this.opts.replicated ? this.now() + UPLOAD_CLAIM_MS : row.cleanup_after;
        if (!await this.hold(row, until, { set: ["state = 'uploading'"], where: ["ticket = ? AND state = ?", hash, row.state] })) {
          this.uploads--;
          return response(404);
        }
      } catch (error) {
        this.uploads--;
        throw error;
      }
      this.leases.add(reservationKey(row));
      return row;
    });
    if (claimed instanceof Response) return claimed;

    const row = claimed;
    const lease = reservationKey(row);
    const claim = this.renewClaim(row);
    const signal = AbortSignal.any([this.reservationSignal(row), claim.lost]);
    try {
      let bytes;
      try { bytes = await this.readUpload(req, row, signal); } finally { await claim.stop(); }
      if (signal.aborted || row.expires <= this.now() || !await this.opts.active(row)) return response(404);
      if (bytes === null) {
        if (!await this.hold(row, row.cleanup_after, { set: ["state = 'deleting', ticket = NULL"] })) return response(404);
        await this.remove(row, row.checkpoint_stage ? "reset" : "delete");
        return response(422, "blob_mismatch");
      }
      if (row.state !== "ready") {
        const prefix = row.thread ? `managed/upload/${row.account}/${row.thread}/${row.blob}` : `upload/${lease}`;
        const key = row.object_key || `${prefix}/${crypto.randomUUID()}`;
        if (!await this.hold(row, this.now() + STORE_WRITE_GRACE_MS, { set: ["object_key = ?", key] })) return response(404);
        this.requireWriteTime(row);
        await this.opts.objects.put(key, bytes, signal);
      }
      if (signal.aborted || row.expires <= this.now() || !await this.opts.active(row)) {
        await this.hold(row, 0);
        return response(404);
      }
      return await this.markAvailable(row, "ready", row.expires) ? response(201) : response(404);
    } catch {
      return response(signal.aborted ? 404 : 503);
    } finally {
      // The ticket identifies this upload, also after its claim has ended.
      try {
        await this.query(this.db, "UPDATE relay_blobs SET ticket = NULL WHERE account = ? AND blob = ? AND ticket = ?",
          row.account, row.blob, hash);
      } finally {
        this.leases.delete(lease);
        this.uploads--;
      }
    }
  }

  private async readUpload(req: Request, row: Row, signal: AbortSignal): Promise<Uint8Array<ArrayBuffer> | null> {
    const length = req.headers.get("content-length");
    if (!req.body || (length !== null && length !== String(row.bytes))) {
      void req.body?.cancel().catch(() => {});
      return null;
    }
    const reader = req.body.getReader();
    const cancel = () => { void reader.cancel().catch(() => {}); };
    signal.addEventListener("abort", cancel, { once: true });
    try {
      if (signal.aborted) return null;
      const bytes = new Uint8Array(row.bytes);
      const digest = new Bun.CryptoHasher("sha256");
      let offset = 0;
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        if (value.byteLength > bytes.length - offset) return null;
        bytes.set(value, offset);
        digest.update(value);
        offset += value.byteLength;
      }
      return offset === bytes.length && b64u(digest.digest()) === row.blob ? bytes : null;
    } finally {
      signal.removeEventListener("abort", cancel);
      cancel();
    }
  }

  private async publish(row: Row, member: Member, destination: string): Promise<number | "blob_missing" | "invalid"> {
    const lease = reservationKey(row);
    const signal = this.reservationSignal(row);
    try {
      if (row.state === "presigned") {
        if (!row.object_key || !this.opts.objects.head) {
          await this.hold(row, 0, { set: ["published_key = NULL"] });
          return "blob_missing";
        }
        const meta = await this.opts.objects.head(row.object_key, signal);
        if (!meta) {
          // Staged object has not landed in S3 yet; clear published_key/cleanup_after so client can retry commit.
          await this.hold(row, 0, { set: ["published_key = NULL"] });
          return "blob_missing";
        }
        if (meta.contentLength !== row.bytes) {
          if (await this.hold(row, row.cleanup_after, { set: ["state = 'deleting', ticket = NULL"] })) {
            await this.remove(row, row.checkpoint_stage ? "reset" : "delete");
          }
          return "blob_missing";
        }
      }
      this.requireWriteTime(row);
      await this.opts.objects.copy(row.object_key, destination, signal);
      const late = signal.aborted || row.expires <= this.now();
      if (late || !await this.opts.active(member)) {
        await this.hold(row, 0);
        return late ? "blob_missing" : "invalid";
      }
      const expiresAt = row.checkpoint_stage ? row.expires : this.now() + this.retention;
      return await this.markAvailable(row, "committed", expiresAt) ? expiresAt : "blob_missing";
    } catch {
      return signal.aborted || row.expires <= this.now() ? "blob_missing" : "invalid";
    } finally {
      this.leases.delete(lease);
    }
  }

  /**
   * Handles `POST /v0/upload` via `@better-upload/server` for BOTH:
   * - `Authorization: Bosun-Ticket <ticket>` (ticket reserved via WS `blob_put` by Desktop/iPhone/`bosund`)
   * - `Authorization: Bosun-Device <token>` (stateless Ed25519 device-signed HTTP calls from any end)
   */
  async handleBetterUpload(req: Request, authenticateDevice?: DeviceHttpAuthenticator): Promise<Response> {
    const jsonError = (status: number, code: string) =>
      Response.json({ code }, { status, headers: { "Cache-Control": "no-store" } });
    if (this.stopping.signal.aborted) return jsonError(503, "unavailable");
    if (req.method !== "POST") return jsonError(405, "method_not_allowed");
    const bu = this.opts.objects.betterUpload;
    if (!bu || !this.opts.objects.head) return jsonError(404, "storage_unavailable");

    const rawBody = await readBoundedRequestBytes(req, MAX_UPLOAD_CONTROL_BYTES);
    if (!rawBody) return jsonError(413, "too_large");

    const auth = req.headers.get("authorization");
    if (auth?.startsWith("Bosun-Ticket ")) {
      const ticket = auth.slice("Bosun-Ticket ".length);
      if (!isBlobId(ticket)) return jsonError(404, "not_found");
      const hash = ticketHash(ticket);
      const [stored] = await this.query<Row>(this.db, "SELECT * FROM relay_blobs WHERE ticket = ?", hash);
      if (!stored) return jsonError(404, "not_found");
      const remainingSec = Math.floor((Number(stored.expires) - this.now()) / 1000);
      if (remainingSec < 10) return jsonError(404, "not_found");
      return handleBetterUploadRoute({
        req,
        rawBody,
        client: bu.client,
        bucketName: bu.bucketName,
        maxFileSize: MAX_BLOB_UPLOAD_BYTES,
        signedUrlExpiresIn: Math.min(DEFAULT_PRESIGN_PUT_SECONDS, remainingSec),
        ...(bu.allowInsecureUrl && { allowInsecureUrl: true }),
        prepareUpload: ({ files, thread }) => this.prepareTicketBetterUpload(stored.account, hash, files, thread),
      });
    }

    if (auth?.startsWith("Bosun-Device ") && authenticateDevice) {
      const verified = await authenticateDevice(req, rawBody, BETTER_UPLOAD_PATH);
      if (!verified.ok) return jsonError(verified.status, verified.code);
      return handleBetterUploadRoute({
        req,
        rawBody,
        client: bu.client,
        bucketName: bu.bucketName,
        maxFileSize: MAX_BLOB_UPLOAD_BYTES,
        signedUrlExpiresIn: DEFAULT_PRESIGN_PUT_SECONDS,
        ...(bu.allowInsecureUrl && { allowInsecureUrl: true }),
        prepareUpload: ({ files, thread }) => this.prepareDeviceBetterUpload(verified.member, files, thread),
      });
    }

    return jsonError(401, "unauthorized");
  }

  /** Handles stateless HTTP `POST /v0/upload/commit` authenticated by `Bosun-Device`. */
  async handleBetterUploadCommit(req: Request, authenticateDevice?: DeviceHttpAuthenticator): Promise<Response> {
    const jsonError = (status: number, code: string) =>
      Response.json({ code }, { status, headers: { "Cache-Control": "no-store" } });
    if (this.stopping.signal.aborted) return jsonError(503, "unavailable");
    if (req.method !== "POST") return jsonError(405, "method_not_allowed");
    if (!this.opts.objects.betterUpload || !authenticateDevice) return jsonError(404, "storage_unavailable");

    const rawBody = await readBoundedRequestBytes(req, MAX_UPLOAD_CONTROL_BYTES);
    if (!rawBody) return jsonError(413, "too_large");
    const verified = await authenticateDevice(req, rawBody, BETTER_UPLOAD_COMMIT_PATH);
    if (!verified.ok) return jsonError(verified.status, verified.code);

    const parsed = parseBlobControlBody(rawBody);
    if (!parsed) return jsonError(400, "invalid");
    const reply = await this.handle(verified.member, {
      v: 0,
      t: "blob_commit",
      id: "http",
      blob: parsed.blob,
      ...(parsed.thread !== undefined && { thread: parsed.thread }),
    });
    if (reply.t === "blob_committed") {
      return Response.json(
        { blob: reply.blob, expiresAt: reply.expiresAt },
        { status: 200, headers: { "Cache-Control": "no-store" } },
      );
    }
    const code = typeof reply.code === "string" ? reply.code : "invalid";
    const status = code === "blob_missing" ? 404 : code === "busy" ? 409 : code === "thread_deleted" ? 410 : 400;
    return jsonError(status, code);
  }

  /** Handles stateless HTTP `POST /v0/upload/download` authenticated by `Bosun-Device`. */
  async handleBetterUploadDownload(req: Request, authenticateDevice?: DeviceHttpAuthenticator): Promise<Response> {
    const jsonError = (status: number, code: string) =>
      Response.json({ code }, { status, headers: { "Cache-Control": "no-store" } });
    if (this.stopping.signal.aborted) return jsonError(503, "unavailable");
    if (req.method !== "POST") return jsonError(405, "method_not_allowed");
    if (!authenticateDevice) return jsonError(404, "storage_unavailable");

    const rawBody = await readBoundedRequestBytes(req, MAX_UPLOAD_CONTROL_BYTES);
    if (!rawBody) return jsonError(413, "too_large");
    const verified = await authenticateDevice(req, rawBody, BETTER_UPLOAD_DOWNLOAD_PATH);
    if (!verified.ok) return jsonError(verified.status, verified.code);

    const parsed = parseBlobControlBody(rawBody);
    if (!parsed) return jsonError(400, "invalid");
    const reply = await this.handle(verified.member, {
      v: 0,
      t: "blob_get",
      id: "http",
      blob: parsed.blob,
      ...(parsed.thread !== undefined && { thread: parsed.thread }),
    });
    if (reply.t === "blob_get_url") {
      return Response.json(
        { blob: reply.blob, url: reply.url, expiresAt: reply.expiresAt },
        { status: 200, headers: { "Cache-Control": "no-store" } },
      );
    }
    const code = typeof reply.code === "string" ? reply.code : "invalid";
    const status = code === "not_found" ? 404 : code === "thread_deleted" ? 410 : 400;
    return jsonError(status, code);
  }

  private async prepareTicketBetterUpload(
    account: string,
    hash: string,
    files: BetterUploadFileRequest[],
    requestedThread: string | null,
  ): Promise<PrepareBetterUploadOutcome> {
    if (files.length !== 1) return { ok: false, code: "invalid", status: 400 };
    const { blob, bytes } = files[0]!;
    if (!isBlobId(blob) || !validLength(bytes)) return { ok: false, code: "invalid", status: 400 };
    return this.serialize(account, async () => this.transaction(async db => {
      if (!(db instanceof Database)) await lockAccountStorage(db, account);
      const row = await this.find(account, blob, db);
      const at = this.now();
      if (!row || row.ticket !== hash || row.purge_thread !== null || row.expires <= at) {
        return { ok: false, code: "not_found", status: 404 } as const;
      }
      if (row.bytes !== bytes || (requestedThread !== null && row.thread !== requestedThread)) {
        return { ok: false, code: "invalid", status: 400 } as const;
      }
      if (!await this.opts.active(row)) return { ok: false, code: "not_found", status: 404 } as const;
      if (row.thread && await this.scopedAccess(db, row, row.thread)) {
        return { ok: false, code: "not_found", status: 404 } as const;
      }
      if (row.state === "committed") {
        return { ok: true, files: [{ blob, key: row.published_key ?? row.object_key, skip: "completed", expiresAt: row.expires }] } as const;
      }
      if (row.state === "deleting") return { ok: false, code: "blob_missing", status: 404 } as const;
      if (this.busy(row, at)) return { ok: false, code: "busy", status: 409 } as const;
      if (row.state === "ready" && row.object_key) {
        if (!await this.updateIn(db, row, "ticket = NULL")) return { ok: false, code: "not_found", status: 404 } as const;
        return { ok: true, files: [{ blob, key: row.object_key, skip: "completed", expiresAt: row.expires }] } as const;
      }
      const prefix = row.thread ? `managed/upload/${account}/${row.thread}/${blob}` : `upload/${account}/${blob}`;
      const key = row.object_key || `${prefix}/${crypto.randomUUID()}`;
      if (!await this.updateIn(db, row, "state = 'presigned', object_key = ?, ticket = NULL, cleanup_after = 0", key)) {
        return { ok: false, code: "not_found", status: 404 } as const;
      }
      return { ok: true, files: [{ blob, key, expiresAt: row.expires }] } as const;
    }));
  }

  private async prepareDeviceBetterUpload(
    member: Member,
    files: BetterUploadFileRequest[],
    requestedThread: string | null,
  ): Promise<PrepareBetterUploadOutcome> {
    const { account, device } = member;
    if (files.length === 0) return { ok: false, code: "invalid", status: 400 };
    for (const file of files) {
      if (!isBlobId(file.blob)) return { ok: false, code: "invalid", status: 400 };
      if (!validLength(file.bytes)) return { ok: false, code: "too_large", status: 400 };
    }
    let thread: string | null = null;
    if (requestedThread !== null) {
      if (this.opts.managed?.(account) !== true || !/^thr_[a-z2-7]{26}$/.test(requestedThread)) {
        return { ok: false, code: "invalid", status: 400 };
      }
      thread = requestedThread;
    }

    return this.serialize(account, async () => this.transaction(async db => {
      if (!(db instanceof Database)) await lockAccountStorage(db, account);
      if (!await this.opts.active(member)) return { ok: false, code: "invalid", status: 403 } as const;
      if (typeof thread === "string") {
        const denied = await this.scopedAccess(db, member, thread);
        if (denied) return { ok: false, code: denied, status: denied === "thread_deleted" ? 410 : 403 } as const;
      }
      const at = this.now();
      await this.expireReservation(db, account, at);

      // Phase 1: Validate all files and compute aggregate new quota before mutating any rows.
      const existingRows = new Map<string, Row | null>();
      let additionalBytes = 0;
      let additionalPending = 0;
      for (const { blob, bytes } of files) {
        const row = await this.find(account, blob, db);
        if (row && (row.thread !== thread || row.purge_thread !== null)) {
          return { ok: false, code: "invalid", status: 400 } as const;
        }
        if (row && ((!row.pinned && row.expires <= at) || row.state === "deleting")) {
          return { ok: false, code: "blob_missing", status: 409 } as const;
        }
        if (row && row.state !== "committed" && row.state !== "ready" && row.expires - at < DEFAULT_PRESIGN_PUT_SECONDS * 1000) {
          return { ok: false, code: "blob_missing", status: 409 } as const;
        }
        const originalUploaderRequired = row && (row.thread !== null || row.checkpoint_stage !== null) && row.device !== device;
        if (!row && this.hasLease(account, blob)) return { ok: false, code: "busy", status: 409 } as const;
        if (row && row.bytes !== bytes) return { ok: false, code: "invalid", status: 400 } as const;
        if (row?.credited || (row?.checkpoint_stage && originalUploaderRequired)) return { ok: false, code: "busy", status: 409 } as const;
        if (row && row.state !== "committed" && (originalUploaderRequired || this.busy(row, at))) {
          return { ok: false, code: "busy", status: 409 } as const;
        }
        if (!row) {
          if ((await this.query(db, "SELECT 1 FROM thread_purge_objects WHERE account = ? AND blob = ? LIMIT 1", account, blob)).length) {
            return { ok: false, code: "busy", status: 409 } as const;
          }
          additionalBytes += bytes;
          additionalPending += 1;
        }
        existingRows.set(blob, row);
      }

      if (additionalPending > 0) {
        const [usage] = await this.query<{ bytes: number; pending: number }>(db, blobUsage, account, account, account);
        if (Number(usage!.bytes) + additionalBytes > this.quota || Number(usage!.pending) + additionalPending > 64) {
          return { ok: false, code: "quota", status: 400 } as const;
        }
      }

      // Phase 2: Reserve & prepare staged keys atomically.
      const prepared: PreparedBetterUploadFile[] = [];
      for (const { blob, bytes } of files) {
        const row = existingRows.get(blob) ?? null;
        if (row?.state === "committed") {
          const renew = !row.checkpoint_stage && (row.checkpoint_only || row.expires <= at);
          const expiresAt = renew ? Math.max(row.expires, at + this.retention) : row.expires;
          if (renew) await this.updateIn(db, row, "expires = ?, checkpoint_only = 0", expiresAt);
          prepared.push({ blob, key: row.published_key ?? row.object_key, skip: "completed", expiresAt });
          continue;
        }
        if (row?.state === "ready" && row.object_key) {
          prepared.push({ blob, key: row.object_key, skip: "completed", expiresAt: row.expires });
          continue;
        }
        const prefix = thread ? `managed/upload/${account}/${thread}/${blob}` : `upload/${account}/${blob}`;
        const key = row?.object_key || `${prefix}/${crypto.randomUUID()}`;
        const expiresAt = row?.expires ?? at + RESERVATION_MS;
        if (row) {
          if (!await this.updateIn(db, row, "state = 'presigned', object_key = ?, ticket = NULL, device = ?, cleanup_after = 0", key, device)) {
            return { ok: false, code: "blob_missing", status: 409 } as const;
          }
        } else {
          const created = await this.query(db, `INSERT INTO relay_blobs (account, blob, object_key, bytes, state, ticket, device, expires, thread)
            SELECT ?, ?, ?, ?, 'presigned', NULL, ?, ?, ? WHERE NOT EXISTS (
              SELECT 1 FROM thread_deletion_journal WHERE account = ? AND thread = ?
            ) RETURNING blob`, account, blob, key, bytes, device, expiresAt, thread, account, thread);
          if (!created.length) return { ok: false, code: "thread_deleted", status: 410 } as const;
        }
        prepared.push({ blob, key, expiresAt });
      }
      return { ok: true, files: prepared } as const;
    }));
  }

  collect(): Promise<void> {
    return this.sweep ??= this.collectObjects().finally(() => { this.sweep = undefined; });
  }

  stop(): void {
    this.stopping.abort();
  }

  private async collectObjects(): Promise<void> {
    const now = this.now();
    const expired = await this.query<{ account: string }>(this.db,
      "SELECT account FROM meta_blob_reservations WHERE expires > 0 AND expires <= ?", now);
    for (const { account } of expired) {
      await this.checkpointTransaction(account, () => expireCheckpointReservation(account, now));
    }
    const rows = await this.query<Row>(this.db, `
      SELECT * FROM relay_blobs WHERE purge_thread IS NULL AND cleanup_after <= ? AND (
        (expires <= ? AND NOT ${pinnedBlob}) OR state IN ('deleting', 'uploading') OR
        (state = 'committed' AND published_key IS NOT NULL AND object_key <> '')
      ) ORDER BY expires LIMIT 128
    `, now, now);
    const DELETE_CONCURRENCY = 8;
    let cursor = 0;
    const worker = async () => {
      while (!this.stopping.signal.aborted) {
        const idx = cursor++;
        if (idx >= rows.length) break;
        const candidate = this.normalize(rows[idx]!);
        const { account, blob } = candidate;
        const lease = reservationKey(candidate);
        if (this.leases.has(lease)) continue;
        const job = await this.actors.run(account, () => this.transaction(async db => {
          // Re-check under the locks that install pins and issue tickets. The claim keeps other replicas off the
          // objects, and lets a DELETE that this process may not see through settle before the next attempt.
          if (!(db instanceof Database)) await this.lockQuota(db, account);
          const row = await this.find(account, blob, db);
          if (!row || row.purge_thread !== null || this.leases.has(lease) || row.cleanup_after > this.now()) return;
          const expired = (row.expires <= this.now() && !row.pinned) || row.state === "deleting";
          if (!expired && row.state !== "uploading" && !(row.state === "committed" && row.published_key && row.object_key)) return;
          if (!await this.hold(row, this.now() + DELETE_RETRY_MS,
            { db, ...(expired && { set: ["state = 'deleting', ticket = NULL"] as const }) })) return;
          return { row, action: expired ? "delete" : row.state === "uploading" ? "reset" : "dropStage" } as const;
        }).then(claimed => {
          if (claimed) this.leases.add(lease);
          return claimed;
        }));
        if (!job) continue;
        try {
          await this.remove(job.row, job.action);
        } finally {
          this.leases.delete(lease);
        }
      }
    };
    const workers = Math.min(DELETE_CONCURRENCY, rows.length);
    if (workers > 0) {
      const results = await Promise.allSettled(Array.from({ length: workers }, worker));
      const failed = results.find((r): r is PromiseRejectedResult => r.status === "rejected");
      if (failed) throw failed.reason;
    }
  }

  /** Deletes the objects of a row that the caller holds. */
  private async remove(row: Row, action: "delete" | "reset" | "dropStage"): Promise<void> {
    try {
      const signal = this.stopping.signal;
      // An admitted DELETE must settle before a retry can release this row and let a
      // new reservation publish to the same destination.
      if (!await this.hold(row, this.now() + DELETE_RETRY_MS)) return;
      if (row.object_key) await this.opts.objects.delete(row.object_key, signal);
      if (action !== "dropStage" && row.published_key) await this.opts.objects.delete(row.published_key, signal);
      if (action === "delete") {
        await this.query(this.db, "DELETE FROM relay_blobs WHERE account = ? AND blob = ? AND purge_thread IS NULL AND cleanup_after = ?",
          row.account, row.blob, row.cleanup_after);
      } else if (action === "reset") {
        await this.hold(row, 0, { set: ["state = 'reserved', object_key = '', published_key = NULL, ticket = NULL"] });
      } else {
        await this.hold(row, 0, { set: ["object_key = ''"] });
      }
    } catch {
      await this.hold(row, this.now() + DELETE_RETRY_MS);
    }
  }

  /**
   * Moves the claim on a row, and changes it in the same step. Fails when somebody else has claimed the row, or its
   * thread was deleted, since `row` was read or last held.
   */
  private async hold(row: Row, until: number, { set, where, db = this.db }: {
    set?: readonly [string, ...(string | number)[]]; where?: readonly [string, ...(string | number)[]]; db?: Database | PgExecutor;
  } = {}): Promise<boolean> {
    const [change, ...values] = set ?? [], [condition, ...tests] = where ?? [];
    const changed = await this.query(db, `UPDATE relay_blobs SET cleanup_after = ?${change ? `, ${change}` : ""}
      WHERE account = ? AND blob = ? AND purge_thread IS NULL AND cleanup_after = ?${condition ? ` AND ${condition}` : ""} RETURNING blob`,
      until, ...values, row.account, row.blob, row.cleanup_after, ...tests);
    if (changed.length) row.cleanup_after = until;
    return changed.length > 0;
  }

  /** Keeps an upload claimed while its body arrives, which can take as long as the reservation. */
  private renewClaim(row: Row) {
    const lost = new AbortController();
    if (!this.opts.replicated) return { lost: lost.signal, stop: async () => {} };
    let renewal: Promise<void> | undefined;
    const timer = setInterval(() => {
      renewal ??= this.hold(row, this.now() + UPLOAD_CLAIM_MS)
        // A failed query can still have moved the claim. The next step finds out and gives the upload up.
        .then(held => { if (!held) lost.abort(); }, () => {})
        .finally(() => { renewal = undefined; });
    }, UPLOAD_RENEW_MS);
    return {
      lost: lost.signal,
      async stop() {
        clearInterval(timer);
        await renewal;
      },
    };
  }

  /** Stops a process that was suspended after it claimed the row, before its write could outlive the claim. */
  private requireWriteTime(row: Row) {
    if (this.now() > row.cleanup_after - STORE_WRITE_GRACE_MS + STORE_WRITE_START_MS) throw new Error("blob claim is too old");
  }

  private busy(row: Row, at: number): boolean {
    return this.leases.has(reservationKey(row)) || row.state === "uploading" ||
      (row.state !== "committed" && row.cleanup_after > at);
  }

  private reservationSignal(row: Row): AbortSignal {
    return AbortSignal.any([this.stopping.signal, AbortSignal.timeout(Math.max(0, row.expires - this.now()))]);
  }

  private async markAvailable(row: Row, state: "ready" | "committed", expires: number): Promise<boolean> {
    if (await this.hold(row, 0, { set: ["state = ?, ticket = NULL, expires = ?", state, expires], where: ["expires > ?", this.now()] })) return true;
    await this.hold(row, 0);
    return false;
  }

  private async updateIn(db: Database | PgExecutor, row: Row, set: string, ...args: (string | number)[]): Promise<boolean> {
    const changed = await this.query(db, `UPDATE relay_blobs SET ${set}
      WHERE account = ? AND blob = ? AND purge_thread IS NULL RETURNING blob`, ...args, row.account, row.blob);
    return changed.length > 0;
  }

  private async find(account: string, blob: string, db: Database | PgExecutor = this.db): Promise<Row | null> {
    const [row] = await this.query<Row>(db, `SELECT *, ${pinnedBlob} AS pinned, ${creditedBlob} AS credited
      FROM relay_blobs WHERE account = ? AND blob = ?`, account, blob);
    return row ? this.normalize(row) : null;
  }

  private normalize(row: Row): Row {
    return { ...row, bytes: Number(row.bytes), expires: Number(row.expires), cleanup_after: Number(row.cleanup_after) };
  }

  private transaction<T>(operation: (db: Database | PgExecutor) => Promise<T>): Promise<T> {
    // The account actor serializes reservations in the SQLite development relay.
    return this.db instanceof Database ? operation(this.db) : this.db.transaction(operation);
  }

  private async query<T extends Record<string, unknown>>(
    db: Database | PgExecutor, statement: string, ...args: (string | number | null)[]
  ): Promise<T[]> {
    if (db instanceof Database) return db.query<T, (string | number | null)[]>(statement).all(...args);
    return pgQuery<T>(db, statement, ...args);
  }

}

function parseBlobControlBody(rawBody: Uint8Array): { blob: string; thread?: string } | null {
  try {
    const parsed: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(rawBody));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const obj = parsed as Record<string, unknown>;
    const keys = Object.keys(obj);
    if (keys.some(k => k !== "blob" && k !== "thread")) return null;
    if (!isBlobId(obj.blob)) return null;
    if ("thread" in obj) {
      if (typeof obj.thread !== "string" || !/^thr_[a-z2-7]{26}$/.test(obj.thread)) return null;
      return { blob: obj.blob, thread: obj.thread };
    }
    return { blob: obj.blob };
  } catch {
    return null;
  }
}

export type S3BlobConfig = Pick<Bun.S3Options, "endpoint" | "region" | "sessionToken"> & {
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  provider?: BetterUploadProvider;
  forcePathStyle?: boolean;
  cloudflareAccountId?: string;
  cloudflareJurisdiction?: "eu" | "fedramp";
  /** Allow loopback HTTP URLs only in local dev/integration fixtures. */
  allowInsecureUrl?: boolean;
};

export function s3BlobObjects(config: S3BlobConfig): BlobObjects {
  const { bucket } = config;
  const resolvedEndpoint = config.endpoint ?? (
    config.provider === "cloudflare" && config.cloudflareAccountId
      ? `https://${config.cloudflareAccountId}.${config.cloudflareJurisdiction ? `${config.cloudflareJurisdiction}.` : ""}r2.cloudflarestorage.com`
      : undefined
  );
  const resolvedRegion = config.region ?? Bun.env.S3_REGION ?? Bun.env.AWS_REGION ?? (config.provider === "cloudflare" ? "auto" : "us-east-1");
  const s3 = new Bun.S3Client({
    bucket,
    accessKeyId: config.accessKeyId,
    secretAccessKey: config.secretAccessKey,
    ...(config.sessionToken && { sessionToken: config.sessionToken }),
    ...(resolvedEndpoint && { endpoint: resolvedEndpoint }),
    region: resolvedRegion,
    ...(config.forcePathStyle === false && { virtualHostedStyle: true }),
  });
  const file = (key: string) => s3.file(key);
  const { accessKeyId, secretAccessKey, sessionToken } = config;
  const aws = new AwsClient({
    accessKeyId,
    secretAccessKey,
    ...(sessionToken && { sessionToken }),
    region: resolvedRegion,
    service: "s3",
    retries: 0,
  });
  const betterUploadClient = createBetterUploadS3Client({
    ...config,
    ...(resolvedEndpoint && { endpoint: resolvedEndpoint }),
    region: resolvedRegion,
  });
  return {
    betterUpload: {
      client: betterUploadClient,
      bucketName: bucket,
      ...(config.allowInsecureUrl && { allowInsecureUrl: true }),
    },
    async put(key, bytes, signal) {
      // Bun's native presigner is only used server-to-server for PUT.
      const url = file(key).presign({ method: "PUT", expiresIn: STORE_WRITE_TIMEOUT_MS / 1000 });
      const result = await fetch(url, {
        method: "PUT", body: bytes, redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(STORE_WRITE_TIMEOUT_MS)]),
      });
      if (!result.ok) throw new Error("blob object write failed");
    },
    async head(key, signal) {
      const url = file(key).presign({ method: "HEAD", expiresIn: 30 });
      const result = await fetch(url, {
        method: "HEAD", redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
      });
      if (result.status === 404) return null;
      if (!result.ok) throw new Error("blob object head failed");
      const contentLength = Number(result.headers.get("content-length"));
      if (!Number.isSafeInteger(contentLength) || contentLength < 0) {
        throw new Error("blob object head content-length invalid");
      }
      return { contentLength };
    },
    async copy(source, destination, signal) {
      // Bun 1.4.3 has no CopyObject API. Reuse its endpoint addressing and sign the copy header.
      const url = new URL(file(destination).presign({ method: "PUT" }));
      url.search = "";
      url.searchParams.set("X-Amz-Expires", String(STORE_WRITE_TIMEOUT_MS / 1000));
      const result = await aws.fetch(url, {
        method: "PUT", headers: { "x-amz-copy-source": `/${bucket}/${source}` }, redirect: "error",
        aws: { signQuery: true },
        signal: AbortSignal.any([signal, AbortSignal.timeout(STORE_WRITE_TIMEOUT_MS)]),
      });
      // S3 can send an <Error> document with HTTP 200 after it starts copying.
      if (!result.ok || !/^(?:<\?xml[^>]*\?>\s*)?<CopyObjectResult(?:\s[^>]*)?>[\s\S]*<\/CopyObjectResult>$/.test((await result.text()).trim())) {
        throw new Error("blob object copy failed");
      }
    },
    async delete(key, signal, confirmAbsence) {
      const url = file(key).presign({ method: "DELETE", expiresIn: 30 });
      const result = await fetch(url, { method: "DELETE", redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]) });
      if (!result.ok && result.status !== 404) throw new Error("blob object deletion failed");
      if (confirmAbsence) {
        const head = file(key).presign({ method: "HEAD", expiresIn: 30 });
        const check = await fetch(head, { method: "HEAD", redirect: "error",
          signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]) });
        if (check.status !== 404) throw new Error("blob object absence could not be confirmed");
      }
    },
    download(key, expiresIn) {
      const url = file(key).presign({ method: "GET", expiresIn });
      if (!config.allowInsecureUrl && new URL(url).protocol !== "https:") throw new Error("blob download requires HTTPS");
      return url;
    },
  };
}
