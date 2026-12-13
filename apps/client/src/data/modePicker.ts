// What the composer's mode pill shows and offers, from the thread's reported mode, its machine's caps and
// a mode the person has asked for. Pure: the store and the tests both use it.
// Permissions only narrow (AGENTS.md hard rule 4): nothing here shows or offers a mode above the cap.
import { usesWorkspaceSandbox } from "./runtime-registry";
import { isPermissionMode, MODE_LABEL, offers, PERMISSION_MODES, strictestMode, type PermissionCaps, type PermissionMode } from "./permissions";

/** A mode from what a thread reports: a canonical id or a label. The legacy 自动 and `auto` are
 * 自动编辑 (the contract decodes the native `auto` as `auto_edit`). Null: not a mode we know. */
export function parseMode(value: string | undefined): PermissionMode | null {
  if (value === undefined) return null;
  if (isPermissionMode(value)) return value;
  if (value === "auto" || value === "自动") return "auto_edit";
  return PERMISSION_MODES.find((mode) => MODE_LABEL[mode] === value) ?? null;
}

export type ModeView = {
  /** What the menu lists, strictest first: advertised by the machine and not above its cap. */
  options: PermissionMode[];
  /** What the thread runs in now, never above the cap. */
  effective: PermissionMode;
  /** A mode the person asked for that the thread has not reported yet. */
  pending: PermissionMode | null;
  /** What the pill shows: the pending mode, else the effective one. */
  shown: PermissionMode;
};

/** Null (the legacy pill, as before) when the machine advertises no usable mode. */
export function modeView(reported: string | undefined, caps: PermissionCaps | null, requested?: PermissionMode | null): ModeView | null {
  if (!caps) return null;
  const options = PERMISSION_MODES.filter((mode) => offers.mode(caps, mode));
  if (!options.length) return null;
  // No report yet: the contract's default for new threads (the account's own default is not read here).
  // A report we cannot read fails closed.
  const known = reported === undefined ? "approval_required" : (parseMode(reported) ?? "read_only");
  const effective = strictestMode(known, caps.cap);
  const asked = requested ? strictestMode(requested, caps.cap) : null;
  const pending = asked && asked !== effective && options.includes(asked) ? asked : null;
  return { options, effective, pending, shown: pending ?? effective };
}

/** The mode a new thread starts in on this runtime, for the new-thread pill; null with no caps. */
export function newThreadMode(caps: PermissionCaps | null): PermissionMode | null {
  return modeView(undefined, caps)?.effective ?? null;
}

/** A thread's mode as a label for cards and hover text: a mode the machine caps is shown capped. With
 * no caps the reported text is shown as it is. */
export function shownModeLabel(reported: string, caps: PermissionCaps | null): string {
  const mode = parseMode(reported);
  if (!caps || !mode) return reported;
  return MODE_LABEL[strictestMode(mode, caps.cap)];
}

const sandboxModes: Record<PermissionMode, string> = {
  read_only: "本线程可运行只读命令，不能修改文件",
  approval_required: "本线程可直接运行可信的只读命令，其他命令需审批",
  auto_edit: "本线程可直接编辑工作区，部分命令仍需审批",
  full_access: "本线程将关闭沙箱，可修改项目外的文件，不再询问",
};

export function modeConfirmation(mode: PermissionMode, runtime?: string): string | undefined {
  if (!usesWorkspaceSandbox(runtime)) return undefined;
  if (mode === "full_access") return "将关闭沙箱，允许直接运行命令和修改项目外的文件，不再逐条询问。";
  return sandboxModes[mode] + "。";
}

/** One-sentence Chinese description for each mode item: (a) ask behavior, (b) scope, (c) when it takes effect. */
export function modeMenuDescription(mode: PermissionMode, immediate: boolean, runtime?: string): string {
  const timing = immediate ? "立即对后续操作生效" : "本轮结束后生效";
  if (usesWorkspaceSandbox(runtime)) return `${sandboxModes[mode]}，${timing}。`;
  switch (mode) {
    case "read_only":
      return `本线程仅允许只读查看，不再放行改文件或执行命令；${timing}。`;
    case "approval_required":
      return `本线程在修改文件和执行命令前都会先询问你；${timing}。`;
    case "auto_edit":
      return `本线程修改项目内文件不再询问，执行命令仍会询问；${timing}。`;
    case "full_access":
      return `本线程后续操作默认不再询问（仍遵守禁止规则与沙箱限制）；${timing}。`;
  }
}

/** Notice shown while a mode change waits for the active turn to finish. */
export function modeWaitingNotice(pendingCount: number): string {
  return pendingCount > 0 ? `这一轮结束后生效，已在等待的 ${pendingCount} 条仍需处理` : "将在本轮结束后切换";
}

/** Notice shown after a mid-turn mode switch succeeds while earlier approvals are still waiting. */
export function modeMidTurnNotice(pendingCount: number): string {
  return pendingCount > 0 ? `后续操作已生效，已在等待的 ${pendingCount} 条仍需处理` : "";
}
