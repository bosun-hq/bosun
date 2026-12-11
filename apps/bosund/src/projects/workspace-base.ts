import { isWorkspaceCommit } from "@bosun/protocol";
import { githubRepo, type PrSnapshot } from "../prs/github.ts";
import type { Runner } from "../exec.ts";
import { workspaceGit } from "./workspace-git.ts";

const fullObjectId: (value: string) => boolean = isWorkspaceCommit;

export type WorkspaceBase =
  | { commit: string; ref: string | null }
  | { error: "not_a_repo" | "invalid_base" | "unavailable" };

/** Resolve once at admission. Store the commit and its fully qualified ref in the creation intent. */
export async function resolveWorkspaceBase(
  cwd: string,
  requested: string | undefined,
  run?: Runner,
): Promise<WorkspaceBase> {
  const git = workspaceGit(cwd, run);
  const repo = await git("rev-parse", "--is-inside-work-tree");
  if (repo.exitCode === null) return { error: "unavailable" };
  if (repo.exitCode !== 0 || repo.stdout.trim() !== "true") return { error: "not_a_repo" };

  let revision = requested ?? "HEAD";
  let ref: string | null = null;
  if (requested === undefined) {
    const symbolic = await git("symbolic-ref", "--quiet", "HEAD");
    if (symbolic.exitCode === null) return { error: "unavailable" };
    if (symbolic.exitCode === 0) {
      ref = symbolic.stdout.trim();
      revision = ref;
    }
  } else if (fullObjectId(requested)) {
    // A full object id is never a ref name or an abbreviation: Git must resolve it to an object with exactly this id,
    // which also makes its width that of the repository's ids. Only then is it peeled.
    const id = requested.toLowerCase();
    const object = await git("rev-parse", "--verify", "--end-of-options", `${id}^{object}`);
    if (object.exitCode === null) return { error: "unavailable" };
    if (object.exitCode !== 0 || object.stdout.trim() !== id) return { error: "invalid_base" };
    const type = await git("cat-file", "-t", id);
    if (type.exitCode === null) return { error: "unavailable" };
    const kind = type.stdout.trim();
    if (type.exitCode !== 0 || kind !== "commit" && kind !== "tag") return { error: "invalid_base" };
    revision = id;
  } else {
    if (!requested || requested.startsWith("-") || requested.startsWith("/") ||
        requested.includes("\0") || requested === "HEAD") return { error: "invalid_base" };
    // Prefix short names for validation. check-ref-format does not support an
    // option terminator in this form, so only pass refs beginning with refs/.
    const candidate = requested.startsWith("refs/") ? requested : `refs/heads/${requested}`;
    const validCandidate = await git("check-ref-format", candidate);
    if (validCandidate.exitCode === null) return { error: "unavailable" };
    if (validCandidate.exitCode !== 0) return { error: "invalid_base" };
    const symbolic = await git("rev-parse", "--verify", "--symbolic-full-name", "--end-of-options", requested);
    if (symbolic.exitCode === null) return { error: "unavailable" };
    ref = symbolic.stdout.trim();
    if (symbolic.exitCode !== 0 || !ref.startsWith("refs/")) return { error: "invalid_base" };
    const validRef = await git("check-ref-format", ref);
    if (validRef.exitCode === null) return { error: "unavailable" };
    if (validRef.exitCode !== 0) return { error: "invalid_base" };
    revision = ref;
  }

  const peeled = await git("rev-parse", "--verify", "--end-of-options", `${revision}^{commit}`);
  if (peeled.exitCode === null) return { error: "unavailable" };
  const commit = peeled.stdout.trim();
  if (peeled.exitCode !== 0 || !isWorkspaceCommit(commit)) return { error: "invalid_base" };
  return { commit, ref };
}

export type WorkspacePrTarget = { repo: string; base: string };

export async function workspacePrTarget(git: ReturnType<typeof workspaceGit>, ref: string | null): Promise<WorkspacePrTarget | null> {
  let base: string;
  let remote: string;
  if (ref?.startsWith("refs/heads/")) {
    base = ref.slice("refs/heads/".length);
    const configured = await git("config", "--get", `branch.${base}.remote`);
    remote = configured.exitCode === 0 ? configured.stdout.trim() : "origin";
  } else if (ref?.startsWith("refs/remotes/")) {
    const tracking = ref.slice("refs/remotes/".length);
    const listed = await git("remote");
    if (listed.exitCode !== 0) return null;
    const remotes = listed.stdout.trim().split("\n")
      .filter(name => name && tracking.startsWith(name + "/")).sort((a, b) => b.length - a.length);
    if (!remotes[0]) return null;
    remote = remotes[0];
    base = tracking.slice(remote.length + 1);
  } else return null;
  const url = await git("remote", "get-url", "--", remote === "." ? "origin" : remote);
  const repo = url.exitCode === 0 && githubRepo(url.stdout.trim());
  return repo ? { repo, base } : null;
}

/** Match the saved head even when a squash merge has no ancestry relationship. */
export function workspacePrMergeTime(
  pr: Pick<PrSnapshot, "state" | "repo" | "headBranch" | "headSha" | "baseBranch" | "closedAt">,
  repo: string,
  branch: string,
  head: string,
  baseRef: string | null,
): number | null {
  if (pr.state !== "MERGED" || pr.repo !== repo || pr.headBranch !== branch ||
      pr.headSha !== head || baseRef !== `refs/heads/${pr.baseBranch}` ||
      pr.closedAt === null || !Number.isSafeInteger(pr.closedAt) || pr.closedAt < 0) return null;
  return pr.closedAt;
}
