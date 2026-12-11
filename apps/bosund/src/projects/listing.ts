// `project_workspaces` (protocol §5.11 "Listing"): a project's checkout, the worktrees a thread can attach to or is
// blocked from, the refs and commits a new worktree can start from, and the workspaces kept after their owner was
// deleted. No field names a place on this machine; the whole object stays within 64 KiB.
import { canonicalBytes } from "@bosun/crypto";
import {
  PROJECT_WORKSPACES_MAX_BYTES, ProtocolError, WORKSPACE_ITEM,
  type ProjectBranch, type ProjectCheckout, type ProjectCommit, type ProjectWorkspaces, type ProjectWorktree,
  type RetainedWorktree, type WorkspaceView,
} from "@bosun/protocol";
import { runArgv, type Runner } from "../exec.ts";
import type { DaemonStore } from "../store.ts";
import { attachmentsOf, countAttached } from "./attachments.ts";
import { attachCandidates, attachVerdict, type AttachHost, type Candidate } from "./attach-targets.ts";
import { directoryIdentityAt } from "./linked-identity.ts";
import { within, workspaceGit } from "./workspace-git.ts";

export interface ListingHost extends AttachHost {
  store: DaemonStore;
  /** This writer's committed, non-deleted, non-imported threads and their working directories. */
  threads: () => { thread: string; cwd: string }[];
}

const MAX_WORKTREES = 32;
const MAX_THREADS = 8;
const MAX_REFS = 100;
const MAX_COMMITS = 30;
const MAX_RETAINED = 32;
const KIB = 1024;
const STATUS_MS = 2_000;
const PARALLEL = 8;
// Checkout and worktrees share the first budget; the rest of the 64 KiB is for the outer keys and `truncated`.
const BUDGET = { worktrees: 38 * KIB, branches: 12 * KIB, commits: 8 * KIB, retained: 4 * KIB };

const encoder = new TextEncoder();
const unprintable = /[\p{Cc}\p{Cs}�]/gu;

/** A ref the result can carry: at most 255 bytes of UTF-8 without control characters. */
function publishable(ref: string): boolean {
  return ref.startsWith("refs/") && !ref.match(unprintable) && encoder.encode(ref).length <= 255;
}

/** The first `limit` bytes of `text`, cut at a character boundary. */
function cut(text: string, limit: number): string {
  let out = "";
  let size = 0;
  for (const char of text) {
    size += encoder.encode(char).length;
    if (size > limit) break;
    out += char;
  }
  return out;
}

async function pooled<T, R>(items: readonly T[], work: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(PARALLEL, items.length) }, async () => {
    for (let index = next++; index < items.length; index = next++) results[index] = await work(items[index]!);
  }));
  return results;
}

const bounded: Runner = (argv, options) => runArgv(argv, { ...(options?.env && { env: options.env }), cwd: "/", timeoutMs: STATUS_MS });

/** Read by path, and discarded if the directory changed meanwhile. */
async function dirty(path: string): Promise<boolean | null> {
  const identity = () => {
    try { return JSON.stringify(directoryIdentityAt(path)); } catch { return; }
  };
  const before = identity();
  if (!before) return null;
  const status = await workspaceGit(path, bounded)("status", "--porcelain=v2", "--untracked-files=normal");
  return status.exitCode === 0 && identity() === before ? status.stdout.length > 0 : null;
}

/** Fill a section in order; an entry that does not fit is dropped with every later one. */
function fill<T>(entries: readonly T[], budget: number): T[] {
  const kept: T[] = [];
  // The brackets, then each entry and its comma.
  let size = 2;
  for (const entry of entries) {
    size += canonicalBytes(entry).length + 1;
    if (size > budget) break;
    kept.push(entry);
  }
  return kept;
}

export async function listProjectWorkspaces(host: ListingHost, project: string, checkout: string): Promise<ProjectWorkspaces> {
  const git = workspaceGit(checkout);
  const top = await git("rev-parse", "--show-toplevel");
  if (top.exitCode === null) throw new ProtocolError("unavailable", "unavailable");
  if (top.exitCode !== 0 || top.stdout.replace(/\n$/, "") !== checkout) throw new ProtocolError("not_a_repo", "not_a_repo");
  const symbolic = await git("symbolic-ref", "--quiet", "HEAD");
  const head = await git("rev-parse", "--verify", "HEAD^{commit}");
  // An unborn checkout has no commit to name or to start a worktree from.
  if (head.exitCode !== 0) throw new ProtocolError("unavailable", "unavailable");

  const { db } = host.store.log;
  const threads = host.threads();
  const latest = new Map<string, number>();
  const time = (thread: string) => {
    let at = latest.get(thread);
    if (at === undefined) {
      at = db.query<{ at: number | null }, [string]>("SELECT MAX(json_extract(body, '$.ts')) AS at FROM items WHERE thread = ?")
        .get(thread)?.at ?? 0;
      latest.set(thread, at);
    }
    return at;
  };
  /** The threads whose directory is `path` or lies inside it, the newest first; `first` leads when it is one. */
  const users = (path: string, first?: string) => {
    const inside = threads.filter(row => row.cwd === path || within(path, row.cwd)).map(row => row.thread)
      .sort((a, b) => Number(b === first) - Number(a === first) || time(b) - time(a) || (a < b ? -1 : 1));
    return {
      threads: inside.slice(0, MAX_THREADS), threadCount: inside.length,
      lastUsedAt: inside.length ? Math.max(...inside.map(time)) : null,
    };
  };

  const set = await attachCandidates(host, project, checkout);
  const judged = (await pooled(set.candidates, async candidate => ({ candidate, verdict: await attachVerdict(host, project, candidate) })))
    .filter(row => row.verdict.kind !== "hidden");
  const named = judged.filter(row => !row.candidate.branch || publishable(row.candidate.branch));
  const rows = named.map(({ candidate, verdict }) => ({
    candidate, verdict, use: users(candidate.path, candidate.source === "managed" ? candidate.id : undefined),
  })).sort((a, b) => (b.use.lastUsedAt ?? -1) - (a.use.lastUsedAt ?? -1) || (a.candidate.id < b.candidate.id ? -1 : 1));
  const shown = rows.slice(0, MAX_WORKTREES);

  const attachedCount = (candidate: Candidate) => candidate.source === "managed"
    ? attachmentsOf(db, candidate.id).length
    : countAttached(db, candidate.binding.identities.path, ["prepared", "attached", "missing"]);
  const worktrees = await pooled(shown, async ({ candidate, verdict, use }): Promise<ProjectWorktree> => {
    const owner = candidate.source === "managed"
      ? host.store.item(candidate.id, WORKSPACE_ITEM)?.data as WorkspaceView | undefined : undefined;
    return {
      worktree: candidate.id, source: candidate.source,
      ...(candidate.source === "managed" && { owner: candidate.id, ...(candidate.target.task && { task: true as const }) }),
      branch: candidate.branch, head: candidate.head, dirty: await dirty(candidate.path), locked: candidate.locked,
      ...(owner && { state: owner.state, pinned: owner.pinned }),
      ...(verdict.kind === "blocked" && { blocked: verdict.blocked }),
      attachedCount: attachedCount(candidate), ...use,
    };
  });

  const mainUse = users(checkout);
  const main: ProjectCheckout = {
    branch: symbolic.exitCode === 0 && publishable(symbolic.stdout.trim()) ? symbolic.stdout.trim() : null,
    head: head.stdout.trim(), dirty: await dirty(checkout), threads: mainUse.threads, threadCount: mainUse.threadCount,
  };

  const refs = await git("for-each-ref", "--sort=-committerdate",
    "--format=%(refname)%00%(objectname)%00%(committerdate:unix)%00%(symref)", "refs/heads", "refs/remotes");
  if (refs.exitCode !== 0) throw new ProtocolError("unavailable", "unavailable");
  const listed = refs.stdout.split("\n").filter(Boolean).map(line => {
    const [ref = "", commit = "", at = "", symref = ""] = line.split("\0");
    return { ref, head: commit, at: Number(at) * 1000, symref };
  }).filter(row => !row.symref).sort((a, b) => b.at - a.at || (a.ref < b.ref ? -1 : 1));
  const counts = { local: 0, remote: 0 };
  const branches: ProjectBranch[] = listed.filter(row => publishable(row.ref) &&
    ++counts[row.ref.startsWith("refs/heads/") ? "local" : "remote"] <= MAX_REFS).map(({ ref, head, at }) => ({ ref, head, at }));

  const log = await git("log", "--first-parent", "-z", `--max-count=${MAX_COMMITS + 1}`, "--format=%H%x00%ct%x00%s", "HEAD", "--");
  if (log.exitCode !== 0) throw new ProtocolError("unavailable", "unavailable");
  const fields = log.stdout.split("\0");
  const history: ProjectCommit[] = [];
  for (let index = 0; index + 2 < fields.length; index += 3) {
    history.push({
      commit: fields[index]!, subject: cut(fields[index + 2]!.replace(unprintable, ""), 120), at: Number(fields[index + 1]) * 1000,
    });
  }

  const retained: RetainedWorktree[] = set.retained.filter(row => !row.branch || publishable(row.branch))
    .sort((a, b) => (a.target.id < b.target.id ? -1 : 1))
    .map(({ target, branch }) => ({
      worktree: target.id, owner: target.id, ...(target.task && { task: true as const }), branch,
      ...(target.bytes !== undefined && { bytes: target.bytes }), attachedCount: attachmentsOf(db, target.id).length,
    }));

  const result: ProjectWorkspaces = {
    checkout: main,
    worktrees: fill(worktrees, BUDGET.worktrees - canonicalBytes(main).length),
    branches: fill(branches, BUDGET.branches),
    commits: fill(history.slice(0, MAX_COMMITS), BUDGET.commits),
    retained: fill(retained.slice(0, MAX_RETAINED), BUDGET.retained),
    truncated: { worktrees: false, branches: false, commits: false, retained: false },
  };
  // Omitted for any count, size or string limit.
  const omitted = () => {
    result.truncated = {
      worktrees: result.worktrees.length < judged.length, branches: result.branches.length < listed.length,
      commits: result.commits.length < history.length, retained: result.retained.length < set.retained.length,
    };
  };
  omitted();
  // The budgets keep the object within its cap; this holds the cap even if their arithmetic is wrong.
  trimToCap(result, omitted);
  return result;
}

/** Drop trailing entries of retained, then commits, branches and worktrees until the object fits. */
export function trimToCap(result: ProjectWorkspaces, trimmed: () => void = () => {}): void {
  while (canonicalBytes(result).length > PROJECT_WORKSPACES_MAX_BYTES) {
    const section = (["retained", "commits", "branches", "worktrees"] as const).find(name => result[name].length);
    if (!section) return;
    result[section].pop();
    trimmed();
    result.truncated[section] = true;
  }
}
