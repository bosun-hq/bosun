import { artifactHost } from "bosun/artifact-host";
import { localStore } from "bosun/local-store";
import type { ArtifactHostModule, ArtifactStorageStore } from "../data/artifacts";

/** Native loopback artifact host backed by `ext/artifact-host` (`127.0.0.1` path-token isolated server). */
export const nativeArtifactHost: ArtifactHostModule = {
  available: () => artifactHost.available(),
  writeCache: (account, artifactId, version, sha256B64u, bytes) =>
    artifactHost.writeCache(
      account,
      artifactId,
      version,
      sha256B64u,
      bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes),
    ),
  clearCache: (account) => {
    artifactHost.clearCache(account ?? null);
  },
  deleteCacheEntry: (account, artifactId) => {
    artifactHost.deleteCacheEntry(account, artifactId);
  },
  start: (options) =>
    artifactHost.start(options) as ReturnType<ArtifactHostModule["start"]>,
  updateTheme: (id, themeCss, colorScheme) => {
    artifactHost.updateTheme(id, themeCss, colorScheme);
  },
  updateStorageSeed: (id, storageSeedJson) => {
    artifactHost.updateStorageSeed(id, storageSeedJson);
  },
  stop: (id) => {
    artifactHost.stop(id);
  },
};

/**
 * Wraps the native artifact host in an enrollment-scoped fence so sign-out immediately stops
 * every active loopback server and prevents late writes/starts after the session closes.
 */
export function createFencedArtifactHost(): ArtifactHostModule & { close(): void } {
  let closed = false;
  const activeIds = new Set<number>();

  return {
    available: () => !closed && nativeArtifactHost.available(),
    writeCache: (account, artifactId, version, sha256B64u, bytes) => {
      if (closed) throw new Error("Artifact host closed");
      return nativeArtifactHost.writeCache(account, artifactId, version, sha256B64u, bytes);
    },
    clearCache: (account) => {
      nativeArtifactHost.clearCache(account ?? null);
    },
    deleteCacheEntry: (account, artifactId) => {
      nativeArtifactHost.deleteCacheEntry?.(account, artifactId);
    },
    start: (options) => {
      if (closed) throw new Error("Artifact host closed");
      const started = nativeArtifactHost.start(options);
      activeIds.add(started.id);
      return started;
    },
    updateTheme: (id, themeCss, colorScheme) => {
      if (closed || !activeIds.has(id)) return;
      nativeArtifactHost.updateTheme(id, themeCss, colorScheme);
    },
    updateStorageSeed: (id, storageSeedJson) => {
      if (closed || !activeIds.has(id)) return;
      nativeArtifactHost.updateStorageSeed?.(id, storageSeedJson);
    },
    stop: (id) => {
      activeIds.delete(id);
      nativeArtifactHost.stop(id);
    },
    close: () => {
      closed = true;
      for (const id of [...activeIds]) {
        activeIds.delete(id);
        try {
          nativeArtifactHost.stop(id);
        } catch {
          // Best-effort shutdown.
        }
      }
    },
  };
}

export function nativeArtifactHostAvailable(): boolean {
  return artifactHost.available();
}

type LocalStoreArtifactMethods = Pick<
  typeof localStore,
  "getArtifactStorage" | "setArtifactStorage" | "deleteArtifactStorage"
>;

/** Creates an enrollment-fenced artifact storage adapter backed by the guarded `localStore`. */
export function createNativeArtifactStorage(store: LocalStoreArtifactMethods): ArtifactStorageStore {
  return {
    getArtifactStorage: async (account, artifactId, now) => {
      const raw = (await store.getArtifactStorage(account, artifactId, now)) as {
        local?: Record<string, string>;
        session?: Record<string, string>;
      };
      return {
        local: raw?.local ?? {},
        session: raw?.session ?? {},
      };
    },
    setArtifactStorage: async (account, artifactId, area, dataJson, now) => {
      const raw = (await store.setArtifactStorage(account, artifactId, area, dataJson, now)) as {
        evicted?: string[];
        bytes?: number;
      };
      return {
        evicted: Array.isArray(raw?.evicted) ? raw.evicted : [],
        bytes: typeof raw?.bytes === "number" ? raw.bytes : 0,
      };
    },
    deleteArtifactStorage: (account, artifactId) =>
      store.deleteArtifactStorage(account, artifactId),
  };
}

/** Unfenced default storage adapter (prefer `createNativeArtifactStorage(guardedStore)` inside enrollments). */
export const nativeArtifactStorage: ArtifactStorageStore = createNativeArtifactStorage(localStore);
