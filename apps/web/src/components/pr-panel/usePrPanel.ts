import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";
import { github, type BosunDataSource, type ThreadId } from "@bosun/client-core";

export type Remember = <T>(key: string, initial: T) => [T, (value: T) => void];

/** What a view of the panel gets. A view reads its sections here and never asks the machine itself. */
export interface PrPanelContext {
  target: github.GitHubTarget;
  view: github.PanelView;
  section: <S extends github.GitHubSection>(section: S) => github.SectionView<S>;
  /** Reads the first page of a section that its tab does not list, such as a file's changes. */
  show: (section: github.GitHubSection) => Promise<void>;
  more: (section: github.GitHubSection) => Promise<void>;
  retry: (section: github.GitHubSection) => Promise<void>;
  /** The machine can read sections now. */
  canRead: boolean;
  refreshing: boolean;
  /** What is shown is a read of this moment, and not a saved one. */
  fresh: boolean;
  tab: github.PanelTab;
  openTab: (tab: github.PanelTab) => void;
  refresh: () => Promise<void>;
  /** A value that a view keeps while the panel is open, also when another tab shows. */
  remember: Remember;
}

/** Reads one pull request or issue while the panel shows it. The caller gives the component a new `key` for another target. */
export function usePrPanel(source: BosunDataSource, threadId: ThreadId, target: github.GitHubTarget, first: github.PanelTab = "summary"): PrPanelContext {
  const [, changed] = useReducer((count: number) => count + 1, 0);
  const [tab, setTab] = useState<github.PanelTab>(github.PANEL_TABS[target.kind].includes(first) ? first : "summary");
  const [failed, setFailed] = useState(false);
  const session = useRef<github.PrPanelSession>(null);
  const memory = useRef(new Map<string, unknown>());
  const { kind, repo, number } = target;
  const latestTab = useRef(tab);
  latestTab.current = tab;
  const previews = source.githubPreviews;

  useEffect(() => {
    setFailed(false);
    if (!previews) return;
    let open: github.PrPanelSession;
    try {
      open = new github.PrPanelSession({
        source: previews, thread: threadId, target: { kind, repo, number },
        wants: () => github.wantsFor(kind, latestTab.current), onChange: changed,
      });
    } catch {
      setFailed(true);
      return;
    }
    session.current = open;
    changed();
    const wake = () => { if (document.visibilityState === "visible") open.activate("focus"); };
    window.addEventListener("focus", wake);
    document.addEventListener("visibilitychange", wake);
    const reach = () => {
      const machineId = source.thread(threadId)?.summary.location.machineId;
      return `${source.connection()} ${source.machines().find(({ id }) => id === machineId)?.online === true}`;
    };
    let before = reach();
    const stop = source.subscribe(event => {
      if (event.type !== "connection" && event.type !== "machines") return;
      const now = reach();
      if (now === before) return;
      before = now;
      open.activate("connection");
    });
    return () => {
      window.removeEventListener("focus", wake);
      document.removeEventListener("visibilitychange", wake);
      stop();
      open.close();
      session.current = null;
    };
  }, [previews, source, threadId, kind, repo, number]);
  useEffect(() => session.current?.wantsChanged(), [tab]);

  const data = session.current?.data() ?? null;
  const view: github.PanelView = failed
    ? { kind: "blocked", reason: "failed", code: "unavailable" }
    : github.panelView(data, { hasTarget: true, hasSource: previews !== undefined, gaveUp: session.current?.gaveUp() ?? false });

  const actions = useMemo(() => ({
    show: async (section: github.GitHubSection) => { await session.current?.show(section); },
    more: async (section: github.GitHubSection) => { await session.current?.more(section); },
    retry: async (section: github.GitHubSection) => { await session.current?.retry(section); },
    refresh: async () => { await session.current?.refresh(); },
    openTab: (next: github.PanelTab) => { if (github.PANEL_TABS[kind].includes(next)) setTab(next); },
  }), [kind]);
  const remember = useCallback(<T,>(key: string, initial: T): [T, (value: T) => void] => [
    memory.current.has(key) ? (memory.current.get(key) as T) : initial,
    value => { memory.current.set(key, value); changed(); },
  ], []);

  return {
    target, view, tab, remember, ...actions,
    section: section => github.sectionView(data, section),
    canRead: data?.status === "ready",
    refreshing: data?.refreshing === true,
    fresh: data?.status === "ready" && !data.refreshing && !data.error && view.kind === "ready" && view.notice === null,
  };
}

export function checkCounts(ctx: PrPanelContext): github.ChecksSummary | null {
  const checks = ctx.section("checks");
  return checks.loaded ? github.summarizeChecks({ ...checks, items: github.dedupeChecks(checks.items) }) : null;
}
