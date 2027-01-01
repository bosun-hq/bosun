import { useCallback, useEffect, useReducer, useRef } from "react";
import { type ArtifactItem, type BosunDataSource, noteArtifactTiming, type ThreadId } from "@bosun/client-core";

export interface ArtifactLoadState {
  loading: boolean;
  error: string | null;
  /** The failure was the connection, and the preview loads by itself when that is back. */
  waiting: boolean;
  /** Changes each time the connection comes back. */
  recovery: number;
}

interface Load {
  version: number;
  loading: boolean;
  error?: { code?: string; message: string };
  /** The recovery that this load was already repeated for. */
  repeatedIn?: number;
}

const keyOf = (threadId: ThreadId, artifactId: string) => `${threadId}:${artifactId}`;
const hasContent = (item: ArtifactItem | undefined) => Boolean(item?.previewHtml || item?.previewText);
const codeOf = (err: unknown) => {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : undefined;
};

/** Notes the time until the browser painted the content. A hidden page does not paint. */
function notePainted(started: number, trigger: "person" | "automatic") {
  if (document.hidden) return;
  requestAnimationFrame(() => setTimeout(() => noteArtifactTiming("bosun:artifact-open", performance.now() - started, { trigger }), 0));
}

/**
 * Loads the content of artifacts and keeps why it failed. A preview on the screen calls `show` whenever something
 * changed for it, and `show` decides if there is anything to ask for: a version that was not asked for yet, or one
 * that failed with `disconnected` before the connection came back. Every other failure waits for the person.
 */
export function useArtifactLoads(source: BosunDataSource | null) {
  const loads = useRef(new Map<string, Load>());
  const owner = useRef(source);
  if (owner.current !== source) {
    // Before the previews render: what one account was asked for says nothing about another.
    owner.current = source;
    loads.current = new Map();
  }
  const [, redraw] = useReducer((n: number) => n + 1, 0);
  /** Counts how often the connection came back. Events repeat the same state, so only a change counts. */
  const recoveries = useRef(0);

  useEffect(() => {
    if (!source) return;
    let connected = source.connection() === "connected";
    return source.subscribe(event => {
      if (event.type !== "connection") return;
      const now = source.connection() === "connected";
      if (now === connected) return;
      connected = now;
      if (now) recoveries.current += 1;
      redraw();
    });
  }, [source]);

  const request = useCallback((threadId: ThreadId, artifactId: string, automatic: boolean) => {
    if (!source?.loadArtifactPreview) return;
    const find = () => source.thread(threadId)?.items.find((i): i is ArtifactItem => i.kind === "artifact" && i.id === artifactId);
    const item = find();
    if (!item || item.state !== "active" || hasContent(item)) return;
    const key = keyOf(threadId, artifactId);
    const known = loads.current.get(key);
    const before = known?.version === item.version ? known : undefined;
    if (before?.loading) return;
    let repeatedIn = before?.repeatedIn;
    if (automatic && before) {
      // A connection that came back before the failure arrived announces nothing more, so this asks for the state.
      if (before.error?.code !== "disconnected" || source.connection() !== "connected" || repeatedIn === recoveries.current) return;
      repeatedIn = recoveries.current;
    }
    const load: Load = { version: item.version, loading: true, ...(repeatedIn === undefined ? {} : { repeatedIn }) };
    const mine = loads.current;
    const started = performance.now();
    mine.set(key, load);
    redraw();
    // An answer counts only while nothing took its place: a newer version, another thread or another account.
    const settle = (error?: Load["error"]) => {
      if (loads.current !== mine || mine.get(key) !== load) return;
      // The source may drop content later to make room. Then it is asked for again, as if for the first time.
      if (!error && hasContent(find())) {
        mine.delete(key);
        notePainted(started, automatic ? "automatic" : "person");
      } else mine.set(key, { ...load, loading: false, ...(error ? { error } : {}) });
      redraw();
    };
    void source.loadArtifactPreview(threadId, artifactId).then(() => settle(), (err: unknown) => {
      const code = codeOf(err);
      settle({ ...(code ? { code } : {}), message: err instanceof Error && err.message ? err.message : "无法加载产物内容，请稍后重试。" });
    });
  }, [source]);

  const load = useCallback((threadId: ThreadId, artifactId: string) => request(threadId, artifactId, false), [request]);
  const show = useCallback((threadId: ThreadId, artifactId: string) => request(threadId, artifactId, true), [request]);

  const clear = useCallback(() => {
    loads.current = new Map();
    redraw();
  }, []);

  const state = (threadId: ThreadId, item: ArtifactItem): ArtifactLoadState => {
    const known = loads.current.get(keyOf(threadId, item.id));
    const found = known?.version === item.version ? known : undefined;
    return {
      loading: found?.loading ?? false,
      error: found?.error?.message ?? null,
      waiting: found?.error?.code === "disconnected" && source?.connection() !== "connected",
      recovery: recoveries.current,
    };
  };

  return { load, show, clear, state };
}

export type ArtifactLoads = ReturnType<typeof useArtifactLoads>;
