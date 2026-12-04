import { realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import type { Env } from "../config.ts";
import type { ProjectRegistry } from "../projects.ts";
import { validateProjectPath } from "../projects/validate.ts";
import { terminalDirectory, type TerminalDirectory } from "../terminal/cwd.ts";

type RegisteredProject = ReturnType<NonNullable<ProjectRegistry["list"]>>[number];
export type NativeHistoryGroupingInputs = {
  env?: Env;
  scratchRoot?: string;
  worktrees?: readonly { path: string; project: string }[];
  candidates?: readonly { path: string; candidate: string }[];
};

function isWithin(base: string, path: string): boolean {
  const fromRoot = relative(base, path);
  return !isAbsolute(fromRoot) && fromRoot !== ".." && !fromRoot.startsWith(`..${sep}`);
}

export function isScratchHistoryPath(cwd: string | null, scratchRoot: string | undefined): boolean {
  if (!cwd || !isAbsolute(cwd) || !scratchRoot) return false;
  if (isWithin(scratchRoot, cwd)) return true;
  try { return isWithin(realpathSync(scratchRoot), realpathSync(cwd)); }
  catch { return false; }
}

/** Keep the suffix of a removed checkout while resolving any surviving parent aliases. */
function resolveHistoryPath(path: string): string {
  let ancestor = path;
  for (;;) {
    try {
      return join(realpathSync(ancestor), relative(ancestor, path));
    } catch {
      const parent = dirname(ancestor);
      if (parent === ancestor) return path;
      ancestor = parent;
    }
  }
}

export function isPickedHistoryPath(cwd: string | null, projects: readonly RegisteredProject[], roots: readonly string[] = []): boolean {
  if (!cwd || !isAbsolute(cwd)) return false;
  if (roots.length) {
    if (roots.some(root => isWithin(root, cwd))) return true;
    const resolved = resolveHistoryPath(cwd);
    if (roots.some(root => isWithin(root, resolved))) return true;
  }
  return projects.some(project => project.source === "picked" && isScratchHistoryPath(cwd, project.path));
}

export function pickedHistoryHeader(data: Record<string, unknown>, projects: readonly RegisteredProject[], roots?: readonly string[]): boolean {
  const project = data.project as { id?: unknown; path?: unknown } | null | undefined;
  return (typeof data.cwd === "string" && isPickedHistoryPath(data.cwd, projects, roots)) ||
    (typeof project?.path === "string" && isPickedHistoryPath(project.path, projects, roots)) ||
    (typeof project?.id === "string" && projects.some(row => row.source === "picked" && row.id === project.id));
}

type NativeHistoryGroup =
  | { kind: "project"; id: string }
  | { kind: "candidate"; candidate: string }
  | { kind: "none" };

type NativeHistoryLocation = {
  cwd: string | null;
  checkout: string | null;
  project: RegisteredProject | null;
  group: NativeHistoryGroup;
};

export type NativeHistoryWorkspace = {
  cwd: TerminalDirectory;
  checkout: TerminalDirectory;
  registration: TerminalDirectory;
};

export function pinNativeHistoryWorkspace(location: NativeHistoryLocation): NativeHistoryWorkspace | undefined {
  if (!location.cwd || !location.checkout || !location.project) return;
  const registration = terminalDirectory(location.project.path);
  if (!registration) return;
  const checkout = location.checkout === registration.path ? registration : terminalDirectory(location.checkout);
  if (!checkout) return;
  const cwd = location.cwd === checkout.path ? checkout : terminalDirectory(location.cwd);
  if (cwd) return { cwd, checkout, registration };
}

function directoryIdentity(path: string): string | null {
  try {
    const info = statSync(path, { bigint: true });
    return info.isDirectory() ? `${info.dev}:${info.ino}` : null;
  } catch {
    return null;
  }
}

/** Scope all inputs to the importing machine. Worktrees and candidates come from verified local registries. */
export function resolveNativeHistoryGroup(
  cwd: string | null,
  projects: readonly RegisteredProject[],
  inputs: NativeHistoryGroupingInputs = {},
): NativeHistoryLocation {
  const none = { cwd: null, checkout: null, project: null, group: { kind: "none" as const } };
  const options = inputs.env ? { env: inputs.env } : {};
  if (!cwd || !isAbsolute(cwd) || isScratchHistoryPath(cwd, inputs.scratchRoot)) return none;
  const workingDirectory = validateProjectPath(cwd, options);
  let path: string;
  if (workingDirectory.ok) path = workingDirectory.path;
  else if (workingDirectory.reason === "inside_bosun_home" && inputs.worktrees?.length) {
    // Only a verified workspace may use an owned worktree under the daemon state root.
    try { path = realpathSync(cwd); } catch { return none; }
  } else return none;

  // Bun has no file identity stat API. Comparing device and inode honors the checkout
  // filesystem's case sensitivity and prevents a plain string prefix from matching a sibling.
  const ancestors = new Map<string, number>();
  let ancestor = path;
  for (let distance = 0; ; distance++) {
    const identity = directoryIdentity(ancestor);
    if (identity !== null && !ancestors.has(identity)) ancestors.set(identity, distance);
    const parent = dirname(ancestor);
    if (parent === ancestor) break;
    ancestor = parent;
  }

  const canonical = (path: string): string | null => {
    if (!isAbsolute(path)) return null;
    const result = validateProjectPath(path, options);
    return result.ok ? result.path : null;
  };
  const registered = projects.flatMap(project => {
    const path = canonical(project.path);
    return path === null ? [] : [{ ...project, path }];
  });
  const byId = new Map(registered.map(project => [project.id, project]));
  const closest = <T>(items: readonly T[], root: (item: T) => string | null, key: (item: T) => string): T | null => {
    let best: T | null = null;
    let bestDistance = Infinity;
    for (const item of items) {
      const path = root(item);
      const identity = path === null ? null : directoryIdentity(path);
      const distance = identity === null ? undefined : ancestors.get(identity);
      if (distance === undefined) continue;
      if (distance < bestDistance || (distance === bestDistance && best !== null && key(item) < key(best))) {
        best = item;
        bestDistance = distance;
      }
    }
    return best;
  };

  const workspace = closest(inputs.worktrees ?? [],
    item => byId.has(item.project) && isAbsolute(item.path) ? item.path : null, item => item.project);
  if (!workingDirectory.ok && !workspace) return none;
  const project = (workspace && byId.get(workspace.project)) ?? closest(registered, item => item.path, item => item.id);
  if (project) return { cwd: path, checkout: workspace?.path ?? project.path, project, group: { kind: "project", id: project.id } };

  const candidate = closest(inputs.candidates ?? [], item => canonical(item.path), item => item.candidate);
  return { cwd: path, checkout: null, project: null,
    group: candidate ? { kind: "candidate", candidate: candidate.candidate } : { kind: "none" } };
}

export function matchNativeHistoryProject(
  cwd: string | null, projects: readonly RegisteredProject[], env?: Env,
): RegisteredProject | null {
  return resolveNativeHistoryGroup(cwd, projects, env ? { env } : {}).project;
}
