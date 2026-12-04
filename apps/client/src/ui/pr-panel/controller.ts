// Binds a `PrPanelSession` (src/data/pr-panel-session.ts, the only code that talks to `source.githubPreviews`) to the panel's
// signals: the session opens when the tab is shown and closes with the tab or when the thread or target changes, the tab
// resets with the target in the same step, window focus and wake revalidate (not while the overview is fresh), and the
// visible view's sections (`wantsFor`) are loaded. Views never call the port: they read `PrPanelContext`.
import { batch, cleanup, computed, effect, lifecycle, signal, untracked, wakeCount } from "nsh";
import type { GitHubOverview, GitHubSection, GitHubTarget } from "@bosun/protocol";
import type { GitHubPreviewSource, GitHubPreviewState } from "../../data/github-previews";
import {
  isOffline, PANEL_TABS, panelView, sectionView, wantsFor, type PanelData, type PanelTab, type PanelView, type SectionView,
} from "../../data/pr-panel";
import { PrPanelSession } from "../../data/pr-panel-session";

export type PrPanelPorts = {
  source: () => GitHubPreviewSource | undefined;
  /** The thread whose writer reads GitHub; null until the selected thread is loaded. */
  thread: () => string | null;
  /** The relay connection: a change revalidates the open read (the port reports the writer offline, or reads again). */
  connection: () => string;
  /** The view an opener asked for, read (not consumed) when the panel resets for a thread or a target, so a reset that comes after
   * the request (the thread loading, the source arriving) still opens on it. */
  initialTab?: () => PanelTab | undefined;
};

/** A value a view keeps while the panel lives (a selected file, unified or split, a collapsed section). It survives tab
 * switches; it ends with the panel, and when the thread or the target changes. */
export type Remembered<T> = { (): T; set(value: T): void };

/** What a view gets. Everything is reactive: read it inside JSX or an effect. */
export type PrPanelContext = {
  target: GitHubTarget;
  /** The overview of this target; only meaningful while `view().kind === "ready"` (views render inside that branch). */
  overview: () => GitHubOverview;
  view: () => PanelView;
  /** A section's rows, paging and read state: each section has its own loading and error. */
  section: <S extends GitHubSection>(section: S) => SectionView<S>;
  /** Reads a section's first page (a view that needs more than its tab lists, like a file's `diff`); sections read one at a time. */
  show: (section: GitHubSection) => Promise<void>;
  /** Reads the next page of a section. */
  more: (section: GitHubSection) => Promise<void>;
  /** Reads a section again after its read failed (a new overview first when the writer's snapshot expired). */
  retry: (section: GitHubSection) => Promise<void>;
  /** The thread machine is offline: what is shown is a cached snapshot. */
  offline: () => boolean;
  /** The port can read sections now (a ready overview), and whether a new overview is on its way. */
  canRead: () => boolean;
  refreshing: () => boolean;
  tab: () => PanelTab;
  openTab: (tab: PanelTab) => void;
  /** Request a fresh overview and reload the visible views (the footer's 刷新, 重试). */
  refresh: () => Promise<void>;
  remember: <T>(key: string, initial: T) => Remembered<T>;
};

const unreadable = (): PanelData => ({
  overview: null, pages: [], status: "error", refreshing: false, loadingSection: false, error: { code: "unavailable" }, sectionError: null,
  stalePages: [], sections: {},
});

export function createPrPanelController(ports: PrPanelPorts, target: () => GitHubTarget | null) {
  const tab = signal<PanelTab>("summary");
  const version = signal(0);
  const openFailed = signal(false);
  // A session is open: the panel can show a view and read for it.
  const opened = signal(false);
  const key = computed(() => {
    const t = target();
    return t ? `${t.kind}:${t.repo}#${t.number}` : null;
  });
  let session: PrPanelSession | null = null;
  const memory = new Map<string, Remembered<unknown>>();
  const bump = () => version.set(version() + 1);

  const close = () => {
    session?.close();
    session = null;
  };
  cleanup(close);

  // Open when the tab is shown or the thread or the target changes; the previous one is closed and the tab is reset in the
  // same step, so a read never runs for one target under the other's tab.
  effect(() => {
    const source = ports.source();
    const thread = ports.thread();
    const k = key();
    untracked(() => {
      close();
      memory.clear();
      const first = ports.initialTab?.();
      batch(() => {
        tab.set(first && k && PANEL_TABS[target()?.kind ?? "pr"].includes(first) ? first : "summary");
        openFailed.set(false);
        opened.set(false);
        bump();
      });
      const t = k ? target() : null;
      if (!source || !thread || !t) return;
      try {
        session = new PrPanelSession({
          source, thread, target: { kind: t.kind, repo: t.repo, number: t.number },
          wants: () => wantsFor(t.kind, tab()), onChange: bump,
        });
        opened.set(true);
      } catch {
        openFailed.set(true);
      }
    });
  });

  // The visible view's sections.
  effect(() => {
    tab();
    untracked(() => session?.wantsChanged());
  });

  // The window comes forward again or the machine woke: revalidate (the session skips a fresh overview).
  let wasActive = lifecycle() === "active";
  let wakes = wakeCount();
  effect(() => {
    const active = lifecycle() === "active";
    const woke = wakeCount();
    untracked(() => {
      if (woke !== wakes) session?.activate("wake");
      else if (active && !wasActive) session?.activate("focus");
      wasActive = active;
      wakes = woke;
    });
  });

  // The relay connection changed: the port reports the writer offline (with the cached snapshot) or reads again.
  let first = true;
  effect(() => {
    ports.connection();
    untracked(() => {
      if (first) first = false;
      else session?.activate("connection");
    });
  });

  const data = computed((): GitHubPreviewState | null => {
    version();
    if (openFailed()) return unreadable();
    return session?.data() ?? null;
  });
  const view = computed((): PanelView => {
    version();
    return panelView(data(), {
      hasTarget: key() !== null, hasSource: ports.source() !== undefined, hasThread: ports.thread() !== null,
      gaveUp: session?.gaveUp() ?? false,
    });
  });

  const refresh = async () => { await session?.refresh(); };

  const context = (getTarget: () => GitHubTarget): PrPanelContext => ({
    get target() { return getTarget(); },
    overview: () => {
      const overview = data()?.overview;
      if (!overview) throw new Error("No overview");
      return overview;
    },
    view: () => view(),
    section: (name) => sectionView(data(), name),
    show: async (name) => { await session?.show(name); },
    more: async (name) => { await session?.more(name); },
    retry: async (name) => { await session?.retry(name); },
    offline: () => isOffline(view()),
    canRead: () => data()?.status === "ready",
    refreshing: () => data()?.refreshing === true,
    tab: () => tab(),
    openTab: (next) => { if (PANEL_TABS[getTarget().kind].includes(next)) tab.set(next); },
    refresh,
    remember: <T,>(name: string, initial: T) => {
      let value = memory.get(name);
      if (!value) {
        value = signal<unknown>(initial) as unknown as Remembered<unknown>;
        memory.set(name, value);
      }
      return value as Remembered<T>;
    },
  });

  return { data, view, tab, opened, refresh, context };
}

export type PrPanelController = ReturnType<typeof createPrPanelController>;
