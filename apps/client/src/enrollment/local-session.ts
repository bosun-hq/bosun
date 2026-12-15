// Native signed-out local session over same-host Unix domain socket (§11.15 / P3.C).
// Never opens a TCP port or contacts any remote relay/account server.
// Uses an isolated in-memory projection store + channel-namespaced `local-mode[:staging]:` keys
// so signed-out local mode NEVER writes `projection-account-v0`, `device-identity-v0`, or `threads`
// in the shared SQLite enrollment store (C1), completes full DeviceList + grant bootstrap over
// `local-relay.sock` (C2), and routes all blob PUT/GET over Unix socket with zero TCP calls (C2).
import {
  addEntry, buildGrant, committedAccountKey, createAccount, createDevice, deviceSigner,
  DeviceList, genesisEntry, isAccountId, isDeviceId, joinRequest, keyActiveEntry, keyCommit,
  keyEntry, newKey, openGrant, waitForPair, type DeviceEntry, type DeviceIdentity, type JoinRequest,
} from "@bosun/identity";
import { ProtocolError, type RecordBody } from "@bosun/protocol";
import type { ArtifactHostModule, ArtifactStorageStore } from "../data/artifacts";
import { LiveSession } from "../data/live-session";
import type { PdfRasterizer } from "../data/pdf-preview";
import type { InteractivePreviewPlatform } from "../data/preview-bridge";
import { searchable } from "../data/record-view";
import { ClientIdentity, type IdentitySettings } from "../identity";
import { loadDeviceKeys, type DeviceKeyStore, type KeySlot } from "../identity/device-keys";
import {
  createLocalSocketBlobFetch,
  LOCAL_RELAY_URL,
  LocalSocketWebSocket,
  type NativeLocalRelayBridge,
} from "../net/dual-path-socket";
import type { DeletionCommit, ProjectionStore } from "../data/record-projection";
import type { ChatSettingsBridge } from "../data/chatSettings";
import type { Position } from "../data/types";
import { localProjectRegistration } from "./local-project-registration";
import { absentLocalMachine, humanLocalFailure, localAttachmentProblem, type LocalAccountAttachment, type LocalChannel, type LocalMachinePort, type LocalMachineState, type LocalOnlySession, type OtherDataDirectory } from "./local-mode";

const FRAME_MAX_AGE_MS = 5 * 60_000;
const FRAME_MAX_FUTURE_MS = 60_000;
const FRAME_MAX_BOOTS = 16;
const NATIVE_START_TIMEOUT_MS = 45_000;

function channelPrefix(channel: LocalChannel): string {
  return channel === "staging" ? "local-mode:staging:" : "local-mode:";
}

export async function hasStoredLocalSession(store: Pick<ChatSettingsBridge, "getSetting">, channel: LocalChannel): Promise<boolean> {
  return await store.getSetting(null, `${channelPrefix(channel)}device-identity-v0`) !== null;
}

function namespacedSecureStore(
  base: { get(slot: string): Promise<string | null>; set(slot: string, value: string): Promise<void>; delete(slot: string): Promise<void> },
  prefix: string,
): DeviceKeyStore & { delete(slot: string): Promise<void> } {
  return {
    get: (slot: KeySlot) => base.get(`${prefix}${slot}`),
    set: (slot: KeySlot, value: string) => base.set(`${prefix}${slot}`, value),
    delete: (slot: string) => base.delete(`${prefix}${slot}`),
  };
}

type StoredLocalThread = {
  id: string;
  machineId: string;
  projectId: string | null;
  header: unknown;
  unread: number;
  pinned: boolean;
  archived: boolean;
};

type StoredLocalRecord = Position & {
  threadId: string;
  itemId: string;
  item: unknown;
  /** Only stored for non-RecordBody rows; RecordBody rows derive search text lazily to avoid duplicating message text in RAM. */
  searchable?: string;
};

type StoredLocalCursor = {
  epoch: number;
  seq: number;
  headHash: string | null;
  frameKey?: string | null;
};

export const DEFAULT_LOCAL_STORE_MAX_HOT_THREADS = 5;

export interface IsolatedLocalModeStoreOptions {
  /** Maximum hot threads retaining sorted row caches (and full record maps when `evictable` is true). Default: 5. */
  maxHotThreads?: number;
  /**
   * True only when a durable backing store or relay can re-sync evicted threads on demand.
   * When false (default in pure in-memory mode), full records are never discarded so unrecoverable data is never lost,
   * while duplicate `searchable` text copies and cold sorted caches are still eliminated.
   */
  evictable?: boolean;
  /** Invoked after a cold thread's in-RAM records and cursors are evicted (when `evictable: true`). */
  onEvictThread?: (threadId: string) => void;
}

export type IsolatedLocalModeStore = ProjectionStore & ChatSettingsBridge & IdentitySettings & {
  threadIds(): readonly string[];
  setActiveThread(threadId: string | null): void;
  hotRecordThreadCount(): number;
  sortedCacheCount(): number;
  recordCount(threadId: string): number;
};

function comparePos(a: Position & { itemId: string }, b: Position & { itemId: string }): number {
  return a.epoch - b.epoch || a.seq - b.seq || a.itemId.localeCompare(b.itemId);
}

function isRecordBodyLike(value: unknown): value is RecordBody {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const obj = value as Record<string, unknown>;
  return typeof obj.item === "string" && typeof obj.kind === "string" && typeof obj.status === "string" &&
    obj.data !== null && typeof obj.data === "object" && !Array.isArray(obj.data);
}

function rowSearchable(row: StoredLocalRecord): string {
  if (row.searchable !== undefined) return row.searchable;
  if (!isRecordBodyLike(row.item)) return "";
  try { return searchable(row.item); } catch { return ""; }
}

function patchSortedLocalRows(rows: StoredLocalRecord[], prev: StoredLocalRecord | undefined, next: StoredLocalRecord): void {
  if (prev) {
    let oldIdx = rows.length > 0 && rows[rows.length - 1]!.itemId === prev.itemId ? rows.length - 1 : -1;
    if (oldIdx < 0) {
      let lo = 0;
      let hi = rows.length - 1;
      while (lo <= hi) {
        const mid = (lo + hi) >>> 1;
        const diff = comparePos(rows[mid]!, prev);
        if (diff === 0) { oldIdx = mid; break; }
        if (diff < 0) lo = mid + 1;
        else hi = mid - 1;
      }
    }
    if (oldIdx >= 0) {
      if (comparePos(prev, next) === 0 || (oldIdx === rows.length - 1 && (rows.length <= 1 || comparePos(rows[rows.length - 2]!, next) < 0))) {
        rows[oldIdx] = next;
        return;
      }
      rows.splice(oldIdx, 1);
    }
  }
  if (rows.length === 0 || comparePos(rows[rows.length - 1]!, next) < 0) {
    rows.push(next);
    return;
  }
  let lo = 0;
  let hi = rows.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (comparePos(rows[mid]!, next) < 0) lo = mid + 1;
    else hi = mid;
  }
  rows.splice(lo, 0, next);
}

/**
 * Isolated local-mode `ProjectionStore & ChatSettingsBridge & IdentitySettings` (C1).
 * Keeps all threads, records, cursors, metadata proofs, replay counters, and tombstones strictly
 * out of the shared cloud SQLite tables (`threads`, `records`, `projection-account-v0`, `device-identity-v0`)
 * so signing into an existing cloud account never hits `different_account` and cloud `purgeAccount`
 * never wipes pre-login local threads or settings.
 */
export function createIsolatedLocalModeStore(
  baseSettings: Pick<ChatSettingsBridge, "getSetting" | "setSetting">,
  prefix: string,
  options?: IsolatedLocalModeStoreOptions,
): IsolatedLocalModeStore {
  const maxHotThreads = Math.max(1, options?.maxHotThreads ?? DEFAULT_LOCAL_STORE_MAX_HOT_THREADS);
  const evictable = options?.evictable === true;
  const onEvictThread = options?.onEvictThread;
  const threads = new Map<string, StoredLocalThread>();
  const records = new Map<string, Map<string, StoredLocalRecord>>();
  const sortedCache = new Map<string, StoredLocalRecord[]>();
  const hotRecordThreads = new Set<string>();
  const cursors = new Map<string, Map<number, StoredLocalCursor>>();
  const metaEnvelopes = new Map<string, Map<string, unknown>>();
  // In-memory metadata sync cursors & outbox (`meta.resume.v0:<thread>`): stays strictly in sync
  // with in-memory `cursors` and `metaEnvelopes` so restarts replay persisted `local_relay_meta`
  // from cursor 0 cleanly while live `readUpTo` / `workStatus` / `archived` / `pinned` / `title`
  // edits queue, flush to local-relay.db, and apply immediately.
  const metaSyncStates = new Map<string, { revision: number; json: string }>();
  const searchArchives = new Map<string, boolean>();
  const admittedReads = new Map<string, Set<string>>();
  const deletionCursors = new Map<string, number>();
  const tombstones = new Map<string, Map<string, { thread: string; digest: string; marker: unknown }>>();
  const frameCounters = new Map<string, Map<string, { counter: number; signedAt: number }>>();
  let frameWall = 0;
  let activeThreadId: string | null = null;

  const isDeletedThread = (threadId: string): boolean => {
    for (const set of tombstones.values()) {
      if (set.has(threadId)) return true;
    }
    return false;
  };

  const pruneSortedCache = (protectId?: string): void => {
    if (sortedCache.size <= maxHotThreads) return;
    for (const candidateId of [...sortedCache.keys()]) {
      if (sortedCache.size <= maxHotThreads) break;
      if (candidateId === protectId || candidateId === activeThreadId) continue;
      sortedCache.delete(candidateId);
    }
  };

  const evictColdRecords = (protectId?: string): void => {
    pruneSortedCache(protectId);
    if (!evictable || hotRecordThreads.size <= maxHotThreads) return;
    for (const candidateId of [...hotRecordThreads]) {
      if (hotRecordThreads.size <= maxHotThreads) break;
      if (candidateId === protectId || candidateId === activeThreadId) continue;
      hotRecordThreads.delete(candidateId);
      records.delete(candidateId);
      cursors.delete(candidateId);
      sortedCache.delete(candidateId);
      try { onEvictThread?.(candidateId); } catch { /* eviction observer is isolated */ }
    }
  };

  const touchRecordThread = (threadId: string): void => {
    if (!records.has(threadId)) return;
    hotRecordThreads.delete(threadId);
    hotRecordThreads.add(threadId);
    evictColdRecords(threadId);
  };

  const sortedThreadRows = (threadId: string, cacheResult = true): StoredLocalRecord[] => {
    const cached = sortedCache.get(threadId);
    if (cached) {
      sortedCache.delete(threadId);
      sortedCache.set(threadId, cached);
      return cached;
    }
    const map = records.get(threadId);
    if (!map || map.size === 0) return [];
    const sorted = [...map.values()].sort(comparePos);
    if (cacheResult) {
      sortedCache.set(threadId, sorted);
      pruneSortedCache(threadId);
    }
    return sorted;
  };

  return {
    threadIds: () => [...threads.keys()],
    setActiveThread: (threadId: string | null) => {
      activeThreadId = threadId;
      if (threadId) touchRecordThread(threadId);
      evictColdRecords(threadId ?? undefined);
    },
    hotRecordThreadCount: () => hotRecordThreads.size,
    sortedCacheCount: () => sortedCache.size,
    recordCount: (threadId: string) => records.get(threadId)?.size ?? 0,

    getSetting: (account, key) => {
      if (key.startsWith("meta.resume.v0:")) {
        const stored = metaSyncStates.get(`${account ?? ""}\0${key}`);
        return Promise.resolve(stored ? JSON.parse(stored.json) : null);
      }
      return baseSettings.getSetting(null, `${prefix}${key}`);
    },
    setSetting: (_account, key, value) => baseSettings.setSetting(null, `${prefix}${key}`, value),

    async acceptFrame(thread, author, boot, n, at, now) {
      if (isDeletedThread(thread)) return "stale_frame";
      frameWall = Math.max(frameWall, now);
      const earliest = frameWall - FRAME_MAX_AGE_MS;
      const scopeKey = `${thread}\0${author}`;
      let boots = frameCounters.get(scopeKey);
      if (boots) {
        for (const [b, entry] of [...boots.entries()]) {
          if (entry.signedAt < earliest) boots.delete(b);
        }
        if (boots.size === 0) {
          frameCounters.delete(scopeKey);
          boots = undefined;
        }
      }
      if (at < earliest || at - frameWall > FRAME_MAX_FUTURE_MS) return "stale_frame";
      if (!boots) {
        boots = new Map();
        frameCounters.set(scopeKey, boots);
      }
      const prev = boots.get(boot);
      if (prev && (n <= prev.counter || at < prev.signedAt)) return "replay";
      if (!prev && boots.size >= FRAME_MAX_BOOTS) return "too_many_boots";
      boots.set(boot, { counter: n, signedAt: at });
      return "accepted";
    },

    async listThreads() {
      return [...threads.values()].sort((a, b) =>
        Number(a.archived) - Number(b.archived)
        || Number(b.pinned) - Number(a.pinned)
        || a.id.localeCompare(b.id),
      );
    },

    async threadState(threadId, includeMetaProofs, metadataAccount) {
      const cMap = cursors.get(threadId);
      const cursorList = cMap
        ? [...cMap.values()].sort((a, b) => a.epoch - b.epoch)
        : [];
      const result: Record<string, unknown> = {
        cursors: cursorList,
        meta: [],
      };
      if (includeMetaProofs) {
        result.searchArchive = searchArchives.has(threadId) ? searchArchives.get(threadId) : null;
        result.metaEnvelopes = [...(metaEnvelopes.get(threadId)?.values() ?? [])];
        if (metadataAccount) {
          result.admittedReadProofs = [...(admittedReads.get(`${metadataAccount}\0${threadId}`) ?? [])];
        }
      }
      return result;
    },

    async applyProjection(batch) {
      if (batch.metaSync?.length) {
        const stagedRevisions = new Map<string, number>();
        for (const state of batch.metaSync) {
          const nextRevision = (state.value as { revision?: unknown } | null)?.revision;
          if (!state.account || !state.thread || isDeletedThread(state.thread)
              || !Number.isSafeInteger(state.revision) || state.revision < 0
              || nextRevision !== state.revision + 1) {
            throw new Error("Invalid metadata sync batch");
          }
          const mapKey = `${state.account}\0meta.resume.v0:${state.thread}`;
          const currentRevision = stagedRevisions.has(mapKey)
            ? stagedRevisions.get(mapKey)!
            : (metaSyncStates.get(mapKey)?.revision ?? 0);
          if (currentRevision !== state.revision) {
            throw new Error("Metadata sync revision conflict");
          }
          stagedRevisions.set(mapKey, state.revision + 1);
        }
      }
      if (batch.threads) {
        for (const t of batch.threads) {
          if (isDeletedThread(t.id)) continue;
          const prev = threads.get(t.id);
          threads.set(t.id, {
            id: t.id,
            machineId: t.machineId,
            projectId: t.projectId,
            header: t.header,
            unread: t.preserveLocalFlags && prev ? prev.unread : t.unread,
            pinned: t.preserveLocalFlags && prev ? prev.pinned : t.pinned,
            archived: t.preserveLocalFlags && prev ? prev.archived : t.archived,
          });
        }
      }
      if (batch.records) {
        const touchedThreads = new Set<string>();
        const bulk = batch.records.length > 16;
        for (const r of batch.records) {
          if (isDeletedThread(r.threadId)) continue;
          let map = records.get(r.threadId);
          if (!map) {
            map = new Map();
            records.set(r.threadId, map);
          }
          const prev = map.get(r.itemId);
          const stored: StoredLocalRecord = {
            threadId: r.threadId,
            itemId: r.itemId,
            epoch: r.epoch,
            seq: r.seq,
            ...(r.firstEpoch !== undefined && { firstEpoch: r.firstEpoch }),
            ...(r.firstSeq !== undefined && { firstSeq: r.firstSeq }),
            ...(r.seedOrder !== undefined && { seedOrder: r.seedOrder }),
            item: r.item,
            // Derive search text lazily for RecordBody items to avoid retaining a duplicate copy of every message string.
            ...(!isRecordBodyLike(r.item) && typeof r.searchable === "string" && r.searchable.length > 0 && { searchable: r.searchable }),
          };
          map.set(r.itemId, stored);
          touchedThreads.add(r.threadId);
          const cached = sortedCache.get(r.threadId);
          if (cached) {
            if (bulk) sortedCache.delete(r.threadId);
            else patchSortedLocalRows(cached, prev, stored);
          }
        }
        for (const tid of touchedThreads) touchRecordThread(tid);
      }
      if (batch.cursors) {
        for (const c of batch.cursors) {
          if (isDeletedThread(c.threadId)) continue;
          let map = cursors.get(c.threadId);
          if (!map) {
            map = new Map();
            cursors.set(c.threadId, map);
          }
          map.set(c.epoch, {
            epoch: c.epoch,
            seq: c.seq,
            headHash: c.headHash,
            ...(c.frameKey !== undefined ? { frameKey: c.frameKey } : {}),
          });
        }
      }
      if (batch.metaSync?.length) {
        for (const state of batch.metaSync) {
          if (state.replaceProofs) metaEnvelopes.delete(state.thread);
        }
      }
      if (batch.metaEnvelopes) {
        for (const env of batch.metaEnvelopes) {
          if (isDeletedThread(env.thread)) continue;
          let map = metaEnvelopes.get(env.thread);
          if (!map) {
            map = new Map();
            metaEnvelopes.set(env.thread, map);
          }
          map.set(env.sig, env);
        }
      }
      if (batch.metaSync?.length) {
        for (const state of batch.metaSync) {
          const mapKey = `${state.account}\0meta.resume.v0:${state.thread}`;
          metaSyncStates.set(mapKey, {
            revision: state.revision + 1,
            json: JSON.stringify(state.value),
          });
        }
      }
      if (batch.metaReadAdmissions) {
        for (const adm of batch.metaReadAdmissions) {
          const key = `${adm.account}\0${adm.thread}`;
          let set = admittedReads.get(key);
          if (!set) {
            set = new Set();
            admittedReads.set(key, set);
          }
          for (const sig of adm.signatures) set.add(sig);
        }
      }
      if (batch.searchArchives) {
        for (const entry of batch.searchArchives) {
          if (entry.archived === null) searchArchives.delete(entry.thread);
          else searchArchives.set(entry.thread, entry.archived);
        }
      }
    },

    async timeline(id, before, limit) {
      touchRecordThread(id);
      const rows = sortedThreadRows(id);
      const filtered = before
        ? rows.filter((r) => comparePos(r, { ...before, itemId: before.itemId ?? "" }) < 0)
        : rows;
      const cap = Math.max(0, limit);
      return filtered.slice(Math.max(0, filtered.length - cap)).reverse();
    },

    async timelineAfter(id, after, limit) {
      touchRecordThread(id);
      const rows = sortedThreadRows(id);
      const filtered = rows.filter((r) => comparePos(r, { ...after, itemId: after.itemId ?? "" }) > 0);
      return filtered.slice(0, Math.max(0, limit));
    },

    async timelineAround(id, itemId, limit) {
      touchRecordThread(id);
      const rows = sortedThreadRows(id);
      const idx = rows.findIndex((r) => r.itemId === itemId);
      if (idx === -1) return null;
      const cap = Math.max(0, limit);
      return {
        item: rows[idx],
        older: rows.slice(Math.max(0, idx - cap), idx).reverse(),
        newer: rows.slice(idx + 1, idx + 1 + cap),
      };
    },

    async search(query, limit, includeArchived = false) {
      const needle = query.trim().toLowerCase();
      if (!needle) return [];
      const hits: StoredLocalRecord[] = [];
      for (const t of threads.values()) {
        if (!includeArchived && (t.archived || searchArchives.get(t.id) === true)) continue;
        // Pass cacheResult=false so cross-thread search never fills sortedCache with every cold thread.
        const rows = sortedThreadRows(t.id, false);
        for (let i = rows.length - 1; i >= 0; i--) {
          const row = rows[i]!;
          if (rowSearchable(row).toLowerCase().includes(needle)) {
            hits.push(row);
            if (hits.length >= limit) return hits;
          }
        }
      }
      return hits;
    },

    async searchThread(id, query, limit) {
      const needle = query.trim().toLowerCase();
      if (!needle) return [];
      const hits: StoredLocalRecord[] = [];
      const rows = sortedThreadRows(id);
      for (let i = rows.length - 1; i >= 0; i--) {
        const row = rows[i]!;
        if (rowSearchable(row).toLowerCase().includes(needle)) {
          hits.push(row);
          if (hits.length >= limit) return hits;
        }
      }
      return hits;
    },

    async threadDeletionState(account) {
      const set = tombstones.get(account);
      return {
        after: deletionCursors.get(account) ?? 0,
        tombstones: set ? [...set.values()].map((e) => ({ thread: e.thread, digest: e.digest })) : [],
      };
    },

    async commitThreadDeletions(account: string, commit: DeletionCommit) {
      let set = tombstones.get(account);
      if (!set) {
        set = new Map();
        tombstones.set(account, set);
      }
      for (const entry of commit.entries) {
        const thread = entry.marker.thread;
        set.set(thread, { thread, digest: entry.digest, marker: entry.marker });
        threads.delete(thread);
        records.delete(thread);
        sortedCache.delete(thread);
        hotRecordThreads.delete(thread);
        if (activeThreadId === thread) activeThreadId = null;
        cursors.delete(thread);
        metaEnvelopes.delete(thread);
        metaSyncStates.delete(`${account}\0meta.resume.v0:${thread}`);
        admittedReads.delete(`${account}\0${thread}`);
        searchArchives.delete(thread);
        for (const key of [...frameCounters.keys()]) {
          if (key.startsWith(`${thread}\0`)) frameCounters.delete(key);
        }
      }
      const cur = deletionCursors.get(account) ?? 0;
      if (commit.next > cur) deletionCursors.set(account, commit.next);
    },
  };
}

async function rpcOverLocalRelay<T extends Record<string, unknown>>(
  bridge: NativeLocalRelayBridge,
  request: Record<string, unknown>,
  timeoutMs = 2_000,
  socketPath?: string | null,
): Promise<T> {
  const id = await bridge.connectLocalRelay(socketPath ?? null);
  try {
    await bridge.send(id, JSON.stringify(request));
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const line = await bridge.receive(id);
      if (line !== null) return JSON.parse(line) as T;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error("local_relay_timeout");
  } finally {
    await bridge.close(id).catch(() => {});
  }
}

async function waitForLocalStartup(start: () => Promise<void>, signal: AbortSignal, timeoutMs: number): Promise<void> {
  signal.throwIfAborted();
  let cleanUp = () => {};
  const limit = new Promise<never>((_, reject) => {
    const onAbort = () => reject(signal.reason);
    const timer = setTimeout(() => reject(new Error("local_daemon_start_timeout")), timeoutMs);
    signal.addEventListener("abort", onAbort, { once: true });
    cleanUp = () => { clearTimeout(timer); signal.removeEventListener("abort", onAbort); };
  });
  try {
    await Promise.race([limit, Promise.resolve().then(() => {
      signal.throwIfAborted();
      return start();
    })]);
  } finally { cleanUp(); }
}

type UpgradeAction = "prepare" | "commit" | "detach";
type AttachedAccount = Pick<LocalAccountAttachment, "account" | "relay">;
type AttachmentReceipt = AttachedAccount & { detachPending?: true };

function attachedAccount(raw: unknown): AttachmentReceipt | null {
  if (raw === null) return null;
  if (typeof raw !== "string") throw new ProtocolError("invalid", "Invalid saved local account attachment");
  const value = JSON.parse(raw) as Partial<AttachmentReceipt> | null;
  if (!isAccountId(value?.account) || typeof value.relay !== "string") {
    throw new ProtocolError("invalid", "Invalid saved local account attachment");
  }
  return { account: value.account, relay: value.relay, ...(value.detachPending === true && { detachPending: true }) };
}

class LocalRelayUnavailable extends ProtocolError {
  constructor() { super("local_unavailable", "The verified local relay is unavailable"); }
}

async function withUpgradeSocket<T>(
  bridge: NativeLocalRelayBridge,
  socketPath: string | null,
  signal: AbortSignal,
  run: (id: number, request: (frame: object) => Promise<Record<string, unknown>>) => Promise<T>,
): Promise<T> {
  signal.throwIfAborted();
  const opening = Promise.resolve().then(() => bridge.connectLocalRelay(socketPath));
  const waitForSocket = async <T,>(io: Promise<T>): Promise<T> => {
    try { return await waitForPair(io, signal); }
    catch { signal.throwIfAborted(); throw new LocalRelayUnavailable(); }
  };
  let id: number;
  try { id = await waitForSocket(opening); }
  catch (error) {
    void opening.then(handle => bridge.close(handle)).catch(() => {});
    throw error;
  }
  try {
    return await run(id, async frame => {
      signal.throwIfAborted();
      await waitForSocket(bridge.send(id, JSON.stringify(frame)));
      for (;;) {
        signal.throwIfAborted();
        const line = await waitForSocket(bridge.receive(id));
        if (line !== null) {
          const result: unknown = JSON.parse(line);
          if (!result || typeof result !== "object" || Array.isArray(result)) {
            throw new ProtocolError("invalid", "Invalid local relay response");
          }
          return result as Record<string, unknown>;
        }
        await waitForPair(new Promise(resolve => setTimeout(resolve, 10)), signal);
      }
    });
  } finally {
    const closing = bridge.close(id).catch(() => {});
    if (!signal.aborted) await waitForPair(closing, signal).catch(() => {});
  }
}

function upgradeResult(
  result: Record<string, unknown>, action: UpgradeAction, account: string, daemonInstanceId: string,
): Record<string, unknown> {
  if (result.v === 0 && result.t === "error" && typeof result.code === "string") {
    throw new ProtocolError(result.code, "The daemon refused local account attachment");
  }
  if (result.v !== 0 || result.t !== "local_upgrade_account_result" || result.action !== action ||
      result.account !== account || result.daemonInstanceId !== daemonInstanceId) {
    throw new ProtocolError("invalid", "Unexpected local account attachment response");
  }
  return result;
}

export interface NativeLocalSessionDeps {
  bridge: NativeLocalRelayBridge & {
    start?(): Promise<void>;
    connectProjectAdd?(): Promise<number>;
    check?(id: number): Promise<void>;
    pickProjectDirectory?(): ReturnType<Parameters<typeof localProjectRegistration>[1]["pickProjectDirectory"]>;
  };
  secureStore: { get(slot: string): Promise<string | null>; set(slot: string, value: string): Promise<void>; delete(slot: string): Promise<void> };
  localStore: Pick<ChatSettingsBridge, "getSetting" | "setSetting"> & Partial<ProjectionStore & IdentitySettings> & {
    bindAccount?(account: string, legacy?: unknown): Promise<boolean>;
  };
  channel?: LocalChannel;
  /** False for a build packaged without a helper: the local daemon is never started or contacted. */
  bundledService?: boolean;
  /** Optional explicit `local-relay.sock` path (used in tests and channel-specific setups). */
  socketPath?: string | null;
  /** Overrides the native launch deadline in deterministic startup fixtures. */
  startupTimeoutMs?: number;
  rasterizePdf?: PdfRasterizer;
  previewPlatform?: InteractivePreviewPlatform;
  publishPlatform?: (vault: import("../data/artifact-publish").PublishVault, account: string, device: string) => NonNullable<ConstructorParameters<typeof LiveSession>[0]["publishPlatform"]>;
  artifactPlatform?: { host?: ArtifactHostModule & { close?(): void }; storage?: ArtifactStorageStore };
}

type DaemonProbeInfo = {
  device: string;
  version: string;
  daemonInstanceId: string;
  account: string | null;
  joinRequest?: JoinRequest;
  otherDataDirs: readonly OtherDataDirectory[];
};

function isJoinRequestObject(v: unknown, expectedDevice: string): v is JoinRequest {
  if (!v || typeof v !== "object" || Array.isArray(v)) return false;
  const o = v as Record<string, unknown>;
  return o.device === expectedDevice
    && o.role === "machine"
    && typeof o.sign === "string"
    && typeof o.box === "string"
    && typeof o.proof === "string";
}

export async function openNativeLocalSession(
  deps: NativeLocalSessionDeps,
  signal: AbortSignal,
): Promise<LocalOnlySession> {
  const channel: LocalChannel = deps.channel ?? "production";
  const prefix = channelPrefix(channel);
  const disabledKey = `${prefix}disabled-v1`;
  const selfGrantKey = `${prefix}self-grant-v1`;
  const attachedAccountKey = `${prefix}attached-account-v1`;
  const socketPath = deps.socketPath ?? null;
  const sec = namespacedSecureStore(deps.secureStore, prefix);
  const isolatedStore = createIsolatedLocalModeStore(deps.localStore, prefix);
  const listeners = new Set<(state: LocalMachineState) => void>();
  let state: LocalMachineState = { status: "starting", startedAt: Date.now(), otherDataDirs: [] };
  let activeInstanceId = "";
  let currentLive: LiveSession | null = null;
  let starting: Promise<LocalMachineState> | undefined;
  let reconciling: Promise<void> | undefined;
  let attaching: { target: AttachedAccount; abort: AbortController; done: Promise<void> } | undefined;
  let intendedAccount: LocalAccountAttachment | undefined;
  let disabling = false;
  let projectReg: ReturnType<typeof localProjectRegistration> | undefined;
  const sessionAbort = new AbortController();
  const onOuterAbort = () => sessionAbort.abort();
  if (signal.aborted) sessionAbort.abort();
  else signal.addEventListener("abort", onOuterAbort, { once: true });
  const activeSignal = sessionAbort.signal;

  const set = (next: LocalMachineState) => {
    state = next;
    for (const listener of listeners) listener(next);
    return next;
  };

  // Load or create the local-only client identity strictly inside the isolated local-mode
  // namespace without EVER calling deps.localStore.bindAccount or touching projection-account-v0.
  let identity = await ClientIdentity.loadProvisioned(
    { secureStore: sec, localStore: isolatedStore },
    LOCAL_RELAY_URL,
  );
  if (!identity) {
    const { keys: accountKeys } = createAccount();
    const client: DeviceIdentity = createDevice("client");
    const list = new DeviceList(accountKeys.account);
    const now = Date.now();
    list.append(genesisEntry(accountKeys, joinRequest(client, accountKeys.account), now));
    const k1 = newKey(accountKeys.account, { key: "k1", fromEpoch: 0 });
    list.append(keyEntry(list, deviceSigner(client), k1.key, keyCommit(k1.secret), now + 1));
    list.append(keyActiveEntry(list, deviceSigner(client), k1.key, now + 2));
    const committed = committedAccountKey(accountKeys.account, k1);
    const selfGrant = buildGrant(committed, { id: client.device, box: client.box.publicKey }, client, list);
    try {
      identity = await ClientIdentity.installFirstDevice(
        { secureStore: sec, localStore: isolatedStore },
        client,
        list,
        LOCAL_RELAY_URL,
      );
      await deps.localStore.setSetting(null, selfGrantKey, JSON.stringify(selfGrant));
    } finally {
      accountKeys.root.seed.fill(0);
      accountKeys.rbox.secretKey.fill(0);
      k1.secret.fill(0);
      committed.secret.fill(0);
      client.sign.seed.fill(0);
      client.box.secretKey.fill(0);
    }
  }

  const localAccount = identity.account;

  const parseProbe = (res: Record<string, unknown>): DaemonProbeInfo | null => {
    if (res.t !== "local_status_result" || typeof res.device !== "string" || !isDeviceId(res.device)) {
      return null;
    }
    const account = typeof res.account === "string" && isAccountId(res.account) ? res.account : null;
    const jr = isJoinRequestObject(res.joinRequest, res.device) ? res.joinRequest : undefined;
    return {
      device: res.device,
      version: typeof res.version === "string" ? res.version : "",
      daemonInstanceId: typeof res.daemonInstanceId === "string" ? res.daemonInstanceId : "",
      account,
      ...(jr ? { joinRequest: jr } : {}),
      otherDataDirs: Array.isArray(res.otherDataDirs) ? (res.otherDataDirs as OtherDataDirectory[]) : [],
    };
  };

  const readDaemon = async (timeoutMs: number): Promise<DaemonProbeInfo | null> => {
    try {
      const res = await rpcOverLocalRelay(
        deps.bridge,
        { v: 0, t: "local_status", account: localAccount },
        timeoutMs,
        socketPath,
      );
      return parseProbe(res);
    } catch {
      return null;
    }
  };

  const waitForDaemon = async (): Promise<DaemonProbeInfo> => {
    const deadline = Date.now() + 4_000;
    while (Date.now() < deadline) {
      activeSignal.throwIfAborted();
      const running = await readDaemon(800);
      if (running) return running;
      await waitForPair(new Promise(resolve => setTimeout(resolve, 120)), activeSignal);
    }
    throw new Error("本机服务启动超时，请重试");
  };

  const probeDaemon = async (): Promise<DaemonProbeInfo> => {
    activeSignal.throwIfAborted();
    if (channel === "staging") {
      // The native bridge verifies and activates this app's helper even when the old socket answers.
      const start = deps.bridge.start?.bind(deps.bridge);
      if (!start) throw new Error(humanLocalFailure("bundle_missing"));
      try {
        await waitForLocalStartup(start, activeSignal, deps.startupTimeoutMs ?? NATIVE_START_TIMEOUT_MS);
      } catch (error) {
        throw new Error(humanLocalFailure(error instanceof Error ? error.message : String(error)));
      }
    } else {
      // Production retains probe-first behavior.
      const running = await readDaemon(1_500);
      if (running) return running;
      if (deps.bridge.start) {
        activeSignal.throwIfAborted();
        await deps.bridge.start().catch((error) => {
          if (String(error).includes("requires macOS")) throw new Error("本机服务未运行，请启动后重试");
        });
      }
    }
    return waitForDaemon();
  };

  const bootstrapDaemonIfNeeded = async (info: DaemonProbeInfo): Promise<void> => {
    if (info.account !== null) {
      if (info.account !== localAccount) {
        throw new Error("本机服务已绑定其他账号");
      }
      return;
    }
    if (!info.joinRequest) {
      throw new Error("local_bootstrap_missing_join_request");
    }
    const rawSnapshot = await isolatedStore.getSetting(null, "device-identity-v0");
    if (typeof rawSnapshot !== "string") {
      throw new Error("local_bootstrap_missing_identity");
    }
    const snapshot = JSON.parse(rawSnapshot) as { entries?: DeviceEntry[] };
    if (!Array.isArray(snapshot.entries)) {
      throw new Error("local_bootstrap_invalid_identity");
    }
    const list = DeviceList.verify(snapshot.entries, { account: localAccount });
    const rawSelfGrant = await deps.localStore.getSetting(null, selfGrantKey);
    if (typeof rawSelfGrant !== "string") {
      throw new Error("local_bootstrap_missing_account_key");
    }
    const clientKeys = await loadDeviceKeys(sec, true);
    try {
      if (!list.get(info.device)) {
        list.append(addEntry(list, deviceSigner(clientKeys), info.joinRequest, Date.now()));
      }
      const daemonMember = list.requireActive(info.device, "machine");
      const k1 = openGrant(JSON.parse(rawSelfGrant), { list, reader: clientKeys });
      try {
        const grantToDaemon = buildGrant(k1, { id: info.device, box: daemonMember.box }, clientKeys, list);
        const grantToClient = buildGrant(k1, { id: clientKeys.device, box: clientKeys.box.publicKey }, clientKeys, list);
        const res = await rpcOverLocalRelay<{ t?: string; code?: string }>(
          deps.bridge,
          {
            v: 0,
            t: "local_bootstrap",
            account: localAccount,
            entries: [...list.entries],
            grants: [grantToDaemon, grantToClient],
          },
          2_500,
          socketPath,
        );
        if (res.t !== "local_bootstrap_ok") {
          throw new Error(`local_bootstrap_failed:${String(res.code ?? "unknown")}`);
        }
      } finally {
        k1.secret.fill(0);
      }
    } finally {
      clientKeys.sign.seed.fill(0);
      clientKeys.box.secretKey.fill(0);
    }
  };

  if (deps.bridge.connectProjectAdd && deps.bridge.check && deps.bridge.pickProjectDirectory) {
    projectReg = localProjectRegistration(identity, {
      connect: deps.bridge.connectProjectAdd,
      send: (id, frame) => deps.bridge.send(id, frame),
      receive: (id) => deps.bridge.receive(id),
      check: deps.bridge.check,
      close: (id) => deps.bridge.close(id),
      pickProjectDirectory: deps.bridge.pickProjectDirectory,
    });
  }

  const live = new LiveSession({
    identity,
    store: isolatedStore,
    ...(deps.rasterizePdf && { rasterizePdf: deps.rasterizePdf }),
    url: LOCAL_RELAY_URL,
    allowInsecureLoopback: true,
    ...(deps.publishPlatform && { publishPlatform: deps.publishPlatform(deps.secureStore, identity.account, identity.deviceId) }),
    blobFetch: createLocalSocketBlobFetch(deps.bridge, socketPath),
    ...(deps.previewPlatform && { previewPlatform: deps.previewPlatform }),
    ...(deps.artifactPlatform && { artifactPlatform: deps.artifactPlatform }),
    openSocket: (url) => new LocalSocketWebSocket(url, deps.bridge, {
      ...(socketPath !== null ? { socketPath } : {}),
      ...(activeInstanceId ? { expectedInstanceId: activeInstanceId } : {}),
    }) as unknown as WebSocket,
    onInstanceFenced: async () => {
      const info = await waitForDaemon();
      activeSignal.throwIfAborted();
      await bootstrapDaemonIfNeeded(info);
      if (!attaching) await reconcilePendingDetach();
      activeSignal.throwIfAborted();
      activeInstanceId = info.daemonInstanceId;
      set({
        status: "ready",
        device: info.device,
        version: info.version,
        channel,
        socketPath: socketPath ?? "",
        dataDir: "",
        daemonInstanceId: info.daemonInstanceId,
        mode: "local",
        otherDataDirs: info.otherDataDirs,
      });
    },
    ...(projectReg && { desktopProjectPicker: projectReg.picker }),
  });
  currentLive = live;

  const startReady = async (opts?: { explicitEnable?: boolean }): Promise<LocalMachineState> => {
    const isDisabled = await deps.localStore.getSetting(null, disabledKey) === true;
    if (isDisabled && !opts?.explicitEnable) {
      return set({ status: "disabled", otherDataDirs: [] });
    }
    if (opts?.explicitEnable) {
      await deps.localStore.setSetting(null, disabledKey, false).catch(() => {});
    }
    set({ status: "starting", startedAt: Date.now(), otherDataDirs: [] });
    try {
      const info = await probeDaemon();
      await bootstrapDaemonIfNeeded(info);
      await reconcilePendingDetach();
      activeInstanceId = info.daemonInstanceId;
      live.start();
      live.setRelayForeground(true);
      return set({
        status: "ready",
        device: info.device,
        version: info.version,
        channel,
        socketPath: socketPath ?? "",
        dataDir: "",
        daemonInstanceId: info.daemonInstanceId,
        mode: "local",
        otherDataDirs: info.otherDataDirs,
      });
    } catch (err) {
      const reason = err instanceof Error ? err.message : "本机服务暂时无法启动，请重试";
      return set({ status: "failed", reason, otherDataDirs: [] });
    }
  };

  const ensureReady = (opts?: { explicitEnable?: boolean }): Promise<LocalMachineState> => starting ??=
    startReady(opts).finally(() => { starting = undefined; });

  async function attach(target: LocalAccountAttachment, abort: AbortSignal): Promise<void> {
    const lifetime = AbortSignal.any([activeSignal, abort]);
    const ready = await waitForPair(starting ?? (state.status === "ready" ? Promise.resolve(state) : ensureReady()), lifetime);
    if (ready.status === "disabled") return;
    if (ready.status !== "ready") {
      throw new ProtocolError("local_unavailable", "The local daemon is not ready");
    }
    const signal = AbortSignal.any([lifetime, AbortSignal.timeout(60_000)]);
    const { account, relay } = target;
    if (reconciling) await waitForPair(reconciling, signal);
    const pending = await readAttachment(signal);
    if (pending && (pending.detachPending || pending.account !== account || pending.relay !== relay)) {
      await detachAccount(pending, signal);
    }
    // A takeover can replace the daemon that reported ready. Read the current
    // instance without starting another takeover, then bind both upgrade phases to it.
    const daemonInstanceId = await withUpgradeSocket(deps.bridge, socketPath, signal,
      (_id, request) => readLocalInstance(request));
    const control = { v: 0, t: "local_upgrade_account", account, relay, daemonInstanceId };
    await withUpgradeSocket(deps.bridge, socketPath, signal, async (id, request) => {
      const prepared = upgradeResult(await request({ ...control, action: "prepare" }), "prepare", account, daemonInstanceId);
      const { device, joinRequest } = prepared;
      if (!isDeviceId(device) || !isJoinRequestObject(joinRequest, device)) {
        throw new ProtocolError("invalid", "Invalid local machine join request");
      }
      const check = deps.bridge.check && ((signal: AbortSignal) => waitForPair(deps.bridge.check!(id), signal));
      const checkpoint = await target.enrollMachine(joinRequest, signal, check);
      signal.throwIfAborted();
      // A lost commit response may still mean the daemon attached. Keep this through an app restart.
      await deps.localStore.setSetting(null, attachedAccountKey, JSON.stringify({ account, relay }));
      signal.throwIfAborted();
      const committed = upgradeResult(await request({ ...control, action: "commit", checkpoint }), "commit", account, daemonInstanceId);
      if (committed.device !== device) throw new ProtocolError("wrong_device", "The attached local machine changed");
    });
  }

  function attachSignedInAccount(target: LocalAccountAttachment, signal: AbortSignal): Promise<void> {
    intendedAccount = target;
    if (disabling) return Promise.resolve();
    if (attaching) return attaching.done;
    const abort = new AbortController();
    const lifetime = AbortSignal.any([signal, abort.signal]);
    const reconnect = async () => {
      for (let attempt = 1; ; attempt++) {
        try { return await attach(target, lifetime); }
        catch (error) {
          lifetime.throwIfAborted();
          const timedOut = typeof error === "object" && error !== null && "name" in error && error.name === "TimeoutError";
          const syncPending = error instanceof ProtocolError && error.code === "list_behind";
          if (attempt >= 5 || (!(error instanceof LocalRelayUnavailable) && !timedOut && !syncPending)) throw error;
          await waitForPair(new Promise(resolve => setTimeout(resolve, attempt * 1000)), lifetime);
        }
      }
    };
    const done = reconnect().finally(() => { attaching = undefined; });
    attaching = { target, abort, done };
    return done;
  }

  async function pauseAttachment() {
    const running = attaching;
    running?.abort.abort();
    await running?.done.catch(() => {});
  }

  async function readLocalInstance(request: (frame: object) => Promise<Record<string, unknown>>): Promise<string> {
    const status = parseProbe(await request({ v: 0, t: "local_status", account: localAccount }));
    if (!status?.daemonInstanceId || status.account !== localAccount) {
      throw new ProtocolError("wrong_instance", "The local daemon does not serve this local identity");
    }
    return status.daemonInstanceId;
  }

  async function readAttachment(signal: AbortSignal) {
    return attachedAccount(await waitForPair(deps.localStore.getSetting(null, attachedAccountKey), signal));
  }

  async function detachAccount(target: AttachedAccount, abort: AbortSignal, offlineOk = false): Promise<void> {
    const deadline = AbortSignal.timeout(10_000);
    const signal = AbortSignal.any([activeSignal, abort, deadline]);
    const { account, relay } = target;
    const pending = await readAttachment(signal);
    if (pending?.account !== account || pending.relay !== relay) return;
    try {
      await withUpgradeSocket(deps.bridge, socketPath, signal, async (_id, request) => {
        const daemonInstanceId = await readLocalInstance(request);
        upgradeResult(await request({ v: 0, t: "local_upgrade_account", action: "detach", account, relay, daemonInstanceId }),
          "detach", account, daemonInstanceId);
      });
    } catch (error) {
      const timedOut = deadline.aborted && signal.reason === deadline.reason;
      if (!offlineOk || !(error instanceof LocalRelayUnavailable || timedOut)) throw error;
      // Keep the exact account binding if sign-out wins while the daemon is unreachable.
      await deps.localStore.setSetting(null, attachedAccountKey, JSON.stringify({ account, relay, detachPending: true }));
      return;
    }
    await deps.localStore.setSetting(null, attachedAccountKey, null);
  }

  function reconcilePendingDetach(): Promise<void> {
    return reconciling ??= (async () => {
      const pending = await readAttachment(activeSignal);
      if (pending?.detachPending) await detachAccount(pending, activeSignal);
    })().finally(() => { reconciling = undefined; });
  }

  async function detachSignedInAccount(target: LocalAccountAttachment, signal: AbortSignal): Promise<void> {
    intendedAccount = undefined;
    await pauseAttachment();
    await detachAccount(target, signal, true);
  }

  const localMachine: LocalMachinePort = {
    snapshot: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    ensureReady,
    async restart() {
      set({ status: "restarting", ...(state.status === "ready" ? { device: state.device, version: state.version } : {}), otherDataDirs: state.otherDataDirs });
      try {
        await rpcOverLocalRelay(deps.bridge, { v: 0, t: "local_shutdown", reason: "user_restart" }, 1_000, socketPath).catch(() => {});
      } catch { /* ignore if already stopped */ }
      return ensureReady({ explicitEnable: true });
    },
    async disable() {
      disabling = true;
      try {
        await pauseAttachment();
        await starting;
        const active = attachedAccount(await deps.localStore.getSetting(null, attachedAccountKey));
        if (active) await detachAccount(active, activeSignal);
        await deps.localStore.setSetting(null, disabledKey, true).catch(() => {});
        live.setRelayForeground(false);
        await rpcOverLocalRelay(deps.bridge, { v: 0, t: "local_shutdown", reason: "user_disable" }, 1_000, socketPath).catch(() => {});
        return set({ status: "disabled", otherDataDirs: state.otherDataDirs });
      } catch (error) {
        return set({ status: "failed", reason: `无法停用本机服务。${localAttachmentProblem(error)}`, otherDataDirs: state.otherDataDirs });
      } finally { disabling = false; }
    },
    async enable() {
      const ready = await ensureReady({ explicitEnable: true });
      if (ready.status === "ready" && intendedAccount) {
        try { await attachSignedInAccount(intendedAccount, activeSignal); }
        catch (error) {
          return set({ status: "failed", reason: `未能将这台 Mac 加入账号。${localAttachmentProblem(error)}`, otherDataDirs: state.otherDataDirs });
        }
      }
      return state;
    },
  };

  const session: LocalOnlySession = {
    kind: "local",
    source: live.source,
    localMachine,
    localThreadIds: () => isolatedStore.threadIds(),
    async readWriterAttachment({ account, relay, writer, reference }, abort) {
      if (activeSignal.aborted) return null;
      const signal = AbortSignal.any([activeSignal, abort]);
      if (starting) await waitForPair(starting, signal);
      if (state.status !== "ready" || state.device !== writer) return null;
      const ownsAttachment = async () => {
        const attached = await readAttachment(signal);
        return state.status === "ready" && state.device === writer &&
          attached?.account === account && attached.relay === relay && !attached.detachPending;
      };
      if (!await ownsAttachment()) {
        const pending = attaching;
        if (!pending || pending.target.account !== account || pending.target.relay !== relay) return null;
        await waitForPair(pending.done, signal);
        if (!await ownsAttachment()) return null;
      }
      const bytes = await live.readLocalAttachmentBlob(reference, signal);
      return await ownsAttachment() ? bytes : null;
    },
    attachSignedInAccount,
    detachSignedInAccount,
    close() {
      signal.removeEventListener("abort", onOuterAbort);
      sessionAbort.abort();
      deps.artifactPlatform?.host?.close?.();
      projectReg?.close();
      currentLive?.stop();
      currentLive = null;
      listeners.clear();
    },
  };
  if (deps.bundledService !== false) return session;
  // Without a helper there is no daemon to attach to the account.
  const { attachSignedInAccount: _attach, detachSignedInAccount: _detach, readWriterAttachment: _read, ...unserved } = session;
  return { ...unserved, localMachine: absentLocalMachine() };
}
