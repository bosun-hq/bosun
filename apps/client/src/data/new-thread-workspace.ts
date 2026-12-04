// Workspace default helper for NewThread (P1 #6): default to a fresh worktree on dirty checkouts.
import type { Project } from "./projects";

export const DIRTY_WORKTREE_REASON = "当前目录有未提交改动，已默认使用新工作树以避免冲突";

export type NewThreadWorkspaceChoice = "worktree" | "shared";

export function projectHasUncommittedChanges(
  project: Pick<Project, "dirty" | "uncommittedChanges"> | null | undefined,
): boolean {
  return project?.dirty === true || project?.uncommittedChanges === true;
}

export function defaultWorkspaceForProject(
  project: Pick<Project, "dirty" | "uncommittedChanges"> | null | undefined,
  supportsWorktree = true,
): NewThreadWorkspaceChoice {
  return supportsWorktree && projectHasUncommittedChanges(project) ? "worktree" : "shared";
}
