import { CommandError } from "../commands.ts";
// Suggests projects from the runtimes' recent sessions on this machine (BOS-210). Read-only: it
// lists session files, reads only the head of each to find the working directory (`cwd`), and
// never reads, keeps or logs anything else from them. Suggestions are not registered on their
// own: registering widens where agents may work, so the user adds them (`ProjectRegistry.add`).
import { realpathSync } from "node:fs";
import { stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, sep } from "node:path";
import { bosunHome, type Env, userHome } from "../config.ts";
import { BackgroundExecDeferred, type Runner, runArgv } from "../exec.ts";
import { deniedProjectComponent } from "../files/path-policy.ts";
import { isPrimaryGitCheckout, readGit } from "./git.ts";
import type { PathCheck } from "./validate.ts";
import { probeTerminalDirectory } from "../terminal/cwd.ts";
import { folderProbeRoot, runFolderProbeWorker, scheduleFolderProbe, type FolderProbeDelay } from "./folder-probe.ts";

export type SessionRuntime = "claude" | "codex";

/** A working directory a runtime session used. */
export interface SessionDir {
  path: string;
  runtime: SessionRuntime;
  /** Milliseconds since the epoch: the newest session file's modification time. */
  lastUsedAt: number;
}

export interface ProjectCandidate {
  /** The repository top level, or the directory itself outside git. */
  path: string;
  name: string;
  remote: string | null;
  branch: string | null;
  lastUsedAt: number;
  runtimes: SessionRuntime[];
}

export function deniedCandidatePath(path: string): boolean {
  return path.split(sep).some(deniedProjectComponent);
}

export interface DiscoverOptions {
  env?: Env;
  run?: Runner;
  folderReady?: (path: string) => Promise<boolean>;
  log?: (line: string) => void;
  /** Clock for the age cut-off. */
  now?: number;
  /** Sessions older than this are skipped (30 days). */
  maxAgeMs?: number;
  /** At most this many session files per runtime, newest first (200). */
  maxFiles?: number;
  /** Bytes read from the start of each session file (64 KiB). */
  headBytes?: number;
  /** Directories whose sessions are never suggested (temporary directories by default). */
  ignoreRoots?: readonly string[];
}

const DAY = 24 * 60 * 60 * 1000;

function real(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

/** Temporary directories: test runs and scratch threads, never projects. */
export function defaultIgnoreRoots(): string[] {
  return [...new Set([tmpdir(), "/tmp", "/var/folders", "/private/tmp", "/private/var/folders"].flatMap((p) => [p, real(p)]))];
}

function claudeDir(env: Env): string {
  return env.CLAUDE_CONFIG_DIR || join(userHome(env), ".claude");
}

function codexDir(env: Env): string {
  return env.CODEX_HOME || join(userHome(env), ".codex");
}

type SessionFile = { file: string; mtime: number };

async function newestFiles(dir: string, pattern: string, cutoff: number, limit: number): Promise<SessionFile[]> {
  const files: SessionFile[] = [];
  try {
    for await (const rel of new Bun.Glob(pattern).scan({ cwd: dir, onlyFiles: true, followSymlinks: false })) {
      const file = join(dir, rel);
      try {
        const mtime = (await stat(file)).mtimeMs;
        if (mtime >= cutoff) files.push({ file, mtime });
      } catch {
        // vanished while listing
      }
    }
  } catch {
    return [];
  }
  return files.sort((a, b) => b.mtime - a.mtime).slice(0, limit);
}

async function headLines(file: string, bytes: number): Promise<string[]> {
  try {
    const text = await Bun.file(file).slice(0, bytes).text();
    // The last line may be cut off at the byte limit; JSON.parse drops it below.
    return text.split("\n");
  } catch {
    return [];
  }
}

function parse(line: string): Record<string, unknown> | null {
  if (!line.startsWith("{")) return null;
  try {
    const value: unknown = JSON.parse(line);
    return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** Claude Code: `<config>/projects/<dir>/<session>.jsonl`, records carry `cwd`. */
function claudeCwd(lines: string[]): string | null {
  for (const line of lines) {
    const cwd = parse(line)?.cwd;
    if (typeof cwd === "string" && cwd.length > 0) return cwd;
  }
  return null;
}

/** Codex: `<home>/sessions/YYYY/MM/DD/rollout-*.jsonl`, the first record is `session_meta`. */
function codexCwd(lines: string[]): string | null {
  for (const line of lines.slice(0, 5)) {
    const record = parse(line);
    if (record?.type !== "session_meta") continue;
    const payload = record.payload as Record<string, unknown> | undefined;
    const cwd = payload?.cwd;
    return typeof cwd === "string" && cwd.length > 0 ? cwd : null;
  }
  return null;
}

function ignored(path: string, roots: readonly string[]): boolean {
  return roots.some((root) => path === root || path.startsWith(root.endsWith(sep) ? root : root + sep));
}

const canonicalChecks = new Map<string, Promise<string | null | FolderProbeDelay>>();
const candidateChecks = new Map<string, Promise<PathCheck | FolderProbeDelay>>();

/** Working directories of recent sessions, one per directory and runtime, newest first. */
export async function recentSessionDirs(options: DiscoverOptions = {}): Promise<SessionDir[]> {
  return readSessionDirs(options, true);
}

async function readSessionDirs(options: DiscoverOptions, checkCanonicalIgnore: boolean): Promise<SessionDir[]> {
  const env = options.env ?? process.env;
  const home = userHome(env);
  const state = bosunHome(env);
  const now = options.now ?? Date.now();
  const cutoff = now - (options.maxAgeMs ?? 30 * DAY);
  const limit = options.maxFiles ?? 200;
  const bytes = options.headBytes ?? 64 * 1024;
  const ignore = options.ignoreRoots ?? defaultIgnoreRoots();
  const sources: { runtime: SessionRuntime; dir: string; pattern: string; cwd: (lines: string[]) => string | null }[] = [
    { runtime: "claude", dir: join(claudeDir(env), "projects"), pattern: "*/*.jsonl", cwd: claudeCwd },
    { runtime: "codex", dir: join(codexDir(env), "sessions"), pattern: "**/rollout-*.jsonl", cwd: codexCwd },
  ];
  const byKey = new Map<string, SessionDir>();
  const delayed = new Set<string>();
  for (const source of sources) {
    for (const { file, mtime } of await newestFiles(source.dir, source.pattern, cutoff, limit)) {
      const cwd = source.cwd(await headLines(file, bytes));
      if (!cwd || ignored(cwd, ignore)) continue;
      const key = `${source.runtime}\0${cwd}`;
      const seen = byKey.get(key);
      if (seen && seen.lastUsedAt >= mtime) continue;
      if (checkCanonicalIgnore) {
        const root = folderProbeRoot(cwd, home, state);
        if (delayed.has(root)) continue;
        const canonical = await scheduleFolderProbe(canonicalChecks, cwd, root,
          () => runFolderProbeWorker({ kind: "canonical-path", path: cwd })).catch(() => "folder_access" as const);
        if (canonical === "folder_access" || canonical === "busy") {
          delayed.add(root);
          continue;
        }
        if (canonical && ignored(canonical, ignore)) continue;
      }
      byKey.set(key, { path: cwd, runtime: source.runtime, lastUsedAt: mtime });
    }
  }
  return [...byKey.values()].sort((a, b) => b.lastUsedAt - a.lastUsedAt);
}

/**
 * Project suggestions from recent sessions: directories that still pass `validateProjectPath`,
 * folded to their repository's top level, newest first. `exclude` drops paths already registered.
 */
export async function discoverProjects(options: DiscoverOptions & { exclude?: Iterable<string>; requireGit?: boolean } = {}): Promise<ProjectCandidate[]> {
  const env = options.env ?? process.env;
  const run = options.run ?? runArgv;
  const home = userHome(env);
  const state = bosunHome(env);
  const ignore = options.ignoreRoots ?? defaultIgnoreRoots();
  const delayed = new Set<string>();
  const checkCandidate = async (path: string) => {
    const root = folderProbeRoot(path, home, state);
    if (delayed.has(root)) return;
    // A history cwd may be an alias into a protected folder. Resolve and validate
    // on a bounded worker before any checkout access uses the shared fs pool.
    const result = await scheduleFolderProbe(candidateChecks, JSON.stringify([home, state, path]), root,
      () => runFolderProbeWorker({ kind: "project-path", path, home, state })).catch(() => "folder_access" as const);
    if (typeof result === "string") {
      delayed.add(root);
      return;
    }
    if (result.ok && !ignored(result.path, ignore) && !deniedCandidatePath(result.path)) return result;
  };
  const folderReady = options.folderReady ?? (async path =>
    (await probeTerminalDirectory(path, undefined, folderProbeRoot(path, home, state))).status === "ready");
  const background = (root: string): Runner => (argv, opts) =>
    run(argv, { ...opts, background: { root, queue: true, log: options.log ?? (() => {}) } });
  const exclude = new Set(options.exclude ?? []);
  const byPath = new Map<string, ProjectCandidate>();
  const gitCache = new Map<string, Awaited<ReturnType<typeof readGit>>>();
  const checkoutCache = new Map<string, boolean>();
  for (const dir of await readSessionDirs(options, false)) {
    if (deniedCandidatePath(dir.path)) continue;
    const check = await checkCandidate(dir.path);
    if (!check) continue;
    if (!gitCache.has(check.path)) {
      if (!await folderReady(check.path)) continue;
      try { gitCache.set(check.path, await readGit(check.path, background(check.path), env)); }
      catch (error) { if (error instanceof BackgroundExecDeferred || (error instanceof CommandError && error.code === "unavailable")) continue; throw error; }
    }
    const git = gitCache.get(check.path) ?? null;
    if (!git && options.requireGit) continue;
    const path = git?.root ?? check.path;
    if (exclude.has(path) || deniedCandidatePath(path) || (path !== check.path && !await checkCandidate(path))) continue;
    if (git) {
      if (!checkoutCache.has(path)) {
        if (path !== check.path && !await folderReady(path)) continue;
        try { checkoutCache.set(path, await isPrimaryGitCheckout(path, background(path), env)); }
        catch (error) { if (error instanceof BackgroundExecDeferred || (error instanceof CommandError && error.code === "unavailable")) continue; throw error; }
      }
      if (!checkoutCache.get(path)) continue;
    }
    const seen = byPath.get(path);
    if (seen) {
      if (!seen.runtimes.includes(dir.runtime)) seen.runtimes.push(dir.runtime);
      seen.lastUsedAt = Math.max(seen.lastUsedAt, dir.lastUsedAt);
      continue;
    }
    byPath.set(path, {
      path,
      name: basename(path),
      remote: git?.remote ?? null,
      branch: git?.branch ?? null,
      lastUsedAt: dir.lastUsedAt,
      runtimes: [dir.runtime],
    });
  }
  return [...byPath.values()].sort((a, b) => b.lastUsedAt - a.lastUsedAt);
}
