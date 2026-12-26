// Where a new thread works: a new working tree, the project's folder, a working tree that is there already, or no project.
import type { Machine, ProjectInfo, WorkspaceMode } from "../types.ts";

/** `attach` names one working tree, so it is never remembered. */
export type WorkspaceChoice = WorkspaceMode | "attach";

export const DIRTY_WORKTREE_REASON = "当前目录有未提交改动，已默认使用新工作树以避免冲突";

export const WORKSPACE_CHOICE_LABEL: Readonly<Record<WorkspaceChoice, string>> = {
  worktree: "新工作树", main: "主目录", attach: "已有工作树", scratch: "临时对话",
};

export const WORKSPACE_CHOICE_DESCRIPTION: Readonly<Record<WorkspaceChoice, string>> = {
  worktree: "在独立分支 bosun/… 上工作，不影响主目录",
  main: "直接在项目目录工作",
  attach: "在一个已经存在的工作树里工作",
  scratch: "不关联项目",
};

type Capable = Pick<Machine, "supportsWorktree" | "supportsWorkspaceList" | "supportsScratch">;

export function workspaceOffered(choice: WorkspaceChoice, machine: Capable | null | undefined): boolean {
  switch (choice) {
    case "main": return true;
    case "worktree": return machine?.supportsWorktree === true;
    case "attach": return machine?.supportsWorkspaceList === true;
    case "scratch": return machine?.supportsScratch === true;
  }
}

export interface WorkspaceOption { id: WorkspaceChoice; label: string; description: string; disabled?: string }

/** What is offered in a folder that Git cannot make working trees of. */
export const withoutWorktrees = (machine: Capable): Capable => ({ ...machine, supportsWorktree: false, supportsWorkspaceList: false });

/** A new working tree is always listed, and says why when there can be none. */
export function workspaceOptions(machine: Capable | null | undefined, noGit = false): WorkspaceOption[] {
  return (["worktree", "main", "attach", "scratch"] as const).flatMap(id => {
    const offered = workspaceOffered(id, machine);
    if (!offered && id !== "worktree") return [];
    return [{ id, label: WORKSPACE_CHOICE_LABEL[id], description: WORKSPACE_CHOICE_DESCRIPTION[id], ...(!offered && { disabled: noGit ? "这个文件夹不是 Git 仓库，不能建工作树" : "这台机器不支持工作树" }) }];
  });
}

/** What the last thread of the project started with, else a new working tree when the folder has changes that nobody committed. */
export function defaultWorkspace(
  project: Pick<ProjectInfo, "dirty"> | undefined, machine: Capable | null | undefined, remembered: WorkspaceChoice | undefined,
): { choice: WorkspaceMode; dirty: boolean } {
  if (remembered && remembered !== "attach" && workspaceOffered(remembered, machine)) return { choice: remembered, dirty: false };
  const dirty = project?.dirty === true && workspaceOffered("worktree", machine);
  return { choice: dirty ? "worktree" : "main", dirty };
}

/** By `machineId/projectId`, oldest written first. */
export type RememberedWorkspaces = Record<string, WorkspaceMode>;
const REMEMBERED = 200;

export function readRememberedWorkspaces(value: unknown): RememberedWorkspaces {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const known = Object.entries(value).filter((entry): entry is [string, WorkspaceMode] => ["worktree", "main", "scratch"].includes(entry[1]));
  return Object.fromEntries(known.slice(-REMEMBERED));
}

export function rememberWorkspace(saved: RememberedWorkspaces, key: string, choice: WorkspaceMode): RememberedWorkspaces {
  const { [key]: _, ...rest } = saved;
  return Object.fromEntries(Object.entries({ ...rest, [key]: choice }).slice(-REMEMBERED));
}
