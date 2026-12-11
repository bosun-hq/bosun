// Where a new thread works (Part A of the workspace design): 新工作树, 主目录 or 临时对话, offered by what the machine's verified
// inventory advertises, defaulting to what was last created for that project on this device, else to a fresh worktree on a
// dirty checkout. Pure, so `bun test` covers it (tests/client-workspaces).
import type { Machine } from "./types";
import type { Project } from "./projects";

export const DIRTY_WORKTREE_REASON = "当前目录有未提交改动，已默认使用新工作树以避免冲突";
/** The tooltip of the disabled 新工作树 segment on a machine whose inventory does not advertise `worktreeWorkspace`. */
export const WORKTREE_UNSUPPORTED = "这台机器不支持工作树";

/** `worktree`: a new Bosun-managed worktree (`workspace: "worktree"`). `shared`: the registered checkout (no `workspace`).
 * `scratch`: no project (`project: null`, §5.2.1). */
/** `attach`: an existing worktree of the project (`workspace: "attach"`). It names one worktree, so it is never remembered. */
export type NewThreadWorkspaceChoice = "worktree" | "shared" | "attach" | "scratch";

export const WORKSPACE_CHOICES: readonly NewThreadWorkspaceChoice[] = ["worktree", "shared", "attach", "scratch"];

export const WORKSPACE_CHOICE_LABEL: Record<NewThreadWorkspaceChoice, string> = {
  worktree: "新工作树", shared: "主目录", attach: "已有工作树", scratch: "临时对话",
};

/** The one line under each row of the phone's 工作区 sheet. */
export const WORKSPACE_CHOICE_DESCRIPTION: Record<NewThreadWorkspaceChoice, string> = {
  worktree: "在独立分支 bosun/… 上工作，不影响主目录",
  shared: "直接在项目目录工作",
  attach: "在一个已经存在的工作树里工作",
  scratch: "不关联项目",
};

/** What the machine lets a new thread choose: a worktree (`worktreeWorkspace: true`), an existing one (`workspaceAttach: true`),
 * a scratch directory (`scratchThreads: true`). */
export type WorkspaceCaps = { worktree: boolean; attach?: boolean; scratch: boolean };

export function workspaceCaps(
  machine: Pick<Machine, "worktreeWorkspace" | "workspaceAttach" | "scratchThreads"> | null | undefined,
): WorkspaceCaps {
  return { worktree: machine?.worktreeWorkspace === true, ...(machine?.workspaceAttach === true && { attach: true }),
    scratch: machine?.scratchThreads === true };
}

export function projectHasUncommittedChanges(
  project: Pick<Project, "dirty" | "uncommittedChanges"> | null | undefined,
): boolean {
  return project?.dirty === true || project?.uncommittedChanges === true;
}

/** Today's rule without a remembered choice: a fresh worktree on a dirty checkout, else the checkout. */
export function defaultWorkspaceForProject(
  project: Pick<Project, "dirty" | "uncommittedChanges"> | null | undefined,
  supportsWorktree = true,
): "worktree" | "shared" {
  return supportsWorktree && projectHasUncommittedChanges(project) ? "worktree" : "shared";
}

/** Whether the machine can start a thread with this choice. 主目录 always can. */
export function choiceOffered(choice: NewThreadWorkspaceChoice, caps: WorkspaceCaps): boolean {
  return choice === "shared" || (choice === "worktree" ? caps.worktree : choice === "attach" ? !!caps.attach : caps.scratch);
}

/** The default and why: `remembered` (the last thread created for this project on this device), `dirty` (the dirty-checkout
 * rule chose a worktree, the only case that shows `DIRTY_WORKTREE_REASON`) or `clean`. A remembered choice the machine no
 * longer offers is ignored. */
export type WorkspaceDefault = { choice: NewThreadWorkspaceChoice; reason: "remembered" | "dirty" | "clean" };

export function defaultWorkspaceChoice(
  project: Pick<Project, "dirty" | "uncommittedChanges"> | null | undefined,
  caps: WorkspaceCaps,
  remembered?: NewThreadWorkspaceChoice,
): WorkspaceDefault {
  if (remembered && choiceOffered(remembered, caps)) return { choice: remembered, reason: "remembered" };
  const choice = defaultWorkspaceForProject(project, caps.worktree);
  return { choice, reason: choice === "worktree" ? "dirty" : "clean" };
}

/** A segment of the desktop control or a row of the phone sheet. 新工作树 is always listed (disabled with `reason` when the
 * machine lacks worktrees); 临时对话 only where the machine advertises scratch threads. */
export type WorkspaceOption = { id: NewThreadWorkspaceChoice; label: string; description: string; disabled: boolean; reason?: string };

export function workspaceOptions(caps: WorkspaceCaps): WorkspaceOption[] {
  return WORKSPACE_CHOICES.filter(id => (id !== "scratch" || caps.scratch) && (id !== "attach" || caps.attach)).map(id => {
    const disabled = !choiceOffered(id, caps);
    return { id, label: WORKSPACE_CHOICE_LABEL[id], description: WORKSPACE_CHOICE_DESCRIPTION[id], disabled,
      ...(disabled && id === "worktree" && { reason: WORKTREE_UNSUPPORTED }) };
  });
}

/** The thread_create fields of a project-thread choice: `workspace: "worktree"` (with its `base`) only when chosen and
 * offered, `"attach"` with the chosen worktree. 主目录 omits it. Scratch is not a project field: it is `projectId: null` and
 * is built by the caller. Null while 已有工作树 has no worktree chosen. */
export function workspaceField(choice: "worktree" | "shared", caps: WorkspaceCaps): { workspace?: "worktree" };
export function workspaceField(choice: NewThreadWorkspaceChoice, caps: WorkspaceCaps, picked?: { worktree?: string; base?: string | null }):
  { workspace?: "worktree"; base?: string } | { workspace: "attach"; worktree: string } | null;
export function workspaceField(choice: NewThreadWorkspaceChoice, caps: WorkspaceCaps, picked: { worktree?: string; base?: string | null } = {}):
  { workspace?: "worktree"; base?: string } | { workspace: "attach"; worktree: string } | null {
  if (choice === "attach") return caps.attach && picked.worktree ? { workspace: "attach", worktree: picked.worktree } : null;
  if (choice !== "worktree" || !caps.worktree) return {};
  return { workspace: "worktree", ...(picked.base && { base: picked.base }) };
}

// ---- What is remembered (device setting `newThreadWorkspace`) ----

/** Remembered choices, keyed `machineId/projectId` (`projectKey`), oldest written first. */
export type RememberedWorkspaces = Record<string, NewThreadWorkspaceChoice>;

export const REMEMBERED_WORKSPACES = 200;

const isChoice = (value: unknown): value is NewThreadWorkspaceChoice =>
  value === "worktree" || value === "shared" || value === "scratch";
// `attach` is not remembered: it names one worktree, chosen each time.

/** Unreadable entries are dropped one by one; at most the newest `REMEMBERED_WORKSPACES` are kept. */
export function readRememberedWorkspaces(value: unknown): RememberedWorkspaces {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const entries = Object.entries(value).filter((entry): entry is [string, NewThreadWorkspaceChoice] => isChoice(entry[1]));
  return Object.fromEntries(entries.slice(-REMEMBERED_WORKSPACES));
}

/** Writes `key` as the newest entry; the least recently written fall off past `limit`. */
export function rememberWorkspace(saved: RememberedWorkspaces, key: string, choice: NewThreadWorkspaceChoice,
  limit = REMEMBERED_WORKSPACES): RememberedWorkspaces {
  const { [key]: _, ...rest } = saved;
  return Object.fromEntries(Object.entries({ ...rest, [key]: choice }).slice(-limit));
}

export const workspaceMemoryKey = (machineId: string, projectId: string): string => `${machineId}/${projectId}`;
