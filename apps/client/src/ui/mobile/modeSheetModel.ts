// The rows of the permission-mode sheet. Pure: the sheet and its tests both use it.
// Permissions only narrow on their own (AGENTS.md hard rule 4): the machine's cap bounds the list (`modeView` already drops what is
// above it), a mode as strict as the current one or stricter takes effect at once, and a wider one waits for the person's confirmation.
import { modeMenuDescription, type ModeView } from "../../data/modePicker";
import { MODE_LABEL, MODE_RANK, type PermissionMode } from "../../data/permissions";

export type ModeRow = {
  mode: PermissionMode;
  label: string;
  /** What the thread runs in now, or has been asked to switch to. */
  current: boolean;
  /** Wider than the current mode: choosing it asks first. */
  widening: boolean;
};

export function modeRows(view: ModeView): ModeRow[] {
  return view.options.map((mode) => ({
    mode,
    label: MODE_LABEL[mode],
    current: view.shown === mode,
    widening: MODE_RANK[mode] > MODE_RANK[view.shown],
  }));
}

/** Whether choosing `row` must be confirmed first. 完全放行 keeps its once-per-thread confirmation (`fullAccessConfirmed`), as the desktop's. */
export function needsConfirmation(row: ModeRow, fullAccessConfirmed: boolean): boolean {
  return row.widening && !(row.mode === "full_access" && fullAccessConfirmed);
}

/** What the confirmation says the agent may then do. */
export const confirmCopy: Partial<Record<PermissionMode, string>> = {
  auto_edit: "智能体会直接修改文件，不再逐条询问。",
  full_access: "智能体会直接运行命令、修改文件，不再逐条询问。",
  approval_required: "智能体会在运行命令、修改文件前询问你。",
};

export const WAITING = "将在本轮结束后切换";

/** What a mode lets the agent do, under its name in the sheet (Mobile-Composer): ask behavior, scope, and timing. */
export const MODE_DESCRIPTION: Record<PermissionMode, string> = {
  read_only: modeMenuDescription("read_only", true),
  approval_required: modeMenuDescription("approval_required", true),
  auto_edit: modeMenuDescription("auto_edit", true),
  full_access: modeMenuDescription("full_access", true),
};

/** The sheet's two cards: the modes that still ask in one, 完全放行 apart in its own; only modes the machine allows are in either. */
export function modeCards(rows: readonly ModeRow[]): { main: ModeRow[]; danger: ModeRow | null } {
  return { main: rows.filter((row) => row.mode !== "full_access"), danger: rows.find((row) => row.mode === "full_access") ?? null };
}

/** The composer's permission button: shown only where the thread's mode can be changed, with the mode and a pending change said. */
export type ModeEntry = { mode: PermissionMode; label: string; accessibility: string; danger: boolean };

export function modeEntry(view: ModeView | null, canChange: boolean): ModeEntry | null {
  if (!view || !canChange) return null;
  const label = `${view.pending ? "待切换 " : ""}${MODE_LABEL[view.shown]}`;
  return { mode: view.shown, label, accessibility: `权限模式：${label}`, danger: view.shown === "full_access" };
}
