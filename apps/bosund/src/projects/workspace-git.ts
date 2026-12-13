import type { Stats } from "node:fs";
import { lstat, readdir, readlink, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { isWorkspaceCommit, ProtocolError, type WorkspaceCleanupBlocker } from "@bosun/protocol";
import { canonicalize } from "@bosun/crypto";
import { runArgv, type Runner } from "../exec.ts";
import { projectGit } from "./git.ts";

function gitArgs(args: readonly string[]): string[] {
  return ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "core.untrackedCache=false", ...args];
}

function gitEnv(): Record<string, string> {
  // Replacement refs can substitute another commit's content under a requested object id.
  return {
    ...(process.env.PATH && { PATH: process.env.PATH }),
    GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0", GIT_NO_REPLACE_OBJECTS: "1",
  };
}

export function workspaceGit(cwd: string, run: Runner = runArgv) {
  // Have Git enter the checkout after spawning. spawn's cwd setup can block in the caller.
  return (...args: string[]) => {
    // A checkout populates the entire tree. Killing Git at the metadata
    // probe deadline can strand an "initializing" lock across all retries.
    const checkout = args[0] === "worktree" && args[1] === "add";
    const command = checkout ? ["-c", "checkout.workers=4", ...args] : args;
    return run(projectGit(cwd, gitArgs(command)), {
      env: gitEnv(), cwd: "/", ...(checkout && { timeoutMs: 180_000 }),
    });
  };
}

export function within(root: string, path: string): boolean {
  const child = relative(root, path);
  return !!child && child !== ".." && !child.startsWith(".." + sep) && !isAbsolute(child);
}

export async function canonical(path: string): Promise<string | null> {
  return realpath(path).catch(() => null);
}

type Git = ReturnType<typeof workspaceGit>;
export async function gitCommit(git: Git, ref: string): Promise<string | null> {
  const result = await git("rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`);
  const head = result.stdout.trim();
  return result.exitCode === 0 && isWorkspaceCommit(head) ? head : null;
}

export async function gitCommon(git: Git): Promise<string | null> {
  const result = await git("rev-parse", "--path-format=absolute", "--git-common-dir");
  return result.exitCode === 0 ? canonical(result.stdout.replace(/\n$/, "")) : null;
}

export function safeOutput(out: { exitCode: number | null; stdout: string }): string {
  // runArgv caps output and decodes it as UTF-8. An incomplete or lossy view must never authorize removal.
  if (out.exitCode !== 0 || out.stdout.length >= 256 * 1024 || out.stdout.includes("\ufffd") ||
      (out.stdout && !out.stdout.endsWith("\0"))) throw new ProtocolError("unavailable", "unavailable");
  return out.stdout;
}

export type GitWorktree = { path: string; head: string; branch: string | null; locked: boolean };
export async function gitWorktrees(git: Git): Promise<GitWorktree[]> {
  const output = safeOutput(await git("worktree", "list", "--porcelain", "-z"));
  const entries = output.split("\0\0").filter(Boolean);
  return entries.map(entry => {
    const lines = entry.split("\0");
    const path = lines[0]?.startsWith("worktree ") ? lines[0].slice(9) : "";
    if (!isAbsolute(path)) throw new ProtocolError("unavailable", "unavailable");
    const head = lines.find(line => line.startsWith("HEAD "))?.slice(5) ?? "";
    const branch = lines.find(line => line.startsWith("branch "))?.slice(7) ?? null;
    return { path, head, branch, locked: lines.some(line => line === "locked" || line.startsWith("locked ")) };
  });
}

export type WorkspaceStatus = { digest: string; modified: number; untracked: number };

async function fingerprint(root: string, path: string): Promise<unknown> {
  if (!within(root, path)) throw new ProtocolError("unavailable", "Invalid Git status path");
  // A tracked deletion may also remove its parent directory. Never follow a replacement symlink.
  let parent = resolve(path, "..");
  for (;;) {
    const resolved = await canonical(parent);
    if (resolved === parent) break;
    if (resolved || await lstat(parent).catch(error => {
      if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
      return null;
    })) throw new ProtocolError("unavailable", "Unresolved Git status path");
    parent = resolve(parent, "..");
  }
  if (parent !== root && !within(root, parent)) {
    throw new ProtocolError("unavailable", "unavailable");
  }
  const info = await lstat(path).catch(error => {
    if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
    return null;
  });
  if (!info) return null;
  if (info.isSymbolicLink()) return [info.mode, await readlink(path)];
  if (info.isDirectory()) {
    const names = (await readdir(path)).sort();
    const children = [];
    for (const name of names) children.push([name, await fingerprint(root, join(path, name))]);
    return [info.mode, children];
  }
  if (!info.isFile()) throw new ProtocolError("unavailable", "unavailable");
  const hash = new Bun.CryptoHasher("sha256");
  for await (const chunk of Bun.file(path).stream()) hash.update(chunk);
  const current = await lstat(path);
  if (current.ino !== info.ino || current.dev !== info.dev || current.size !== info.size ||
      current.mode !== info.mode || current.mtimeMs !== info.mtimeMs || current.ctimeMs !== info.ctimeMs) {
    throw new ProtocolError("stale", "stale");
  }
  return [info.mode, hash.digest("base64url")];
}

export async function workspaceStatus(root: string, git: Git): Promise<WorkspaceStatus> {
  const raw = safeOutput(await git("status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignore-submodules=none"));
  const entries = raw ? raw.slice(0, -1).split("\0") : [];
  let modified = 0;
  let untracked = 0;
  const changes: [string, ...string[]][] = [];
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!;
    if (!/^[ MADRCUT?!]{2} /.test(entry) || entry.length < 4) throw new ProtocolError("unavailable", "unavailable");
    const status = entry.slice(0, 2);
    const path = entry.slice(3);
    const change: [string, ...string[]] = [status, path];
    if (/[RC]/.test(status)) {
      const original = entries[++i];
      if (!original) throw new ProtocolError("unavailable", "unavailable");
      change.push(original);
    }
    changes.push(change);
    if (status === "??") untracked++;
    else modified++;
  }
  const status: unknown[] = [];
  for (const [code, ...paths] of changes.sort((a, b) => a[1]! < b[1]! ? -1 : a[1] === b[1] ? 0 : 1)) {
    const files = [];
    for (const path of paths) files.push([path, await fingerprint(root, resolve(root, path))]);
    // Record staged content as well as the working files, including both sides of a rename.
    const staged = safeOutput(await git("--literal-pathspecs", "ls-files", "--stage", "-z", "--", ...paths));
    status.push([code, files, staged]);
  }
  if (safeOutput(await git("status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignore-submodules=none")) !== raw) {
    throw new ProtocolError("stale", "Git status changed during inspection");
  }
  return { modified, untracked, digest: new Bun.CryptoHasher("sha256").update(canonicalize(status)).digest("base64url") };
}

/** Git status can omit changes masked by assume-unchanged and skip-worktree flags. */
export async function visibleWorkspaceIndex(cwd: string): Promise<boolean> {
  // Streaming permits large indexes without truncating a checkout's safety check.
  const proc = Bun.spawn({
    cmd: projectGit(cwd, gitArgs(["ls-files", "-v", "-z"])), cwd: "/", env: gitEnv(), stdin: "ignore", stdout: "pipe", stderr: "ignore",
  });
  const timer = setTimeout(() => { proc.kill("SIGKILL"); }, 10_000);
  let atStart = true;
  let visible = true;
  try {
    for await (const chunk of proc.stdout) {
      let offset = 0;
      while (offset < chunk.length) {
        if (atStart) {
          const tag = chunk[offset]!;
          if (tag === 83 || tag >= 97 && tag <= 122) visible = false;
        }
        const end = chunk.indexOf(0, offset);
        atStart = end >= 0;
        if (!atStart) break;
        offset = end + 1;
      }
    }
    return await proc.exited === 0 && atStart && visible;
  } finally {
    clearTimeout(timer);
  }
}

/** An uninspectable worktree never authorizes version-1 cleanup. */
export async function protectedWorkspaceBlockers(
  cwd: string,
  common: string,
  tree: GitWorktree,
  ownedRef: string,
): Promise<Set<WorkspaceCleanupBlocker>> {
  const git = workspaceGit(cwd);
  const blockers = new Set<WorkspaceCleanupBlocker>();
  const status = await git("status", "--porcelain=v2", "-z", "--untracked-files=all", "--ignore-submodules=none");
  if (status.exitCode !== 0) blockers.add("unverified");
  else if (status.stdout) blockers.add("changes");
  if (!await visibleWorkspaceIndex(cwd)) blockers.add("unverified");

  const stash = await git("show-ref", "--verify", "--quiet", "--", "refs/stash");
  if (stash.exitCode === 0) blockers.add("stash");
  else if (stash.exitCode !== 1) blockers.add("unverified");
  else {
    // Older Git versions report "missing" for a malformed loose ref too.
    // A present loose ref cannot corroborate a verified-empty stash.
    await lstat(join(common, "refs", "stash")).then(
      () => blockers.add("unverified"),
      (error: NodeJS.ErrnoException) => { if (error.code !== "ENOENT") blockers.add("unverified"); },
    );
  }

  if (tree.branch === null) {
    const retained = await git("for-each-ref", `--contains=${tree.head}`, "--count=2", "--format=%(refname)");
    if (retained.exitCode !== 0 || retained.stdout.includes("\ufffd") ||
        (retained.stdout && !retained.stdout.endsWith("\n"))) {
      blockers.add("unverified");
    } else {
      // The owned ref is eligible for compare-and-delete only at the saved
      // head. Any other ref containing that commit protects its ancestors too.
      const discardable = await gitCommit(git, ownedRef) === tree.head ? ownedRef : null;
      if (!retained.stdout.trim().split("\n").some(ref => ref && ref !== discardable)) {
        blockers.add("detached_commits");
      }
    }
  }
  return blockers;
}

/** Count allocated blocks which are uniquely owned by the worktree filesystem. */
export async function workspaceBytes(path: string): Promise<number> {
  const root = await lstat(path);
  async function visit(file: string, info: Stats): Promise<number> {
    if (info.dev !== root.dev) throw new ProtocolError("unavailable", "unavailable");
    if (!info.isDirectory()) return info.nlink === 1 ? info.blocks * 512 : 0;
    let bytes = info.blocks * 512;
    for (const name of await readdir(file)) {
      const child = join(file, name);
      bytes += await visit(child, await lstat(child));
    }
    return bytes;
  }
  return visit(path, root);
}
