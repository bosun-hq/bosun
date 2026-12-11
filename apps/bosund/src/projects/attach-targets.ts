// The worktrees a thread of a project can attach to, and the one verdict that both the listing and the admission of
// `thread_create` give each of them (protocol §5.11 "Listing", "Attaching").
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { ProtocolError, type ProjectWorktreeBlocked } from "@bosun/protocol";
import type { ProjectRegistry } from "../projects.ts";
import { terminalDirectory, type DirectoryIdentity, type TerminalDirectory } from "../terminal/cwd.ts";
import { directoryIdentityAt, identityCapable, linkedId } from "./linked-identity.ts";
import { probeFolder, probeLinked, type LinkedBinding, type LinkedScope } from "./linked-verify.ts";
import { gitCommon, gitWorktrees, within, workspaceGit, type GitWorktree } from "./workspace-git.ts";
import type { ManagedTarget, Workspaces } from "./workspaces.ts";

export interface AttachHost {
  home: string;
  projects: ProjectRegistry;
  workspaces: Workspaces;
  /** A thread that has been deleted, or is being deleted. */
  deleted: (thread: string) => boolean;
  /** A thread that has committed. */
  committed: (thread: string) => boolean;
  /** Test seams: the file system's identity capability, and the verification of a user-made worktree. */
  capable?: typeof identityCapable;
  verifyLinked?: typeof probeLinked;
}

export type Candidate = { head: string; branch: string | null; locked: boolean } & (
  | { source: "managed"; id: string; path: string; target: ManagedTarget }
  | { source: "linked"; id: string; path: string; binding: LinkedBinding; capable: boolean }
);

export interface Retained { target: ManagedTarget; branch: string | null }

export interface Candidates {
  checkout: TerminalDirectory;
  common: string;
  candidates: Candidate[];
  /** Linked worktrees that could not be identified, so an unknown id may be one of them. */
  unidentified: number;
  /** Workspaces whose owner thread is deleted: shown, never attachable. */
  retained: Retained[];
}

export type Verdict =
  | { kind: "attachable"; root: DirectoryIdentity }
  | { kind: "hidden" }
  /** `reason` is what admission answers (§5.3). */
  | { kind: "blocked"; blocked: Exclude<ProjectWorktreeBlocked, "unknown">; reason: string };

const unavailable = () => new ProtocolError("unavailable", "unavailable");

/** Each linked worktree's administrative directory, by the worktree path it names. */
function adminDirectories(common: string): Map<string, string> {
  const found = new Map<string, string>();
  let names: string[];
  try { names = readdirSync(join(common, "worktrees")); } catch { return found; }
  for (const name of names) {
    const gitDir = join(common, "worktrees", name);
    try {
      const target = readFileSync(join(gitDir, "gitdir"), "utf8");
      if (target.endsWith("/.git\n")) found.set(target.slice(0, -"/.git\n".length), gitDir);
    } catch { /* Unreadable: the worktree stays unidentified. */ }
  }
  return found;
}

function identify(path: string): DirectoryIdentity | undefined {
  try { return directoryIdentityAt(path); } catch { return; }
}

/** What a user-made worktree of `project` must still satisfy besides its identities. */
export function linkedScope(host: Pick<AttachHost, "projects" | "workspaces">, project: string): LinkedScope {
  return {
    usable: (checkout, path) => host.projects.resolve(project)?.path === checkout && path !== checkout &&
      !within(host.workspaces.worktreesRoot, path) &&
      !(host.projects.list?.() ?? []).some(entry => entry.id !== project && entry.path === path),
  };
}

/** The whole candidate set of a project, never capped. `checkout` is its registered, canonical path. */
export async function attachCandidates(host: AttachHost, project: string, checkout: string): Promise<Candidates> {
  const git = workspaceGit(checkout);
  const common = await gitCommon(git);
  const registration = host.projects.terminalDirectory?.(project) ?? terminalDirectory(checkout);
  if (!common || !registration || registration.path !== checkout) throw unavailable();
  const trees = await gitWorktrees(git);
  const byPath = new Map<string, GitWorktree>(trees.map(tree => [tree.path, tree]));
  const candidates: Candidate[] = [];
  const retained: Retained[] = [];
  for (const target of host.workspaces.managedTargets(project)) {
    const tree = byPath.get(target.path);
    const branch = tree ? tree.branch : null;
    if (host.deleted(target.id)) retained.push({ target, branch });
    else {
      candidates.push({ source: "managed", id: target.id, path: target.path, target, head: tree?.head ?? target.baseCommit,
        branch, locked: !!tree?.locked });
    }
  }
  const scope = linkedScope(host, project);
  const admins = adminDirectories(common);
  const key = host.workspaces.linkKey();
  let unidentified = 0;
  for (const tree of trees.slice(1)) {
    const { path } = tree;
    // Not user-made worktrees of this project: the checkout, Bosun's own, and another project's checkout.
    if (!scope.usable(checkout, path)) continue;
    const gitDir = admins.get(path);
    if (gitDir && !within(join(common, "worktrees"), gitDir)) continue;
    if (!gitDir || await probeFolder(path, host.home) !== "ready") { unidentified++; continue; }
    const identities = { path: identify(path), gitDir: identify(gitDir), common: identify(common) };
    const parent = identify(dirname(path));
    if (!identities.path || !identities.gitDir || !identities.common || !parent) { unidentified++; continue; }
    const complete = identities as LinkedBinding["identities"];
    candidates.push({
      source: "linked", path, head: tree.head, branch: tree.branch, locked: tree.locked,
      id: linkedId(key, { project, path, directory: complete.path, gitDir: complete.gitDir, common: complete.common }),
      binding: { path, gitDir, common, checkout: registration, parent, identities: complete },
      capable: ([[path, complete.path], [gitDir, complete.gitDir], [common, complete.common]] as const)
        .every(([directory, identity]) => (host.capable ?? identityCapable)(directory, identity)),
    });
  }
  return { checkout: registration, common, candidates, unidentified, retained };
}

/**
 * The first matching row decides: busy, identity, unavailable, gone, full. The conditions that change with the local
 * database are checked again by the transaction that records an attachment.
 */
export async function attachVerdict(host: AttachHost, project: string, candidate: Candidate): Promise<Verdict> {
  const { workspaces } = host;
  const busy = { kind: "blocked", blocked: "busy", reason: "busy" } as const;
  const unverified = (reason: "unavailable" | "not_readable") => ({ kind: "blocked", blocked: "unavailable", reason }) as const;
  const root = candidate.source === "linked" ? candidate.binding.identities.path : identify(candidate.path);
  if (candidate.source === "managed" && !host.committed(candidate.id)) return busy;
  if (workspaces.attachBusy(candidate.source, candidate.id, candidate.path, root)) return busy;
  if (candidate.source === "linked") {
    if (!candidate.capable) return { kind: "blocked", blocked: "identity", reason: "workspace_ineligible" };
    const check = await (host.verifyLinked ?? probeLinked)(candidate.binding, linkedScope(host, project), host.home);
    if (check === "replaced" || check === "absent") return { kind: "hidden" };
    if (check !== "verified") return unverified(check === "denied" ? "not_readable" : "unavailable");
  } else {
    let verified: boolean;
    try {
      verified = await workspaces.verifyRuntimeRoot(candidate.id, candidate.target.checkout);
    } catch (error) {
      return unverified(error instanceof ProtocolError && error.code === "not_readable" ? "not_readable" : "unavailable");
    }
    if (!verified) {
      return await workspaces.missing(candidate.id, project, candidate.path) ? { kind: "hidden" } : unverified("unavailable");
    }
  }
  if (!root) return unverified("unavailable");
  if (workspaces.attachFull(root)) return { kind: "blocked", blocked: "full", reason: "workspace_ineligible" };
  return { kind: "attachable", root };
}
