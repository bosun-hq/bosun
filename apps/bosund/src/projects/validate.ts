// Checks a directory before it becomes a project (BOS-210). A registered project is where agents
// may work by default, so the check is strict: the path must
// exist, be a readable directory, not be too broad, and not hold Bosun's own state.
import { accessSync, constants, realpathSync, statSync } from "node:fs";
import { access, realpath, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { bosunHome, type Env, userHome } from "../config.ts";

export type PathProblem =
  | "empty"
  | "not_absolute"
  | "not_found"
  | "not_directory"
  | "not_readable"
  | "too_broad"
  | "inside_bosun_home";

export type PathCheck = { ok: true; path: string } | { ok: false; reason: PathProblem; detail: string };

export interface ValidateOptions {
  env?: Env;
  /** Resolves a relative path against this directory (the CLI's working directory). Without it a
   * relative path is refused: the API never guesses a base. */
  cwd?: string;
}

function realOrSelf(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

/** `~` and `~/…` against the user's home; anything else as given. */
export function expandHome(input: string, env: Env = process.env): string {
  if (input === "~") return userHome(env);
  if (input.startsWith("~/")) return join(userHome(env), input.slice(2));
  return input;
}

function within(path: string, root: string): boolean {
  return path === root || path.startsWith(root.endsWith(sep) ? root : root + sep);
}

/** Daemon-side validation does not hold the event loop or a registry lock during folder access. */
export async function validateProjectPathAsync(input: string, options: ValidateOptions = {}): Promise<PathCheck> {
  const env = options.env ?? process.env;
  if (!input.trim()) return { ok: false, reason: "empty", detail: "path is empty" };
  if (input.includes("\0")) return { ok: false, reason: "not_absolute", detail: "path contains a NUL byte" };
  const expanded = expandHome(input, env);
  if (!isAbsolute(expanded) && !options.cwd) return { ok: false, reason: "not_absolute", detail: "path must be absolute" };
  const path = isAbsolute(expanded) ? expanded : resolve(options.cwd!, expanded);
  let real: string;
  try {
    real = await realpath(path);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "EACCES" || code === "EPERM"
      ? { ok: false, reason: "not_readable", detail: "needs folder access" }
      : { ok: false, reason: "not_found", detail: "path does not exist" };
  }
  try {
    if (!(await stat(real)).isDirectory()) return { ok: false, reason: "not_directory", detail: "path is not a directory" };
    await access(real, constants.R_OK | constants.X_OK);
  } catch {
    return { ok: false, reason: "not_readable", detail: "needs folder access" };
  }
  const home = await realpath(userHome(env)).catch(() => userHome(env));
  const state = await realpathWithMissingSuffix(bosunHome(env));
  return projectBoundary(real, home, state);
}

function projectBoundary(real: string, home: string, state: string): PathCheck {
  if (real === sep || within(home, real)) {
    return { ok: false, reason: "too_broad", detail: "the filesystem root, home directory, and its ancestors cannot be projects" };
  }
  if (within(real, state) || within(state, real)) {
    return { ok: false, reason: "inside_bosun_home", detail: "a project cannot overlap Bosun's state directory" };
  }
  return { ok: true, path: real };
}

/** Validates `input` and returns its canonical path (symlinks resolved). Never throws. */
export function validateProjectPath(input: string, options: ValidateOptions = {}): PathCheck {
  const env = options.env ?? process.env;
  if (input.length === 0 || input.trim().length === 0) return { ok: false, reason: "empty", detail: "path is empty" };
  if (input.includes("\0")) return { ok: false, reason: "not_absolute", detail: "path contains a NUL byte" };
  let path = expandHome(input, env);
  if (!isAbsolute(path)) {
    if (!options.cwd) return { ok: false, reason: "not_absolute", detail: "path must be absolute" };
    path = resolve(options.cwd, path);
  }
  let real: string;
  try {
    real = realpathSync(path);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EACCES" || code === "EPERM") return { ok: false, reason: "not_readable", detail: "directory is not readable" };
    return { ok: false, reason: "not_found", detail: "path does not exist" };
  }
  try {
    if (!statSync(real).isDirectory()) return { ok: false, reason: "not_directory", detail: "path is not a directory" };
    accessSync(real, constants.R_OK | constants.X_OK);
  } catch {
    return { ok: false, reason: "not_readable", detail: "directory is not readable" };
  }
  return projectBoundary(real, realOrSelf(userHome(env)), canonicalWithMissingSuffix(bosunHome(env)));
}

async function realpathWithMissingSuffix(path: string): Promise<string> {
  const absolute = resolve(path);
  try {
    return await realpath(absolute);
  } catch {
    const parent = dirname(absolute);
    return parent === absolute ? absolute : join(await realpathWithMissingSuffix(parent), basename(absolute));
  }
}

/** A state path may not exist yet. Resolve symlinks in its existing ancestors too. */
function canonicalWithMissingSuffix(path: string): string {
  const absolute = resolve(path);
  try {
    return realpathSync(absolute);
  } catch {
    const parent = dirname(absolute);
    return parent === absolute ? absolute : join(canonicalWithMissingSuffix(parent), basename(absolute));
  }
}
