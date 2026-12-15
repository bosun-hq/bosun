// Unified cross-machine / cross-device resource preview manager (P2.6-C).
// Every image and file preview goes through this single resource interface:
//   (1) Fixed-version thread attachments (server storage, user S3, or local encrypted store)
//   (2) Live-read project files on the thread's machine via §5.6 `fs.readFile` / `fs.readBlob`
// UI NEVER reads local filesystem paths directly — even when the file lives on this Mac.
import { ProtocolError } from "@bosun/protocol";
import { waitForPair } from "@bosun/identity";
import { AttachmentReadFailure, classifyReadAttachmentError } from "./attachment-storage";
import { localUrl, sha256Hex, verifyAttachment, type LocalImage } from "./attachments";
import { releasePreview, type FilePreview } from "./files";
import {
  detectMagicFile,
  MAX_AUTO_LOAD_IMAGES_PER_MESSAGE,
  MAX_FS_BLOB_BYTES,
  validateRasterBytes,
  type MagicFileInfo,
} from "./media-safety";
import {
  DEFAULT_PREVIEW_CACHE_MAX_BYTES,
  EncryptedPreviewCache,
  registerPreviewWipeHandler,
} from "./preview-cache";
import type { DataSource } from "./source";
import type { ThreadId } from "./types";

export const MAX_CONCURRENT_READS_PER_MACHINE = 2;
export const DEFAULT_LIVE_HANDLE_MAX_BYTES = DEFAULT_PREVIEW_CACHE_MAX_BYTES; // 64 MiB
const MAX_ATTACHMENT_DIGEST_ENTRIES = 2_000;

export type ResourceSource =
  | {
    kind: "attachment";
    threadId: ThreadId;
    itemId: string;
    attachmentId: string;
    name: string;
    mime?: string;
    bytes?: number;
    width?: number;
    height?: number;
    machine?: string;
    storageId?: string;
    unsupportedStorage?: boolean;
  }
  | {
    kind: "project";
    threadId: ThreadId;
    machineId: string;
    machineName: string;
    path: string;
    name: string;
  };

export type ResourceBadge = "当前文件" | "文件已更改" | "缓存，机器离线";

export type ResourceErrorCode =
  | "offline"
  | "permission"
  | "not_found"
  | "too_large"
  | "unsupported_format"
  | "mismatch"
  | "decode_limit"
  | "integrity"
  | "expired"
  | "not_synced"
  | "unsupported_storage"
  | "cancelled";

export type ResourceLoadState =
  | { phase: "idle" }
  | { phase: "queued"; text: string }
  | { phase: "loading"; progress: number; loadedBytes: number; totalBytes?: number; text: string }
  | {
    phase: "ready";
    bytes: Uint8Array;
    digest: string;
    mime: string;
    name: string;
    machine?: string;
    width?: number;
    height?: number;
    local?: LocalImage;
    magic: MagicFileInfo;
    badge?: ResourceBadge;
    offlineCached?: boolean;
    version: "fixed" | "live";
  }
  | {
    phase: "error";
    code: ResourceErrorCode;
    message: string;
    retryable: boolean;
    autoRetryOnOnline?: boolean;
    saveable?: boolean;
    rawBytes?: Uint8Array;
    digest?: string;
    name?: string;
    mime?: string;
    detectedKind?: MagicFileInfo["kind"];
  };

export type ProjectFileViewState =
  | { phase: "queued"; text: string }
  | { phase: "loading"; progress: number; text: string }
  | {
    phase: "ready";
    preview: FilePreview;
    magic?: MagicFileInfo;
    badge: ResourceBadge;
    offlineCached: boolean;
    bytes?: number;
    width?: number;
    height?: number;
    saveable: boolean;
    note?: string;
    rawBytes?: Uint8Array;
    mime?: string;
    /** True when the caller (FilePanel) owns preview object URLs and must call releasePreview on close/abort/unmount. */
    ownedPreview?: boolean;
  }
  | {
    phase: "error";
    code: ResourceErrorCode;
    message: string;
    retryable: boolean;
    autoRetryOnOnline?: boolean;
    saveable?: boolean;
    rawBytes?: Uint8Array;
    mime?: string;
  };

/** Maps any protocol/storage/network error into an explicit Chinese reason (never generic "无法预览"). */
export function classifyResourceError(
  error: unknown,
  context: { kind: "attachment" | "project"; machineName?: string },
): { code: ResourceErrorCode; message: string; retryable: boolean; autoRetryOnOnline?: boolean } {
  const machine = context.machineName || "目标机器";
  if (error instanceof ProtocolError) {
    switch (error.code) {
      case "cancelled":
        return { code: "cancelled", message: "已取消读取", retryable: true };
      case "offline":
      case "not_sent":
      case "mailbox_full":
        return { code: "offline", message: `${machine} 离线，上线后可查看`, retryable: true, autoRetryOnOnline: true };
      case "permission_denied":
      case "forbidden":
      case "unauthorized":
      case "denied":
      case "outside_project":
        return { code: "permission", message: "没有权限", retryable: false };
      case "not_found":
        return context.kind === "attachment"
          ? { code: "expired", message: "附件已过期", retryable: false }
          : { code: "not_found", message: "文件不存在", retryable: false };
      case "too_large":
        return {
          code: "too_large",
          message: error.message.includes("像素") || error.message.includes("帧数")
            ? error.message
            : `文件太大（上限 ${Math.round(MAX_FS_BLOB_BYTES / (1024 * 1024))} MiB）`,
          retryable: false,
        };
      case "invalid":
      case "conflict":
      case "attachment_corrupted":
        if (error.message.includes("扩展名") || error.message.includes("不符")) {
          return { code: "mismatch", message: error.message, retryable: false };
        }
        return { code: "integrity", message: "校验不一致", retryable: true };
      case "expired":
      case "attachment_expired":
        return { code: "expired", message: "已过期", retryable: false };
      case "attachment_not_synced":
        return { code: "not_synced", message: "还没同步到这台设备", retryable: true };
      case "unsupported_storage":
        return { code: "unsupported_storage", message: "需要更新 Bosun", retryable: false };
      case "busy":
        return { code: "offline", message: "正在排队读取，请稍后重试", retryable: true };
      case "stale":
        return { code: "not_synced", message: "会话状态已更新，请重试", retryable: true };
      default:
        break;
    }
  }
  if (context.kind === "attachment") {
    const info = classifyReadAttachmentError(error);
    switch (info.code) {
      case "attachment_expired": return { code: "expired", message: "已过期", retryable: false };
      case "attachment_corrupted": return { code: "integrity", message: "校验不一致", retryable: true };
      case "attachment_writer_local": return { code: "not_synced", message: info.message, retryable: false };
      case "unsupported_storage": return { code: "unsupported_storage", message: "需要更新 Bosun", retryable: false };
      case "storage_unavailable": return { code: "not_synced", message: "未配置附件存储", retryable: false };
      case "attachment_not_synced":
      default:
        return { code: "not_synced", message: "还没同步到这台设备", retryable: true };
    }
  }
  const msg = error instanceof Error ? error.message.toLowerCase() : "";
  if (msg.includes("offline") || msg.includes("disconnect")) {
    return { code: "offline", message: `${machine} 离线，上线后可查看`, retryable: true, autoRetryOnOnline: true };
  }
  if (msg.includes("not found") || msg.includes("enoent")) {
    return { code: "not_found", message: "文件不存在", retryable: false };
  }
  if (msg.includes("permission") || msg.includes("denied") || msg.includes("outside")) {
    return { code: "permission", message: "没有权限", retryable: false };
  }
  if (msg.includes("too large") || msg.includes("limit") || msg.includes("32")) {
    return { code: "too_large", message: "文件太大（上限 32 MiB）", retryable: false };
  }
  if (msg.includes("digest") || msg.includes("hash") || msg.includes("corrupt")) {
    return { code: "integrity", message: "校验不一致", retryable: true };
  }
  return { code: "offline", message: `${machine} 暂时不可达，请重试`, retryable: true };
}

type QueueEntry = {
  run: () => void;
  abort: () => void;
  signal?: AbortSignal;
};

/** Limits concurrent `fs.readFile` / `fs.readBlob` reads to 2 per machine (§5.6 protocol cap) with FIFO queueing and AbortSignal cancellation. */
export class MachineReadScheduler {
  private readonly active = new Map<string, number>();
  private readonly queues = new Map<string, QueueEntry[]>();
  readonly maxConcurrent: number;

  constructor(maxConcurrent = MAX_CONCURRENT_READS_PER_MACHINE) {
    this.maxConcurrent = Math.max(1, maxConcurrent);
  }

  activeCount(machineId: string): number {
    return this.active.get(machineId) ?? 0;
  }

  queuedCount(machineId: string): number {
    return this.queues.get(machineId)?.length ?? 0;
  }

  schedule<T>(
    machineId: string,
    task: () => Promise<T>,
    signal?: AbortSignal,
    onQueued?: () => void,
  ): Promise<T> {
    if (signal?.aborted) {
      return Promise.reject(new ProtocolError("cancelled", "File read cancelled"));
    }
    return new Promise<T>((resolve, reject) => {
      const start = () => {
        if (signal?.aborted) {
          reject(new ProtocolError("cancelled", "File read cancelled"));
          this.drain(machineId);
          return;
        }
        this.active.set(machineId, (this.active.get(machineId) ?? 0) + 1);
        let promise: Promise<T>;
        try {
          promise = task();
        } catch (error) {
          promise = Promise.reject(error);
        }
        promise
          .then(resolve, reject)
          .finally(() => {
            const next = Math.max(0, (this.active.get(machineId) ?? 1) - 1);
            if (next === 0) this.active.delete(machineId);
            else this.active.set(machineId, next);
            this.drain(machineId);
          });
      };

      if ((this.active.get(machineId) ?? 0) < this.maxConcurrent) {
        start();
        return;
      }

      onQueued?.();
      const queue = this.queues.get(machineId) ?? [];
      this.queues.set(machineId, queue);
      const entry: QueueEntry = {
        signal,
        run: () => {
          signal?.removeEventListener("abort", entry.abort);
          start();
        },
        abort: () => {
          const idx = queue.indexOf(entry);
          if (idx >= 0) queue.splice(idx, 1);
          if (queue.length === 0) this.queues.delete(machineId);
          reject(new ProtocolError("cancelled", "File read cancelled"));
        },
      };
      queue.push(entry);
      signal?.addEventListener("abort", entry.abort, { once: true });
    });
  }

  private drain(machineId: string): void {
    const queue = this.queues.get(machineId);
    if (!queue || queue.length === 0) return;
    while ((this.active.get(machineId) ?? 0) < this.maxConcurrent && queue.length > 0) {
      const next = queue.shift()!;
      if (queue.length === 0) this.queues.delete(machineId);
      next.run();
    }
  }
}

export interface ResourcePreviewOptions {
  source: DataSource;
  isMachineOnline: (machineId: string) => boolean;
  accountId?: () => string | undefined;
  cacheMaxBytes?: number;
  liveHandleMaxBytes?: number;
  maxConcurrentPerMachine?: number;
}

function progressText(loadedBytes: number, totalBytes?: number): { progress: number; text: string } {
  if (totalBytes && totalBytes > 0) {
    const ratio = Math.max(0, Math.min(1, loadedBytes / totalBytes));
    return { progress: ratio, text: `读取中 ${Math.round(ratio * 100)}%` };
  }
  return { progress: 0, text: "读取中…" };
}

export class ResourcePreviewManager {
  readonly cache: EncryptedPreviewCache;
  readonly scheduler: MachineReadScheduler;
  private readonly unregisterCache: () => void;
  /** Maps `(threadId, itemId, attachmentId)` -> verified SHA-256 digest for instant encrypted-cache hits. */
  private readonly attachmentDigests = new Map<string, string>();
  private attachmentReads = new AbortController();
  /** Per-message auto-load budget (max 12 images auto-loaded per message scope). */
  private readonly autoLoadScopes = new Map<string, Set<string>>();
  /** One-shot offline->online retry callbacks keyed by machineId -> resourceKey. */
  private readonly offlineRetries = new Map<string, Map<string, () => void>>();
  /** Active verified object URLs keyed by `(threadId, digest)` so repeated views reuse handles and eviction/wipe revokes them. */
  private readonly liveHandles = new Map<string, LocalImage>();
  private liveHandleBytes = 0;
  readonly maxLiveHandleBytes: number;
  private readonly source: DataSource;
  private readonly isMachineOnline: (machineId: string) => boolean;
  private readonly accountId?: () => string | undefined;

  constructor(options: ResourcePreviewOptions) {
    this.source = options.source;
    this.isMachineOnline = options.isMachineOnline;
    this.accountId = options.accountId;
    this.cache = new EncryptedPreviewCache({
      maxBytes: options.cacheMaxBytes ?? DEFAULT_PREVIEW_CACHE_MAX_BYTES,
      onEvict: (threadId, digest) => this.revokeHandle(threadId, digest),
    });
    this.maxLiveHandleBytes = Math.max(
      1024,
      options.liveHandleMaxBytes ?? Math.min(DEFAULT_LIVE_HANDLE_MAX_BYTES, this.cache.maxBytes),
    );
    this.scheduler = new MachineReadScheduler(options.maxConcurrentPerMachine ?? MAX_CONCURRENT_READS_PER_MACHINE);
    this.unregisterCache = registerPreviewWipeHandler((accountId) => this.wipeForAccount(accountId));
  }

  liveHandleCount(): number {
    return this.liveHandles.size;
  }

  liveHandleTotalBytes(): number {
    return this.liveHandleBytes;
  }

  /** Evicts least-recently-used live object URL handles until total live bytes <= maxBytes. Returns count evicted. */
  trimTo(maxBytes: number): number {
    const budget = Math.max(0, maxBytes);
    let evicted = 0;
    for (const [oldKey, oldHandle] of [...this.liveHandles]) {
      if (this.liveHandleBytes <= budget) break;
      this.liveHandles.delete(oldKey);
      this.liveHandleBytes = Math.max(0, this.liveHandleBytes - oldHandle.bytes);
      const oldUrl = localUrl(oldHandle);
      if (oldUrl) URL.revokeObjectURL(oldUrl);
      evicted++;
    }
    return evicted;
  }

  /**
   * Revokes and removes live object URL handles that are not in `keepKeys`.
   * Each entry in `keepKeys` may be either a `threadId` (retaining all handles for that thread)
   * or a full handle key (`${threadId}\n${digest}`). Encrypted cache entries remain intact for fast re-open.
   */
  evictInactive(keepKeys?: ReadonlySet<string>): number {
    let evicted = 0;
    for (const [key, handle] of [...this.liveHandles]) {
      if (keepKeys && keepKeys.size > 0) {
        const sep = key.indexOf("\n");
        const threadId = sep >= 0 ? key.slice(0, sep) : key;
        if (keepKeys.has(key) || keepKeys.has(threadId)) continue;
      }
      this.liveHandles.delete(key);
      this.liveHandleBytes = Math.max(0, this.liveHandleBytes - handle.bytes);
      const url = localUrl(handle);
      if (url) URL.revokeObjectURL(url);
      evicted++;
    }
    return evicted;
  }

  getCachedBytes(threadId: string, digest: string): { bytes: Uint8Array; name: string; mime: string } | null {
    const hit = this.cache.get(threadId, digest);
    return hit ? { bytes: hit.bytes, name: hit.meta.name, mime: hit.meta.mime } : null;
  }

  private revokeHandle(threadId: string, digest: string): void {
    const key = `${threadId}\n${digest.toLowerCase()}`;
    const handle = this.liveHandles.get(key);
    if (!handle) return;
    this.liveHandles.delete(key);
    this.liveHandleBytes = Math.max(0, this.liveHandleBytes - handle.bytes);
    const url = localUrl(handle);
    if (url) URL.revokeObjectURL(url);
  }

  /** Claims one of the 12 automatic image-load slots for a message scope. Returns false once the cap is reached. */
  claimAutoLoad(scope: string, key: string): boolean {
    let set = this.autoLoadScopes.get(scope);
    if (!set) {
      // Bound map growth across long sessions
      if (this.autoLoadScopes.size > 400) {
        const oldest = this.autoLoadScopes.keys().next().value;
        if (oldest !== undefined) this.autoLoadScopes.delete(oldest);
      }
      set = new Set();
      this.autoLoadScopes.set(scope, set);
    }
    if (set.has(key)) return true;
    if (set.size >= MAX_AUTO_LOAD_IMAGES_PER_MESSAGE) return false;
    set.add(key);
    return true;
  }

  /** Registers a one-shot retry callback invoked once when `machineId` transitions back online. */
  registerOfflineRetry(machineId: string, key: string, retry: () => void): () => void {
    let bucket = this.offlineRetries.get(machineId);
    if (!bucket) {
      bucket = new Map();
      this.offlineRetries.set(machineId, bucket);
    }
    bucket.set(key, retry);
    return () => {
      const current = this.offlineRetries.get(machineId);
      if (!current) return;
      current.delete(key);
      if (current.size === 0) this.offlineRetries.delete(machineId);
    };
  }

  /** Triggers ONE automatic retry for every uncached live-read waiting on `machineId`. */
  notifyMachineOnline(machineId: string): void {
    const bucket = this.offlineRetries.get(machineId);
    if (!bucket || bucket.size === 0) return;
    this.offlineRetries.delete(machineId);
    for (const retry of bucket.values()) {
      try { retry(); } catch { /* ignore */ }
    }
  }

  private async handleFor(threadId: string, digest: string, bytes: Uint8Array, mime: string, signal?: AbortSignal): Promise<LocalImage> {
    signal?.throwIfAborted();
    const normalized = digest.toLowerCase();
    const key = `${threadId}\n${normalized}`;
    const existing = this.liveHandles.get(key);
    if (existing && localUrl(existing)) {
      // Refresh LRU position
      this.liveHandles.delete(key);
      this.liveHandles.set(key, existing);
      return existing;
    }
    const verified = await verifyAttachment(bytes, normalized, mime);
    if (signal?.aborted) {
      if (verified) URL.revokeObjectURL(verified.url);
      signal.throwIfAborted();
    }
    if (!verified) throw new ProtocolError("invalid", "File digest mismatch");
    // Enforce the live-handle budget (default 64 MiB or configured maxBytes) so plaintext blob URLs never grow unbounded.
    this.trimTo(Math.max(0, this.maxLiveHandleBytes - verified.bytes));
    this.liveHandles.set(key, verified);
    this.liveHandleBytes += verified.bytes;
    return verified;
  }

  private rememberAttachmentDigest(key: string, digest: string): void {
    this.attachmentDigests.delete(key);
    this.attachmentDigests.set(key, digest);
    if (this.attachmentDigests.size > MAX_ATTACHMENT_DIGEST_ENTRIES) {
      const oldest = this.attachmentDigests.keys().next().value;
      if (oldest !== undefined) this.attachmentDigests.delete(oldest);
    }
  }

  private attachmentCacheKey(threadId: string, itemId: string, attachmentId: string): string {
    return `${threadId}\n${itemId}\n${attachmentId}`;
  }

  private async waitForAttachmentConnection(threadId: string, signal: AbortSignal): Promise<boolean> {
    if (signal.aborted) return false;
    let resolveReady!: (connected: boolean) => void;
    const ready = new Promise<boolean>(resolve => { resolveReady = resolve; });
    const unsubscribe = this.source.subscribe(event => {
      if (event.type === "connection" && event.state === "connected") resolveReady(true);
      if (event.type === "thread-deleted" && event.threadId === threadId) resolveReady(false);
    });
    const abort = () => resolveReady(false);
    signal.addEventListener("abort", abort, { once: true });
    try {
      // The ready event can precede the first attempt's asynchronous failure.
      if (signal.aborted) return false;
      if (this.source.connection() === "connected") resolveReady(true);
      return await ready && !signal.aborted;
    } finally {
      signal.removeEventListener("abort", abort);
      unsubscribe();
    }
  }

  /**
   * Unified raster image loader for BOTH fixed-version attachments AND live-read project images.
   * Enforces: digest verification, magic-byte & pixel/GIF cap before decode, max-2 per-machine concurrency,
   * 64 MiB encrypted cache, offline fallback, and fixed vs live ("当前文件" / "文件已更改") badges.
   */
  async loadRasterImage(
    resource: ResourceSource,
    options?: {
      signal?: AbortSignal;
      forceRefresh?: boolean;
      onState?: (state: ResourceLoadState) => void;
      /** Interactive generated previews can retry a stalled cold read once. */
      previewDeadlineMs?: number;
    },
  ): Promise<ResourceLoadState> {
    const emit = (state: ResourceLoadState): ResourceLoadState => {
      options?.onState?.(state);
      return state;
    };

    if (resource.kind === "attachment") {
      if (resource.unsupportedStorage || (resource.storageId && !this.source.storage?.knowsStorageId(resource.storageId))) {
        return emit({
          phase: "error",
          code: "unsupported_storage",
          message: "需要更新 Bosun",
          retryable: false,
        });
      }
      const key = this.attachmentCacheKey(resource.threadId, resource.itemId, resource.attachmentId);
      const signal = options?.signal ? AbortSignal.any([options.signal, this.attachmentReads.signal]) : this.attachmentReads.signal;
      const cancelled = () => emit({ phase: "error", code: "cancelled", message: "已取消读取", retryable: true });
      const stalled = new Error("preview deadline");
      const fetchBytes = async () => {
        const read = (scope: AbortSignal) => this.source.readAttachment!(
          resource.threadId, resource.itemId, resource.attachmentId, scope);
        if (!options?.previewDeadlineMs) return read(signal);
        // A storage transfer may take minutes to expire. Bound the automatic
        // preview even if the native request never responds to cancellation.
        const timer = new AbortController();
        const deadline = setTimeout(() => timer.abort(stalled), options.previewDeadlineMs);
        const scope = AbortSignal.any([signal, timer.signal]);
        try {
          return await waitForPair(read(scope), scope);
        } catch (err) {
          if (timer.signal.aborted) throw stalled;
          throw err;
        } finally {
          clearTimeout(deadline);
        }
      };
      const read = async (allowCache: boolean) => {
        const cachedDigest = allowCache ? this.attachmentDigests.get(key) : undefined;
        const hit = cachedDigest ? this.cache.get(resource.threadId, cachedDigest) : null;
        if (hit) {
          const validated = validateRasterBytes(hit.bytes, hit.meta.name, hit.meta.mime);
          if (validated.ok) {
            const local = await this.handleFor(resource.threadId, hit.digest, hit.bytes, validated.mime, signal);
            if (signal.aborted) return cancelled();
            return emit({
              phase: "ready",
              bytes: hit.bytes,
              digest: hit.digest,
              mime: validated.mime,
              name: hit.meta.name,
              machine: resource.machine ?? hit.meta.machine,
              width: validated.width,
              height: validated.height,
              local,
              magic: { kind: "raster", mime: validated.mime, width: validated.width, height: validated.height, ...(validated.frames !== undefined && { frames: validated.frames }) },
              version: "fixed",
            });
          }
        }

        if (!this.source.readAttachment) {
          return emit({ phase: "error", code: "not_synced", message: "还没同步到这台设备", retryable: true });
        }
        emit({ phase: "loading", progress: 0, loadedBytes: 0, ...(resource.bytes !== undefined && { totalBytes: resource.bytes }), text: "读取中…" });
        const fetched = await fetchBytes();
        if (signal.aborted) return cancelled();
        const bytes = new Uint8Array(fetched.bytes);
        const digest = await sha256Hex(bytes);
        if (signal.aborted) return cancelled();
        const validated = validateRasterBytes(bytes, fetched.name || resource.name, fetched.mime || resource.mime);
        if (!validated.ok) {
          return emit({
            phase: "error",
            code: validated.code === "mismatch" ? "mismatch"
              : validated.code === "too_many_pixels" || validated.code === "too_many_frames" ? "decode_limit"
              : validated.code === "corrupted" ? "integrity"
              : "unsupported_format",
            message: validated.message,
            retryable: false,
            saveable: validated.code === "unsupported_format" || validated.code === "too_many_pixels" || validated.code === "too_many_frames",
            rawBytes: bytes,
            digest,
            name: fetched.name || resource.name,
            mime: fetched.mime || resource.mime,
            detectedKind: validated.detectedKind,
          });
        }
        const local = await this.handleFor(resource.threadId, digest, bytes, validated.mime, signal);
        if (signal.aborted) return cancelled();
        this.rememberAttachmentDigest(key, digest);
        this.cache.put(
          resource.threadId,
          digest,
          bytes,
          {
            name: fetched.name || resource.name,
            mime: validated.mime,
            bytes: bytes.length,
            width: validated.width,
            height: validated.height,
            ...(resource.machine && { machine: resource.machine }),
          },
          { accountId: this.accountId?.() },
        );
        return emit({
          phase: "ready",
          bytes,
          digest,
          mime: validated.mime,
          name: fetched.name || resource.name,
          machine: resource.machine,
          width: validated.width,
          height: validated.height,
          local,
          magic: { kind: "raster", mime: validated.mime, width: validated.width, height: validated.height, ...(validated.frames !== undefined && { frames: validated.frames }) },
          version: "fixed",
        });
      };
      const startedConnected = this.source.connection() === "connected";
      for (let attempt = 0;; attempt++) {
        if (signal.aborted) return cancelled();
        try {
          return await read(attempt === 0 && !options?.forceRefresh);
        } catch (error) {
          if (signal.aborted) return cancelled();
          if (error === stalled) {
            if (attempt === 0 && !options?.forceRefresh && this.source.connection() === "connected") continue;
            return emit({ phase: "error", code: "not_synced", message: "图片读取超时，请重试", retryable: true });
          }
          const failure = error instanceof AttachmentReadFailure ? error : undefined;
          const info = classifyReadAttachmentError(error);
          if (attempt === 0) console.warn("attachment_read_failed", { stage: failure?.stage ?? "read", code: info.code });
          const mapped = classifyResourceError(error, { kind: "attachment", machineName: resource.machine });
          const state = emit({ phase: "error", ...mapped });
          const interrupted = !startedConnected || this.source.connection() !== "connected" ||
            failure?.stage === "session" || failure?.connectionChanged;
          // A mounted preview can show the initial error and consume the result
          // of one fresh attempt. One-off callers keep their immediate result.
          if (attempt !== 0 || !options?.onState || info.code !== "attachment_not_synced" || !interrupted) return state;
          if (!await this.waitForAttachmentConnection(resource.threadId, signal)) return cancelled();
        }
      }
    }

    // Live-read project image via §5.6 `fs.readBlob`
    const serveOfflineCache = async (): Promise<ResourceLoadState | null> => {
      const hit = this.cache.getLatestForProjectPath(resource.threadId, resource.path);
      if (!hit) return null;
      const validated = validateRasterBytes(hit.bytes, resource.name, hit.meta.mime);
      if (!validated.ok) return null;
      const local = await this.handleFor(resource.threadId, hit.digest, hit.bytes, validated.mime);
      return emit({
        phase: "ready",
        bytes: hit.bytes,
        digest: hit.digest,
        mime: validated.mime,
        name: resource.name,
        machine: resource.machineName,
        width: validated.width,
        height: validated.height,
        local,
        magic: { kind: "raster", mime: validated.mime, width: validated.width, height: validated.height, ...(validated.frames !== undefined && { frames: validated.frames }) },
        badge: "缓存，机器离线",
        offlineCached: true,
        version: "live",
      });
    };

    const online = this.source.connection() === "connected" && this.isMachineOnline(resource.machineId);
    if (!online) {
      const cached = await serveOfflineCache();
      if (cached) return cached;
      return emit({
        phase: "error",
        code: "offline",
        message: `${resource.machineName || "目标机器"} 离线，上线后可查看`,
        retryable: true,
        autoRetryOnOnline: true,
      });
    }

    if (!this.source.readProjectBlob) {
      return emit({ phase: "error", code: "unsupported_format", message: "当前数据源不支持跨机器读取文件", retryable: false });
    }

    try {
      const blob = await this.scheduler.schedule(
        resource.machineId,
        () => {
          emit({ phase: "loading", progress: 0, loadedBytes: 0, text: "读取中…" });
          return this.source.readProjectBlob!(resource.threadId, resource.path, options?.signal, (loaded, total) => {
            const p = progressText(loaded, total);
            emit({ phase: "loading", progress: p.progress, loadedBytes: loaded, ...(total !== undefined && { totalBytes: total }), text: p.text });
          });
        },
        options?.signal,
        () => emit({ phase: "queued", text: "排队中" }),
      );

      if (options?.signal?.aborted) {
        return emit({ phase: "error", code: "cancelled", message: "已取消读取", retryable: true });
      }

      // Independent full-digest verification before decoding
      const computedDigest = await sha256Hex(blob.bytes);
      if (blob.digest && computedDigest !== blob.digest.toLowerCase()) {
        return emit({ phase: "error", code: "integrity", message: "校验不一致", retryable: true });
      }
      if (blob.bytes.length > MAX_FS_BLOB_BYTES) {
        return emit({ phase: "error", code: "too_large", message: "文件太大（上限 32 MiB）", retryable: false });
      }

      const validated = validateRasterBytes(blob.bytes, resource.name);
      if (!validated.ok) {
        return emit({
          phase: "error",
          code: validated.code === "mismatch" ? "mismatch"
            : validated.code === "too_many_pixels" || validated.code === "too_many_frames" ? "decode_limit"
            : validated.code === "corrupted" ? "integrity"
            : "unsupported_format",
          message: validated.message,
          retryable: false,
          saveable: validated.code === "unsupported_format" || validated.code === "too_many_pixels" || validated.code === "too_many_frames",
          rawBytes: blob.bytes,
          digest: computedDigest,
          name: resource.name,
          detectedKind: validated.detectedKind,
        });
      }

      const priorChanged = this.cache.checkProjectDigestChanged(resource.threadId, resource.path, computedDigest);
      const cachedOk = this.cache.put(
        resource.threadId,
        computedDigest,
        blob.bytes,
        {
          name: resource.name,
          mime: validated.mime,
          bytes: blob.bytes.length,
          width: validated.width,
          height: validated.height,
          machine: resource.machineName,
        },
        { accountId: this.accountId?.(), projectPath: resource.path },
      );
      const changed = cachedOk
        ? this.cache.checkProjectDigestChanged(resource.threadId, resource.path, computedDigest)
        : priorChanged;

      const local = await this.handleFor(resource.threadId, computedDigest, blob.bytes, validated.mime);
      return emit({
        phase: "ready",
        bytes: blob.bytes,
        digest: computedDigest,
        mime: validated.mime,
        name: resource.name,
        machine: resource.machineName,
        width: validated.width,
        height: validated.height,
        local,
        magic: { kind: "raster", mime: validated.mime, width: validated.width, height: validated.height, ...(validated.frames !== undefined && { frames: validated.frames }) },
        badge: changed ? "文件已更改" : "当前文件",
        offlineCached: false,
        version: "live",
      });
    } catch (error) {
      const mapped = classifyResourceError(error, { kind: "project", machineName: resource.machineName });
      if (mapped.code === "offline") {
        const cached = await serveOfflineCache();
        if (cached) return cached;
      }
      return emit({ phase: "error", ...mapped });
    }
  }

  /**
   * Unified File Viewer loader for a project file (text/code/markdown, raster image, PDF, audio/video, HEIC/SVG/HTML, binary).
   * Respects max-2 concurrency per machine, offline cache fallback, live/changed badge, and explicit error reasons.
   */
  async loadProjectFile(
    resource: Extract<ResourceSource, { kind: "project" }>,
    options?: { signal?: AbortSignal; onState?: (state: ProjectFileViewState) => void },
  ): Promise<ProjectFileViewState> {
    const emit = (state: ProjectFileViewState): ProjectFileViewState => {
      options?.onState?.(state);
      return state;
    };

    const offlineFallback = async (): Promise<ProjectFileViewState | null> => {
      const hit = this.cache.getLatestForProjectPath(resource.threadId, resource.path);
      if (!hit) return null;
      const magic = detectMagicFile(hit.bytes);
      if (magic.kind === "raster") {
        const validated = validateRasterBytes(hit.bytes, resource.name, hit.meta.mime);
        if (validated.ok) {
          const image = await this.handleFor(resource.threadId, hit.digest, hit.bytes, validated.mime);
          return emit({
            phase: "ready",
            preview: { kind: "raster", image, width: validated.width, height: validated.height },
            magic,
            badge: "缓存，机器离线",
            offlineCached: true,
            bytes: hit.bytes.length,
            width: validated.width,
            height: validated.height,
            saveable: true,
            rawBytes: hit.bytes,
            mime: validated.mime,
            ownedPreview: false,
          });
        }
      }
      if (magic.kind === "text" || magic.kind === "svg" || magic.kind === "html") {
        const text = new TextDecoder().decode(hit.bytes);
        const format = /\.(?:md|markdown)$/i.test(resource.path) ? "markdown" : "code";
        return emit({
          phase: "ready",
          preview: { kind: "text", text, format },
          magic,
          badge: "缓存，机器离线",
          offlineCached: true,
          bytes: hit.bytes.length,
          saveable: true,
          rawBytes: hit.bytes,
          mime: magic.mime,
          ...(magic.kind === "svg" && { note: "SVG 不会作为网页执行，以下为源码视图" }),
          ...(magic.kind === "html" && { note: "HTML 不会作为网页执行，以下为源码视图" }),
        });
      }
      return null;
    };

    const online = this.source.connection() === "connected" && this.isMachineOnline(resource.machineId);
    if (!online) {
      const cached = await offlineFallback();
      if (cached) return cached;
      return emit({
        phase: "error",
        code: "offline",
        message: `${resource.machineName || "目标机器"} 离线，上线后可查看`,
        retryable: true,
        autoRetryOnOnline: true,
      });
    }

    try {
      // Route online raster project files directly through readProjectBlob + cache + validateRasterBytes
      // so FilePanel gets real width/height, encrypted offline cache fallback, and managed liveHandles (zero URL leaks).
      if (this.source.readProjectBlob && /\.(?:png|jpe?g|gif|webp)$/i.test(resource.path)) {
        const raster = await this.loadRasterImage(resource, {
          signal: options?.signal,
          onState: (st) => {
            if (st.phase === "queued") emit({ phase: "queued", text: st.text });
            else if (st.phase === "loading") emit({ phase: "loading", progress: st.progress, text: st.text });
          },
        });
        if (raster.phase === "ready" && raster.local) {
          return emit({
            phase: "ready",
            preview: { kind: "raster", image: raster.local, ...(raster.width && { width: raster.width }), ...(raster.height && { height: raster.height }) },
            magic: raster.magic,
            badge: raster.badge ?? "当前文件",
            offlineCached: !!raster.offlineCached,
            bytes: raster.bytes.length,
            width: raster.width,
            height: raster.height,
            saveable: true,
            rawBytes: raster.bytes,
            mime: raster.mime,
            ownedPreview: false,
          });
        }
        if (raster.phase === "error") {
          return emit({
            phase: "error",
            code: raster.code,
            message: raster.message,
            retryable: raster.retryable,
            ...(raster.autoRetryOnOnline && { autoRetryOnOnline: true }),
            ...(raster.saveable && { saveable: true }),
            ...(raster.rawBytes && { rawBytes: raster.rawBytes }),
            ...(raster.mime && { mime: raster.mime }),
          });
        }
      }

      const preview = await this.scheduler.schedule(
        resource.machineId,
        () => {
          emit({ phase: "loading", progress: 0, text: "读取中…" });
          return this.source.readFile(resource.threadId, resource.path, options?.signal, (loaded, total) => {
            const p = progressText(loaded, total);
            emit({ phase: "loading", progress: p.progress, text: p.text });
          });
        },
        options?.signal,
        () => emit({ phase: "queued", text: "排队中" }),
      );

      if (options?.signal?.aborted) {
        if (preview && (preview.kind === "raster" || preview.kind === "pdf-raster")) releasePreview(preview);
        return emit({ phase: "error", code: "cancelled", message: "已取消读取", retryable: true });
      }
      if (!preview) {
        return emit({ phase: "error", code: "not_found", message: "文件不存在", retryable: false });
      }

      if (preview.kind === "text") {
        const bytes = new TextEncoder().encode(preview.text);
        const digest = await sha256Hex(bytes);
        const magic = detectMagicFile(bytes);
        const priorChanged = this.cache.checkProjectDigestChanged(resource.threadId, resource.path, digest);
        const cachedOk = this.cache.put(
          resource.threadId,
          digest,
          bytes,
          { name: resource.name, mime: magic.mime, bytes: bytes.length, machine: resource.machineName },
          { accountId: this.accountId?.(), projectPath: resource.path },
        );
        const changed = cachedOk
          ? this.cache.checkProjectDigestChanged(resource.threadId, resource.path, digest)
          : priorChanged;
        return emit({
          phase: "ready",
          preview,
          magic,
          badge: changed ? "文件已更改" : "当前文件",
          offlineCached: false,
          bytes: bytes.length,
          saveable: true,
          rawBytes: bytes,
          mime: magic.mime,
          ...(magic.kind === "svg" && { note: "SVG 不直接执行渲染，以源码显示（可保存后查看）" }),
          ...(magic.kind === "html" && { note: "HTML 不直接执行渲染，以源码显示（可保存后查看）" }),
        });
      }

      if (preview.kind === "raster") {
        const url = localUrl(preview.image);
        if (url) {
          try {
            const fetched = await fetch(url);
            const raw = new Uint8Array(await fetched.arrayBuffer());
            const validated = validateRasterBytes(raw, resource.name);
            if (!validated.ok) {
              releasePreview(preview);
              return emit({
                phase: "error",
                code: validated.code === "mismatch" ? "mismatch"
                  : validated.code === "too_many_pixels" || validated.code === "too_many_frames" ? "decode_limit"
                  : validated.code === "corrupted" ? "integrity"
                  : "unsupported_format",
                message: validated.message,
                retryable: false,
                saveable: validated.code === "unsupported_format" || validated.code === "too_many_pixels" || validated.code === "too_many_frames",
                rawBytes: raw,
              });
            }
            const digest = await sha256Hex(raw);
            const priorChanged = this.cache.checkProjectDigestChanged(resource.threadId, resource.path, digest);
            const cachedOk = this.cache.put(
              resource.threadId,
              digest,
              raw,
              { name: resource.name, mime: validated.mime, bytes: raw.length, width: validated.width, height: validated.height, machine: resource.machineName },
              { accountId: this.accountId?.(), projectPath: resource.path },
            );
            const changed = cachedOk
              ? this.cache.checkProjectDigestChanged(resource.threadId, resource.path, digest)
              : priorChanged;
            const managed = await this.handleFor(resource.threadId, digest, raw, validated.mime);
            releasePreview(preview);
            return emit({
              phase: "ready",
              preview: { kind: "raster", image: managed, width: validated.width, height: validated.height },
              magic: { kind: "raster", mime: validated.mime, width: validated.width, height: validated.height, ...(validated.frames !== undefined && { frames: validated.frames }) },
              badge: changed ? "文件已更改" : "当前文件",
              offlineCached: false,
              bytes: raw.length,
              width: validated.width,
              height: validated.height,
              saveable: true,
              rawBytes: raw,
              mime: validated.mime,
              ownedPreview: false,
            });
          } catch {
            // Fall back to caller-owned preview when blob URL cannot be read back in test environments.
          }
        }
        const changed = this.cache.checkProjectDigestChanged(resource.threadId, resource.path, preview.image.sha256);
        return emit({
          phase: "ready",
          preview,
          badge: changed ? "文件已更改" : "当前文件",
          offlineCached: false,
          bytes: preview.image.bytes,
          ...(preview.width !== undefined && { width: preview.width }),
          ...(preview.height !== undefined && { height: preview.height }),
          saveable: !!this.source.readProjectBlob,
          ownedPreview: true,
        });
      }

      if (preview.kind === "pdf-raster") {
        const digest = preview.pages[0]?.image.sha256 ?? await sha256Hex(new TextEncoder().encode(resource.path));
        const changed = this.cache.checkProjectDigestChanged(resource.threadId, resource.path, digest);
        return emit({
          phase: "ready",
          preview,
          magic: { kind: "pdf", mime: "application/pdf" },
          badge: changed ? "文件已更改" : "当前文件",
          offlineCached: false,
          saveable: !!this.source.readProjectBlob,
          ownedPreview: true,
        });
      }

      // Already-fetched binary payload (e.g. oversized/unrenderable PDF from LiveFilePreviews.readPdf): avoid double fs.readBlob!
      if (preview.kind === "binary" && preview.bytes) {
        const raw = preview.bytes;
        const digest = preview.digest ?? await sha256Hex(raw);
        const magic = detectMagicFile(raw);
        const mime = preview.mime ?? magic.mime;
        const priorChanged = this.cache.checkProjectDigestChanged(resource.threadId, resource.path, digest);
        const cachedOk = this.cache.put(
          resource.threadId,
          digest,
          raw,
          { name: resource.name, mime, bytes: raw.length, machine: resource.machineName },
          { accountId: this.accountId?.(), projectPath: resource.path },
        );
        const changed = cachedOk
          ? this.cache.checkProjectDigestChanged(resource.threadId, resource.path, digest)
          : priorChanged;
        const note = preview.note ?? (magic.kind === "pdf"
          ? "此 PDF 超过内嵌渲染上限，可保存后查看"
          : "此文件类型不支持内嵌预览，可保存后查看");
        return emit({
          phase: "ready",
          preview: { kind: "binary" },
          magic,
          badge: changed ? "文件已更改" : "当前文件",
          offlineCached: false,
          bytes: raw.length,
          saveable: true,
          note,
          rawBytes: raw,
          mime,
        });
      }

      // Binary / HEIC / audio / video / other types: attempt §5.6 fs.readBlob to inspect real header & offer Save!
      if (this.source.readProjectBlob) {
        try {
          const blob = await this.scheduler.schedule(
            resource.machineId,
            () => this.source.readProjectBlob!(resource.threadId, resource.path, options?.signal, (loaded, total) => {
              const p = progressText(loaded, total);
              emit({ phase: "loading", progress: p.progress, text: p.text });
            }),
            options?.signal,
            () => emit({ phase: "queued", text: "排队中" }),
          );
          const digest = await sha256Hex(blob.bytes);
          if (blob.digest && digest !== blob.digest.toLowerCase()) {
            return emit({ phase: "error", code: "integrity", message: "校验不一致", retryable: true });
          }
          const magic = detectMagicFile(blob.bytes);
          const priorChanged = this.cache.checkProjectDigestChanged(resource.threadId, resource.path, digest);
          const cachedOk = this.cache.put(
            resource.threadId,
            digest,
            blob.bytes,
            { name: resource.name, mime: magic.mime, bytes: blob.bytes.length, machine: resource.machineName },
            { accountId: this.accountId?.(), projectPath: resource.path },
          );
          const changed = cachedOk
            ? this.cache.checkProjectDigestChanged(resource.threadId, resource.path, digest)
            : priorChanged;
          // If magic header reveals a valid raster image even with an unusual extension, preview it safely!
          if (magic.kind === "raster") {
            const validated = validateRasterBytes(blob.bytes, undefined);
            if (validated.ok) {
              const image = await this.handleFor(resource.threadId, digest, blob.bytes, validated.mime);
              return emit({
                phase: "ready",
                preview: { kind: "raster", image, width: validated.width, height: validated.height },
                magic,
                badge: changed ? "文件已更改" : "当前文件",
                offlineCached: false,
                bytes: blob.bytes.length,
                width: validated.width,
                height: validated.height,
                saveable: true,
                rawBytes: blob.bytes,
                mime: validated.mime,
                ownedPreview: false,
              });
            }
          }
          const note = magic.kind === "heic" ? "HEIC 格式暂不支持直接预览，可保存后在本机查看"
            : magic.kind === "video" ? `${magic.format} 视频暂不支持流式播放，可保存后播放`
            : magic.kind === "audio" ? `${magic.format} 音频暂不支持直接播放，可保存后播放`
            : magic.kind === "pdf" ? "此 PDF 超过内嵌渲染上限，可保存后查看"
            : "此文件类型不支持内嵌预览，可保存后查看";
          return emit({
            phase: "ready",
            preview: { kind: "binary" },
            magic,
            badge: changed ? "文件已更改" : "当前文件",
            offlineCached: false,
            bytes: blob.bytes.length,
            saveable: true,
            note,
            rawBytes: blob.bytes,
            mime: magic.mime,
          });
        } catch (blobError) {
          const mapped = classifyResourceError(blobError, { kind: "project", machineName: resource.machineName });
          if (mapped.code === "too_large") {
            return emit({
              phase: "error",
              code: "too_large",
              message: "文件太大（上限 32 MiB），暂不支持预览或保存",
              retryable: false,
              saveable: false,
            });
          }
          return emit({ phase: "error", ...mapped });
        }
      }

      return emit({
        phase: "ready",
        preview: { kind: "binary" },
        badge: "当前文件",
        offlineCached: false,
        saveable: false,
        note: "此二进制文件不支持内嵌预览",
      });
    } catch (error) {
      const mapped = classifyResourceError(error, { kind: "project", machineName: resource.machineName });
      if (mapped.code === "offline") {
        const cached = await offlineFallback();
        if (cached) return cached;
      }
      return emit({ phase: "error", ...mapped });
    }
  }

  /** Reads verified bytes for Save / Copy / Share from either fixed attachment or live project file. */
  async readResourceBytes(
    resource: ResourceSource,
    signal?: AbortSignal,
    options?: { preferCache?: boolean },
  ): Promise<{ bytes: Uint8Array; name: string; mime: string }> {
    if (resource.kind === "attachment") {
      const key = this.attachmentCacheKey(resource.threadId, resource.itemId, resource.attachmentId);
      const cachedDigest = this.attachmentDigests.get(key);
      if (cachedDigest) {
        const hit = this.cache.get(resource.threadId, cachedDigest);
        if (hit) return { bytes: hit.bytes, name: hit.meta.name, mime: hit.meta.mime };
      }
      if (!this.source.readAttachment) throw new ProtocolError("attachment_not_synced", "Attachment unavailable");
      const fetched = await this.source.readAttachment(resource.threadId, resource.itemId, resource.attachmentId);
      const bytes = new Uint8Array(fetched.bytes);
      const digest = await sha256Hex(bytes);
      this.rememberAttachmentDigest(key, digest);
      this.cache.put(
        resource.threadId,
        digest,
        bytes,
        { name: fetched.name || resource.name, mime: fetched.mime, bytes: bytes.length, ...(resource.machine && { machine: resource.machine }) },
        { accountId: this.accountId?.() },
      );
      return { bytes, name: fetched.name || resource.name, mime: fetched.mime };
    }
    const cached = this.cache.getLatestForProjectPath(resource.threadId, resource.path);
    if (cached && (options?.preferCache || !this.isMachineOnline(resource.machineId) || this.source.connection() !== "connected")) {
      return { bytes: cached.bytes, name: resource.name, mime: cached.meta.mime };
    }
    if (!this.source.readProjectBlob) throw new ProtocolError("unavailable", "Project blob reading unavailable");
    const blob = await this.scheduler.schedule(
      resource.machineId,
      () => this.source.readProjectBlob!(resource.threadId, resource.path, signal),
      signal,
    );
    const digest = await sha256Hex(blob.bytes);
    if (blob.digest && digest !== blob.digest.toLowerCase()) {
      throw new ProtocolError("invalid", "File digest mismatch");
    }
    const magic = detectMagicFile(blob.bytes);
    this.cache.put(
      resource.threadId,
      digest,
      blob.bytes,
      { name: resource.name, mime: magic.mime, bytes: blob.bytes.length, machine: resource.machineName },
      { accountId: this.accountId?.(), projectPath: resource.path },
    );
    return { bytes: blob.bytes, name: resource.name, mime: magic.mime };
  }

  /** Clears encrypted cache, digests, handles, and pending retries for one thread (e.g. thread deleted). */
  clearThread(threadId: string): void {
    this.cache.clearThread(threadId);
    const prefix = `${threadId}\n`;
    for (const key of [...this.attachmentDigests.keys()]) {
      if (key.startsWith(prefix)) this.attachmentDigests.delete(key);
    }
    for (const [key, handle] of [...this.liveHandles]) {
      if (key.startsWith(prefix)) {
        this.liveHandles.delete(key);
        this.liveHandleBytes = Math.max(0, this.liveHandleBytes - handle.bytes);
        const url = localUrl(handle);
        if (url) URL.revokeObjectURL(url);
      }
    }
    for (const [machineId, bucket] of [...this.offlineRetries]) {
      for (const key of [...bucket.keys()]) {
        if (key.includes(`:${threadId}:`) || key.startsWith(`${threadId}:`)) bucket.delete(key);
      }
      if (bucket.size === 0) this.offlineRetries.delete(machineId);
    }
  }

  /** Called by global wipeAllPreviewCaches on sign-out, account switch, or local device reset. */
  wipeForAccount(accountId?: string): void {
    const current = this.accountId?.();
    if (accountId && current && current !== accountId) {
      this.cache.wipeAccount(accountId);
      return;
    }
    this.attachmentReads.abort();
    this.attachmentReads = new AbortController();
    this.clearCache();
    this.offlineRetries.clear();
    this.autoLoadScopes.clear();
  }

  /** Clears encrypted cache and revokes all verified local preview object URLs. */
  clearCache(): void {
    this.cache.clear();
    this.attachmentDigests.clear();
    for (const handle of this.liveHandles.values()) {
      const url = localUrl(handle);
      if (url) URL.revokeObjectURL(url);
    }
    this.liveHandles.clear();
    this.liveHandleBytes = 0;
  }

  dispose(): void {
    this.attachmentReads.abort();
    this.unregisterCache();
    this.clearCache();
    this.offlineRetries.clear();
    this.autoLoadScopes.clear();
  }
}

export { releasePreview };
