import { lstatSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { deniedProjectComponent, validProjectPath } from "./files/path-policy.ts";

const protectedComponents = new Set([
  ".claude", ".codex", ".bosun", ".bosunrc", "bosun.toml", "bosun.json",
  ".husky", "hooks", ".githooks",
]);

export interface ApprovalPathClassification {
  lexical?: string;
  canonical?: string;
  resolved?: true;
  outsideProject: boolean;
  protectedPath: boolean;
  regularFileOrNew?: boolean;
}

function within(root: string, target: string): string | undefined {
  const path = relative(root, target);
  return path === ".." || path.startsWith(".." + sep) || isAbsolute(path) ? undefined : path;
}

function canonicalTarget(path: string): { path: string; regularFileOrNew: boolean } {
  const tail: string[] = [];
  let ancestor = path;
  for (;;) {
    try {
      lstatSync(ancestor);
    } catch (error) {
      const parent = dirname(ancestor);
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" || parent === ancestor) throw error;
      tail.unshift(basename(ancestor));
      ancestor = parent;
      continue;
    }

    // A dangling link exists but its destination cannot be verified.
    const target = realpathSync(ancestor);
    const stat = statSync(target);
    if (tail.length && !stat.isDirectory()) throw new Error("Invalid path ancestor");
    return { path: resolve(target, ...tail), regularFileOrNew: tail.length > 0 || stat.isFile() };
  }
}

function protectedComponent(path: string | undefined): boolean {
  return path?.split(sep).some(component => {
    const name = component.normalize("NFC").toLowerCase();
    return deniedProjectComponent(name) || protectedComponents.has(name);
  }) ?? false;
}

function guardKey(path: string): string {
  const normalized = path.normalize("NFC");
  return process.platform === "darwin" ? normalized.toLowerCase() : normalized;
}

/** Configured paths may include relocated launch configuration and hook directories. */
export function classifyApprovalPath(
  projectRoot: string,
  path: string,
  configuredProtectedPaths: readonly string[] = [],
): ApprovalPathClassification {
  const result: ApprovalPathClassification = { outsideProject: false, protectedPath: false };
  if (!isAbsolute(projectRoot) || !path || path.includes("\0")) return result;
  const root = resolve(projectRoot);
  const target = resolve(root, path);
  const lexical = within(root, target);
  result.outsideProject = lexical === undefined;

  // Resolving traversal before inspecting symlinks can change the actual target.
  if (path.split(sep).includes("..")) return result;
  if (validProjectPath(lexical, false)) result.lexical = lexical;
  result.protectedPath = protectedComponent(lexical);

  const guardedTargets = [target];
  try {
    const physicalRoot = realpathSync(root);
    const physical = canonicalTarget(target);
    result.resolved = true;
    guardedTargets.push(physical.path);
    const canonical = within(physicalRoot, physical.path);
    result.outsideProject ||= canonical === undefined;
    if (validProjectPath(canonical, false)) result.canonical = canonical;
    result.protectedPath ||= protectedComponent(canonical);
    if (result.canonical !== undefined) result.regularFileOrNew = physical.regularFileOrNew;
  } catch {
    // Existing ancestors must be verifiable before a target may be auto-allowed.
  }

  result.protectedPath ||= configuredProtectedPaths.some(configured => {
    if (!configured || configured.includes("\0")) return false;
    const configuredPath = resolve(root, configured);
    const candidates = [configuredPath];
    try {
      candidates.push(canonicalTarget(configuredPath).path);
    } catch {
      // Keep the configured spelling when its destination is unavailable.
    }
    return candidates.some(candidate =>
      guardedTargets.some(target => within(guardKey(candidate), guardKey(target)) !== undefined));
  });

  return result;
}

function segmentMatches(pattern: string, segment: string): boolean {
  const chars = [...segment];
  let matches: boolean[] = [true, ...Array<boolean>(chars.length).fill(false)];
  for (const ch of pattern) {
    const next = [ch === "*" && matches[0] === true];
    for (let i = 1; i <= chars.length; ++i) {
      next[i] = ch === "*"
        ? matches[i] === true || next[i - 1] === true
        : matches[i - 1] === true && (ch === "?" || ch === chars[i - 1]);
    }
    matches = next;
  }
  return matches[chars.length] === true;
}

export function approvalPathMatches(glob: string, path: string, effect: "allow" | "ask" | "deny"): boolean {
  if (!validProjectPath(glob, false) || !validProjectPath(path, false)) return false;
  // Restrictive rules can conservatively cover case variants on macOS.
  const key = effect === "allow" ? (value: string) => value.normalize("NFC") : guardKey;
  glob = key(glob);
  path = key(path);
  const segments = path.split("/");
  let matches: boolean[] = [true, ...Array<boolean>(segments.length).fill(false)];
  for (const pattern of glob.split("/")) {
    const next = [pattern === "**" && matches[0] === true];
    for (let i = 1; i <= segments.length; ++i) {
      next[i] = pattern === "**"
        ? matches[i] === true || next[i - 1] === true
        : matches[i - 1] === true && segmentMatches(pattern, segments[i - 1]!);
    }
    matches = next;
  }
  return matches[segments.length] === true;
}
