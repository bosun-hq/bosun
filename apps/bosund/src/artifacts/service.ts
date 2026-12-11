// Thread-scoped Artifacts service: encrypted blob upload, authoritative record writes, in-place versioning, tombstones, and blob renewal.
import { isUserS3StorageId, type BlobReference } from "@bosun/crypto";
import {
  isArtifactId,
  normalizeArtifactTitle,
  parseArtifactRecord,
  type ActiveArtifactData,
  type ArtifactKind,
  type ArtifactRecordData,
  type DeletedArtifactData,
  type RecordBody,
} from "@bosun/protocol";
import { defaultNewId } from "../adapters/types.ts";
import type { DaemonStore } from "../store.ts";
import type { ThreadWriter } from "../writer.ts";
import { ArtifactError, packArtifact, type AllowedRoot } from "./pack.ts";

export interface ArtifactThreadContext {
  thread: string;
  readOnly: boolean;
  imported?: boolean;
  archived: boolean;
  allowedRoots: readonly AllowedRoot[];
  activeRunId?: string | null;
  writer: ThreadWriter;
}

export interface ArtifactPublishInput {
  path?: string;
  content?: string;
  title?: string;
  kind?: ArtifactKind;
  id?: string;
}

export interface ArtifactPublishGuard {
  isLive?: () => boolean;
  signal?: AbortSignal;
  readOnly?: boolean | (() => boolean);
}

export interface ArtifactDeleteOptions {
  deletedBy?: string;
  commit?: () => void;
  /** Allows human client-signed `artifact_delete` on owned live threads even when agent mode is `read_only`. */
  allowUserDeleteInReadOnly?: boolean;
}

export interface ArtifactSummary {
  artifact: string;
  version: number;
  state: "active" | "deleted";
  kind: ArtifactKind;
  title: string;
  bytes?: number;
  entry?: string;
  files?: number;
  replies?: boolean;
  updatedAt: number;
  warnings?: string[];
}

export interface ArtifactServiceDeps {
  store: DaemonStore;
  threadContext(thread: string): ArtifactThreadContext | undefined;
  isArchived?(thread: string): boolean | Promise<boolean>;
  uploadBlob(thread: string, plaintext: Uint8Array, signal?: AbortSignal): Promise<BlobReference>;
  /** Called inside the tombstone write transaction when a user-S3 artifact is deleted. */
  onDeletedS3Blob?(entry: { storageId: string; fileKey: string; blob: string; thread: string }): void;
  /** Called after a user-S3 artifact tombstone commits to trigger best-effort outbox drain. */
  onS3DeleteCommitted?(): void;
  now(): number;
  log(line: string): void;
  newArtifactId?(): string;
}

function readArtifactBody(body: RecordBody | null | undefined): ArtifactRecordData | undefined {
  if (!body || body.kind !== "artifact") return undefined;
  try {
    return parseArtifactRecord(body).data;
  } catch {
    return undefined;
  }
}

function toSummary(data: ArtifactRecordData, warnings?: string[]): ArtifactSummary {
  if (data.state === "deleted") {
    return {
      artifact: data.artifact,
      version: data.version,
      state: "deleted",
      kind: data.artifactKind,
      title: data.title,
      updatedAt: data.updatedAt,
    };
  }
  return {
    artifact: data.artifact,
    version: data.version,
    state: "active",
    kind: data.artifactKind,
    title: data.title,
    bytes: data.bytes,
    ...(data.entry !== undefined && { entry: data.entry }),
    ...(data.files !== undefined && { files: data.files }),
    replies: data.replies,
    updatedAt: data.updatedAt,
    ...(warnings?.length && { warnings }),
  };
}

export class ArtifactService {
  private readonly newArtifactId: () => string;
  /** Serializes concurrent updates to the same `(thread, artifactId)` so title/version never race. */
  private readonly updateQueues = new Map<string, Promise<unknown>>();

  constructor(private readonly deps: ArtifactServiceDeps) {
    this.newArtifactId = deps.newArtifactId ?? (() => defaultNewId("art"));
  }

  /** Reads the latest verified artifact state for `(thread, artifactId)` from the durable event log. */
  get(thread: string, artifactId: string): ArtifactRecordData | undefined {
    if (!isArtifactId(artifactId)) return undefined;
    return readArtifactBody(this.deps.store.item(thread, artifactId));
  }

  /** Lists all artifacts in a thread, sorted newest first. */
  list(thread: string, includeDeleted = false): ArtifactSummary[] {
    const rows = this.deps.store.items(thread, "artifact");
    const out: ArtifactSummary[] = [];
    for (const row of rows) {
      const data = readArtifactBody(row);
      if (!data) continue;
      if (!includeDeleted && data.state === "deleted") continue;
      out.push(toSummary(data));
    }
    out.sort((a, b) => b.updatedAt - a.updatedAt || (a.artifact < b.artifact ? -1 : 1));
    return out;
  }

  /** Returns the blob IDs of active relay-hosted artifacts in a thread for periodic `blob_touch` renewal (§3.6). */
  activeBlobIds(thread: string): string[] {
    const blobs: string[] = [];
    for (const row of this.deps.store.items(thread, "artifact")) {
      const data = readArtifactBody(row);
      if (data?.state === "active" && data.storageId === undefined) blobs.push(data.blob);
    }
    return blobs;
  }

  /** Packs, encrypts, uploads (commit-before-record), and appends a new or updated `artifact` record. */
  async publish(
    thread: string,
    input: ArtifactPublishInput,
    guard?: ArtifactPublishGuard,
  ): Promise<ArtifactSummary> {
    if (input.id !== undefined) {
      if (!isArtifactId(input.id)) {
        throw new ArtifactError("invalid", "Artifact id must match art_<token>.");
      }
      const lockKey = `${thread}:${input.id}`;
      const prev = this.updateQueues.get(lockKey) ?? Promise.resolve();
      const run = prev.catch(() => {}).then(() => this.publishInternal(thread, input, guard));
      const tracked = run.finally(() => {
        if (this.updateQueues.get(lockKey) === tracked) this.updateQueues.delete(lockKey);
      });
      this.updateQueues.set(lockKey, tracked);
      return run;
    }
    return this.publishInternal(thread, input, guard);
  }

  private async publishInternal(
    thread: string,
    input: ArtifactPublishInput,
    guard?: ArtifactPublishGuard,
  ): Promise<ArtifactSummary> {
    const checkSession = () => {
      if (guard?.signal?.aborted || guard?.isLive?.() === false) {
        throw new ArtifactError("denied", "Artifact session is no longer active.");
      }
    };
    const isGuardReadOnly = () => (typeof guard?.readOnly === "function" ? guard.readOnly() : guard?.readOnly === true);
    checkSession();

    const ctx = this.deps.threadContext(thread);
    if (!ctx) throw new ArtifactError("not_found", "Thread is not available on this machine.");
    if (ctx.imported || ctx.readOnly || isGuardReadOnly()) {
      throw new ArtifactError("read_only", "Read-only threads cannot publish artifacts.");
    }
    if (ctx.archived || (await this.deps.isArchived?.(thread))) {
      throw new ArtifactError("thread_archived", "Archived threads cannot publish artifacts.");
    }

    let artifactId: string;
    let version = 1;
    let previousTitle: string | undefined;

    if (input.id !== undefined) {
      const existing = this.get(thread, input.id);
      if (!existing) {
        throw new ArtifactError("not_found", "Artifact id does not belong to this thread.");
      }
      if (existing.state === "deleted") {
        throw new ArtifactError("artifact_deleted", "Cannot update a deleted artifact.");
      }
      artifactId = existing.artifact;
      version = existing.version + 1;
      previousTitle = existing.title;
    } else {
      artifactId = this.newArtifactId();
    }

    const packed = packArtifact({
      ...(input.path !== undefined && { path: input.path }),
      ...(input.content !== undefined && { content: input.content }),
      ...(input.kind !== undefined && { kind: input.kind }),
      ...(input.title !== undefined && { title: input.title }),
      allowedRoots: ctx.allowedRoots,
    });

    const rawTitle = input.title !== undefined ? normalizeArtifactTitle(input.title) : "";

    // Order rule (§3.6): commit the encrypted BSB0 blob BEFORE appending the artifact record.
    let ref: BlobReference;
    try {
      ref = await this.deps.uploadBlob(thread, packed.plaintext, guard?.signal);
    } catch {
      checkSession();
      throw new ArtifactError("unavailable", "Encrypted blob storage is unavailable.");
    }

    // Re-check session liveness and thread writability BEFORE committing to the event log.
    checkSession();
    const latestCtx = this.deps.threadContext(thread);
    if (!latestCtx) throw new ArtifactError("not_found", "Thread is no longer available.");
    if (latestCtx.imported || latestCtx.readOnly || isGuardReadOnly()) {
      throw new ArtifactError("read_only", "Read-only threads cannot publish artifacts.");
    }
    if (latestCtx.archived || (await this.deps.isArchived?.(thread))) {
      throw new ArtifactError("thread_archived", "Archived threads cannot publish artifacts.");
    }
    if (input.id !== undefined) {
      const current = this.get(thread, artifactId);
      if (!current) throw new ArtifactError("not_found", "Artifact no longer exists.");
      if (current.state === "deleted") throw new ArtifactError("artifact_deleted", "Artifact was deleted concurrently.");
      version = current.version + 1;
      previousTitle = current.title;
    }

    const title = rawTitle || previousTitle || packed.defaultTitle;
    const now = this.deps.now();
    const data: ActiveArtifactData = {
      artifact: artifactId,
      version,
      state: "active",
      title,
      artifactKind: packed.artifactKind,
      ...(packed.entry !== undefined && { entry: packed.entry }),
      ...(packed.files !== undefined && { files: packed.files }),
      bytes: packed.bytes,
      sha256: packed.sha256,
      blob: ref.blob,
      fileKey: ref.fileKey,
      ...(ref.storageId !== undefined && { storageId: ref.storageId }),
      replies: packed.replies,
      updatedAt: now,
    };

    const body: RecordBody<ActiveArtifactData> = {
      item: artifactId,
      kind: "artifact",
      ...(latestCtx.activeRunId ? { run: latestCtx.activeRunId } : {}),
      ts: now,
      status: "completed",
      data,
    };

    latestCtx.writer.write(body as RecordBody);
    // Log IDs and lengths only — never plaintext titles, paths, or content.
    this.deps.log(
      `artifact published thread=${thread} artifact=${artifactId} kind=${packed.artifactKind} v=${version} bytes=${packed.bytes}`,
    );
    return toSummary(data, packed.warnings);
  }

  /** Marks an artifact owned by `thread` as deleted (`status: "cancelled"`). Idempotent on already-deleted artifacts. */
  delete(
    thread: string,
    artifactId: string,
    deletedByOrOpts?: string | ArtifactDeleteOptions,
    commitArg?: () => void,
  ): ArtifactSummary {
    const opts: ArtifactDeleteOptions =
      typeof deletedByOrOpts === "string"
        ? { deletedBy: deletedByOrOpts, ...(commitArg ? { commit: commitArg } : {}) }
        : { ...(deletedByOrOpts ?? {}), ...(commitArg ? { commit: commitArg } : {}) };

    const ctx = this.deps.threadContext(thread);
    if (!ctx) throw new ArtifactError("not_found", "Thread is not available on this machine.");
    if (ctx.imported) throw new ArtifactError("read_only", "Imported threads cannot delete artifacts.");
    if (ctx.readOnly && !opts.allowUserDeleteInReadOnly) {
      throw new ArtifactError("read_only", "Read-only threads cannot delete artifacts.");
    }
    if (!isArtifactId(artifactId)) throw new ArtifactError("invalid", "Artifact id must match art_<token>.");

    const existing = this.get(thread, artifactId);
    if (!existing) throw new ArtifactError("not_found", "Artifact not found in this thread.");
    if (existing.state === "deleted") {
      opts.commit?.();
      return toSummary(existing);
    }

    const now = this.deps.now();
    const data: DeletedArtifactData = {
      artifact: existing.artifact,
      version: existing.version,
      state: "deleted",
      title: existing.title,
      artifactKind: existing.artifactKind,
      ...(opts.deletedBy ? { deletedBy: opts.deletedBy } : {}),
      updatedAt: now,
    };
    const body: RecordBody<DeletedArtifactData> = {
      item: existing.artifact,
      kind: "artifact",
      ts: now,
      status: "cancelled",
      data,
    };
    const s3Cleanup = existing.storageId && isUserS3StorageId(existing.storageId) && this.deps.onDeletedS3Blob
      ? { storageId: existing.storageId, fileKey: existing.fileKey, blob: existing.blob, thread }
      : undefined;
    ctx.writer.write(body as RecordBody, () => {
      if (s3Cleanup) this.deps.onDeletedS3Blob!(s3Cleanup);
      opts.commit?.();
    });
    if (s3Cleanup) this.deps.onS3DeleteCommitted?.();
    this.deps.log(`artifact deleted thread=${thread} artifact=${existing.artifact} v=${existing.version}`);
    return toSummary(data);
  }
}
