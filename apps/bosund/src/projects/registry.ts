// The machine's project registry (BOS-210, `bosun project add <path>`): the directories agents on this
// machine may work in. A thread is created on a project id registered here, never on a path a client
// chose (protocol `thread_create`, #113 item 1 / #117).
//
// File: `BOSUN_HOME/projects.json` (0600, inside the 0700 state directory), shared with the stand-in in
// #109 (`apps/bosund/src/projects.ts`). Its schema is a superset of #109's:
//
//   { "version": 1, "projects": [{ "id": "prj_berth", "path": "/abs/path",            ← #109 reads these
//                                  "name", "remote", "branch", "addedAt", "lastUsedAt", "source" }] }
//
// `id` and `path` are validated exactly as #109 does (`prj_[a-z0-9_-]{1,60}`, absolute path); the other
// fields are optional, so a file #109 wrote (`{ projects: [{ id, path }] }`) loads here, and #109 reads
// a file written here (it ignores the extra fields and `version`). bosund later publishes the list
// encrypted in the machine's inventory; the relay never sees names or paths (AGENTS.md rule 1).
import { Database } from "bun:sqlite";
import { isProjectId } from "@bosun/identity";
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, rmSync, statSync, watchFile, unwatchFile, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { type BosunPaths, type Env, ensureHome, userHome } from "../config.ts";
import { CommandError } from "../commands.ts";
import { BackgroundExecDeferred, type Runner, runArgv } from "../exec.ts";
import { deniedCandidatePath, type DiscoverOptions, discoverProjects, type ProjectCandidate } from "./discover.ts";
import { isPrimaryGitCheckout, readGit, readGitDirty } from "./git.ts";
import { folderProbeRoot } from "./folder-probe.ts";
import { readRetirementState, reservedProject, uncommittedRoot, type RetirementState } from "./retirement-state.ts";
import { expandHome, type PathProblem, validateProjectPath, validateProjectPathAsync } from "./validate.ts";
import { directoryNameStat, probeTerminalDirectory, readDirectoryIdentity, sameTerminalDirectory, terminalDirectory, verifyDirectoryName, type DirectoryIdentity, type TerminalDirectory } from "../terminal/cwd.ts";

/** What a thread is created on (#109's `Project`): a registered id and its directory. */
export interface Project {
  id: string;
  path: string;
}

/** #109's lookup interface; bosund resolves `thread_create.project` through it. */
export interface ProjectRegistry {
  resolve(id: string): Project | undefined;
  terminalDirectory?(id: string): TerminalDirectory | undefined;
  folderAccess?(path: string): ReturnType<typeof probeTerminalDirectory>;
  pinLegacyTerminalProject?(id: string): Promise<void | "busy">;
  withTerminalProject?(id: string, operation: (directory: TerminalDirectory) => void): boolean;
  list?(): readonly (Project & { name?: string; remote?: string | null; dirty?: boolean; source?: ProjectRecord["source"] })[];
  refreshLegacyProjects?(options?: { shouldStop?: () => boolean }): Promise<void>;
  refreshProjectDirtyStates?(options?: { concurrency?: number; timeoutMs?: number; shouldStop?: () => boolean }): Promise<boolean>;
  watchChanges?(onChange: () => void): () => void;
  suggestions?(options?: { requireGit?: boolean }): Promise<ProjectCandidate[]>;
  addCandidate?(path: string, authorize: () => void): Promise<{ id: string; duplicate: boolean } | null>;
  pickedHistoryPaths?(): readonly string[];
  candidateGeneration?(path: string): string | undefined;
}

/** A registration with the optional fields filled in. */
export interface ProjectRecord extends Project {
  /** The registered directory identity. Null is a failed or invalid pin, distinct from a legacy entry. */
  terminalIdentity?: DirectoryIdentity | null;
  name: string;
  /** `host/owner/repo`, for merging the same repository across machines. */
  remote: string | null;
  branch: string | null;
  dirty?: boolean;
  /** Milliseconds since the epoch; null for entries written by #109's stand-in. */
  addedAt: number | null;
  lastUsedAt: number | null;
  source: "manual" | "discovered" | "picked";
}

export type AddResult =
  | { ok: true; project: ProjectRecord; created: boolean }
  | { ok: false; reason: PathProblem | "invalid_name" | "invalid_id" | "busy"; detail: string };

type PickedProjectResult =
  | { ok: true; project: string; duplicate: boolean }
  | { ok: false; reason: Exclude<PathProblem, "empty"> | "unavailable" | "busy" };

type RegistrationAuthorization =
  | { kind: "candidate"; authorize: () => void }
  | { kind: "picked"; directory: DirectoryIdentity; authorize: (writing: boolean) => void;
      release?: () => void };

export interface RegistryOptions {
  env?: Env;
  run?: Runner;
  now?: () => number;
  probeDirectory?: typeof probeTerminalDirectory;
  log?: (line: string) => void;
}

/** #109's id rule, unchanged. */
export const PROJECT_ID = /^prj_[a-z0-9_-]{1,60}$/;
const MAX_NAME = 120;

export function projectsFile(home: string): string {
  return join(home, "projects.json");
}

/** #109's name for the same file. */
export function projectsPath(paths: BosunPaths): string {
  return projectsFile(paths.home);
}

/** `prj_<slug of the directory name>` (#109's rule). */
export function defaultProjectId(path: string): string {
  const slug = basename(path).toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60);
  return `prj_${slug || "project"}`;
}

const str = (v: unknown): string | null => (typeof v === "string" ? v : null);
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

function cleanName(name: string): string | null {
  const trimmed = name.replace(/[\u0000-\u001f\u007f]/g, "").trim();
  return trimmed.length > 0 && trimmed.length <= MAX_NAME ? trimmed : null;
}

/**
 * Reads the registry file written by either version. `id` and `path` are checked as #109 checks them
 * (and a bad one is an error, not a silently dropped project); optional fields of the wrong type fall
 * back to their defaults.
 */
export function readProjectsFile(file: string): ProjectRecord[] {
  return readRegistry(file).projects;
}

function readRegistry(file: string): { projects: ProjectRecord[]; retirement: RetirementState; pickedHistoryRoots: Set<string> } {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { projects: [], retirement: readRetirementState(undefined), pickedHistoryRoots: new Set() };
    throw error;
  }
  let value: { projects?: unknown; retirement?: unknown; pickedHistoryRoots?: unknown };
  try {
    value = JSON.parse(text) as typeof value;
  } catch {
    throw new Error("projects.json: not JSON");
  }
  if (typeof value !== "object" || value === null || !Array.isArray(value.projects)) throw new Error("projects.json: `projects` must be an array");
  const absolute = (path: unknown): path is string => typeof path === "string" && isAbsolute(path);
  if (value.pickedHistoryRoots !== undefined &&
      (!Array.isArray(value.pickedHistoryRoots) || !value.pickedHistoryRoots.every(absolute))) {
    throw new Error("projects.json: invalid picker history roots");
  }
  const pickedHistoryRoots = new Set<string>(value.pickedHistoryRoots ?? []);
  const projects = value.projects.map((raw: unknown, i): ProjectRecord => {
    const p = (typeof raw === "object" && raw !== null ? raw : {}) as Record<string, unknown>;
    if (typeof p.id !== "string" || !PROJECT_ID.test(p.id)) throw new Error(`projects.json: projects[${i}].id is not a project id`);
    if (typeof p.path !== "string" || !p.path.startsWith("/")) throw new Error(`projects.json: projects[${i}].path must be absolute`);
    const name = str(p.name);
    const terminalIdentity = Object.hasOwn(p, "terminalIdentity") ? readDirectoryIdentity(p.terminalIdentity) ?? null : undefined;
    if (p.source === "picked") {
      pickedHistoryRoots.add(p.path);
      if (absolute(p.pickedAlias)) pickedHistoryRoots.add(p.pickedAlias);
    }
    return {
      id: p.id,
      path: p.path,
      ...(terminalIdentity !== undefined && { terminalIdentity }),
      name: (name && cleanName(name)) || basename(p.path),
      remote: str(p.remote),
      branch: str(p.branch),
      ...(typeof p.dirty === "boolean" && { dirty: p.dirty }),
      addedAt: num(p.addedAt),
      lastUsedAt: num(p.lastUsedAt),
      source: p.source === "discovered" || p.source === "picked" ? p.source : "manual",
    };
  });
  const retirement = readRetirementState(value.retirement);
  const retired = new Set([...retirement.reserved, ...retirement.entries.filter(entry => entry.phase !== "prepared").map(entry => entry.project)]);
  if (projects.some(project => retired.has(project.id))) throw new Error("projects.json: retired project is registered");
  return { projects, retirement, pickedHistoryRoots };
}

/** Most recently used first, never-used ones by name after them. */
function byRecency(a: ProjectRecord, b: ProjectRecord): number {
  return (b.lastUsedAt ?? -1) - (a.lastUsedAt ?? -1) || a.name.localeCompare(b.name);
}

function realOrSelf(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

/** Remember spellings that still resolve to the selected root before an alias can disappear. */
function rememberPickerRoots(roots: Set<string>, input: string, canonical: string): boolean {
  const before = roots.size;
  const selected = resolve(input);
  roots.add(canonical);
  roots.add(selected);
  for (let parent = dirname(selected); parent !== dirname(parent); parent = dirname(parent)) {
    const realParent = realOrSelf(parent);
    if (realParent === parent) continue;
    const alias = join(realParent, relative(parent, selected));
    if (realOrSelf(alias) === canonical) roots.add(alias);
  }
  return roots.size !== before;
}

function projectPin({ device, inode, birthtimeNs }: TerminalDirectory): DirectoryIdentity {
  return { device, inode, birthtimeNs };
}

function matchProject(projects: ProjectRecord[], input: string, env: Env): ProjectRecord | undefined {
  let matches = isProjectId(input) ? projects.filter(project => project.id === input) : undefined;
  if (matches === undefined) {
    const path = realOrSelf(resolve(expandHome(input, env)));
    const pathOnly = input.includes("/") || input === "~" || input === "." || input === "..";
    matches = projects.filter(project => project.path === path || (!pathOnly && project.name === input));
  }
  const [project] = matches;
  if (matches.length > 1 || (project && projects.some(other => other !== project && other.id === project.id))) {
    throw new Error("项目名称或路径有歧义，请使用唯一的项目 ID");
  }
  return project;
}

/** Run read, change and durable replace under a cross-process SQLite write lock. An afterPersist
 * action also holds the lock. SQLite releases it if a writer exits, including after a crash. */
type RegistryChange<T> = (projects: ProjectRecord[], retirement: RetirementState, pickedHistoryRoots: Set<string>) =>
  { result: T; changed: boolean; afterPersist?: () => void };

function syncRegistryDirectory(file: string): void {
  const dir = openSync(dirname(file), "r");
  try { fsyncSync(dir); } finally { closeSync(dir); }
}

function changeRegistry<T>(file: string, change: RegistryChange<T>): T {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const lockFile = `${file}.lock`;
  closeSync(openSync(lockFile, "a", 0o600));
  using lock = new Database(lockFile);
  lock.run("PRAGMA busy_timeout = 5000");
  return lock.transaction(() => {
    const { projects, retirement, pickedHistoryRoots } = readRegistry(file);
    const { result, changed, afterPersist } = change(projects, retirement, pickedHistoryRoots);
    if (changed) {
      const tmp = `${file}.${crypto.randomUUID()}.tmp`;
      try {
        const registry = {
          version: 1, projects,
          ...(pickedHistoryRoots.size && { pickedHistoryRoots: [...pickedHistoryRoots] }),
          ...((retirement.reserved.length || retirement.entries.length) && { retirement }),
        };
        writeFileSync(tmp, `${JSON.stringify(registry, null, 2)}\n`, { flag: "wx", mode: 0o600, flush: true });
        renameSync(tmp, file);
        syncRegistryDirectory(file);
      } finally {
        rmSync(tmp, { force: true });
      }
      afterPersist?.();
    }
    return result;
  }).immediate();
}

function put(projects: ProjectRecord[], record: ProjectRecord): void {
  const at = projects.findLastIndex((p) => p.id === record.id);
  if (at < 0) projects.push(record);
  else projects[at] = record;
}

function freeId(projects: ProjectRecord[], retirement: RetirementState, base: string): string {
  const taken = new Set([...projects.map(p => p.id), ...retirement.reserved, ...retirement.entries.map(entry => entry.project)]);
  if (!taken.has(base)) return base;
  for (let n = 2; ; n++) {
    const suffix = `-${n}`;
    const id = `${base.slice(0, 4 + 60 - suffix.length)}${suffix}`;
    if (!taken.has(id)) return id;
  }
}

/** File-backed registry with the #109 lookup interface. Reads always see the current mapping. */
export class FileProjectRegistry implements ProjectRegistry {
  private readonly env: Env;
  private readonly run: Runner;
  private readonly now: () => number;
  private readonly probeDirectory: typeof probeTerminalDirectory;
  private readonly legacyPins: Map<string, string>;
  private readonly log: (line: string) => void;
  private dirtyRefreshTask: Promise<boolean> | undefined;

  /** A missing file is an empty registry. A malformed file is an error. */
  constructor(readonly file: string, options: RegistryOptions = {}) {
    this.env = options.env ?? process.env;
    this.run = options.run ?? runArgv;
    this.now = options.now ?? Date.now;
    this.log = options.log ?? (() => {});
    this.probeDirectory = options.probeDirectory ?? (path =>
      probeTerminalDirectory(path, undefined, folderProbeRoot(path, userHome(this.env), dirname(this.file))));
    this.legacyPins = new Map(readProjectsFile(file).filter(project => project.terminalIdentity === undefined)
      .map(project => [project.id, project.path]));
  }

  resolve(id: string): Project | undefined {
    const project = readProjectsFile(this.file).findLast((p) => p.id === id);
    return project ? { id: project.id, path: project.path } : undefined;
  }

  folderAccess(path: string): ReturnType<typeof probeTerminalDirectory> {
    return this.probeDirectory(path);
  }

  retirementSnapshot(): { projects: ProjectRecord[]; retirement: RetirementState } {
    return readRegistry(this.file);
  }

  changeRetirements<T>(change: RegistryChange<T>): T {
    return changeRegistry(this.file, change);
  }

  /** Complete an uncertain directory sync before relying on a visible retirement receipt. */
  syncRetirementReceipt(): void {
    syncRegistryDirectory(this.file);
  }

  reserveAbsentProjects(ids: Iterable<string>, scope?: { account: string; machine: string }): void {
    changeRegistry(this.file, (projects, retirement) => {
      const reserved = new Set(retirement.reserved);
      const previousCount = retirement.entries.length;
      if (scope) {
        retirement.entries = retirement.entries.filter(entry => {
          if (entry.account === scope.account && entry.request.to === scope.machine) return true;
          // An earlier enrollment's committed removal stays retired. A prepared intent
          // did not remove its live registration and cannot survive a change of writer.
          if (entry.phase !== "prepared") reserved.add(entry.project);
          return false;
        });
      }
      const known = new Set([...projects.map(project => project.id), ...retirement.entries.map(entry => entry.project)]);
      for (const id of ids) if (isProjectId(id) && !known.has(id)) reserved.add(id);
      const changed = reserved.size !== retirement.reserved.length || retirement.entries.length !== previousCount;
      retirement.reserved = [...reserved];
      return { changed, result: undefined };
    });
  }

  candidateGeneration(path: string): string | undefined {
    // Journal entries stay in preparation order. Unfinished entries fence their root, so
    // two retirements of the same root cannot commit in a different order.
    return readRegistry(this.file).retirement.entries.findLast(entry => entry.path === path &&
      entry.phase !== "prepared")?.project;
  }

  terminalDirectory(id: string): TerminalDirectory | undefined {
    const { projects, retirement } = readRegistry(this.file);
    if (retirement.entries.some(entry => entry.project === id && entry.phase === "prepared")) return undefined;
    const project = projects.findLast((p) => p.id === id);
    if (project?.terminalIdentity) return { path: project.path, ...project.terminalIdentity };
  }

  /** Local socket grants hold the same cross-process lock as CLI grants and retirement. */
  withTerminalProject(id: string, operation: (directory: TerminalDirectory) => void): boolean {
    return changeRegistry(this.file, (projects, retirement) => {
      const project = matchProject(projects, id, this.env);
      const result = !!project?.terminalIdentity && !reservedProject(retirement, project.id);
      if (result && project?.terminalIdentity) operation({ path: project.path, ...project.terminalIdentity });
      return { changed: false, result };
    });
  }

  /** Pin a legacy registration on demand. Folder access never runs under the registry lock. */
  async pinLegacyTerminalProject(id: string): Promise<void | "busy"> {
    const expected = this.get(id);
    if (!expected || expected.terminalIdentity !== undefined || this.legacyPins.get(id) !== expected.path) return;
    const probe = await this.probeDirectory(expected.path);
    if (probe.status === "busy") return "busy";
    if (probe.status === "folder_access" || probe.status === "unavailable") return;
    const check = probe.status === "ready" && await validateProjectPathAsync(expected.path, { env: this.env });
    if (check && !check.ok) return;
    const pin = probe.status === "ready" && check && check.ok && check.path === expected.path
      ? projectPin(probe.directory) : null;
    changeRegistry(this.file, (projects, retirement) => {
      const project = projects.findLast(row => row.id === id);
      if (!project || project.terminalIdentity !== undefined || reservedProject(retirement, id) ||
          project.path !== expected.path || project.addedAt !== expected.addedAt) {
        return { changed: false, result: undefined };
      }
      // A missing or replaced directory must never become a valid pin on subsequent requests.
      if (pin && probe.status === "ready" && !verifyDirectoryName(probe.directory)) {
        return { changed: false, result: undefined };
      }
      project.terminalIdentity = pin;
      return { changed: true, result: undefined };
    });
    if (this.get(id)?.terminalIdentity !== undefined) this.legacyPins.delete(id);
  }

  findBySelector(input: string): ProjectRecord | undefined {
    return matchProject(readProjectsFile(this.file), input, this.env);
  }

  /** Grant a pinned project, or pin a legacy manual registration before granting it. */
  grantTerminalProject(input: string, access: { clearStale: (id: string) => void; grant: (id: string) => void }): string | undefined {
    const expected = this.findBySelector(input);
    if (!expected || expected.terminalIdentity === null ||
        (!expected.terminalIdentity && expected.source !== "manual")) return;
    // This is a foreground CLI open. Never hold the daemon's registry lock across it.
    const path = expected.path;
    if (!expected.terminalIdentity) {
      const check = validateProjectPath(path, { env: this.env });
      if (!check.ok || check.path !== path) return;
    }
    const directory = terminalDirectory(path);
    if (!directory || (expected.terminalIdentity && !sameTerminalDirectory(directory, { path, ...expected.terminalIdentity }))) return;
    return changeRegistry<string | undefined>(this.file, (projects, retirement) => {
      const project = matchProject(projects, input, this.env);
      const denied = { changed: false, result: undefined };
      if (!project || project.id !== expected.id || project.path !== path || project.addedAt !== expected.addedAt ||
          reservedProject(retirement, project.id) || project.terminalIdentity === null || !verifyDirectoryName(directory)) return denied;
      if (project.terminalIdentity) {
        if (!sameTerminalDirectory(directory, { path, ...project.terminalIdentity })) return denied;
        access.grant(project.id);
        return { changed: false, result: project.id };
      }

      if (project.source !== "manual") return denied;
      if (expected.terminalIdentity) return denied;
      // Remove dormant grants before the pin makes the project eligible for terminal access.
      access.clearStale(project.id);
      put(projects, { ...project, terminalIdentity: projectPin(directory) });
      return {
        changed: true,
        result: project.id,
        afterPersist: () => {
          if (!verifyDirectoryName(directory)) throw new Error("登记的项目目录已更改");
          access.grant(project.id);
        },
      };
    });
  }

  list(omitReserved = false): ProjectRecord[] {
    const { projects, retirement } = readRegistry(this.file);
    const byId = new Map(projects.filter(project => !omitReserved || !reservedProject(retirement, project.id))
      .map(project => [project.id, project]));
    return [...byId.values()].sort(byRecency);
  }

  pickedHistoryPaths(): readonly string[] {
    return [...readRegistry(this.file).pickedHistoryRoots];
  }

  watchChanges(onChange: () => void): () => void {
    // Bun has no native file-change subscription. Poll the path so atomic replacements
    // and the first write to a missing registry are observed as well.
    watchFile(this.file, { persistent: false, interval: 1_000 }, onChange);
    return () => unwatchFile(this.file, onChange);
  }

  /** By id or path. Last id wins, matching #109's Map lookup. */
  get(idOrPath: string): ProjectRecord | null {
    return readProjectsFile(this.file).findLast((p) => p.id === idOrPath || p.path === idOrPath) ?? null;
  }

  /**
   * Registers a canonical directory. A directory already registered is returned with fresh git
   * facts. An explicit id must identify the same directory or be unused.
   */
  async add(input: string, options: { name?: string; cwd?: string; source?: ProjectRecord["source"]; id?: string } = {}): Promise<AddResult> {
    return this.register(input, options);
  }

  async addCandidate(path: string, authorize: () => void): Promise<{ id: string; duplicate: boolean } | null> {
    const result = await this.register(path, { source: "discovered" }, { kind: "candidate", authorize });
    if (!result.ok && result.reason === "busy") throw new CommandError("busy");
    return result.ok ? { id: result.project.id, duplicate: !result.created } : null;
  }

  /** A daemon-issued folder handle has a different authority from a local socket proof.
   * Keep the same pin, retirement checks and exclusion from automatic history import. */
  async addBrowsedDirectory(path: string, directory: DirectoryIdentity, authorize: () => void) {
    const result = await this.register(path, { source: "picked" }, { kind: "picked", directory, authorize });
    if (!result.ok) throw new CommandError(result.reason === "busy" ? "busy" : "not_readable");
    return { id: result.project.id, duplicate: !result.created };
  }

  /** Called only with a verified local selection. Recheck its authority before committing. */
  async addPickedDirectory(path: string, directory: DirectoryIdentity, authorize: (writing: boolean) => void,
    release?: () => void): Promise<PickedProjectResult> {
    const result = await this.register(path, { source: "picked" }, { kind: "picked", directory, authorize, ...(release && { release }) });
    if (result.ok) return { ok: true, project: result.project.id, duplicate: !result.created };
    const { reason } = result;
    return { ok: false, reason: reason === "empty" ? "not_absolute"
      : reason === "invalid_name" || reason === "invalid_id" ? "unavailable" : reason };
  }

  private async register(input: string, options: { name?: string; cwd?: string; source?: ProjectRecord["source"]; id?: string },
    authorization?: RegistrationAuthorization): Promise<AddResult> {
    const candidate = authorization?.kind === "candidate" ? authorization : undefined;
    const picked = authorization?.kind === "picked" ? authorization : undefined;
    if (picked) {
      picked.authorize(false);
      if (!isAbsolute(input)) return { ok: false, reason: "not_absolute", detail: "path must be absolute" };
    }
    const check = await validateProjectPathAsync(input, { env: this.env, ...(options.cwd ? { cwd: options.cwd } : {}) });
    if (!check.ok) return check;
    if (candidate && (check.path !== input || deniedCandidatePath(check.path))) {
      return { ok: false, reason: "not_readable", detail: "candidate path is no longer eligible" };
    }
    if (picked && (deniedCandidatePath(input) || deniedCandidatePath(check.path))) {
      return { ok: false, reason: "not_readable", detail: "selected directory is ineligible" };
    }
    if (options.id !== undefined && !PROJECT_ID.test(options.id)) return { ok: false, reason: "invalid_id", detail: "project id must look like prj_name" };
    let name: string | null = null;
    if (options.name !== undefined) {
      name = cleanName(options.name);
      if (!name) return { ok: false, reason: "invalid_name", detail: `name must be 1–${MAX_NAME} printable characters` };
    }
    const opened = await this.probeDirectory(check.path);
    if (opened.status === "busy") return { ok: false, reason: "busy", detail: "folder check busy; try again" };
    if (opened.status === "folder_access" || opened.status === "unavailable") {
      return { ok: false, reason: "not_readable", detail: "needs folder access" };
    }
    const terminal = opened.status === "ready" ? opened.directory : undefined;
    if (picked) {
      if (!terminal) return { ok: false, reason: "not_readable", detail: "selected directory cannot be pinned" };
      if (!sameTerminalDirectory(terminal, { ...picked.directory, path: check.path })) {
        return { ok: false, reason: "not_found", detail: "selected directory has changed" };
      }
    }
    const git = await readGit(check.path, this.run, this.env);
    const dirty = git ? await readGitDirty(check.path, this.run, this.env).catch(() => null) : null;
    const primary = candidate && git?.root === check.path
      ? await isPrimaryGitCheckout(check.path, this.run, this.env) : false;
    const current = await validateProjectPathAsync(picked ? input : check.path, { env: this.env });
    if (!current.ok) {
      if (picked && current.reason !== "not_readable") {
        return { ok: false, reason: "not_found", detail: "directory changed during registration" };
      }
      return current;
    }
    const verified = terminal && await this.probeDirectory(current.path);
    if (verified?.status === "busy") return { ok: false, reason: "busy", detail: "folder check busy; try again" };
    if (verified?.status === "folder_access" || verified?.status === "unavailable") {
      return { ok: false, reason: "not_readable", detail: "needs folder access" };
    }
    if (current.path !== check.path ||
        (terminal && (!verified || verified.status !== "ready" || !sameTerminalDirectory(terminal, verified.directory)))) {
      return { ok: false, reason: "not_found", detail: "directory changed during registration" };
    }
    const commit: RegistryChange<AddResult> = (projects, retirement, pickedHistoryRoots) => {
      candidate?.authorize();
      picked?.authorize(true);
      // The async probe is only a preflight. Bind the original selection again
      // under the write lock and check its inode immediately before committing.
      const live = validateProjectPath(picked ? input : check.path, { env: this.env });
      if (!live.ok && live.reason === "not_readable") return { changed: false, result: live };
      if (!live.ok || live.path !== check.path ||
          (terminal && !verifyDirectoryName(terminal))) {
        return { changed: false, result: { ok: false, reason: "not_found", detail: "directory changed during registration" } };
      }
      const existing = projects.find(p => (p.path === check.path || p.path === input) &&
        (options.id === undefined || p.id === options.id));
      if (uncommittedRoot(retirement, check.path) || (options.id !== undefined &&
          (reservedProject(retirement, options.id) || projects.some(p => p.id === options.id && p !== existing)))) {
        return { changed: false, result: { ok: false, reason: "invalid_id", detail: "project id is unavailable for this directory" } };
      }
      if ((candidate || picked) && existing) {
        const changed = !!picked && existing.source === "picked" && rememberPickerRoots(pickedHistoryRoots, input, check.path);
        return { changed, result: { ok: true, project: existing, created: false } };
      }
      if (candidate && !primary) {
        return { changed: false, result: { ok: false, reason: "not_readable", detail: "candidate is not a primary git checkout" } };
      }
      const project: ProjectRecord = {
        id: existing?.id ?? options.id ?? freeId(projects, retirement, defaultProjectId(check.path)),
        path: check.path,
        terminalIdentity: terminal ? projectPin(terminal) : existing?.terminalIdentity ?? null,
        name: name ?? (existing?.name ?? basename(check.path)),
        remote: git?.remote ?? null,
        branch: git?.branch ?? null,
        ...(typeof dirty === "boolean" && { dirty }),
        addedAt: existing ? existing.addedAt : this.now(),
        lastUsedAt: existing?.lastUsedAt ?? null,
        source: existing?.source ?? options.source ?? "manual",
      };
      if (picked) {
        rememberPickerRoots(pickedHistoryRoots, input, check.path);
      }
      put(projects, project);
      return { changed: true, result: { ok: true, project, created: !existing } };
    };
    try {
      return changeRegistry(this.file, commit);
    } finally {
      picked?.release?.();
    }
  }

  async remove(idOrPath: string): Promise<boolean> {
    return changeRegistry(this.file, (projects, retirement) => {
      const removed = projects.filter(p => p.id === idOrPath || p.path === idOrPath);
      if (!removed.length || removed.some(p => reservedProject(retirement, p.id))) return { changed: false, result: false };
      retirement.reserved.push(...new Set(removed.map(p => p.id)));
      projects.splice(0, projects.length, ...projects.filter(p => !removed.includes(p)));
      return { changed: true, result: true };
    });
  }

  async rename(id: string, name: string): Promise<ProjectRecord | null> {
    const clean = cleanName(name);
    if (!clean) return null;
    return this.update(id, { name: clean });
  }

  /** Records that a thread started in the project (the picker sorts by it). */
  async touch(id: string, at: number = this.now()): Promise<ProjectRecord | null> {
    return this.update(id, { lastUsedAt: at });
  }

  /** Reads the branch, remote and git dirty state again. Discard the result if the registration changed meanwhile. */
  async refresh(id: string): Promise<ProjectRecord | null> {
    const p = this.get(id);
    if (!p) return null;
    const git = await readGit(p.path, this.run, this.env);
    const dirty = git ? await readGitDirty(p.path, this.run, this.env).catch(() => null) : null;
    const dirtyPatch: { dirty?: boolean | undefined } = typeof dirty === "boolean" ? { dirty } : !git ? { dirty: undefined } : {};
    return this.update(id, { remote: git?.remote ?? null, branch: git?.branch ?? null, ...dirtyPatch }, p);
  }

  /** Older CLI registrations contained just id and path. Recover their repository keys in place. */
  async refreshLegacyProjects(options: { shouldStop?: () => boolean } = {}): Promise<void> {
    if (options.shouldStop?.()) return;
    await Promise.all(this.list().filter(project => project.addedAt === null && project.remote === null).map(async project => {
      if (options.shouldStop?.()) return;
      if ((await this.folderAccess(project.path)).status !== "ready") return;
      if (options.shouldStop?.()) return;
      const run: Runner = (argv, runOpts) => this.run(argv, { ...runOpts, background: { root: project.path, queue: true, log: this.log } });
      const git = await readGit(project.path, run, this.env).catch(error => {
        if (!(error instanceof BackgroundExecDeferred) && !(error instanceof CommandError && error.code === "unavailable")) throw error;
        return null;
      });
      if (options.shouldStop?.()) return;
      if (git?.remote) await this.update(project.id, { remote: git.remote, branch: git.branch }, project);
    }));
  }

  /**
   * Refreshes git dirty state for registered projects with bounded concurrency and timeout so inventory
   * refresh stays responsive and never blocks startup or triggers folder access prompts.
   */
  async refreshProjectDirtyStates(options: { concurrency?: number; timeoutMs?: number; shouldStop?: () => boolean } = {}): Promise<boolean> {
    return this.dirtyRefreshTask ??= (async () => {
      if (options.shouldStop?.()) return false;
      const projects = this.list();
      if (!projects.length) return false;
      const concurrency = Math.max(1, Math.min(8, options.concurrency ?? 4));
      const timeoutMs = Math.max(250, options.timeoutMs ?? 3_000);
      let cursor = 0;
      let anyChanged = false;
      const worker = async () => {
        while (cursor < projects.length && !options.shouldStop?.()) {
          const project = projects[cursor++]!;
          try {
            if ((await this.folderAccess(project.path)).status !== "ready") continue;
            if (options.shouldStop?.()) return;
            const run: Runner = (argv, runOpts) => this.run(argv, {
              ...runOpts,
              timeoutMs: Math.min(runOpts?.timeoutMs ?? timeoutMs, timeoutMs),
              background: { root: project.path, queue: true, log: this.log },
            });
            const dirty = await readGitDirty(project.path, run, this.env);
            if (options.shouldStop?.()) return;
            if (typeof dirty === "boolean") {
              if (dirty !== project.dirty) {
                const updated = this.update(project.id, { dirty }, project);
                if (updated) anyChanged = true;
              }
            } else if (project.dirty !== undefined) {
              const updated = this.update(project.id, { dirty: undefined }, project);
              if (updated) anyChanged = true;
            }
          } catch (error) {
            if (!(error instanceof BackgroundExecDeferred) && !(error instanceof CommandError && error.code === "unavailable")) {
              this.log(`project dirty probe failed id=${project.id}`);
            }
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(concurrency, projects.length) }, () => worker()));
      return anyChanged;
    })().finally(() => { this.dirtyRefreshTask = undefined; });
  }

  /** Registered projects whose directory no longer passes validation. */
  problems(): { id: string; reason: PathProblem }[] {
    const out: { id: string; reason: PathProblem }[] = [];
    for (const p of this.list()) {
      const check = validateProjectPath(p.path, { env: this.env });
      if (!check.ok) out.push({ id: p.id, reason: check.reason });
    }
    return out;
  }

  /** Directories recent runtime sessions used that are not registered yet. Read-only. */
  async suggestions(options: Omit<DiscoverOptions, "env" | "run"> & { requireGit?: boolean } = {}): Promise<ProjectCandidate[]> {
    return discoverProjects({ ...options, env: this.env, run: this.run, log: this.log,
      folderReady: async path => (await this.folderAccess(path)).status === "ready", exclude: this.list().map(p => p.path) });
  }

  private update(
    id: string,
    patch: Partial<Omit<ProjectRecord, "dirty">> & { dirty?: boolean | undefined },
    expected?: ProjectRecord,
  ): ProjectRecord | null {
    return changeRegistry<ProjectRecord | null>(this.file, (projects) => {
      const p = projects.findLast((x) => x.id === id);
      if (!p || (expected && (
        p.path !== expected.path
        || p.addedAt !== expected.addedAt
        || (("remote" in patch || "branch" in patch) && (p.remote !== expected.remote || p.branch !== expected.branch))
        || ("dirty" in patch && p.dirty !== expected.dirty)
      ))) {
        return { changed: false, result: null };
      }
      const { dirty, ...rest } = patch;
      const updated: ProjectRecord = { ...p, ...rest };
      if ("dirty" in patch) {
        if (dirty === undefined) delete updated.dirty;
        else updated.dirty = dirty;
      }
      const same = p.name === updated.name && p.remote === updated.remote && p.branch === updated.branch
        && p.dirty === updated.dirty && p.lastUsedAt === updated.lastUsedAt && p.source === updated.source;
      if (same) return { changed: false, result: p };
      put(projects, updated);
      return { changed: true, result: updated };
    });
  }
}

/** A fixed registry, for tests (#109's). */
export class StaticProjectRegistry implements ProjectRegistry {
  private readonly projects: Map<string, Project>;
  constructor(projects: readonly Project[]) {
    this.projects = new Map(projects.map((p) => [p.id, p]));
  }
  resolve(id: string): Project | undefined {
    return this.projects.get(id);
  }
}

/**
 * `bosun project add PATH [--id ID]`: resolve the directory against the working directory,
 * then allocate or update the exact registration under the registry lock.
 */
export async function addProject(paths: BosunPaths, dir: string, id?: string): Promise<Project> {
  ensureHome(paths);
  const requested = resolve(dir);
  if (!existsSync(requested)) throw new Error("not a directory");
  const path = realpathSync(requested);
  if (!statSync(path).isDirectory()) throw new Error("not a directory");
  const base = id ?? defaultProjectId(requested);
  if (!PROJECT_ID.test(base)) throw new Error("project id must look like prj_name");
  const terminal = terminalDirectory(path);
  const git = await readGit(path);
  const dirty = git ? await readGitDirty(path).catch(() => null) : null;
  return changeRegistry(projectsPath(paths), (projects, retirement) => {
    if (!directoryNameStat(path) || (terminal && !verifyDirectoryName(terminal))) throw new Error("directory changed during registration");
    const existing = id === undefined ? projects.find(p => realOrSelf(p.path) === path) : undefined;
    const project = { id: existing?.id ?? (id === undefined && reservedProject(retirement, base) ? freeId(projects, retirement, base) : base), path };
    if (uncommittedRoot(retirement, path) || reservedProject(retirement, project.id)) {
      throw new Error("project id is unavailable for this directory");
    }
    const current = projects.findLast(p => p.id === project.id);
    if (current && realOrSelf(current.path) !== path) {
      if (id === undefined) throw new Error(`project id ${project.id} is taken; pass --id`);
      throw new Error("project id is unavailable for this directory");
    }
    const sameDirectory = current !== undefined;
    // #109 moves a re-registered id to the end of the file, which is also list order.
    for (let i = projects.length - 1; i >= 0; i--) if (projects[i]?.id === project.id) projects.splice(i, 1);
    projects.push({
      ...project,
      terminalIdentity: terminal ? projectPin(terminal) : (sameDirectory ? current.terminalIdentity : undefined) ?? null,
      name: sameDirectory ? current.name : basename(path),
      remote: git?.remote ?? null,
      branch: git?.branch ?? null,
      ...(typeof dirty === "boolean" && { dirty }),
      addedAt: sameDirectory ? current.addedAt : Date.now(),
      lastUsedAt: sameDirectory ? current.lastUsedAt : null,
      source: sameDirectory && current.source === "picked" ? "picked" : "manual",
    });
    return { changed: true, result: project };
  });
}

/** #109's `listProjects`: `{ id, path }` in file order. */
export function listProjects(paths: BosunPaths): Project[] {
  return readProjectsFile(projectsPath(paths)).map((p) => ({ id: p.id, path: p.path }));
}
