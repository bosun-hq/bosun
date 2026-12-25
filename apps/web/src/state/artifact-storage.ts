import { loadArtifactStorage, saveArtifactStorage, type AccountSettingsStore } from "@bosun/client-core";

const WRITE_MS = 400;

interface Scope {
  account: string;
  /** Without one, nothing outlives this page. */
  store: AccountSettingsStore | undefined;
  /** What the pages kept, by artifact. */
  kept: Map<string, Record<string, string>>;
  writes: Map<string, { timer: ReturnType<typeof setTimeout>; run: () => void }>;
}

const scopeOf = (account: string, store?: AccountSettingsStore): Scope => ({ account, store, kept: new Map(), writes: new Map() });
let scope = scopeOf("");

function flush(at: Scope): void {
  for (const { timer, run } of [...at.writes.values()]) {
    clearTimeout(timer);
    run();
  }
}

/** The pages of artifacts keep things for the account that is signed in. The result ends this, and leaves everything on the device. */
export function openArtifactStorage(account: string, store?: AccountSettingsStore): () => void {
  const at = scopeOf(account, store);
  scope = at;
  const leave = () => flush(at);
  window.addEventListener("pagehide", leave);
  return () => {
    window.removeEventListener("pagehide", leave);
    flush(at);
    if (scope === at) scope = scopeOf("");
  };
}

/** What an artifact's page kept, when that is known at once. */
export const keptNow = (artifact: string): Record<string, string> | undefined => scope.kept.get(artifact) ?? (scope.store ? undefined : {});

export async function loadKept(artifact: string): Promise<Record<string, string>> {
  const at = scope;
  const known = keptNow(artifact);
  if (known) return known;
  const stored = await loadArtifactStorage(at.store!, at.account, artifact).catch(() => ({}));
  if (!at.kept.has(artifact)) at.kept.set(artifact, stored);
  return at.kept.get(artifact)!;
}

/** `tell` hears when it could not be written, or when other artifacts had to make room. */
export function keep(artifact: string, values: Record<string, string>, tell: (notice: string) => void): void {
  const at = scope;
  at.kept.set(artifact, values);
  const { store } = at;
  if (!store) return;
  const earlier = at.writes.get(artifact);
  if (earlier) clearTimeout(earlier.timer);
  const run = () => {
    at.writes.delete(artifact);
    void saveArtifactStorage(store, at.account, artifact, at.kept.get(artifact) ?? {}, Date.now()).then(
      dropped => {
        for (const id of dropped) at.kept.delete(id);
        if (dropped.length > 0) tell(`本地存储超出 20 MiB 预算，已清理 ${dropped.length} 个较早产物的缓存状态`);
      },
      () => tell("产物本地状态保存失败"),
    );
  };
  at.writes.set(artifact, { timer: setTimeout(run, WRITE_MS), run });
}

export const forgetKept = (artifact: string): void => {
  if (Object.keys(scope.kept.get(artifact) ?? { unknown: "" }).length > 0) keep(artifact, {}, () => {});
};
