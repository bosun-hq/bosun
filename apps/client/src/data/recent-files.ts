// Shared device-local store for recently `@`-mentioned project files.
// Pure TypeScript with no UI framework imports so both `bun test` and the NSH client share one implementation.
// Awaits the initial `getItem` read before persisting writes (preventing startup or split-pane overwrites)
// and clears in-memory + persisted state on account sign-out.
import {
  parseRecentFilesMap,
  RECENT_FILES_KEY,
  recordRecentFileInMap,
} from "./composer-menu";

export type RecentFilesStorage = {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
  removeItem?(key: string): Promise<void>;
};

export type RecentFilesStore = {
  /** Current in-memory snapshot; triggers initial load from storage on first use. */
  snapshot(): Record<string, string[]>;
  /** Subscribes to snapshot changes; triggers initial load if needed. Returns unsubscribe. */
  subscribe(listener: (map: Record<string, string[]>) => void): () => void;
  /** Records a recently mentioned path. Awaits initial load before writing so persisted scopes are never overwritten. */
  record(scopeKey: string, relPath: string): Promise<void>;
  /** Clears all device-local recent files in memory and persisted storage (called on account sign-out). */
  clear(): Promise<void>;
  /** Resolves once the initial load and all queued writes/clears have settled. */
  ready(): Promise<void>;
};

const registeredStores = new Set<RecentFilesStore>();

/** Registers a store so `clearAllRecentFiles()` wipes it on account sign-out. Returns unregister. */
export function registerRecentFilesStore(store: RecentFilesStore): () => void {
  registeredStores.add(store);
  return () => { registeredStores.delete(store); };
}

/** Clears every registered recent-files store (called during account sign-out / wipe). */
export async function clearAllRecentFiles(): Promise<void> {
  await Promise.allSettled([...registeredStores].map((store) => store.clear()));
}

export function createRecentFilesStore(storage: RecentFilesStorage): RecentFilesStore {
  let current: Record<string, string[]> = parseRecentFilesMap(null);
  let loaded = false;
  let loading: Promise<void> | null = null;
  let generation = 0;
  let pendingRecords: { scopeKey: string; relPath: string; gen: number }[] = [];
  let queue: Promise<void> = Promise.resolve();
  const listeners = new Set<(map: Record<string, string[]>) => void>();

  const notify = () => {
    for (const listener of listeners) listener(current);
  };

  const ensureLoaded = (): Promise<void> => {
    if (loaded) return Promise.resolve();
    if (loading) return loading;
    const gen = generation;
    const loadOp = storage.getItem(RECENT_FILES_KEY)
      .then((raw) => {
        if (gen !== generation) return;
        let merged = parseRecentFilesMap(raw);
        for (const entry of pendingRecords) {
          if (entry.gen === gen) merged = recordRecentFileInMap(merged, entry.scopeKey, entry.relPath);
        }
        pendingRecords = [];
        current = merged;
        loaded = true;
        notify();
      })
      .catch(() => {
        if (gen === generation) {
          loaded = true;
          pendingRecords = [];
        }
      })
      .finally(() => {
        if (loading === loadOp) loading = null;
      });
    loading = loadOp;
    return loadOp;
  };

  return {
    snapshot() {
      void ensureLoaded();
      return current;
    },
    subscribe(listener) {
      listeners.add(listener);
      void ensureLoaded();
      return () => { listeners.delete(listener); };
    },
    record(scopeKey, relPath) {
      const optimistic = recordRecentFileInMap(current, scopeKey, relPath);
      if (optimistic === current) return Promise.resolve();
      const gen = generation;
      current = optimistic;
      notify();
      if (!loaded) {
        pendingRecords.push({ scopeKey, relPath, gen });
        void ensureLoaded();
      }
      const op = queue.catch(() => {}).then(async () => {
        await ensureLoaded();
        if (gen !== generation) return;
        await storage.setItem(RECENT_FILES_KEY, JSON.stringify(current));
      });
      queue = op.catch(() => {});
      return op;
    },
    clear() {
      generation++;
      loaded = true;
      loading = null;
      pendingRecords = [];
      current = parseRecentFilesMap(null);
      notify();
      const op = queue.catch(() => {}).then(async () => {
        if (storage.removeItem) await storage.removeItem(RECENT_FILES_KEY);
        else await storage.setItem(RECENT_FILES_KEY, "{}");
      });
      queue = op.catch(() => {});
      return op;
    },
    async ready() {
      await ensureLoaded();
      await queue;
    },
  };
}
