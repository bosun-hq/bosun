import { FRAME_BOOT_LIMIT, FRAME_FRESHNESS_MS, FRAME_FUTURE_MS } from "@bosun/protocol";

export interface TimelinePosition {
  epoch: number;
  seq: number;
  itemId: string;
  firstEpoch?: number;
  firstSeq?: number;
}

export interface StoredThreadHeader {
  id: string;
  machineId: string;
  projectId: string | null;
  header: unknown;
  unread: number;
  pinned: boolean;
  archived: boolean;
  preserveLocalFlags?: boolean;
}

export interface StoredTimelineRow extends TimelinePosition {
  threadId: string;
  item: unknown;
  searchable?: string;
  seed?: boolean;
}

export interface StoredCursor {
  threadId: string;
  epoch: number;
  seq: number;
  headHash: string;
  frameKey?: string | null;
  /** Every record up to this one is stored. Cursors written by older versions could pass skipped records. */
  contiguous?: boolean;
}

export interface ProjectionBatch {
  threads?: StoredThreadHeader[];
  records?: StoredTimelineRow[];
  cursors?: StoredCursor[];
}

export interface OutboxCommand {
  id: string;
  threadId?: string;
  target: string;
  op: string;
  envelope: Record<string, unknown>;
  createdAt: number;
  attempts: number;
  status: "pending" | "failed";
  lastError?: string;
}

export interface AccountSettingsStore {
  getSetting(account: string | null, key: string): Promise<unknown>;
  setSetting(account: string | null, key: string, value: unknown): Promise<void>;
  /** Reads and writes in one step, so that another tab cannot write in between. */
  updateSetting(account: string | null, key: string, update: (prev: unknown) => unknown): Promise<void>;
}

export interface IdentitySettingsStore extends AccountSettingsStore {
  acceptFrame(
    thread: string,
    author: string,
    boot: string,
    n: number,
    at: number,
    now: number,
  ): Promise<"accepted" | "stale_frame" | "replay" | "too_many_boots">;
}

export interface CachedStoreBridge {
  listThreads(): Promise<StoredThreadHeader[]>;
  getThread(id: string): Promise<StoredThreadHeader | null>;
  timeline(id: string, before: TimelinePosition | null, limit: number): Promise<StoredTimelineRow[]>;
  timelineAfter(id: string, after: TimelinePosition, limit: number): Promise<StoredTimelineRow[]>;
  timelineAround(
    id: string,
    itemId: string,
    limit: number,
  ): Promise<{ item: StoredTimelineRow; older: StoredTimelineRow[]; newer: StoredTimelineRow[] } | null>;
  search(query: string, limit: number, includeArchived?: boolean): Promise<StoredTimelineRow[]>;
  searchThread(id: string, query: string, limit: number): Promise<StoredTimelineRow[]>;
}

export interface CommandOutboxStore {
  enqueue(command: Omit<OutboxCommand, "attempts" | "status">): Promise<OutboxCommand>;
  pendingCommands(): Promise<OutboxCommand[]>;
  acknowledge(commandId: string): Promise<void>;
  markFailed(commandId: string, error: string): Promise<void>;
}

export interface WebLocalStore extends CachedStoreBridge, IdentitySettingsStore, CommandOutboxStore {
  applyProjection(batch: ProjectionBatch): Promise<void>;
  threadState(threadId: string): Promise<{
    header: StoredThreadHeader | null;
    cursor: StoredCursor | null;
    records: StoredTimelineRow[];
  }>;
  /** Highest frame number recorded per `thread:author:boot`. */
  frameMarks(): Promise<Map<string, number>>;
  /** Erases everything stored for these threads. */
  removeThreads(threadIds: readonly string[]): Promise<void>;
  clearAll(): Promise<void>;
}

interface FrameBootTrack {
  thread: string;
  author: string;
  boot: string;
  lastN: number;
  lastAt: number;
}

function compareTimelinePos(a: TimelinePosition, b: TimelinePosition): number {
  const aFirstEpoch = a.firstEpoch ?? a.epoch;
  const bFirstEpoch = b.firstEpoch ?? b.epoch;
  if (aFirstEpoch !== bFirstEpoch) return aFirstEpoch - bFirstEpoch;
  const aFirstSeq = a.firstSeq ?? a.seq;
  const bFirstSeq = b.firstSeq ?? b.seq;
  if (aFirstSeq !== bFirstSeq) return aFirstSeq - bFirstSeq;
  if (a.epoch !== b.epoch) return a.epoch - b.epoch;
  if (a.seq !== b.seq) return a.seq - b.seq;
  return a.itemId.localeCompare(b.itemId);
}

/** Two tabs write to one store, and a replay repeats old records, so an older version never replaces a newer one. */
function mergeTimelineRow(prev: StoredTimelineRow | undefined, row: StoredTimelineRow): StoredTimelineRow {
  const incoming = { epoch: row.firstEpoch ?? row.epoch, seq: row.firstSeq ?? row.seq };
  // The places in a snapshot count within that snapshot only, so they replace the ones from an earlier start.
  if (!prev || (row.seed && comparePosition(row, prev) >= 0)) return { ...row, firstEpoch: incoming.epoch, firstSeq: incoming.seq };
  const known = { epoch: prev.firstEpoch ?? prev.epoch, seq: prev.firstSeq ?? prev.seq };
  const first = comparePosition(incoming, known) < 0 ? incoming : known;
  return { ...(comparePosition(row, prev) < 0 ? prev : row), firstEpoch: first.epoch, firstSeq: first.seq };
}

function mergeCursor(prev: StoredCursor | undefined, cursor: StoredCursor): StoredCursor {
  const keep = prev && Boolean(prev.contiguous) === Boolean(cursor.contiguous) && comparePosition(cursor, prev) < 0;
  return keep ? prev : { ...cursor };
}

function comparePosition(a: { epoch: number; seq: number }, b: { epoch: number; seq: number }): number {
  return a.epoch - b.epoch || a.seq - b.seq;
}

function settingCompositeKey(account: string | null, key: string): string {
  return `${account ?? "__global__"}::${key}`;
}

function recordCompositeKey(threadId: string, itemId: string): string {
  return `${threadId}::${itemId}`;
}

function frameMarksOf(tracks: Iterable<FrameBootTrack>): Map<string, number> {
  return new Map([...tracks].map(track => [`${track.thread}:${track.author}:${track.boot}`, track.lastN]));
}

function frameCompositeKey(thread: string, author: string, boot: string): string {
  return `${thread}::${author}::${boot}`;
}

/**
 * Pure in-memory implementation of `WebLocalStore` sharing the exact contract
 * with `IndexedDbLocalStore`. Used in Bun/Vitest tests and as an automatic
 * fallback when IndexedDB is unavailable.
 */
export class MemoryLocalStore implements WebLocalStore {
  private readonly settings = new Map<string, unknown>();
  private readonly threads = new Map<string, StoredThreadHeader>();
  private readonly records = new Map<string, StoredTimelineRow>();
  private readonly cursors = new Map<string, StoredCursor>();
  private readonly frames = new Map<string, FrameBootTrack>();
  private readonly outbox = new Map<string, OutboxCommand>();

  async getSetting(account: string | null, key: string): Promise<unknown> {
    const composite = settingCompositeKey(account, key);
    return this.settings.has(composite) ? this.settings.get(composite) : null;
  }

  async setSetting(account: string | null, key: string, value: unknown): Promise<void> {
    const composite = settingCompositeKey(account, key);
    if (value === null || value === undefined) {
      this.settings.delete(composite);
    } else {
      this.settings.set(composite, value);
    }
  }

  async updateSetting(account: string | null, key: string, update: (prev: unknown) => unknown): Promise<void> {
    await this.setSetting(account, key, update(this.settings.get(settingCompositeKey(account, key)) ?? null));
  }

  async acceptFrame(
    thread: string,
    author: string,
    boot: string,
    n: number,
    at: number,
    now: number,
  ): Promise<"accepted" | "stale_frame" | "replay" | "too_many_boots"> {
    if (!Number.isSafeInteger(n) || n < 0) return "replay";
    if (at < now - FRAME_FRESHNESS_MS || at > now + FRAME_FUTURE_MS) return "stale_frame";

    const key = frameCompositeKey(thread, author, boot);
    const existing = this.frames.get(key);
    if (existing) {
      if (n <= existing.lastN) return "replay";
      existing.lastN = n;
      existing.lastAt = Math.max(existing.lastAt, at);
      return "accepted";
    }

    // Prune expired boots for this (thread, author) before enforcing FRAME_BOOT_LIMIT.
    let activeBoots = 0;
    for (const [entryKey, track] of this.frames.entries()) {
      if (track.thread === thread && track.author === author) {
        if (track.lastAt < now - FRAME_FRESHNESS_MS) {
          this.frames.delete(entryKey);
        } else {
          activeBoots++;
        }
      }
    }
    if (activeBoots >= FRAME_BOOT_LIMIT) return "too_many_boots";

    this.frames.set(key, { thread, author, boot, lastN: n, lastAt: at });
    return "accepted";
  }

  async applyProjection(batch: ProjectionBatch): Promise<void> {
    for (const incoming of batch.threads ?? []) {
      const prev = this.threads.get(incoming.id);
      if (prev && incoming.preserveLocalFlags) {
        this.threads.set(incoming.id, {
          ...incoming,
          unread: prev.unread,
          pinned: prev.pinned,
          archived: prev.archived,
        });
      } else {
        this.threads.set(incoming.id, { ...incoming });
      }
    }
    for (const row of batch.records ?? []) {
      const composite = recordCompositeKey(row.threadId, row.itemId);
      this.records.set(composite, mergeTimelineRow(this.records.get(composite), row));
    }
    for (const cursor of batch.cursors ?? []) {
      this.cursors.set(cursor.threadId, mergeCursor(this.cursors.get(cursor.threadId), cursor));
    }
  }

  async threadState(threadId: string) {
    const header = this.threads.get(threadId) ?? null;
    const cursor = this.cursors.get(threadId) ?? null;
    const records = this.sortedThreadRows(threadId);
    return { header, cursor, records };
  }

  async listThreads(): Promise<StoredThreadHeader[]> {
    return [...this.threads.values()];
  }

  async getThread(id: string): Promise<StoredThreadHeader | null> {
    return this.threads.get(id) ?? null;
  }

  private sortedThreadRows(threadId: string): StoredTimelineRow[] {
    const rows: StoredTimelineRow[] = [];
    for (const row of this.records.values()) {
      if (row.threadId === threadId) rows.push(row);
    }
    return rows.sort(compareTimelinePos);
  }

  async timeline(id: string, before: TimelinePosition | null, limit: number): Promise<StoredTimelineRow[]> {
    let rows = this.sortedThreadRows(id);
    if (before) {
      rows = rows.filter(r => compareTimelinePos(r, before) < 0);
    }
    // Newest first, matching Bosun CachedStoreBridge contract.
    return rows.reverse().slice(0, Math.max(0, limit));
  }

  async timelineAfter(id: string, after: TimelinePosition, limit: number): Promise<StoredTimelineRow[]> {
    const rows = this.sortedThreadRows(id).filter(r => compareTimelinePos(r, after) > 0);
    return rows.slice(0, Math.max(0, limit));
  }

  async timelineAround(id: string, itemId: string, limit: number) {
    const rows = this.sortedThreadRows(id);
    const idx = rows.findIndex(r => r.itemId === itemId);
    if (idx < 0) return null;
    const half = Math.max(0, limit);
    const older = rows.slice(Math.max(0, idx - half), idx).reverse();
    const newer = rows.slice(idx + 1, idx + 1 + half);
    return { item: rows[idx]!, older, newer };
  }

  async search(query: string, limit: number, includeArchived = false): Promise<StoredTimelineRow[]> {
    const needle = query.trim().toLowerCase();
    if (!needle) return [];
    const results: StoredTimelineRow[] = [];
    for (const row of this.records.values()) {
      const thread = this.threads.get(row.threadId);
      if (!includeArchived && thread?.archived) continue;
      const hay = (row.searchable ?? JSON.stringify(row.item)).toLowerCase();
      if (hay.includes(needle)) {
        results.push(row);
        if (results.length >= limit) break;
      }
    }
    return results;
  }

  async searchThread(id: string, query: string, limit: number): Promise<StoredTimelineRow[]> {
    const needle = query.trim().toLowerCase();
    if (!needle) return [];
    const results: StoredTimelineRow[] = [];
    for (const row of this.sortedThreadRows(id).reverse()) {
      const hay = (row.searchable ?? JSON.stringify(row.item)).toLowerCase();
      if (hay.includes(needle)) {
        results.push(row);
        if (results.length >= limit) break;
      }
    }
    return results;
  }

  async enqueue(command: Omit<OutboxCommand, "attempts" | "status">): Promise<OutboxCommand> {
    const entry: OutboxCommand = {
      ...command,
      attempts: 0,
      status: "pending",
    };
    this.outbox.set(entry.id, entry);
    return entry;
  }

  async pendingCommands(): Promise<OutboxCommand[]> {
    return [...this.outbox.values()]
      .filter(cmd => cmd.status === "pending")
      .sort((a, b) => a.createdAt - b.createdAt);
  }

  async acknowledge(commandId: string): Promise<void> {
    this.outbox.delete(commandId);
  }

  async markFailed(commandId: string, error: string): Promise<void> {
    const existing = this.outbox.get(commandId);
    if (!existing) return;
    this.outbox.set(commandId, {
      ...existing,
      attempts: existing.attempts + 1,
      status: "failed",
      lastError: error,
    });
  }

  async frameMarks(): Promise<Map<string, number>> {
    return frameMarksOf(this.frames.values());
  }

  async removeThreads(threadIds: readonly string[]): Promise<void> {
    for (const id of threadIds) {
      this.threads.delete(id);
      this.cursors.delete(id);
    }
    for (const rows of [this.records, this.outbox]) {
      for (const [key, row] of rows) if (row.threadId !== undefined && threadIds.includes(row.threadId)) rows.delete(key);
    }
    for (const [key, track] of this.frames) if (threadIds.includes(track.thread)) this.frames.delete(key);
  }

  async clearAll(): Promise<void> {
    this.settings.clear();
    this.threads.clear();
    this.records.clear();
    this.cursors.clear();
    this.frames.clear();
    this.outbox.clear();
  }
}

const LOCAL_DB_NAME = "bosun-web-store-v1";
const LOCAL_DB_VERSION = 1;
const STORES = {
  settings: "settings",
  threads: "threads",
  records: "records",
  cursors: "cursors",
  frames: "frames",
  outbox: "outbox",
} as const;

function openStoreDb(dbName: string): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(dbName, LOCAL_DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      for (const name of Object.values(STORES)) {
        if (!db.objectStoreNames.contains(name)) {
          db.createObjectStore(name);
        }
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error("Failed to open Bosun IndexedDB store"));
  });
}

function txGet<T>(db: IDBDatabase, store: string, key: string): Promise<T | undefined> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, "readonly");
    const req = tx.objectStore(store).get(key);
    req.onsuccess = () => resolve(req.result as T | undefined);
    req.onerror = () => reject(req.error ?? new Error("IndexedDB get failed"));
  });
}

function txGetAll<T>(db: IDBDatabase, store: string): Promise<T[]> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, "readonly");
    const req = tx.objectStore(store).getAll();
    req.onsuccess = () => resolve(req.result as T[]);
    req.onerror = () => reject(req.error ?? new Error("IndexedDB getAll failed"));
  });
}

function txPut(db: IDBDatabase, store: string, key: string, value: unknown): Promise<void> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, "readwrite");
    tx.objectStore(store).put(value, key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error("IndexedDB put failed"));
  });
}

/** Reads and writes one key in a single transaction, so another tab cannot write in between. */
function txUpdate<T>(db: IDBDatabase, store: string, key: string, update: (prev: T | undefined) => T): Promise<void> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, "readwrite");
    const objects = tx.objectStore(store);
    const req = objects.get(key);
    req.onsuccess = () => {
      const next = update(req.result as T | undefined);
      if (next === null || next === undefined) objects.delete(key);
      else objects.put(next, key);
    };
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error("IndexedDB update failed"));
    tx.onabort = () => reject(tx.error ?? new Error("IndexedDB update aborted"));
  });
}

/**
 * Raises the mark of a sender that is known, in one durable transaction. Every piece of a live answer waits for this, and each
 * further transaction would wait for the page to draw, so a slow phone fell seconds behind.
 */
function raiseFrameMark(db: IDBDatabase, key: string, n: number, at: number): Promise<"accepted" | "replay" | undefined> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORES.frames, "readwrite");
    const objects = tx.objectStore(STORES.frames);
    const req = objects.get(key);
    let result: "accepted" | "replay" | undefined;
    req.onsuccess = () => {
      const existing = req.result as FrameBootTrack | undefined;
      if (!existing) return;
      result = n <= existing.lastN ? "replay" : "accepted";
      if (result === "accepted") objects.put({ ...existing, lastN: n, lastAt: Math.max(existing.lastAt, at) }, key);
    };
    tx.oncomplete = () => resolve(result);
    tx.onerror = () => reject(tx.error ?? new Error("IndexedDB update failed"));
    tx.onabort = () => reject(tx.error ?? new Error("IndexedDB update aborted"));
  });
}

function txDelete(db: IDBDatabase, store: string, key: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, "readwrite");
    tx.objectStore(store).delete(key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error("IndexedDB delete failed"));
  });
}

/**
 * Browser IndexedDB-backed `WebLocalStore` implementing Bosun's `ProjectionStore`,
 * `CachedStoreBridge`, `IdentitySettingsStore` (`acceptFrame` replay window + settings),
 * and durable `CommandOutboxStore`. Automatically falls back to `MemoryLocalStore`
 * when running outside a browser with IndexedDB (e.g. Vitest/Bun tests).
 */
export class IndexedDbLocalStore implements WebLocalStore {
  private readonly dbName: string;
  private dbPromise: Promise<IDBDatabase> | null = null;
  private readonly fallback: MemoryLocalStore | null;

  constructor(dbName = LOCAL_DB_NAME) {
    this.dbName = dbName;
    this.fallback = typeof indexedDB !== "undefined" ? null : new MemoryLocalStore();
  }

  private async db(): Promise<IDBDatabase> {
    if (!this.dbPromise) this.dbPromise = openStoreDb(this.dbName);
    return this.dbPromise;
  }

  async getSetting(account: string | null, key: string): Promise<unknown> {
    if (this.fallback) return this.fallback.getSetting(account, key);
    const db = await this.db();
    const result = await txGet<unknown>(db, STORES.settings, settingCompositeKey(account, key));
    return result === undefined ? null : result;
  }

  async setSetting(account: string | null, key: string, value: unknown): Promise<void> {
    if (this.fallback) return this.fallback.setSetting(account, key, value);
    const db = await this.db();
    const composite = settingCompositeKey(account, key);
    if (value === null || value === undefined) {
      await txDelete(db, STORES.settings, composite);
    } else {
      await txPut(db, STORES.settings, composite, value);
    }
  }

  async updateSetting(account: string | null, key: string, update: (prev: unknown) => unknown): Promise<void> {
    if (this.fallback) return this.fallback.updateSetting(account, key, update);
    const db = await this.db();
    await txUpdate<unknown>(db, STORES.settings, settingCompositeKey(account, key), prev => update(prev ?? null));
  }

  async acceptFrame(
    thread: string,
    author: string,
    boot: string,
    n: number,
    at: number,
    now: number,
  ): Promise<"accepted" | "stale_frame" | "replay" | "too_many_boots"> {
    if (this.fallback) return this.fallback.acceptFrame(thread, author, boot, n, at, now);
    if (!Number.isSafeInteger(n) || n < 0) return "replay";
    if (at < now - FRAME_FRESHNESS_MS || at > now + FRAME_FUTURE_MS) return "stale_frame";

    const db = await this.db();
    const key = frameCompositeKey(thread, author, boot);
    const known = await raiseFrameMark(db, key, n, at);
    if (known) return known;

    const allFrames = await txGetAll<FrameBootTrack>(db, STORES.frames);
    let activeBoots = 0;
    for (const track of allFrames) {
      if (track.thread === thread && track.author === author) {
        if (track.lastAt < now - FRAME_FRESHNESS_MS) {
          await txDelete(db, STORES.frames, frameCompositeKey(track.thread, track.author, track.boot));
        } else {
          activeBoots++;
        }
      }
    }
    if (activeBoots >= FRAME_BOOT_LIMIT) return "too_many_boots";
    await txPut(db, STORES.frames, key, { thread, author, boot, lastN: n, lastAt: at });
    return "accepted";
  }

  async applyProjection(batch: ProjectionBatch): Promise<void> {
    if (this.fallback) return this.fallback.applyProjection(batch);
    const db = await this.db();
    for (const incoming of batch.threads ?? []) {
      const prev = await txGet<StoredThreadHeader>(db, STORES.threads, incoming.id);
      const next = prev && incoming.preserveLocalFlags
        ? { ...incoming, unread: prev.unread, pinned: prev.pinned, archived: prev.archived }
        : { ...incoming };
      await txPut(db, STORES.threads, incoming.id, next);
    }
    for (const row of batch.records ?? []) {
      const key = recordCompositeKey(row.threadId, row.itemId);
      await txUpdate<StoredTimelineRow>(db, STORES.records, key, prev => mergeTimelineRow(prev, row));
    }
    for (const cursor of batch.cursors ?? []) {
      await txUpdate<StoredCursor>(db, STORES.cursors, cursor.threadId, prev => mergeCursor(prev, cursor));
    }
  }

  private async sortedThreadRows(threadId: string): Promise<StoredTimelineRow[]> {
    const db = await this.db();
    const all = await txGetAll<StoredTimelineRow>(db, STORES.records);
    return all.filter(r => r.threadId === threadId).sort(compareTimelinePos);
  }

  async threadState(threadId: string) {
    if (this.fallback) return this.fallback.threadState(threadId);
    const db = await this.db();
    const [header, cursor, records] = await Promise.all([
      txGet<StoredThreadHeader>(db, STORES.threads, threadId),
      txGet<StoredCursor>(db, STORES.cursors, threadId),
      this.sortedThreadRows(threadId),
    ]);
    return { header: header ?? null, cursor: cursor ?? null, records };
  }

  async listThreads(): Promise<StoredThreadHeader[]> {
    if (this.fallback) return this.fallback.listThreads();
    const db = await this.db();
    return txGetAll<StoredThreadHeader>(db, STORES.threads);
  }

  async getThread(id: string): Promise<StoredThreadHeader | null> {
    if (this.fallback) return this.fallback.getThread(id);
    const db = await this.db();
    return (await txGet<StoredThreadHeader>(db, STORES.threads, id)) ?? null;
  }

  async timeline(id: string, before: TimelinePosition | null, limit: number): Promise<StoredTimelineRow[]> {
    if (this.fallback) return this.fallback.timeline(id, before, limit);
    let rows = await this.sortedThreadRows(id);
    if (before) rows = rows.filter(r => compareTimelinePos(r, before) < 0);
    return rows.reverse().slice(0, Math.max(0, limit));
  }

  async timelineAfter(id: string, after: TimelinePosition, limit: number): Promise<StoredTimelineRow[]> {
    if (this.fallback) return this.fallback.timelineAfter(id, after, limit);
    const rows = (await this.sortedThreadRows(id)).filter(r => compareTimelinePos(r, after) > 0);
    return rows.slice(0, Math.max(0, limit));
  }

  async timelineAround(id: string, itemId: string, limit: number) {
    if (this.fallback) return this.fallback.timelineAround(id, itemId, limit);
    const rows = await this.sortedThreadRows(id);
    const idx = rows.findIndex(r => r.itemId === itemId);
    if (idx < 0) return null;
    const half = Math.max(0, limit);
    return {
      item: rows[idx]!,
      older: rows.slice(Math.max(0, idx - half), idx).reverse(),
      newer: rows.slice(idx + 1, idx + 1 + half),
    };
  }

  async search(query: string, limit: number, includeArchived = false): Promise<StoredTimelineRow[]> {
    if (this.fallback) return this.fallback.search(query, limit, includeArchived);
    const needle = query.trim().toLowerCase();
    if (!needle) return [];
    const db = await this.db();
    const [threads, records] = await Promise.all([
      txGetAll<StoredThreadHeader>(db, STORES.threads),
      txGetAll<StoredTimelineRow>(db, STORES.records),
    ]);
    const archivedIds = new Set(threads.filter(t => t.archived).map(t => t.id));
    const matches: StoredTimelineRow[] = [];
    for (const row of records) {
      if (!includeArchived && archivedIds.has(row.threadId)) continue;
      const hay = (row.searchable ?? JSON.stringify(row.item)).toLowerCase();
      if (hay.includes(needle)) {
        matches.push(row);
        if (matches.length >= limit) break;
      }
    }
    return matches;
  }

  async searchThread(id: string, query: string, limit: number): Promise<StoredTimelineRow[]> {
    if (this.fallback) return this.fallback.searchThread(id, query, limit);
    const needle = query.trim().toLowerCase();
    if (!needle) return [];
    const rows = (await this.sortedThreadRows(id)).reverse();
    const matches: StoredTimelineRow[] = [];
    for (const row of rows) {
      const hay = (row.searchable ?? JSON.stringify(row.item)).toLowerCase();
      if (hay.includes(needle)) {
        matches.push(row);
        if (matches.length >= limit) break;
      }
    }
    return matches;
  }

  async enqueue(command: Omit<OutboxCommand, "attempts" | "status">): Promise<OutboxCommand> {
    if (this.fallback) return this.fallback.enqueue(command);
    const db = await this.db();
    const entry: OutboxCommand = { ...command, attempts: 0, status: "pending" };
    await txPut(db, STORES.outbox, entry.id, entry);
    return entry;
  }

  async pendingCommands(): Promise<OutboxCommand[]> {
    if (this.fallback) return this.fallback.pendingCommands();
    const db = await this.db();
    const all = await txGetAll<OutboxCommand>(db, STORES.outbox);
    return all.filter(cmd => cmd.status === "pending").sort((a, b) => a.createdAt - b.createdAt);
  }

  async acknowledge(commandId: string): Promise<void> {
    if (this.fallback) return this.fallback.acknowledge(commandId);
    const db = await this.db();
    await txDelete(db, STORES.outbox, commandId);
  }

  async markFailed(commandId: string, error: string): Promise<void> {
    if (this.fallback) return this.fallback.markFailed(commandId, error);
    const db = await this.db();
    const existing = await txGet<OutboxCommand>(db, STORES.outbox, commandId);
    if (!existing) return;
    await txPut(db, STORES.outbox, commandId, {
      ...existing,
      attempts: existing.attempts + 1,
      status: "failed",
      lastError: error,
    });
  }

  async frameMarks(): Promise<Map<string, number>> {
    if (this.fallback) return this.fallback.frameMarks();
    return frameMarksOf(await txGetAll<FrameBootTrack>(await this.db(), STORES.frames));
  }

  async removeThreads(threadIds: readonly string[]): Promise<void> {
    if (this.fallback) return this.fallback.removeThreads(threadIds);
    const db = await this.db();
    const ids = new Set(threadIds);
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction([STORES.threads, STORES.cursors, STORES.records, STORES.outbox, STORES.frames], "readwrite");
      for (const id of ids) {
        tx.objectStore(STORES.threads).delete(id);
        tx.objectStore(STORES.cursors).delete(id);
      }
      for (const store of [STORES.records, STORES.outbox, STORES.frames]) {
        const req = tx.objectStore(store).openCursor();
        req.onsuccess = () => {
          const cursor = req.result;
          if (!cursor) return;
          const row = cursor.value as { threadId?: string; thread?: string };
          if (ids.has(row.threadId ?? row.thread ?? "")) cursor.delete();
          cursor.continue();
        };
      }
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error("IndexedDB delete failed"));
      tx.onabort = () => reject(tx.error ?? new Error("IndexedDB delete aborted"));
    });
  }

  async clearAll(): Promise<void> {
    if (this.fallback) return this.fallback.clearAll();
    const db = await this.db();
    await Promise.all(
      Object.values(STORES).map(
        store =>
          new Promise<void>((resolve, reject) => {
            const tx = db.transaction(store, "readwrite");
            tx.objectStore(store).clear();
            tx.oncomplete = () => resolve();
            tx.onerror = () => reject(tx.error ?? new Error("IndexedDB clear failed"));
          }),
      ),
    );
  }
}
