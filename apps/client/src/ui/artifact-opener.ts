// Where an artifact card or details row opens. Desktop shows artifacts in a right-panel split tab;
// iPhone registers a route opener pushing MobileRoute { kind: "artifact" }, mirroring github-opener.ts.
import type { ThreadId } from "../data/types";
import type { Store } from "../store";

export type ArtifactOpener = (threadId: ThreadId, artifactId: string) => boolean;

const openers = new WeakMap<Store, ArtifactOpener>();

/** Registers the window's artifact opener for a store; the returned function removes it. */
export function setArtifactOpener(store: Store, opener: ArtifactOpener): () => void {
  openers.set(store, opener);
  return () => { if (openers.get(store) === opener) openers.delete(store); };
}

/** Opens an artifact in the mobile stack if registered, otherwise in the desktop right split panel. */
export function openArtifact(store: Store, threadId: ThreadId, artifactId: string): boolean {
  if (openers.get(store)?.(threadId, artifactId)) return true;
  return store.openArtifact(artifactId, threadId);
}
