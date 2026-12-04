// Git facts of a project directory: its top level, its remote (normalized, without credentials)
// and its branch. Runs `git` by argv through the shared runner (AGENTS.md rule 5).
import { realpath } from "node:fs/promises";
import { CommandError } from "../commands.ts";
import { BackgroundExecDeferred, type Runner, runArgv } from "../exec.ts";

/** Let Git enter the checkout in the child process. */
export function projectGit(cwd: string, args: readonly string[]): string[] {
  return ["git", "-C", cwd, ...args];
}

export interface GitInfo {
  /** The repository's top level (symlinks resolved). */
  root: string;
  /** `host/owner/repo`, or null without a network remote. */
  remote: string | null;
  /** The checked-out branch; null when detached. */
  branch: string | null;
}

/** Git must never prompt or take optional locks while we only look. */
const GIT_ENV = { GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" };

/**
 * `host/owner/repo` for a remote URL, so the same repository on several machines merges into one
 * picker row whether it was cloned over SSH or HTTPS. Credentials and ports are dropped; local
 * remotes (paths, `file:`) give null because they name nothing another machine can share.
 */
export function normalizeRemote(url: string): string | null {
  const raw = url.trim();
  if (!raw) return null;
  // `URL` would fold dot segments away; a remote that has them names nothing real.
  if (/(^|[/:])\.{1,2}(\/|$)/.test(raw.replace(/^[a-z][a-z0-9+.-]*:\/\//i, ""))) return null;
  let host: string;
  let path: string;
  const scp = /^(?:[^@/\s]+@)?([^:/\s]+):(?!\/)(.+)$/.exec(raw);
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) {
    try {
      const parsed = new URL(raw);
      if (parsed.protocol === "file:" || !parsed.hostname) return null;
      host = parsed.hostname;
      path = decodeURIComponent(parsed.pathname);
    } catch {
      return null;
    }
  } else if (scp?.[1] && scp[2]) {
    host = scp[1];
    path = scp[2];
  } else {
    return null;
  }
  const clean = path
    .replace(/^\/+|\/+$/g, "")
    .replace(/\.git$/i, "")
    .replace(/\/+$/, "");
  if (!clean || clean.split("/").some((part) => part === "" || part === "." || part === "..")) return null;
  return `${host.toLowerCase()}/${clean}`;
}

async function git(run: Runner, dir: string, args: string[], env: Record<string, string | undefined>): Promise<string | null> {
  const result = await run(projectGit(dir, args), { cwd: "/", env: { ...env, ...GIT_ENV }, timeoutMs: 5_000 });
  if (result.deferred) throw new BackgroundExecDeferred();
  if (result.timedOut) throw new CommandError("unavailable");
  if (result.exitCode !== 0) return null;
  const out = result.stdout.trim();
  return out.length > 0 ? out : null;
}

/** A linked worktree has its own Git directory underneath the common repository directory. */
export async function isPrimaryGitCheckout(dir: string, run: Runner, env: Record<string, string | undefined>): Promise<boolean> {
  const dirs = await git(run, dir, ["rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir"], env);
  if (!dirs) return false;
  const [worktree, common, ...rest] = dirs.split("\n");
  if (!worktree || !common || rest.length) return false;
  try {
    return await realpath(worktree) === await realpath(common);
  } catch {
    return false;
  }
}

/** Reads the git facts of `dir`; null when it is not inside a work tree or git is missing. */
export async function readGit(dir: string, run: Runner = runArgv, env: Record<string, string | undefined> = process.env): Promise<GitInfo | null> {
  const top = await git(run, dir, ["rev-parse", "--show-toplevel"], env);
  if (!top) return null;
  let root = top;
  try {
    root = await realpath(top);
  } catch {
    // keep git's answer
  }
  let remoteUrl = await git(run, root, ["remote", "get-url", "origin"], env);
  if (!remoteUrl) {
    const first = (await git(run, root, ["remote"], env))?.split("\n")[0]?.trim();
    // `--` keeps a remote name that starts with "-" from reading as an option.
    if (first) remoteUrl = await git(run, root, ["remote", "get-url", "--", first], env);
  }
  const branch = await git(run, root, ["branch", "--show-current"], env);
  return { root, remote: remoteUrl ? normalizeRemote(remoteUrl) : null, branch };
}

/** Whether `dir` has uncommitted git changes (staged, unstaged, or untracked); null when not a git repo or git fails. */
export async function readGitDirty(dir: string, run: Runner = runArgv, env: Record<string, string | undefined> = process.env): Promise<boolean | null> {
  const result = await run(projectGit(dir, ["status", "--porcelain=v1", "--untracked-files=normal"]), {
    cwd: "/", env: { ...env, ...GIT_ENV }, timeoutMs: 5_000,
  });
  if (result.deferred) throw new BackgroundExecDeferred();
  if (result.timedOut) throw new CommandError("unavailable");
  if (result.exitCode !== 0) return null;
  return result.stdout.trim().length > 0;
}
