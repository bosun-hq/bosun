import { gitCommit, workspaceGit } from "./projects/workspace-git.ts";
import type { ThreadInfo } from "./store.ts";

export interface HandoffWorkspace {
  machine: string;
  project: string | null;
  workspace: string;
  branch: string | null;
  detached: boolean | null;
  head: string | null;
  status: { changed: number; untracked: number } | null;
  diff: string | null;
}

export type HandoffWorkspaceMatch = "same" | "different" | "unknown";

/** Summaries carry counts only. File names and diff contents stay in the workspace. */
export async function describeWorkspace(thread: ThreadInfo, machine: string, workspace: string): Promise<HandoffWorkspace> {
  if (thread.project === null) {
    return { machine, project: null, workspace, branch: null, detached: null, head: null, status: null, diff: null };
  }
  const git = workspaceGit(thread.cwd);
  const [head, branch, status, diff] = await Promise.all([
    gitCommit(git, "HEAD"),
    git("symbolic-ref", "--quiet", "--short", "HEAD"),
    git("status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=normal"),
    git("diff", "--shortstat", "--no-ext-diff", "--no-textconv", "--no-renames", "HEAD", "--"),
  ]);
  const entries = status.stdout.split("\0").filter(Boolean);
  const counts = status.exitCode === 0 && status.stdout.length < 256 * 1024 &&
    (!status.stdout || status.stdout.endsWith("\0")) && entries.every(line => /^[ MTADRCU?!]{2} /.test(line))
    ? { changed: entries.filter(line => !line.startsWith("??")).length, untracked: entries.filter(line => line.startsWith("??")).length }
    : null;
  const shortstat = diff.stdout.trim();
  return {
    machine, project: thread.project, workspace, head,
    branch: branch.exitCode === 0 ? branch.stdout.trim().slice(0, 240) || null : null,
    detached: branch.exitCode === 0 ? false : branch.exitCode === 1 && head ? true : null,
    status: counts,
    diff: diff.exitCode === 0 && /^(?:\d+ files? changed(?:, \d+ insertions?\(\+\))?(?:, \d+ deletions?\(-\))?)?$/.test(shortstat)
      ? shortstat || "no tracked changes" : null,
  };
}

export function compareWorkspaces(source: HandoffWorkspace, target: HandoffWorkspace): HandoffWorkspaceMatch {
  if (source.machine === target.machine) {
    return source.project === target.project && source.workspace === target.workspace ? "same" : "different";
  }
  if (source.head && target.head && source.head !== target.head) return "different";
  if (source.project === target.project && source.head && source.head === target.head &&
      source.status?.changed === 0 && source.status.untracked === 0 &&
      target.status?.changed === 0 && target.status.untracked === 0 &&
      source.diff === "no tracked changes" && target.diff === "no tracked changes") return "same";
  return "unknown";
}

export function workspaceHeader(
  source: HandoffWorkspace, target: HandoffWorkspace, match: HandoffWorkspaceMatch, redact: (text: string) => string,
): string {
  const describe = ({ machine, project, branch, detached, head, status, diff }: HandoffWorkspace) => ({
    machine: redact(machine), project: project === null ? null : redact(project), branch: branch ? redact(branch) : detached ? "detached" : "unavailable",
    head: head ?? "unavailable", status: status ?? "unavailable", diff: diff ?? "unavailable",
  });
  return JSON.stringify({ source: describe(source), destination: describe(target), workspace: match,
    ...(source.machine !== target.machine && match !== "same" &&
      { warning: match === "different" ? "Cross-machine workspaces differ." : "Cross-machine workspace equivalence could not be established." }),
  });
}
