// Verification of a user-made worktree against its recorded location and identities (protocol §5.11 "Attaching",
// "Missing worktree"). One core serves the synchronous read paths; the probed form keeps a folder the user has not
// granted from blocking the daemon.
import { closeSync, constants, fstatSync, openSync, readFileSync, realpathSync } from "node:fs";
import { lstat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { verifyDirectoryName, type DirectoryIdentity, type TerminalDirectory } from "../terminal/cwd.ts";
import { folderProbeRoot, scheduleFolderProbe, type FolderProbeDelay } from "./folder-probe.ts";
import { directoryIdentityAt, readLinkedIdentity } from "./linked-identity.ts";

export interface LinkedBinding {
  /** The canonical worktree directory, its Git directory and the common directory. */
  path: string;
  gitDir: string;
  common: string;
  /** The registered checkout the worktree belongs to. */
  checkout: TerminalDirectory;
  parent: DirectoryIdentity;
  identities: { path: DirectoryIdentity; gitDir: DirectoryIdentity; common: DirectoryIdentity };
}

/**
 * "replaced" and "absent" are proof, and terminal for an attachment. "denied" and "unavailable" prove nothing: a
 * permission failure, an unreachable or remounted volume, or a changed registration can all be undone.
 */
export type LinkedCheck = "verified" | "denied" | "unavailable" | "replaced" | "absent";

export interface LinkedScope {
  /**
   * Whether the project is still registered at this checkout, and the worktree is not the checkout, inside Bosun's
   * worktree root, or another project's checkout.
   */
  usable: (checkout: string, path: string) => boolean;
}

type Seen = DirectoryIdentity | "absent" | "denied" | "unavailable" | "other";

function look(path: string): Seen {
  try {
    return directoryIdentityAt(path) ?? "other";
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return "absent";
    return code === "EACCES" || code === "EPERM" ? "denied" : "unavailable";
  }
}

const same = (a: DirectoryIdentity, b: DirectoryIdentity) =>
  a.device === b.device && a.inode === b.inode && a.birthtimeNs === b.birthtimeNs;

/** The marker's content, read without following a link. */
function marker(path: string): string {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    return stat.isFile() && stat.size <= 4096 ? readFileSync(fd, "utf8") : "";
  } finally {
    closeSync(fd);
  }
}

export function checkLinked(binding: LinkedBinding, scope: LinkedScope): LinkedCheck {
  const { path, gitDir, common, identities } = binding;
  // A recorded value out of shape or range is a damaged store, never proof about the worktree.
  if (![binding.parent, identities.path, identities.gitDir, identities.common].every(identity => readLinkedIdentity(identity))) {
    return "unavailable";
  }
  if (!scope.usable(binding.checkout.path, path) || !verifyDirectoryName(binding.checkout)) return "unavailable";
  const seen = { path: look(path), gitDir: look(gitDir), common: look(common) };
  const expected = identities;
  for (const name of ["common", "gitDir", "path"] as const) {
    const found = seen[name];
    // Another device is another volume, a remount or a restored image: nothing is proven.
    if (typeof found !== "string" && found.device !== expected[name].device) return "unavailable";
    if (found === "denied" || found === "unavailable") return found;
  }
  const commonVerified = typeof seen.common !== "string" && same(seen.common, expected.common);
  if (seen.common === "absent") return "unavailable";
  if (!commonVerified) return "replaced";
  if (seen.gitDir === "absent") return "absent";
  if (seen.path === "absent") {
    const parent = look(dirname(path));
    return typeof parent !== "string" && same(parent, binding.parent) ? "absent" : "unavailable";
  }
  for (const name of ["gitDir", "path"] as const) {
    const found = seen[name];
    if (typeof found === "string" || !same(found, expected[name])) return "replaced";
  }
  try {
    if (marker(join(path, ".git")) !== `gitdir: ${gitDir}\n` || marker(join(gitDir, "gitdir")) !== `${join(path, ".git")}\n`) {
      return "replaced";
    }
    if (realpathSync(path) !== path || realpathSync(gitDir) !== gitDir || realpathSync(common) !== common) return "replaced";
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "EACCES" || code === "EPERM" ? "denied" : "unavailable";
  }
  return "verified";
}

const pending = new Map<string, Promise<"ready" | "denied" | FolderProbeDelay>>();

/** Whether the directory can be reached at all, off the event loop: a blocked folder holds only its own probe. */
export async function probeFolder(path: string, home: string): Promise<"ready" | "denied" | "busy"> {
  const result = await scheduleFolderProbe(pending, path, folderProbeRoot(path, undefined, home), async () => {
    try { await lstat(path); } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "EACCES" || code === "EPERM") return "denied" as const;
    }
    return "ready" as const;
  });
  return result === "folder_access" ? "denied" : result;
}

export async function probeLinked(binding: LinkedBinding, scope: LinkedScope, home: string): Promise<LinkedCheck> {
  for (const path of [binding.path, binding.gitDir]) {
    const reached = await probeFolder(path, home);
    if (reached !== "ready") return reached === "busy" ? "unavailable" : "denied";
  }
  return checkLinked(binding, scope);
}
