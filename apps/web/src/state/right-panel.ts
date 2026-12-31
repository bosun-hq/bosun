import type { ArtifactItem, github, RuntimeLabel, ThreadId } from "@bosun/client-core";

/** One tab of the right panel. What a tab shows is found again from these fields, so no content is kept here. */
export type PanelTab =
  /** What waits for the person, the plan, and the work of the thread. An item is opened and shown. */
  | { kind: "plan"; threadId: ThreadId; itemId?: string }
  /** The project's files. A path and a line pick the file shown. */
  | { kind: "files"; threadId: ThreadId; path?: string; line?: number }
  /** What the thread changed. A path picks the file to show first. */
  | { kind: "diff"; threadId: ThreadId; path?: string }
  | { kind: "terminal" }
  /** A page of a server that the thread runs. Without a port it is the first one. */
  | { kind: "browser"; threadId: ThreadId; port?: number }
  /** A pull request or an issue of the thread's repository. `view` picks what shows first. */
  | { kind: "pr"; threadId: ThreadId; repo: string; number: number; view?: github.PanelTab }
  | { kind: "issue"; threadId: ThreadId; repo: string; number: number }
  | { kind: "subtasks" }
  | { kind: "artifacts" }
  /** A subtask's own thread. */
  | { kind: "child"; threadId: ThreadId; title: string; runtime: RuntimeLabel }
  | { kind: "artifact"; threadId: ThreadId; artifactId: string; title: string; artifactKind: ArtifactItem["artifactKind"] };

export type PanelKind = PanelTab["kind"];

/** The right panel of one thread. */
export interface PanelLayout {
  readonly open: boolean;
  readonly tabs: readonly PanelTab[];
  readonly active: string | null;
  /** 打开面板 shows although there are tabs. */
  readonly launcher: boolean;
  /** The panel fills the main area. */
  readonly expanded: boolean;
}

export const CLOSED_PANEL: PanelLayout = { open: false, tabs: [], active: null, launcher: false, expanded: false };

export const MIN_PANEL_WIDTH = 340;
export const MAX_PANEL_WIDTH = 680;
export const DEFAULT_PANEL_WIDTH = 440;
/** Below this window width the panel covers the thread instead of standing beside it. */
export const PANEL_DRAWER_BREAKPOINT = 1100;

export const clampPanelWidth = (width: number) => Math.max(MIN_PANEL_WIDTH, Math.min(MAX_PANEL_WIDTH, Math.round(width)));

export function tabKey(tab: PanelTab): string {
  switch (tab.kind) {
    case "child": return `child:${tab.threadId}`;
    case "artifact": return `artifact:${tab.artifactId}`;
    case "pr": case "issue": return `${tab.kind}:${tab.repo}#${tab.number}`;
    default: return tab.kind;
  }
}

export const activeTab = (layout: PanelLayout | undefined): PanelTab | undefined =>
  layout?.tabs.find(tab => tabKey(tab) === layout.active);

export const showsLauncher = (layout: PanelLayout): boolean => layout.launcher || !activeTab(layout);

/** Opens the tab, or shows it with its new target when it is open already. */
export function openTab(layout: PanelLayout, tab: PanelTab): PanelLayout {
  const key = tabKey(tab);
  const known = layout.tabs.some(entry => tabKey(entry) === key);
  return {
    ...layout,
    open: true,
    launcher: false,
    active: key,
    tabs: known ? layout.tabs.map(entry => (tabKey(entry) === key ? tab : entry)) : [...layout.tabs, tab],
  };
}

export function focusTab(layout: PanelLayout, key: string): PanelLayout {
  return layout.tabs.some(tab => tabKey(tab) === key) ? { ...layout, active: key, launcher: false } : layout;
}

/** Closing the tab that shows moves to its neighbour. Closing the last one closes the panel. */
export function closeTab(layout: PanelLayout, key: string | null = layout.active): PanelLayout {
  const index = layout.tabs.findIndex(tab => tabKey(tab) === key);
  if (index < 0) return layout;
  const tabs = layout.tabs.filter((_, at) => at !== index);
  if (tabs.length === 0) return CLOSED_PANEL;
  const next = tabs[Math.min(index, tabs.length - 1)]!;
  return { ...layout, tabs, active: layout.active === key ? tabKey(next) : layout.active };
}

export const hidePanel = (layout: PanelLayout): PanelLayout => ({ ...layout, open: false, launcher: false, expanded: false });
export const togglePanel = (layout: PanelLayout): PanelLayout => (layout.open ? hidePanel(layout) : { ...layout, open: true });
export const showLauncher = (layout: PanelLayout): PanelLayout => ({ ...layout, open: true, launcher: true });
export const toggleExpanded = (layout: PanelLayout): PanelLayout => ({ ...layout, expanded: !layout.expanded });
/** Brings the thread back beside the panel, before something that acts on the thread. */
export const restoreMain = (layout: PanelLayout): PanelLayout => (layout.expanded ? { ...layout, expanded: false } : layout);
