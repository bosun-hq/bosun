// ⌘K as data: which threads and commands the search overlay lists for a query and the window's state, in what order,
// and how the keyboard selection moves through them. The view (ui/Search.tsx) only draws these rows and runs the
// action a row names; message hits come from the existing message search and are appended after these sections.
//
// Matching is deterministic: the query is lower-cased and split on whitespace, and every word must occur (as a substring)
// in one of the row's fields. Threads match on title, project and machine name; commands on their Chinese label and a
// few English or Chinese keywords ("task", "settings", "new"). No network, no clock: the same input gives the same rows.
// A command's shortcut is the registry's (data/shortcuts.ts): the key shown is the key bound.
import { shortcutText, type ShortcutActionId } from "./shortcuts";

export type PaletteThread = {
  id: string;
  title: string;
  runtime?: string;
  ticket?: string | null;
  branch?: string;
  project: string;
  machine: string;
  archived: boolean;
  /** Milliseconds since the epoch: the last activity, most recent first. */
  updatedAt: number;
};

export type AppearanceChoice = "light" | "dark" | "system";

export type PaletteCommandId =
  | "new-thread" | "tasks" | "machines" | "usage" | "settings"
  | "toggle-sidebar" | "toggle-split" | "toggle-terminal"
  | "appearance-light" | "appearance-dark" | "appearance-system"
  | "next-waiting" | "archive-thread" | "task-view";

export type PaletteCommand = { id: PaletteCommandId; label: string; keywords: readonly string[]; shortcut?: string };

/** The window's state as the palette needs it. A flag that is false hides the command it gates: a command the window
 * cannot run right now is never listed, not even disabled. */
export type PaletteState = {
  query: string;
  includeArchived: boolean;
  threads: readonly PaletteThread[];
  /** "⌘" on Apple platforms, "Ctrl" elsewhere. */
  mod: string;
  sidebarOpen: boolean;
  /** A thread is on screen (the right panel, terminal and archive act on it). */
  threadOpen: boolean;
  splitOpen: boolean;
  /** The bottom terminal can open for the thread on screen. */
  terminalAvailable: boolean;
  terminalOpen: boolean;
  /** The current colour scheme preference, or null where this window has no appearance setting. */
  appearance: AppearanceChoice | null;
  /** 等你处理 has at least one row. */
  waiting: boolean;
  /** The thread on screen can be archived now (the source can archive, and it is not archived yet). */
  canArchiveCurrent: boolean;
  /** The 任务 view is on screen, and how it shows its cards (列表 or 编排图). */
  tasksOpen?: boolean;
  taskView?: "list" | "map";
};

export type PaletteRow =
  | { kind: "thread"; key: string; thread: PaletteThread }
  | { kind: "command"; key: string; command: PaletteCommand };

export type PaletteSectionId = "recent" | "threads" | "commands";
export type PaletteSection = { id: PaletteSectionId; title: string; rows: PaletteRow[] };

export const RECENT_LIMIT = 5;
export const THREAD_LIMIT = 15;

export const sectionTitles: Record<PaletteSectionId, string> = { recent: "最近线程", threads: "线程", commands: "命令" };

/** The query as lower-case words; an empty list means "no query". */
export function queryWords(query: string): string[] {
  return query.trim().toLowerCase().split(/\s+/).filter(Boolean);
}

/** Every word occurs in at least one field (case-insensitive substring). */
function matchesAll(words: readonly string[], fields: readonly string[]): boolean {
  const lowered = fields.map((field) => field.toLowerCase());
  return words.every((word) => lowered.some((field) => field.includes(word)));
}

/** Lower is better: ticket exact/prefix match or title starts with query (0), occurs in ticket/title (1), else other fields (2). */
function threadRank(thread: PaletteThread, query: string): number {
  const ticket = (thread.ticket ?? "").toLowerCase();
  const title = thread.title.toLowerCase();
  if ((ticket && (ticket === query || ticket.startsWith(query))) || title.startsWith(query)) return 0;
  if ((ticket && ticket.includes(query)) || title.includes(query)) return 1;
  return 2;
}

const byRecent = (a: PaletteThread, b: PaletteThread) => b.updatedAt - a.updatedAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/** Threads whose ticket, title, branch, project or machine matches, best match first, then most recently active.
 * Archived threads only when the 包含归档 toggle is on. With no query: the most recently active threads (archived ones never). */
export function matchThreads(state: Pick<PaletteState, "query" | "includeArchived" | "threads">): PaletteThread[] {
  const words = queryWords(state.query);
  if (words.length === 0) return state.threads.filter((thread) => !thread.archived).sort(byRecent).slice(0, RECENT_LIMIT);
  const whole = words.join(" ");
  return state.threads
    .filter((thread) => (state.includeArchived || !thread.archived) && matchesAll(words, [
      thread.ticket ?? "", thread.title, thread.branch ?? "", thread.project, thread.machine,
    ]))
    .map((thread) => ({ thread, rank: threadRank(thread, whole) }))
    .sort((a, b) => a.rank - b.rank || byRecent(a.thread, b.thread))
    .slice(0, THREAD_LIMIT)
    .map(({ thread }) => thread);
}

/** The commands this window can run now, in their fixed order, with their bound shortcut where one exists. */
export function availableCommands(state: PaletteState): PaletteCommand[] {
  // The palette is told the platform by its command key: "⌘" on Apple platforms, "Ctrl" elsewhere.
  const os = state.mod === "⌘" ? "macos" : "linux";
  const key = (id: ShortcutActionId) => shortcutText(id, os);
  const list: (PaletteCommand | false)[] = [
    state.waiting && { id: "next-waiting", label: "下一个等你处理的事项", keywords: ["next", "waiting", "attention", "inbox", "等你处理", "待处理"], shortcut: key("next-waiting") },
    { id: "new-thread", label: "新建线程", keywords: ["new", "thread", "create", "新线程", "会话"], shortcut: key("new-thread") },
    { id: "tasks", label: "打开任务", keywords: ["task", "tasks", "board", "任务"] },
    !!state.tasksOpen && { id: "task-view", label: state.taskView === "map" ? "任务：切换到列表" : "任务：切换到编排图",
      keywords: ["task", "map", "graph", "orchestration", "list", "任务", "编排图", "列表"], shortcut: key("task-view") },
    { id: "machines", label: "机器与设备", keywords: ["machine", "machines", "device", "devices", "机器", "设备"] },
    { id: "usage", label: "用量", keywords: ["usage", "limit", "limits", "quota", "额度"] },
    { id: "settings", label: "设置", keywords: ["settings", "preferences", "prefs", "options"], shortcut: key("settings") },
    { id: "toggle-sidebar", label: state.sidebarOpen ? "隐藏侧边栏" : "显示侧边栏", keywords: ["sidebar", "toggle", "侧栏", "侧边栏"], shortcut: key("sidebar") },
    state.threadOpen && { id: "toggle-split", label: state.splitOpen ? "隐藏右侧面板" : "显示右侧面板", keywords: ["split", "panel", "right", "toggle", "右栏"], shortcut: key("split") },
    state.threadOpen && state.terminalAvailable && { id: "toggle-terminal", label: state.terminalOpen ? "关闭终端" : "打开终端", keywords: ["terminal", "console", "shell", "toggle", "终端"], shortcut: key("terminal") },
    state.appearance !== null && state.appearance !== "light" && { id: "appearance-light", label: "切换外观：浅色", keywords: ["appearance", "theme", "light", "外观", "主题"] },
    state.appearance !== null && state.appearance !== "dark" && { id: "appearance-dark", label: "切换外观：深色", keywords: ["appearance", "theme", "dark", "外观", "主题"] },
    state.appearance !== null && state.appearance !== "system" && { id: "appearance-system", label: "切换外观：跟随系统", keywords: ["appearance", "theme", "system", "auto", "外观", "主题"] },
    state.threadOpen && state.canArchiveCurrent && { id: "archive-thread", label: "归档当前线程", keywords: ["archive", "归档"] },
  ];
  return list.filter((command): command is PaletteCommand => !!command);
}

/** The commands whose label or a keyword contains every word of the query; all of them with no query. */
export function matchCommands(state: PaletteState): PaletteCommand[] {
  const words = queryWords(state.query);
  const commands = availableCommands(state);
  return words.length === 0 ? commands : commands.filter((command) => matchesAll(words, [command.label, ...command.keywords]));
}

/** The palette's sections above the message hits: 最近线程 (no query) or 线程 (query), then 命令. Empty sections are left out. */
export function paletteSections(state: PaletteState): PaletteSection[] {
  const threads = matchThreads(state);
  const commands = matchCommands(state);
  const sections: PaletteSection[] = [];
  if (threads.length > 0) {
    sections.push({
      id: queryWords(state.query).length === 0 ? "recent" : "threads",
      title: queryWords(state.query).length === 0 ? sectionTitles.recent : sectionTitles.threads,
      rows: threads.map((thread) => ({ kind: "thread", key: `thread:${thread.id}`, thread })),
    });
  }
  if (commands.length > 0) {
    sections.push({ id: "commands", title: sectionTitles.commands, rows: commands.map((command) => ({ kind: "command", key: `command:${command.id}`, command })) });
  }
  return sections;
}

/** The key of a message hit in the combined list. */
export const messageKey = (threadId: string, itemId: string) => `match:${threadId}:${itemId}`;

/** The selectable keys in list order: every section row, then the message hits. Section headers are not in it. */
export function selectableKeys(sections: readonly PaletteSection[], messageKeys: readonly string[]): string[] {
  return [...sections.flatMap((section) => section.rows.map((row) => row.key)), ...messageKeys];
}

/** The selection after the list changed: the same row while it is still listed, else the first row (null when empty).
 * A new query always starts again at the first row (`reset`). */
export function settleSelection(keys: readonly string[], current: string | null, reset: boolean): string | null {
  if (keys.length === 0) return null;
  if (!reset && current !== null && keys.includes(current)) return current;
  return keys[0]!;
}

/** ↑ / ↓: the previous or next selectable row, wrapping at either end. */
export function moveSelection(keys: readonly string[], current: string | null, delta: 1 | -1): string | null {
  if (keys.length === 0) return null;
  const index = current === null ? -1 : keys.indexOf(current);
  if (index < 0) return delta === 1 ? keys[0]! : keys[keys.length - 1]!;
  return keys[(index + delta + keys.length) % keys.length]!;
}
