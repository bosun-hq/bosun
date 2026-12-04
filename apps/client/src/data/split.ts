import { computed, signal, Storage } from "nsh";
import type { PreviewBridge } from "./preview-bridge";
import type { ThreadId } from "./types";

export type InteractivePreview = { id: string; open: () => Promise<PreviewBridge> };

export type SplitTab =
  | { kind: "thread"; id: ThreadId }
  /** `interactive` opens a listener-scoped bridge session when the tab shows (#249); without it the tab
   * shows `textSnapshot`. `id` tells a reopened preview from the one already open. */
  | { kind: "preview"; threadId: ThreadId; address: string; textSnapshot?: string; interactive?: InteractivePreview }
  /** The project's files of the main thread; a path and line pick the file shown. Session only. */
  | { kind: "files"; path?: string; line?: number }
  /** A pull request of the main thread's details. Session only. The view an opener asks for is `open`'s third argument. */
  | { kind: "pr"; repo: string; number: number }
  /** An issue of the project's repository, read from the thread machine like a PR (Desktop-PR-Issue figure 6). Session only. */
  | { kind: "issue"; repo: string; number: number }
  /** The thread's terminals (Desktop-Panels figure 4). The terminals live in the store, not here. */
  | { kind: "terminal" }
  // A native subagent's transcript, read from the parent thread's own items. Ephemeral like a preview.
  | { kind: "subagent"; threadId: ThreadId; item: string }
  // An internal E2E encrypted artifact of the main thread. Session only (never persisted to Storage).
  | { kind: "artifact"; threadId: ThreadId; artifactId: string };

type SplitLayout = {
  tabs: SplitTab[];
  active: string | null;
  open: boolean;
  width: number;
  detailsOpen: boolean;
  splitDetailsOpen: boolean;
};

export const SPLIT_LAYOUTS_KEY = "bosun.split.layouts";
export const DRAWER_BREAKPOINT = 1100;
export const MIN_SPLIT_WIDTH = 340;
export const MAX_SPLIT_WIDTH = 680;
const DEFAULT_LAYOUT: SplitLayout = {
  tabs: [],
  active: null,
  open: false,
  width: 440,
  // The details card is a floating popover the top-bar toggle opens (#603): closed until someone asks.
  detailsOpen: false,
  splitDetailsOpen: false,
};

export const tabKey = (tab: SplitTab) => {
  switch (tab.kind) {
    case "thread": return tab.id;
    case "preview": return `preview:${tab.threadId}:${tab.address}`;
    case "files": return "files";
    case "pr": return `pr:${tab.repo}#${tab.number}`;
    case "issue": return `issue:${tab.repo}#${tab.number}`;
    case "terminal": return "terminal";
    case "subagent": return `subagent:${tab.threadId}:${tab.item}`;
    case "artifact": return `artifact:${tab.threadId}:${tab.artifactId}`;
  }
};

function parseLayouts(raw: string | null, defaultDetailsOpen: boolean): Record<ThreadId, SplitLayout> {
  if (!raw) return {};
  const saved: unknown = JSON.parse(raw);
  if (!saved || typeof saved !== "object") return {};
  return Object.fromEntries(Object.entries(saved).flatMap(([id, layout]) => {
    if (!layout || typeof layout !== "object" || !Array.isArray(layout.tabs)) return [];
    const tabs: SplitTab[] = layout.tabs.flatMap((tab: Partial<SplitTab> | null): SplitTab[] =>
      tab?.kind === "thread" && typeof tab.id === "string" ? [{ kind: "thread", id: tab.id }] : [],
    );
    const active = tabs.some((tab) => tabKey(tab) === layout.active) ? layout.active : tabs[0] ? tabKey(tabs[0]) : null;
    const width = Number.isFinite(layout.width) ? clampWidth(layout.width) : DEFAULT_LAYOUT.width;
    return [[id, {
      tabs, active, open: layout.open === true, width,
      detailsOpen: typeof layout.detailsOpen === "boolean" ? layout.detailsOpen : defaultDetailsOpen,
      splitDetailsOpen: layout.splitDetailsOpen === true,
    }]];
  }));
}

const clampWidth = (width: number) => Math.max(MIN_SPLIT_WIDTH, Math.min(MAX_SPLIT_WIDTH, Math.round(width)));

export function createSplit(mainId: () => ThreadId | null, defaultDetailsOpen = DEFAULT_LAYOUT.detailsOpen) {
  const defaultLayout = { ...DEFAULT_LAYOUT, detailsOpen: defaultDetailsOpen };
  const layouts = signal<Readonly<Record<ThreadId, SplitLayout>>>({});
  const layout = computed(() => {
    const id = mainId();
    return (id && Object.hasOwn(layouts(), id) ? layouts()[id] : undefined) ?? defaultLayout;
  });
  const active = computed(() => layout().tabs.find((tab) => tabKey(tab) === layout().active) ?? null);
  // Jump requests are transient. The layout stores only tab identifiers and view preferences.
  const jump = signal<{ owner: ThreadId; tab: string; itemId: string } | null>(null);
  // The launcher is the panel's content while it has no tab, or after "+" asks for it. Never saved.
  const launcherRequested = signal(false);
  // The thread whose right panel fills the main area (⤢), or none. Session only; closing the panel ends it. One slot for the
  // window: expanding the panel of another thread takes the expansion from the first, which shows beside its thread again.
  const expandedOwner = signal<ThreadId | null>(null);
  // The PR panel view an opener asked for (差异 asks for 代码, PR for 摘要), for the tab with this key. The panel takes it once
  // it can show it (`takePrView`), so focusing the tab again, or the panel mounting again, never re-applies a stale request.
  const prView = signal<{ key: string; view: "summary" | "code" } | null>(null);
  let restored = false;
  let dirty = false;
  let navigation = 0;
  const beginNavigation = () => ++navigation;
  const save = () => {
    const saved = Object.fromEntries(Object.entries(layouts()).map(([id, layout]) => {
      // Preview addresses and subagent tabs come from decrypted thread data and stay in this session.
      const tabs = layout.tabs.filter((tab) => tab.kind === "thread");
      const active = tabs.some((tab) => tab.id === layout.active) ? layout.active : tabs[0]?.id ?? null;
      return [id, { ...layout, tabs, active }];
    }));
    void Storage.setItem(SPLIT_LAYOUTS_KEY, JSON.stringify(saved)).catch(() => {});
  };

  const change = (edit: (state: SplitLayout) => SplitLayout) => {
    const id = mainId();
    if (!id) return;
    const current = layout();
    const next = edit(current);
    if (next === current) return;
    layouts.update((value) => ({ ...value, [id]: next }));
    if (restored) save();
    else dirty = true;
  };

  return {
    layout,
    owner: mainId,
    beginNavigation,
    isCurrentNavigation: (request: number) => request === navigation,
    // Each thread has its own details preference for the single and split layouts.
    detailsOpen: computed(() => layout().open ? layout().splitDetailsOpen : layout().detailsOpen),
    showDetails: () => change((l) => l.open
      ? { ...l, splitDetailsOpen: true }
      : { ...l, detailsOpen: true }),
    /** Saves the preference as given (a no-op when it already is). */
    setDetails: (open: boolean) => change((l) => (l.open ? l.splitDetailsOpen : l.detailsOpen) === open ? l : l.open
      ? { ...l, splitDetailsOpen: open }
      : { ...l, detailsOpen: open }),
    toggleDetails: () => change((l) => l.open
      ? { ...l, splitDetailsOpen: !l.splitDetailsOpen }
      : { ...l, detailsOpen: !l.detailsOpen }),
    active,
    jump,
    launcher: computed(() => layout().open && (layout().tabs.length === 0 || launcherRequested())),
    /** The panel fills the main area instead of sitting beside the thread. */
    expanded: computed(() => layout().open && expandedOwner() !== null && expandedOwner() === mainId()),
    toggleExpanded: () => {
      const id = mainId();
      if (!id || !layout().open) return;
      expandedOwner.set(expandedOwner() === id ? null : id);
    },
    /** Brings the thread column back before something that acts on it (⌘J, ⌘F, the top bar's toggles). */
    // Only the thread that owns the expansion is restored: another thread's pending expansion is left alone.
    // (Narrowing the window hides the panel, which already clears the expansion; see below.)
    restoreMain: () => { if (expandedOwner() !== null && expandedOwner() === mainId()) expandedOwner.set(null); },
    /** The view asked for the tab `key`, until the panel takes it. */
    prViewFor: (key: string) => { const request = prView(); return request?.key === key ? request.view : undefined; },
    takePrView: (key: string) => { if (prView()?.key === key) prView.set(null); },
    showLauncher: () => {
      beginNavigation();
      change((l) => ({ ...l, open: true }));
      launcherRequested.set(true);
    },
    /** The open subagent tab of the main thread, while the panel shows it. */
    activeSubagent: computed(() => {
      const tab = active();
      return layout().open && tab?.kind === "subagent" && tab.threadId === mainId() ? tab : null;
    }),
    activeThread: computed(() => {
      const tab = active();
      return layout().open && tab?.kind === "thread" ? tab.id : null;
    }),
    restore: async () => {
      try {
        const raw = await Storage.getItem(SPLIT_LAYOUTS_KEY);
        const saved = parseLayouts(raw, defaultDetailsOpen);
        layouts.update((current) => ({ ...saved, ...current }));
        // Rewrite layouts written by older clients so stored preview addresses are removed.
        if (raw && raw !== JSON.stringify(saved)) dirty = true;
      } catch {
        // A failed read or an older invalid setting leaves the in-memory layout usable.
      }
      restored = true;
      if (dirty) save();
    },
    /** `view` (a PR tab only) asks the PR panel for its 摘要 or 代码 view once; without it the tab keeps the view it shows. */
    open: (tab: SplitTab, itemId?: string, view?: "summary" | "code") => {
      beginNavigation();
      launcherRequested.set(false);
      const key = tabKey(tab);
      if (tab.kind === "pr" && view) prView.set({ key, view });
      else if (prView()?.key === key) prView.set(null);
      change((l) => ({
        ...l,
        tabs: l.tabs.some((t) => tabKey(t) === key)
          ? l.tabs.map((t) => tab.kind !== "thread" && tabKey(t) === key ? tab : t)
          : [...l.tabs, tab],
        active: key,
        open: true,
      }));
      const owner = mainId();
      jump.set(owner && itemId ? { owner, tab: key, itemId } : null);
    },
    focus: (key: string) => {
      beginNavigation();
      launcherRequested.set(false);
      jump.set(null);
      change((l) => l.tabs.some((t) => tabKey(t) === key) ? { ...l, active: key } : l);
    },
    // With no tab the panel opens on its launcher, so the toggle always does something.
    toggle: () => {
      beginNavigation();
      launcherRequested.set(false);
      expandedOwner.set(null);
      change((l) => ({ ...l, open: !l.open }));
    },
    hide: () => {
      beginNavigation();
      launcherRequested.set(false);
      expandedOwner.set(null);
      change((l) => ({ ...l, open: false }));
    },
    close: (key = layout().active) => {
      beginNavigation();
      if (!key) return;
      if (jump()?.tab === key) jump.set(null);
      if (prView()?.key === key) prView.set(null);
      change((l) => {
        const index = l.tabs.findIndex((t) => tabKey(t) === key);
        if (index < 0) return l;
        const tabs = l.tabs.filter((t) => tabKey(t) !== key);
        const next = tabs[Math.min(index, tabs.length - 1)];
        return { ...l, tabs, active: l.active !== key ? l.active : next ? tabKey(next) : null, open: l.open && tabs.length > 0 };
      });
      if (!layout().open) expandedOwner.set(null);
    },
    resize: (width: number, owner = mainId()) => {
      if (owner === mainId()) change((l) => ({ ...l, width: clampWidth(width) }));
    },
  };
}
