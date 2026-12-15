// In-memory encrypted session preview cache (P2.6-C):
// - Keyed by (threadId, contentDigest), encrypted in memory with a per-process random
//   XChaCha20-Poly1305 key (never persisted to disk; cleared when the process exits).
// - Default cap 64 MiB with LRU eviction.
// - Tracks per-(threadId, projectPath) first-seen digest (for "当前文件" vs "文件已更改")
//   and latest digest (for offline "缓存，机器离线" fallback).
// - Clears automatically on exit, sign-out, device removal, or explicit user "清空缓存".
import { xchacha20poly1305Open, xchacha20poly1305Seal } from "@bosun/crypto";

export const DEFAULT_PREVIEW_CACHE_MAX_BYTES = 64 * 1024 * 1024; // 64 MiB

const encoder = new TextEncoder();

export interface CachedPreviewMeta {
  name: string;
  mime: string;
  bytes: number;
  width?: number;
  height?: number;
  machine?: string;
}

interface EncryptedEntry {
  key: string;
  threadId: string;
  digest: string;
  accountId?: string;
  meta: CachedPreviewMeta;
  nonce: Uint8Array;
  ciphertext: Uint8Array;
  storedBytes: number;
  lastAccess: number;
}

interface ProjectPathRecord {
  threadId: string;
  path: string;
  firstSeenDigest: string;
  latestDigest: string;
  updatedAt: number;
}

export interface PreviewCacheSnapshot {
  bytesUsed: number;
  maxBytes: number;
  entryCount: number;
}

export interface EncryptedPreviewCacheOptions {
  maxBytes?: number;
  onEvict?: (threadId: string, digest: string) => void;
}

function randomBytes(length: number): Uint8Array {
  const out = new Uint8Array(length);
  crypto.getRandomValues(out);
  return out;
}

function entryAad(threadId: string, digest: string): Uint8Array {
  return encoder.encode(`bosun/preview-cache/v0/${threadId}/${digest}`);
}

export class EncryptedPreviewCache {
  private key: Uint8Array;
  private readonly entries = new Map<string, EncryptedEntry>();
  private readonly projectPaths = new Map<string, ProjectPathRecord>();
  private readonly listeners = new Set<(snapshot: PreviewCacheSnapshot) => void>();
  private readonly onEvict: ((threadId: string, digest: string) => void) | undefined;
  private usedBytes = 0;
  private clock = 0;
  readonly maxBytes: number;

  constructor(maxBytesOrOptions: number | EncryptedPreviewCacheOptions = DEFAULT_PREVIEW_CACHE_MAX_BYTES) {
    const opts = typeof maxBytesOrOptions === "number" ? { maxBytes: maxBytesOrOptions } : maxBytesOrOptions;
    this.maxBytes = Math.max(1024, opts.maxBytes ?? DEFAULT_PREVIEW_CACHE_MAX_BYTES);
    this.onEvict = opts.onEvict;
    this.key = randomBytes(32);
  }

  private entryKey(threadId: string, digest: string): string {
    return `${threadId}\n${digest.toLowerCase()}`;
  }

  private pathKey(threadId: string, path: string): string {
    return `${threadId}\n${path}`;
  }

  snapshot(): PreviewCacheSnapshot {
    return { bytesUsed: this.usedBytes, maxBytes: this.maxBytes, entryCount: this.entries.size };
  }

  bytesUsed(): number {
    return this.usedBytes;
  }

  entryCount(): number {
    return this.entries.size;
  }

  projectPathCount(): number {
    return this.projectPaths.size;
  }

  subscribe(listener: (snapshot: PreviewCacheSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  private emit(): void {
    const snap = this.snapshot();
    for (const listener of this.listeners) listener(snap);
  }

  /** Encrypts and stores bytes keyed by (threadId, digest). Evicts LRU entries if over budget. */
  put(
    threadId: string,
    digest: string,
    plaintext: Uint8Array,
    meta: CachedPreviewMeta,
    options?: { accountId?: string; projectPath?: string },
  ): boolean {
    const normalizedDigest = digest.toLowerCase();
    const id = this.entryKey(threadId, normalizedDigest);
    // Single item larger than entire cache cap is skipped without clearing cache.
    if (plaintext.length + 40 > this.maxBytes) return false;

    const existing = this.entries.get(id);
    if (existing) {
      this.usedBytes -= existing.storedBytes;
      existing.ciphertext.fill(0);
      this.entries.delete(id);
    }

    const nonce = randomBytes(24);
    const aad = entryAad(threadId, normalizedDigest);
    const ciphertext = xchacha20poly1305Seal(this.key, nonce, plaintext, aad);
    const storedBytes = ciphertext.length + nonce.length;

    // Evict least-recently-used entries until we fit within maxBytes.
    const preservePath = options?.projectPath ? this.pathKey(threadId, options.projectPath) : undefined;
    this.evictToFit(storedBytes, preservePath);

    const entry: EncryptedEntry = {
      key: id,
      threadId,
      digest: normalizedDigest,
      ...(options?.accountId !== undefined && { accountId: options.accountId }),
      meta: { ...meta, bytes: plaintext.length },
      nonce,
      ciphertext,
      storedBytes,
      lastAccess: ++this.clock,
    };
    this.entries.set(id, entry);
    this.usedBytes += storedBytes;

    if (options?.projectPath) {
      this.observeProjectDigest(threadId, options.projectPath, normalizedDigest);
    }
    this.emit();
    return true;
  }

  /** Decrypts and returns cached plaintext bytes + metadata, or null if absent/corrupt. */
  get(threadId: string, digest: string): { bytes: Uint8Array; meta: CachedPreviewMeta; digest: string } | null {
    const normalizedDigest = digest.toLowerCase();
    const id = this.entryKey(threadId, normalizedDigest);
    const entry = this.entries.get(id);
    if (!entry) return null;
    try {
      const plaintext = xchacha20poly1305Open(this.key, entry.nonce, entry.ciphertext, entryAad(threadId, normalizedDigest));
      // Refresh LRU position
      entry.lastAccess = ++this.clock;
      this.entries.delete(id);
      this.entries.set(id, entry);
      return { bytes: plaintext, meta: entry.meta, digest: entry.digest };
    } catch {
      // Corrupt entry: evict cleanly.
      this.deleteEntry(id);
      this.pruneOrphanedProjectPaths();
      this.emit();
      return null;
    }
  }

  /** Inspect raw encrypted ciphertext (for security tests verifying plaintext is never stored in cache). */
  inspectRawCiphertext(threadId: string, digest: string): Uint8Array | null {
    const entry = this.entries.get(this.entryKey(threadId, digest));
    return entry ? new Uint8Array(entry.ciphertext) : null;
  }

  /** Checks whether `digest` differs from the first digest seen for `(threadId, path)` without mutating `latestDigest`. */
  checkProjectDigestChanged(threadId: string, path: string, digest: string): boolean {
    const rec = this.projectPaths.get(this.pathKey(threadId, path));
    return !!rec && rec.firstSeenDigest !== digest.toLowerCase();
  }

  /** Records a live-read project file's digest and reports whether it differs from the first digest seen. */
  observeProjectDigest(threadId: string, path: string, digest: string): { changed: boolean; firstSeenDigest: string } {
    const normalized = digest.toLowerCase();
    const pk = this.pathKey(threadId, path);
    const existing = this.projectPaths.get(pk);
    if (!existing) {
      this.projectPaths.set(pk, {
        threadId,
        path,
        firstSeenDigest: normalized,
        latestDigest: normalized,
        updatedAt: Date.now(),
      });
      return { changed: false, firstSeenDigest: normalized };
    }
    existing.latestDigest = normalized;
    existing.updatedAt = Date.now();
    return { changed: existing.firstSeenDigest !== normalized, firstSeenDigest: existing.firstSeenDigest };
  }

  /** Looks up the latest cached content for a live-read project file (used when its machine is offline). */
  getLatestForProjectPath(threadId: string, path: string): {
    bytes: Uint8Array;
    meta: CachedPreviewMeta;
    digest: string;
    changed: boolean;
  } | null {
    const rec = this.projectPaths.get(this.pathKey(threadId, path));
    if (!rec) return null;
    const hit = this.get(threadId, rec.latestDigest);
    if (!hit) return null;
    return { ...hit, changed: rec.firstSeenDigest !== rec.latestDigest };
  }

  /** Clears all cached entries for one thread (e.g. thread deleted). */
  clearThread(threadId: string): void {
    let removed = false;
    for (const [id, entry] of [...this.entries]) {
      if (entry.threadId === threadId) {
        this.deleteEntry(id);
        removed = true;
      }
    }
    for (const [pk, rec] of [...this.projectPaths]) {
      if (rec.threadId === threadId) this.projectPaths.delete(pk);
    }
    if (removed) this.emit();
  }

  /** Clears all cached entries for one account (e.g. sign-out or device removal) and zeroizes/rotates the cache key. */
  wipeAccount(accountId: string): void {
    let removed = false;
    const survivors: Array<{
      threadId: string;
      digest: string;
      accountId: string;
      meta: CachedPreviewMeta;
      plaintext: Uint8Array;
      lastAccess: number;
    }> = [];
    for (const [id, entry] of [...this.entries]) {
      if (!entry.accountId || entry.accountId === accountId) {
        this.deleteEntry(id);
        removed = true;
      } else {
        try {
          const plaintext = xchacha20poly1305Open(this.key, entry.nonce, entry.ciphertext, entryAad(entry.threadId, entry.digest));
          survivors.push({
            threadId: entry.threadId,
            digest: entry.digest,
            accountId: entry.accountId,
            meta: entry.meta,
            plaintext,
            lastAccess: entry.lastAccess,
          });
        } catch {
          this.onEvict?.(entry.threadId, entry.digest);
          removed = true;
        }
        entry.ciphertext.fill(0);
        entry.nonce.fill(0);
        this.entries.delete(id);
      }
    }
    this.key.fill(0);
    this.key = randomBytes(32);
    this.usedBytes = 0;
    for (const item of survivors) {
      const nonce = randomBytes(24);
      const ciphertext = xchacha20poly1305Seal(this.key, nonce, item.plaintext, entryAad(item.threadId, item.digest));
      item.plaintext.fill(0);
      const id = this.entryKey(item.threadId, item.digest);
      const storedBytes = ciphertext.length + nonce.length;
      this.entries.set(id, {
        key: id,
        threadId: item.threadId,
        digest: item.digest,
        accountId: item.accountId,
        meta: item.meta,
        nonce,
        ciphertext,
        storedBytes,
        lastAccess: item.lastAccess,
      });
      this.usedBytes += storedBytes;
    }
    if (this.entries.size === 0) this.projectPaths.clear();
    else this.pruneOrphanedProjectPaths();
    if (removed || this.entries.size === 0) this.emit();
  }

  /** Evicts least-recently-used entries until `bytesUsed() <= maxBytes`. Returns count evicted. */
  trimTo(maxBytes: number): number {
    const budget = Math.max(0, maxBytes);
    let evicted = 0;
    for (const [id] of [...this.entries]) {
      if (this.usedBytes <= budget) break;
      this.deleteEntry(id);
      evicted++;
    }
    if (evicted > 0) {
      this.pruneOrphanedProjectPaths();
      this.emit();
    }
    return evicted;
  }

  /** Zeroizes all ciphertexts and rotates the cache encryption key. */
  clear(): void {
    const evicted = [...this.entries.values()];
    for (const entry of evicted) {
      entry.ciphertext.fill(0);
      entry.nonce.fill(0);
    }
    this.entries.clear();
    this.projectPaths.clear();
    this.usedBytes = 0;
    this.key.fill(0);
    this.key = randomBytes(32);
    for (const entry of evicted) {
      try { this.onEvict?.(entry.threadId, entry.digest); } catch { /* ignore */ }
    }
    this.emit();
  }

  private deleteEntry(id: string): void {
    const entry = this.entries.get(id);
    if (!entry) return;
    this.usedBytes = Math.max(0, this.usedBytes - entry.storedBytes);
    entry.ciphertext.fill(0);
    entry.nonce.fill(0);
    this.entries.delete(id);
    try { this.onEvict?.(entry.threadId, entry.digest); } catch { /* ignore */ }
  }

  private pruneOrphanedProjectPaths(excludePathKey?: string): void {
    for (const [pk, rec] of [...this.projectPaths]) {
      if (pk === excludePathKey) continue;
      if (!this.entries.has(this.entryKey(rec.threadId, rec.latestDigest))) {
        this.projectPaths.delete(pk);
      }
    }
  }

  private evictToFit(neededBytes: number, excludePathKey?: string): void {
    // Map preserves insertion order; `get` re-inserts on hit so oldest entry is always first (true LRU).
    let evicted = false;
    for (const [id] of this.entries) {
      if (this.usedBytes + neededBytes <= this.maxBytes) break;
      this.deleteEntry(id);
      evicted = true;
    }
    if (evicted) this.pruneOrphanedProjectPaths(excludePathKey);
  }
}

// Global registry of active preview caches & manager wipe callbacks so sign-out / device-removal hooks wipe all of them atomically.
const activeCaches = new Set<EncryptedPreviewCache>();
type PreviewWipeHandler = (accountId?: string) => void;
const activeWipeHandlers = new Set<PreviewWipeHandler>();

export function registerPreviewCache(cache: EncryptedPreviewCache): () => void {
  activeCaches.add(cache);
  return () => { activeCaches.delete(cache); };
}

export function registerPreviewWipeHandler(handler: PreviewWipeHandler): () => void {
  activeWipeHandlers.add(handler);
  return () => { activeWipeHandlers.delete(handler); };
}

/** Called on sign-out, account switch, and device reset/removal (`enrollment/desktop.ts`) to wipe all encrypted media caches & plaintext handles. */
export function wipeAllPreviewCaches(accountId?: string): void {
  for (const cache of activeCaches) {
    if (accountId) cache.wipeAccount(accountId);
    else cache.clear();
  }
  for (const handler of activeWipeHandlers) {
    try { handler(accountId); } catch { /* wipe handlers are isolated */ }
  }
}
