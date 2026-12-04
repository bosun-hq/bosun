// The right panel's launcher (Desktop-Panels figure 3): which entries exist, their single-key
// shortcuts, and when each is real. An entry that cannot open a real view for this thread is not
// listed, so the launcher never shows a dead row. Later panels add their availability flag here.

export type LauncherId = "browser" | "terminal" | "files" | "diff" | "pr" | "linked" | "devices" | "chat";

export type LauncherEntry = { id: LauncherId; label: string; key: string; icon: "globe" | "terminalPrompt" | "file" | "diff" | "pullRequest" | "link" | "smartphone" | "sideChat" };

/** Board order: 浏览器 B, 终端 T, 文件 F, 差异 D, PR P, 已关联项 L, 设备 M, 侧聊 S. */
export const LAUNCHER: readonly LauncherEntry[] = [
  { id: "browser", label: "浏览器", key: "b", icon: "globe" },
  { id: "terminal", label: "终端", key: "t", icon: "terminalPrompt" },
  { id: "files", label: "文件", key: "f", icon: "file" },
  { id: "diff", label: "差异", key: "d", icon: "diff" },
  { id: "pr", label: "PR", key: "p", icon: "pullRequest" },
  { id: "linked", label: "已关联项", key: "l", icon: "link" },
  { id: "devices", label: "设备", key: "m", icon: "smartphone" },
  { id: "chat", label: "侧聊", key: "s", icon: "sideChat" },
];

/** What the open thread can show right now. Missing flags are false. */
export type LauncherAvailability = Partial<Record<LauncherId, boolean>>;

export function launcherEntries(available: LauncherAvailability): LauncherEntry[] {
  return LAUNCHER.filter((entry) => available[entry.id] === true);
}

/** The entry a typed key opens, or undefined (also for modified keys and unlisted entries). */
export function launcherForKey(entries: readonly LauncherEntry[], key: string): LauncherEntry | undefined {
  return key.length === 1 ? entries.find((entry) => entry.key === key.toLowerCase()) : undefined;
}

/** The controls of the panel's header, in the board's order: `+` beside the tabs, then ↗ (a thread tab: open in the main column),
 * ⤢ (fill the main area, and back) and × at the right (Desktop-Panels figure 3, Desktop-Split). The boards draw ⤢ on the launcher
 * and on files, PR and terminal tabs and ↗ on a thread tab, never both; a panel that is already expanded keeps ⤢ so it can go back.
 * Only the docked panel can expand: the drawer and the phone page already fill their host. */
export type HeaderControls = { add: true; promote: boolean; expand: boolean; hide: true };

export function headerControls(input: { activeKind: string | null; promotable: boolean; docked: boolean; expanded: boolean }): HeaderControls {
  const thread = input.activeKind === "thread";
  return {
    add: true,
    promote: thread && input.promotable,
    expand: input.docked && (!thread || input.expanded),
    hide: true,
  };
}
