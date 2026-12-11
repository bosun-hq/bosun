import { constants, lstatSync, readFileSync, realpathSync } from "node:fs";
import { lstat, mkdir, open, realpath } from "node:fs/promises";
import { join } from "node:path";
import { canonicalize } from "@bosun/crypto";
import {
  isWorkspaceCommit, MAX_WORKSPACE_ATTACHMENTS, ProtocolError, WORKSPACE_CLEANED, WORKSPACE_ITEM,
  type WorkspaceCleanup, type WorkspaceCleanupAfter, type WorkspaceCleanupBlocker, type WorkspaceCommand, type WorkspaceView,
} from "@bosun/protocol";
import type { ProjectRegistry } from "../projects.ts";
import type { DaemonStore } from "../store.ts";
import type { DirectoryIdentity } from "../terminal/cwd.ts";
import type { ThreadWriter } from "../writer.ts";
import { attachmentOf, attachmentsOf, countAttached, deleteAttachment, insertAttachment, isAttached, type Attachment, type LinkedData } from "./attachments.ts";
import { linkedScope } from "./attach-targets.ts";
import { ContinuationPins } from "./continuation-pins.ts";
import { folderProbeRoot, protectedFolderRoot, runFolderProbeWorker, scheduleFolderProbe, type FolderProbeDelay } from "./folder-probe.ts";
import { chainContains, directoryIdentityAt, type AncestorChain } from "./linked-identity.ts";
import { checkLinked, probeLinked, type LinkedCheck } from "./linked-verify.ts";
import { resolveWorkspaceBase, workspacePrTarget, type WorkspacePrTarget } from "./workspace-base.ts";
import {
  canonical, gitCommit, gitCommon, gitWorktrees, protectedWorkspaceBlockers, safeOutput, visibleWorkspaceIndex,
  within, workspaceBytes, workspaceGit, workspaceStatus, type GitWorktree, type WorkspaceStatus,
} from "./workspace-git.ts";

const cleanupDelays = { off: 0, "1h": 3_600_000, "2h": 7_200_000, "6h": 21_600_000, "24h": 86_400_000 } satisfies Record<WorkspaceCleanupAfter, number>;
export const WORKSPACE_CLEANUP_INTERVAL = 5 * 60_000;
const DISCARD_TTL = 10 * 60_000;
const threadId = /^thr_[A-Za-z0-9_-]{1,100}$/;

type RuntimeState = { active: boolean; terminalAt: number | null; generation: string; attemptEndedAt?: number | null };
type Integration = { head: string; at: number; method: "ancestry" | "pr" };
type Discard = { head: string; status: string; generation: string; expiresAt: number; bind: string };
type Removal = {
  head: string; bytes: number; scheduled: boolean; integration: Integration | null; discard: Discard | null;
};
type Workspace = {
  id: string;
  owner: string;
  request: string;
  orchestrationVersion?: 1;
  requestedBase: string | null;
  project: string;
  checkout: string;
  common: string;
  path: string;
  branch: string;
  baseCommit: string;
  baseRef: string | null;
  prTarget: WorkspacePrTarget | null;
  provisionStarted: boolean;
  gitDir?: string;
  pinned: boolean;
  terminalAt: number | null;
  integration: Integration | null;
  cleanAt: number | null;
  discard: Discard | null;
  bytes?: number;
  cleanupBlockers?: WorkspaceCleanupBlocker[];
  editorPids?: number[] | undefined;
  removal?: Removal;
  cleaned?: { at: number; bytes: number };
  /** Counts every change to the rows attached to this workspace. Absent means 0; it never decreases. */
  roster?: number;
};

/** Runs after one observation of the initial-launch checks; tests place a change there. */
export type InitialObservation = (after: "head" | "status" | "index") => unknown;

type WorkspaceOptions = {
  home: string;
  owner: string;
  store: DaemonStore;
  projects: ProjectRegistry;
  now: () => number;
  activeOwner: () => boolean;
  runtime: (thread: string) => RuntimeState;
  idleAdapter: (thread: string) => Promise<void>;
  hasTunnel: (thread: string) => boolean;
  reserveProject?: (project: string) => Disposable | undefined;
  projectAvailable?: (project: string) => boolean;
  writer: (thread: string) => ThreadWriter | undefined;
  mergedPr: (target: WorkspacePrTarget, branch: string, head: string) => Promise<number | null>;
  changed: () => void;
  error: () => void;
  log?: (message: string) => void;
  /** An attached worktree was just proven absent or replaced: settle its thread. */
  proven?: (thread: string) => void;
  /** The writer's threads that have a working directory of their own, for activity inside a worktree. */
  threadRoots?: () => Iterable<{ thread: string; cwd: string; recovered: boolean }>;
};

/** A provisioned, not cleaned workspace, as attach admission and the listing see it. */
export type ManagedTarget = {
  id: string; path: string; checkout: string; baseCommit: string; bytes?: number; task: boolean; pinned: boolean;
};

/** The places that take a bound thread's directory (§5.11); each is audited in root-consumers.test.ts. */
export type RootPurpose =
  "artifact" | "read" | "recall" | "watch" | "runtime" | "subtask" | "editor" | "terminal";
type Directory = { path: string; identity: DirectoryIdentity };
/** A bound directory just verified, with the identities a consumer checks what it opens against. */
export type VerifiedRoot = Directory & { gitDir: Directory; common: Directory };
export type Binding =
  | { kind: "owned"; row: Workspace }
  | { kind: "managed"; row: Workspace | undefined; attachment: Attachment }
  | { kind: "linked"; attachment: Attachment };

function directoryAt(path: string): Directory | undefined {
  try {
    const identity = directoryIdentityAt(path);
    return identity && { path, identity };
  } catch {
    return;
  }
}

function sameDirectory({ path, identity }: Directory): boolean {
  const now = directoryAt(path)?.identity;
  return !!now && now.device === identity.device && now.inode === identity.inode && now.birthtimeNs === identity.birthtimeNs;
}

function fail(code: string): never { throw new ProtocolError(code, code); }
function hash(value: unknown): string {
  return new Bun.CryptoHasher("sha256").update(canonicalize(value)).digest("base64url");
}

async function present(path: string): Promise<boolean> {
  try { await lstat(path); return true; } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

function runningProcess(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

async function pinnedIntegrationRef(git: ReturnType<typeof workspaceGit>, commit: string): Promise<string | null> {
  const symbolic = await git("symbolic-ref", "--quiet", "HEAD");
  const ref = symbolic.stdout.trim();
  if (symbolic.exitCode !== 0 || !ref.startsWith("refs/heads/")) return null;
  const tip = await gitCommit(git, ref);
  return tip && (await git("merge-base", "--is-ancestor", commit, tip)).exitCode === 0 ? ref : null;
}

function cleanupTerminalAt(row: Workspace, runtime: RuntimeState): number | null {
  return row.orchestrationVersion === 1 ? runtime.attemptEndedAt ?? null : runtime.terminalAt;
}

function eligibleBranch(row: Workspace, tree: GitWorktree): boolean {
  return tree.branch === `refs/heads/${row.branch}` || row.orchestrationVersion === 1 && tree.branch === null;
}

export class Workspaces {
  private readonly root: string;
  private readonly tails = new Map<string, Promise<unknown>>();
  private readonly removing = new Set<string>();
  private readonly checkoutLocks = new Set<string>();
  private readonly pathChecks = new Map<string, Promise<boolean | FolderProbeDelay>>();
  private readonly missingChecks = new Map<string, Promise<boolean | FolderProbeDelay>>();
  private tick: Promise<void> | undefined;
  private readonly rootIdentities = new Map<string, DirectoryIdentity>();
  readonly continuations: ContinuationPins;
  /** A test seam between a root's verification and its use. */
  afterVerify?: (thread: string, purpose: RootPurpose) => void;

  constructor(private readonly options: WorkspaceOptions) {
    this.root = join(realpathSync(options.home), "worktrees");
    this.continuations = new ContinuationPins(options.store);
    // `workspace_attachments` is created by its local fence's schema, so that it is guarded before any write.
    options.store.log.db.run(`
      CREATE TABLE IF NOT EXISTS isolated_workspaces (id TEXT PRIMARY KEY, data TEXT NOT NULL) STRICT;
      CREATE TABLE IF NOT EXISTS workspace_cleanup (owner TEXT PRIMARY KEY, after TEXT NOT NULL) STRICT;
      CREATE TABLE IF NOT EXISTS workspace_link_key (
        id INTEGER PRIMARY KEY CHECK (id = 1), device TEXT NOT NULL, generation INTEGER NOT NULL, key BLOB NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS continuation_pins (
        thread TEXT PRIMARY KEY, ancestors TEXT NOT NULL, complete INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS workspace_attach_seq (id INTEGER PRIMARY KEY CHECK (id = 1), value INTEGER NOT NULL) STRICT;
    `);
  }

  private get(id: string): Workspace | undefined {
    const row = this.options.store.log.db.query<{ data: string }, [string]>(
      "SELECT data FROM isolated_workspaces WHERE id = ?",
    ).get(id);
    if (!row) return;
    const workspace = JSON.parse(row.data) as Workspace;
    if (workspace.owner === this.options.owner) return workspace;
  }

  private ids(): string[] {
    return this.options.store.log.db.query<{ id: string }, []>(
      "SELECT id FROM isolated_workspaces",
    ).all().map(row => row.id);
  }

  /** Attachment changes write the stored `roster` directly; a copy held across them must not undo one. */
  private syncRoster(workspace: Workspace): void {
    const stored = this.get(workspace.id)?.roster ?? 0;
    if (stored <= (workspace.roster ?? 0)) return;
    workspace.roster = stored;
    workspace.discard = null;
  }

  private save(workspace: Workspace): void {
    this.syncRoster(workspace);
    this.options.store.log.db.run("INSERT OR REPLACE INTO isolated_workspaces VALUES (?, ?)", [workspace.id, JSON.stringify(workspace)]);
  }

  /** Run `work` under the lock that cleanup and attach admission share for a target. */
  locked<T>(key: string, work: () => Promise<T>): Promise<T> {
    return this.serial(key, work);
  }

  private serial<T>(id: string, work: () => Promise<T>): Promise<T> {
    const path = this.get(id)?.path;
    if (path && this.checkoutLocked(path)) return Promise.reject(new ProtocolError("busy", "busy"));
    const next = (this.tails.get(id) ?? Promise.resolve()).catch(() => {}).then(work).finally(() => {
      if (this.tails.get(id) === next) this.tails.delete(id);
    });
    this.tails.set(id, next);
    return next;
  }

  get after(): WorkspaceCleanupAfter {
    return this.options.store.log.db.query<{ after: WorkspaceCleanupAfter }, [string]>(
      "SELECT after FROM workspace_cleanup WHERE owner = ?",
    ).get(this.options.owner)?.after ?? "2h";
  }

  inventory(): WorkspaceCleanup {
    return { after: this.after, bytes: this.ids().reduce((total, id) => total + (this.get(id)?.bytes ?? 0), 0) };
  }

  owns(id: string): boolean { return !!this.get(id); }

  /** Confirm absence at the recorded daemon-owned path. Permission or transient errors prove nothing. */
  async missing(id: string, project: string, cwd: string): Promise<boolean> {
    const row = this.get(id);
    if (!row?.gitDir || row.cleaned || row.removal || !threadId.test(id) ||
        row.project !== project || row.path !== cwd || row.path !== join(this.root, id)) return false;
    return await scheduleFolderProbe(this.missingChecks, row.path, "state", async () => {
      try {
        if (!await present(this.root)) return true;
        await this.verifyRoot(row);
        return !await present(row.path);
      } catch {
        return false;
      }
    }) === true;
  }

  projectIds(): string[] {
    return this.ids().flatMap(id => {
      const row = this.get(id);
      return row ? [row.project] : [];
    });
  }

  projectBusy(project: string): boolean {
    return this.ids().some(id => {
      const row = this.get(id);
      return row?.project === project && !row.cleaned &&
        (!!row.removal || row.provisionStarted && !row.gitDir || this.editorOpen(row));
    });
  }

  checkoutLocked(path: string): boolean {
    // Checkout keys and admitted runtime cwd values are canonical. Resolving an
    // unrelated caller's cwd here can block dispatch before its folder probe.
    return this.checkoutLocks.has(path);
  }

  lockCheckout(path: string): () => void {
    if (this.checkoutLocked(path) || this.ids().some(id => {
      const row = this.get(id);
      return row?.path === path && (this.tails.has(id) || row.removal);
    })) fail("busy");
    this.checkoutLocks.add(path);
    return () => { this.checkoutLocks.delete(path); };
  }

  checkoutLocation(id: string, project: string, checkout: string) {
    const row = this.get(id);
    if (!row?.gitDir || row.project !== project || row.path !== join(this.root, id) ||
        row.cleaned || !this.hasRegisteredPath(row, checkout)) return;
    const root = lstatSync(this.root);
    if (!root.isDirectory() || root.uid !== process.getuid?.() || (root.mode & 0o077) !== 0 ||
        realpathSync(this.root) !== this.root || !within(join(row.common, "worktrees"), row.gitDir)) return;
    return { root: row.path, gitDir: row.gitDir, common: row.common };
  }

  destroyed(id: string): boolean { return !!this.get(id)?.cleaned; }

  terminalCheckout(id: string, project: string): string | undefined {
    const row = this.get(id);
    if (row?.project === project) return row.checkout;
  }

  importRoots(): { path: string; project: string }[] {
    return this.ids().flatMap(id => {
      const row = this.get(id);
      if (!row) return [];
      const checkout = this.options.projects.resolve(row.project);
      const path = checkout && this.accessRoot(id, checkout.path);
      return path ? [{ path, project: row.project }] : [];
    });
  }

  matches(id: string, request: string | null): boolean {
    const attached = this.get(id) ? undefined : attachmentOf(this.options.store.log.db, id)?.data.request;
    return (this.get(id)?.request ?? attached ?? null) === request;
  }

  blocked(id: string): boolean {
    const row = this.get(id);
    return this.removing.has(id) || !!(row?.removal || row?.cleaned) || !row && this.missingAttachment(id);
  }

  /** A thread bound to a worktree it does not own. */
  attached(thread: string): boolean {
    const kind = this.binding(thread)?.kind;
    return kind === "managed" || kind === "linked";
  }

  /** Its worktree was proven absent or replaced. The state never reverts. */
  missingAttachment(thread: string): boolean {
    return attachmentOf(this.options.store.log.db, thread)?.state === "missing";
  }

  removalPending(id: string): boolean {
    return this.removing.has(id) || !!this.get(id)?.removal;
  }

  // Keep file, PR and port reads scoped to the recorded worktree while it still exists.
  accessRoot(id: string, checkout: string): string | undefined {
    const row = this.get(id);
    if (!row) return checkout;
    if (this.blocked(id) || !this.hasRegisteredPath(row, checkout)) return;
    return row.path;
  }

  /** Runtime wires use recorded registration here. Disk access is verified separately before use. */
  recordedRoot(id: string, checkout: string): string | undefined {
    const row = this.get(id);
    if (!row) {
      const attachment = attachmentOf(this.options.store.log.db, id);
      if (!attachment) return checkout;
      if (attachment.state === "attached" && this.options.projects.resolve(attachment.project)?.path === checkout) {
        return String(attachment.data.path);
      }
      return;
    }
    if (!this.blocked(id) && row.gitDir && row.checkout === checkout) return row.path;
  }

  async verifyRuntimeRoot(id: string, checkout: string): Promise<boolean> {
    const row = this.get(id);
    if (!row) return true;
    if (this.blocked(id) || !await this.verifyRegisteredPath(row, checkout)) return false;
    const current = this.get(id);
    return current?.gitDir === row.gitDir && current?.checkout === checkout && !this.blocked(id);
  }

  private async verifyRegisteredPath(row: Workspace, checkout: string): Promise<boolean> {
    const gitDir = row.gitDir;
    if (!gitDir || row.checkout !== checkout) return false;
    const dotGit = join(row.path, ".git");
    const sameText = async (file: string, expected: string): Promise<boolean> => {
      const fd = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const stat = await fd.stat();
        return stat.isFile() && stat.size === Buffer.byteLength(expected) && await fd.readFile("utf8") === expected;
      } finally {
        await fd.close();
      }
    };
    const inspect = async (dir: string, marker: string, expected: string, registeredRoot?: string): Promise<boolean | FolderProbeDelay> => {
      try {
        return (!registeredRoot || await realpath(registeredRoot) === registeredRoot) && await realpath(dir) === dir &&
          await sameText(marker, expected);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        return code === "ENOENT" || code === "ENOTDIR" || code === "ELOOP" ? false : "folder_access";
      }
    };
    const backPointer = join(gitDir, "gitdir");
    const root = folderProbeRoot(gitDir, undefined, this.options.home);
    const expected = `${dotGit}\n`;
    const results = await Promise.all([
      scheduleFolderProbe(this.pathChecks, dotGit, "state",
        () => inspect(row.path, dotGit, `gitdir: ${gitDir}\n`)),
      scheduleFolderProbe(this.pathChecks, backPointer, root, () => protectedFolderRoot(root)
        ? runFolderProbeWorker({ kind: "marker", directory: gitDir, marker: backPointer, expected, registeredRoot: checkout })
          .catch(() => "folder_access" as const)
        : inspect(gitDir, backPointer, expected, checkout)),
    ]);
    if (results.includes("busy")) fail("busy");
    if (results.includes("folder_access")) fail("not_readable");
    return results.every(result => result === true);
  }

  private hasRegisteredPath(row: Workspace, checkout: string): boolean {
    if (!row.gitDir) return false;
    try {
      const dotGit = join(row.path, ".git");
      if (realpathSync(checkout) === row.checkout && realpathSync(row.path) === row.path && lstatSync(dotGit).isFile() &&
          realpathSync(row.gitDir) === row.gitDir &&
          readFileSync(dotGit, "utf8") === `gitdir: ${row.gitDir}\n` &&
          readFileSync(join(row.gitDir, "gitdir"), "utf8") === `${dotGit}\n`) return true;
    } catch { /* Missing or relocated worktrees cannot serve reads. */ }
    return false;
  }

  async openEditor<T extends { pid: number; exited: Promise<number> }>(path: string, launch: (isolated: boolean) => T): Promise<T> {
    const rows = this.ids().map(id => this.get(id));
    const row = rows.find(row => row?.path === path);
    if (!row) {
      const proc = launch(false);
      // An editor opened inside a worktree is activity in it.
      const containing = rows.find(row => row && !row.cleaned && within(row.path, path));
      if (containing) this.trackEditor(containing, proc);
      return proc;
    }
    using reservation = this.options.reserveProject?.(row.project);
    if (!await this.verifyRuntimeRoot(row.id, row.checkout) || this.blocked(row.id)) fail("busy");
    const verified = this.verifiedRoot(row.id, "editor");
    if (!verified) fail("unavailable");
    const proc = launch(true);
    this.trackEditor(row, proc);
    // The editor may already have opened a replacement: an accepted limit, since Bosun writes nothing through it.
    if (!this.unchanged(verified)) fail("unavailable");
    return proc;
  }

  private trackEditor(row: Workspace, proc: { pid: number; exited: Promise<number> }): void {
    row.editorPids = [...new Set([...(row.editorPids ?? []), proc.pid])];
    this.options.store.durable(() => this.save(row));
    void proc.exited.then(() => {
      const current = this.get(row.id);
      if (current?.editorPids?.includes(proc.pid)) {
        this.save({ ...current, editorPids: current.editorPids.filter(pid => pid !== proc.pid) });
      }
    }).catch(this.options.error);
  }

  async reserve(
    id: string, project: string, checkout: string, base: string | undefined, request: string, orchestrationVersion?: 1,
  ): Promise<string> {
    return this.serial(id, async () => {
      using reservation = this.options.reserveProject?.(project);
      const saved = this.get(id);
      if (saved) {
        if (saved.request !== request || saved.orchestrationVersion !== orchestrationVersion) fail("thread_exists");
        return saved.path;
      }
      if (!threadId.test(id) || this.options.store.thread(id)) fail("thread_exists");
      checkout = await canonical(checkout) ?? fail("not_a_repo");
      const git = workspaceGit(checkout);
      const resolved = await resolveWorkspaceBase(checkout, base);
      if ("error" in resolved) fail(resolved.error);
      const top = await git("rev-parse", "--show-toplevel");
      if (top.exitCode === null) fail("unavailable");
      if (top.exitCode !== 0 || await canonical(top.stdout.replace(/\n$/, "")) !== checkout) fail("not_a_repo");
      const common = await gitCommon(git);
      if (!common) fail("not_a_repo");
      const baseRef = resolved.ref ?? (orchestrationVersion === 1 ? await pinnedIntegrationRef(git, resolved.commit) : null);
      const prTarget = await workspacePrTarget(git, baseRef);
      if (!this.options.activeOwner()) fail("denied");
      const path = join(this.root, id);
      this.options.store.durable(() => this.save({
        id, owner: this.options.owner, request, requestedBase: base ?? null, project, checkout, common, path, branch: `bosun/${id}`,
        baseCommit: resolved.commit, baseRef, prTarget, provisionStarted: false, pinned: false,
        terminalAt: null, integration: null, cleanAt: null, discard: null,
        ...(orchestrationVersion === 1 ? { orchestrationVersion } : { bytes: 0 }),
      }));
      return path;
    });
  }

  private async verifyRoot(row: Workspace): Promise<void> {
    const info = await lstat(this.root);
    if (row.path !== join(this.root, row.id) || !within(this.root, row.path) ||
        !info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0 ||
        await canonical(this.root) !== this.root) fail("denied");
  }

  private async verifyRepository(row: Workspace) {
    await this.verifyRoot(row);
    if (await canonical(this.options.projects.resolve(row.project)?.path ?? "") !== row.checkout || await canonical(row.checkout) !== row.checkout) fail("not_found");
    const git = workspaceGit(row.checkout);
    if (await gitCommon(git) !== row.common) fail("not_found");
    const trees = await gitWorktrees(git);
    if (trees.some(tree => tree.path !== row.path && (tree.path === this.root ||
      within(tree.path, this.root)))) fail("denied");
    return { git, trees, tree: trees.find(tree => tree.path === row.path) };
  }

  /**
   * Create or recover the worktree of `id`. For a subtask's initial launch (`launch`), every branch ends with the
   * initial-launch checks (§8.4.1): `exact` adds the cleanliness checks of an exact start.
   */
  async provision(id: string, launch?: { exact: boolean }): Promise<void> {
    return this.serial(id, async () => {
      const row = this.get(id);
      if (!row) fail("not_found");
      // A removed or removing tree was not shown to differ, so a launch reports that it could not check it.
      if (row.cleaned || row.removal) fail(launch ? "unavailable" : "not_found");
      using reservation = this.options.reserveProject?.(row.project);
      if (!this.options.activeOwner()) fail("denied");
      await mkdir(this.root, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "EEXIST") throw error;
      });
      const { git, tree, trees } = await this.verifyRepository(row);
      const ref = `refs/heads/${row.branch}`;
      if (row.gitDir && launch) return this.observeInitial(id, launch.exact);
      if (row.gitDir && !this.blocked(id) && await this.verifyRegisteredPath(row, row.checkout) && tree?.branch === ref) return;
      if (row.gitDir) fail("conflict");
      const tip = await gitCommit(git, ref);
      if (!row.provisionStarted) {
        if (tip || tree || await present(row.path)) fail("conflict");
        row.provisionStarted = true;
        this.options.store.durable(() => this.save(row));
      }
      if (!this.options.activeOwner()) fail("denied");
      if (!tree) {
        if (await present(row.path) || (tip && tip !== row.baseCommit) || trees.some(other => other.branch === ref)) fail("conflict");
        const created = await git("worktree", "add", "--no-guess-remote",
          ...(tip ? ["--", row.path, row.branch] : ["-b", row.branch, "--", row.path, row.baseCommit]));
        if (created.exitCode !== 0) fail("unavailable");
        // The runtime starts only from the commit recorded at admission.
        const head = await gitCommit(workspaceGit(row.path), "HEAD");
        if (head !== row.baseCommit) {
          await git("worktree", "remove", "--force", "--", row.path);
          if (!tip && head) await git("update-ref", "-d", ref, head);
          fail("unavailable");
        }
      } else if (tree.locked || tree.branch !== ref || !launch && tree.head !== row.baseCommit || !await present(row.path)) {
        // A launch checks the commit after the registration is saved, which places a changed tree under cleanup.
        fail("conflict");
      }
      const cwd = workspaceGit(row.path);
      const gitDir = await cwd("rev-parse", "--absolute-git-dir");
      const directory = gitDir.exitCode === 0 && await canonical(gitDir.stdout.replace(/\n$/, ""));
      if (!directory || !within(join(row.common, "worktrees"), directory) || await canonical(row.path) !== row.path ||
          await gitCommon(cwd) !== row.common) fail("conflict");
      row.gitDir = directory;
      const bytes = await this.measure(row);
      if (bytes !== undefined) row.bytes = bytes;
      this.options.store.durable(() => this.save(row));
      this.options.changed();
      if (launch) await this.observeInitial(id, launch.exact);
    });
  }

  /**
   * The final check of a launch, again immediately before the handoff (§8.4.1). `between` is a test seam that runs after
   * an observation; after the last one it is not awaited.
   */
  async verifyInitial(id: string, options: { exact: boolean; between?: InitialObservation }): Promise<void> {
    return this.serial(id, async () => {
      const row = this.get(id);
      if (!row) fail("not_found");
      using reservation = this.options.reserveProject?.(row.project);
      if (!this.options.activeOwner()) fail("denied");
      await this.observeInitial(id, options.exact, options.between);
    });
  }

  /**
   * Successive read-only observations of the attempt's own worktree; the caller holds its lock. A verified difference is
   * `conflict`; a check that cannot complete, or a hidden index entry, is `unavailable`. Nothing is changed either way.
   */
  private async observeInitial(id: string, exact: boolean, between?: InitialObservation): Promise<void> {
    const row = this.get(id);
    if (!row) fail("not_found");
    if (this.blocked(id)) fail("unavailable");
    if (!await present(this.root)) fail("conflict");
    const { tree } = await this.verifyRepository(row);
    if (!await this.verifyRegisteredPath(row, row.checkout) || tree?.branch !== `refs/heads/${row.branch}` || tree.locked) {
      fail("conflict");
    }
    const git = workspaceGit(row.path);
    const head = await git("rev-parse", "--verify", "--end-of-options", "HEAD^{commit}");
    if (head.exitCode !== 0 || !isWorkspaceCommit(head.stdout.trim())) fail("unavailable");
    if (tree.head !== row.baseCommit || head.stdout.trim() !== row.baseCommit) fail("conflict");
    await between?.("head");
    if (!exact) return;
    if (safeOutput(await git("status", "--porcelain=v2", "-z", "--untracked-files=all", "--ignore-submodules=none"))) {
      fail("conflict");
    }
    await between?.("status");
    const visible = await visibleWorkspaceIndex(row.path);
    between?.("index");
    if (!visible) fail("unavailable");
  }

  publishInitial(id: string, writer: ThreadWriter): void {
    const row = this.get(id);
    if (row) this.publish(row, "active", undefined, writer);
  }

  private publish(row: Workspace, state: WorkspaceView["state"], status?: WorkspaceStatus, writer = this.options.writer(row.id)): void {
    if (!writer || !this.options.activeOwner()) return;
    // While any thread is attached or being attached, the workspace is kept and offers no cleanup (§5.11).
    const attachments = state === "cleaned" ? [] : attachmentsOf(this.options.store.log.db, row.id);
    const held = attachments.length > 0;
    const attached = attachments.filter(a => a.state !== "prepared" && this.options.store.thread(a.thread))
      .map(a => a.thread).sort().slice(0, MAX_WORKSPACE_ATTACHMENTS);
    if (held) state = "kept";
    const data: WorkspaceView = {
      id: row.id, owner: row.owner, branch: row.branch, baseCommit: row.baseCommit, pinned: row.pinned,
      state, cleanAt: held ? null : row.cleanAt,
      // A top-level row is reserved with a placeholder `bytes`; only a provisioned one has measured it.
      ...(row.bytes !== undefined && (row.orchestrationVersion === 1 || row.gitDir !== undefined) && { bytes: row.bytes }),
      ...(!held && state === "kept" && row.cleanupBlockers && { cleanupBlockers: row.cleanupBlockers }),
      ...(held && { held: true as const, ...(attached.length && { attached }) }),
      ...(!held && status && row.discard && {
        head: row.discard.head, statusSummary: { modified: status.modified, untracked: status.untracked },
        discardBind: row.discard.bind, discardExpiresAt: row.discard.expiresAt,
      }),
    };
    if (!Bun.deepEquals(this.options.store.item(row.id, WORKSPACE_ITEM)?.data, data)) {
      writer.write({ item: WORKSPACE_ITEM, kind: "workspace", status: "completed", ts: this.options.now(), data });
    }
  }

  private editorOpen(row: Workspace): boolean {
    return (this.get(row.id)?.editorPids ?? []).some(runningProcess);
  }

  private isBusy(row: Workspace): boolean {
    if (!this.options.activeOwner()) return true;
    const runtime = this.options.runtime(row.id);
    return runtime.active || row.orchestrationVersion === 1 && cleanupTerminalAt(row, runtime) === null ||
      this.editorOpen(row) || this.options.hasTunnel(row.id) || this.activeInside(row);
  }

  /** What a thread is bound to, if it works in a worktree. */
  binding(thread: string): Binding | undefined {
    const row = this.get(thread);
    if (row) return { kind: "owned", row };
    const attachment = attachmentOf(this.options.store.log.db, thread);
    if (!attachment) return;
    return attachment.source === "linked" ? { kind: "linked", attachment }
      : { kind: "managed", row: this.get(attachment.target), attachment };
  }

  bound(thread: string): boolean { return !!this.binding(thread); }

  /**
   * The only way to a bound thread's directory: verified now, with the identities it has. Undefined when the thread is
   * not bound or its directory cannot be verified, so a consumer never falls back to the recorded path.
   */
  verifiedRoot(thread: string, purpose: RootPurpose): VerifiedRoot | undefined {
    const binding = this.binding(thread);
    if (!binding || this.blocked(thread)) return;
    let verified: VerifiedRoot | undefined;
    if (binding.kind === "owned") verified = this.rowRoot(binding.row);
    else {
      // A preparation is not yet a thread, and a missing worktree never comes back.
      if (binding.attachment.state !== "attached") return;
      const checked = this.checkAttachment(binding.attachment);
      if (checked.check === "replaced" || checked.check === "absent") this.options.proven?.(thread);
      verified = checked.root;
    }
    if (verified) this.afterVerify?.(thread, purpose);
    return verified;
  }

  /** The directory of a provisioned workspace, verified between two reads of the same identities. */
  private rowRoot(row: Workspace): VerifiedRoot | undefined {
    const checkout = this.options.projects.resolve(row.project)?.path;
    const root = directoryAt(row.path);
    const gitDir = row.gitDir ? directoryAt(row.gitDir) : undefined;
    const common = directoryAt(row.common);
    if (!checkout || !root || !gitDir || !common) return;
    const verified = { ...root, gitDir, common };
    if (this.hasRegisteredPath(row, checkout) && this.unchanged(verified)) return verified;
  }

  /** Check an attached directory against the identities recorded at admission. */
  private checkAttachment(attachment: Attachment): { check: LinkedCheck; root?: VerifiedRoot } {
    if (attachment.source === "linked") {
      const data = attachment.data as unknown as LinkedData;
      const check = checkLinked(data, linkedScope({ projects: this.options.projects, workspaces: this }, attachment.project));
      if (check !== "verified") return { check };
      return { check, root: {
        path: data.path, identity: data.identities.path,
        gitDir: { path: data.gitDir, identity: data.identities.gitDir },
        common: { path: data.common, identity: data.identities.common },
      } };
    }
    const row = this.get(attachment.target);
    if (!row?.gitDir || row.cleaned || row.removal) return { check: "unavailable" };
    const found = directoryAt(row.path)?.identity;
    if (!found) {
      // Absent while Bosun's own worktree root is there: removed outside Bosun.
      try { lstatSync(row.path); } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT" && directoryAt(this.root)) return { check: "absent" };
      }
      return { check: "unavailable" };
    }
    const bound = attachment.root;
    if (found.device !== bound.device) return { check: "unavailable" };
    if (found.inode !== bound.inode || bound.birthtimeNs !== "0" && found.birthtimeNs !== bound.birthtimeNs) {
      return { check: "replaced" };
    }
    const root = this.rowRoot(row);
    return root ? { check: "verified", root } : { check: "unavailable" };
  }

  /** The probed form, for recovery, dispatch and settlement: a folder the user has not granted holds only its probe. */
  async probeAttachment(thread: string): Promise<LinkedCheck> {
    const attachment = attachmentOf(this.options.store.log.db, thread);
    if (!attachment || attachment.state === "prepared") return "unavailable";
    if (attachment.source === "linked") {
      const scope = linkedScope({ projects: this.options.projects, workspaces: this }, attachment.project);
      return probeLinked(attachment.data as unknown as LinkedData, scope, this.options.home);
    }
    const row = this.get(attachment.target);
    if (!row) return "unavailable";
    try { await this.verifyRuntimeRoot(row.id, row.checkout); } catch (error) {
      return error instanceof ProtocolError && error.code === "not_readable" ? "denied" : "unavailable";
    }
    return this.checkAttachment(attachment).check;
  }

  /**
   * Prove again, under the thread's lock, that an attached worktree is gone, and let `settle` record it in one durable
   * transaction with the state change. True when this call settled it.
   */
  settleMissing(thread: string, settle: (attachment: Attachment) => void): Promise<boolean> {
    return this.serial(`link:${thread}`, async () => {
      if (attachmentOf(this.options.store.log.db, thread)?.state !== "attached") return false;
      const check = await this.probeAttachment(thread);
      const attachment = attachmentOf(this.options.store.log.db, thread);
      if (attachment?.state !== "attached" || check !== "replaced" && check !== "absent" || !this.options.activeOwner()) {
        return false;
      }
      settle(attachment);
      if (attachment.source === "managed") this.observe(attachment.target);
      return true;
    });
  }

  /** The release of a preparation that never became a thread. The managed owner's item follows. */
  releaseAttachment(thread: string): void {
    const attachment = attachmentOf(this.options.store.log.db, thread);
    if (!attachment) return;
    deleteAttachment(this.options.store.log.db, thread);
    this.republish(attachment);
  }

  /** The managed owner's item says who holds its workspace. */
  republish({ source, target }: Pick<Attachment, "source" | "target">): void {
    if (source === "managed") this.observe(target);
  }

  /** At startup, after preparations are settled: drop every `prepared` row that no preparation can complete. */
  reconcileAttachments(): void {
    const { store } = this.options;
    store.durable(() => {
      const rows = store.log.db.query<{ thread: string }, []>("SELECT thread FROM workspace_attachments WHERE state = 'prepared'").all();
      for (const { thread } of rows) {
        if (!store.thread(thread) && !store.preparedThread(thread)) deleteAttachment(store.log.db, thread);
      }
    });
  }

  /** After a run: refresh what the thread's worktree is, for the workspace it owns or attached. */
  observeBound(thread: string): void {
    const binding = this.binding(thread);
    if (binding?.kind === "managed") this.observe(binding.attachment.target);
    else this.observe(thread);
  }

  /** Whether a thread's recorded root identity is this directory, however its path spells it. */
  rootIs(thread: string, path: string): boolean {
    const recorded = this.rootIdentities.get(thread);
    const found = directoryAt(path)?.identity;
    return !!recorded && !!found && Bun.deepEquals(recorded, found);
  }

  /** Whether the directories of a verified root are still the ones found there. */
  unchanged({ path, identity, gitDir, common }: VerifiedRoot): boolean {
    return [{ path, identity }, gitDir, common].every(sameDirectory);
  }

  /** Pending continuations, as attach admission and the listing see them. */
  livePins(): AncestorChain[] {
    return this.continuations.live();
  }

  /** Record the identity of a thread's working directory when its folder is verified. */
  recordRoot(thread: string, identity: DirectoryIdentity): void {
    this.rootIdentities.set(thread, identity);
  }

  /**
   * Whether another thread whose working directory is the worktree or lies inside it is active or not yet recovered.
   * Paths and recorded identities decide it: the holder of this workspace's lock resolves no other thread's path.
   */
  private activeInside(row: Workspace): boolean {
    let directory: DirectoryIdentity | undefined;
    try { directory = directoryIdentityAt(row.path); } catch { /* Absent or unreadable: paths alone decide. */ }
    for (const other of this.options.threadRoots?.() ?? []) {
      if (other.thread === row.id) continue;
      const root = this.rootIdentities.get(other.thread);
      const inside = other.cwd === row.path || within(row.path, other.cwd) || !!directory && !!root &&
        root.device === directory.device && root.inode === directory.inode && root.birthtimeNs === directory.birthtimeNs;
      if (inside && (!other.recovered || this.options.runtime(other.thread).active || this.options.hasTunnel(other.thread))) return true;
    }
    return false;
  }

  private async integration(row: Workspace, git: ReturnType<typeof workspaceGit>, head: string): Promise<Integration | null> {
    if (row.orchestrationVersion === 1 && head === row.baseCommit && row.terminalAt !== null) {
      return { head, at: row.terminalAt, method: "ancestry" };
    }
    if (!row.baseRef) return null;
    const base = await gitCommit(git, row.baseRef);
    if (base && (await git("merge-base", "--is-ancestor", head, base)).exitCode === 0) {
      if (row.integration?.head === head && row.integration.method === "pr") return row.integration;
      const at = row.integration?.head === head ? row.integration.at
        : head === row.baseCommit ? row.terminalAt! : this.options.now();
      return { head, at, method: "ancestry" };
    }
    if (row.integration?.head === head && row.integration.method === "pr") return row.integration;
    if (!row.prTarget) return null;
    const at = await this.options.mergedPr(row.prTarget, row.branch, head);
    return at === null ? null : { head, at, method: "pr" };
  }

  private discardBinding(row: Workspace, head: string, status: WorkspaceStatus, generation: string, expiresAt: number): Discard {
    // A workspace that ever had a thread attached binds the count of those changes, so no earlier binding matches again.
    const scope = [row.owner, row.id, head, status.digest, generation, expiresAt];
    const bind = hash(row.roster ? ["bosun/workspace-discard/v1", ...scope, String(row.roster)]
      : ["bosun/workspace-discard/v0", ...scope]);
    return { head, status: status.digest, generation, expiresAt, bind };
  }

  private update(row: Workspace): void {
    this.syncRoster(row);
    // Editor opens are synchronous and may interleave with Git reads.
    const editorPids = this.get(row.id)?.editorPids?.filter(runningProcess);
    this.options.store.durable(() => this.save({ ...row, editorPids }));
  }

  private async measure(row: Workspace): Promise<number | undefined> {
    try {
      return await workspaceBytes(row.path);
    } catch (error) {
      if (row.orchestrationVersion !== 1) throw error;
    }
  }

  private keep(row: Workspace, blockers: Iterable<WorkspaceCleanupBlocker>, explicit: boolean): void {
    row.cleanupBlockers = [...blockers];
    row.cleanAt = null;
    row.discard = null;
    delete row.removal;
    this.update(row);
    this.publish(row, "kept");
    if (explicit) fail("workspace_ineligible");
  }

  /**
   * The synchronous half of attach admission (§5.11 "Attaching"): one owned transaction that re-reads a managed target
   * and writes the row, or refuses and writes nothing. A removal records itself under the reverse check, so whichever
   * commits first excludes the other.
   */
  recordAttachment(attachment: Attachment): void {
    this.options.store.durable(() => {
      if (attachment.source === "managed" && !this.get(attachment.target)?.gitDir) fail("not_found");
      const path = attachment.source === "managed" ? this.get(attachment.target)!.path : String(attachment.data.path ?? "");
      if (this.attachBusy(attachment.source, attachment.target, path, attachment.root)) fail("busy");
      if (this.attachFull(attachment.root)) fail("workspace_ineligible");
      insertAttachment(this.options.store.log.db, attachment);
    });
  }

  /**
   * The local, changeable reasons a target is busy: a removal recorded or running, a pull request checkout, or a
   * continuation that may be running inside it or whose directory is not fully known.
   */
  attachBusy(source: "managed" | "linked", target: string, path: string, root: DirectoryIdentity | undefined): boolean {
    if (source === "managed") {
      const row = this.get(target);
      if (!row?.gitDir || row.removal || row.cleaned || this.removing.has(row.id)) return true;
    }
    return this.checkoutLocked(path) ||
      this.livePins().some(pin => !pin.complete || !!root && chainContains(pin.ancestors, root));
  }

  /** Whether the directory already has as many attached threads as it can take, counted by identity. */
  attachFull(root: DirectoryIdentity): boolean {
    return countAttached(this.options.store.log.db, root, ["prepared", "attached"]) >= MAX_WORKSPACE_ATTACHMENTS;
  }

  managedTargets(project: string): ManagedTarget[] {
    return this.ids().flatMap(id => {
      const row = this.get(id);
      if (!row?.gitDir || row.cleaned || row.project !== project) return [];
      return [{ id: row.id, path: row.path, checkout: row.checkout, baseCommit: row.baseCommit, pinned: row.pinned,
        ...(row.bytes !== undefined && { bytes: row.bytes }), task: row.orchestrationVersion === 1 }];
    });
  }

  get worktreesRoot(): string { return this.root; }

  get activeOwner(): boolean { return this.options.activeOwner(); }

  /** The writer's key for user-made worktree ids; a new device, or a lost row, starts a new one. */
  linkKey(): Uint8Array {
    const db = this.options.store.log.db;
    const saved = db.query<{ device: string; generation: number; key: Uint8Array }, []>(
      "SELECT device, generation, key FROM workspace_link_key WHERE id = 1",
    ).get();
    if (saved?.device === this.options.owner && saved.key.length === 32) return saved.key;
    const key = crypto.getRandomValues(new Uint8Array(32));
    this.options.store.durable(() => db.run("INSERT OR REPLACE INTO workspace_link_key VALUES (1, ?, ?, ?)",
      [this.options.owner, (saved?.generation ?? 0) + 1, key]));
    return key;
  }

  /** An attached workspace takes no part in cleanup: it is published kept, and an explicit action is refused. */
  private hold(row: Workspace, explicit: boolean): void {
    row.cleanAt = null;
    row.discard = null;
    delete row.cleanupBlockers;
    this.update(row);
    this.publish(row, "kept");
    if (explicit) fail("workspace_ineligible");
  }

  private async inspect(row: Workspace, policy: "schedule" | "now" | "view" | "discard", binding?: string, commit?: () => void): Promise<void> {
    using reservation = this.options.reserveProject?.(row.project);
    if (!this.options.activeOwner()) fail("denied");
    if (row.cleaned) {
      this.publishCleaned(row);
      if (policy === "discard") fail("stale");
      return;
    }
    if (row.removal) {
      if (policy === "discard" && row.removal.discard?.bind !== binding) fail("stale");
      // A recorded removal and an attachment never coexist. If the store says otherwise, neither is acted on.
      if (isAttached(this.options.store.log.db, row.id)) {
        this.options.log?.(`removal_attachment_conflict workspace=${row.id}`);
        if (commit) fail("workspace_ineligible");
        return;
      }
      await this.remove(row, commit);
      return;
    }
    // Skips the inspection; the check that decides is in the transaction that records a removal.
    if (isAttached(this.options.store.log.db, row.id)) return this.hold(row, !!commit);
    const protectedWorkspace = row.orchestrationVersion === 1;
    if (!row.gitDir || !protectedWorkspace && !this.options.writer(row.id)) {
      if (policy === "discard") fail("stale");
      return;
    }
    const repository = await this.verifyRepository(row).catch(error => {
      if (!protectedWorkspace) throw error;
      return null;
    });
    if (!repository?.tree || repository.tree.locked || !eligibleBranch(row, repository.tree) ||
        !await this.verifyRuntimeRoot(row.id, row.checkout)) {
      if (protectedWorkspace) return this.keep(row, ["unverified"], !!commit);
      fail("conflict");
    }
    const { git, tree } = repository;
    const observed = directoryAt(row.path);
    const bytes = await this.measure(row);
    if (bytes !== undefined) row.bytes = bytes;
    const runtime = this.options.runtime(row.id);
    row.terminalAt = cleanupTerminalAt(row, runtime);
    if (protectedWorkspace && !runtime.active && row.terminalAt === null) {
      return this.keep(row, ["unverified"], !!commit);
    }
    if (runtime.active || row.terminalAt === null) {
      row.cleanAt = null;
      row.discard = null;
      delete row.cleanupBlockers;
      this.update(row);
      this.publish(row, "active");
      if (policy === "discard") fail("busy");
      return;
    }
    const cwd = workspaceGit(row.path);
    const head = await gitCommit(cwd, "HEAD");
    if (!head || head !== tree.head) {
      if (protectedWorkspace) return this.keep(row, ["unverified"], !!commit);
      fail("stale");
    }
    row.integration = await this.integration(row, git, head);
    if (protectedWorkspace) {
      const blockers = await protectedWorkspaceBlockers(row.path, row.common, tree, `refs/heads/${row.branch}`);
      if (!row.integration || bytes === undefined) blockers.add("unverified");
      if (blockers.size) return this.keep(row, blockers, !!commit);
    }
    const status = await workspaceStatus(row.path, cwd).catch(error => {
      if (!protectedWorkspace) throw error;
      return null;
    });
    if (!status || !observed || !sameDirectory(observed)) {
      if (protectedWorkspace) return this.keep(row, ["unverified"], !!commit);
      fail("stale");
    }
    const after = this.after;
    const inspectable = await visibleWorkspaceIndex(row.path);
    const eligible = inspectable && !!row.integration && !status.modified && !status.untracked;
    if (protectedWorkspace && !eligible) {
      return this.keep(row, [status.modified || status.untracked ? "changes" : "unverified"], !!commit);
    }
    delete row.cleanupBlockers;
    row.cleanAt = eligible && !row.pinned && after !== "off"
      ? Math.max(row.terminalAt, row.integration!.at) + cleanupDelays[after] : null;
    const now = this.options.now();
    const current = row.discard;
    const generation = runtime.generation;
    if (policy === "discard" && (!inspectable || !current || now >= current.expiresAt ||
      this.discardBinding(row, head, status, generation, current.expiresAt).bind !== binding || current.bind !== binding)) fail("bind_mismatch");
    row.discard = !inspectable ? null
      : current && current.expiresAt > now && this.discardBinding(row, head, status, generation, current.expiresAt).bind === current.bind
        ? current : this.discardBinding(row, head, status, generation, now + DISCARD_TTL);
    this.update(row);
    this.publish(row, eligible && !row.pinned ? "eligible" : "kept", status);
    const shouldRemove = policy === "discard" || eligible && (policy === "now" ||
      (policy === "schedule" && row.cleanAt !== null && row.cleanAt <= now));
    if (!shouldRemove) return;
    if (row.pinned || this.isBusy(row)) {
      if (policy === "discard") fail("busy");
      return;
    }

    this.removing.add(row.id);
    try {
      await this.options.idleAdapter(row.id);
      if (this.isBusy(row) || this.options.runtime(row.id).generation !== generation) fail("busy");
      row.removal = {
        head, bytes: row.bytes ?? fail("unavailable"), scheduled: policy === "schedule",
        discard: policy === "discard" ? row.discard : null, integration: row.integration,
      };
      // Persist the measurement and the approved removal before Git can remove any files. The attachment check is in
      // the same transaction, and an attachment checks for this record in the transaction that writes its row.
      let attached = false;
      this.options.store.durable(() => {
        attached = isAttached(this.options.store.log.db, row.id);
        if (attached) return;
        if (policy === "discard" && (this.get(row.id)?.roster ?? 0) !== (row.roster ?? 0)) fail("bind_mismatch");
        this.save({ ...row, editorPids: this.get(row.id)?.editorPids });
      });
      if (attached) {
        delete row.removal;
        return this.hold(row, !!commit);
      }
      await this.remove(row, commit);
    } finally {
      this.removing.delete(row.id);
    }
  }

  private async remove(row: Workspace, commit?: () => void): Promise<void> {
    const removal = row.removal!;
    const protectedWorkspace = row.orchestrationVersion === 1;
    const { git, tree } = await this.verifyRepository(row);
    if (row.pinned || this.isBusy(row)) {
      if (commit) fail("busy");
      return;
    }
    this.removing.add(row.id);
    try {
      const cwd = workspaceGit(row.path);
      if (tree) {
        const exists = await present(row.path);
        if (tree.locked || !eligibleBranch(row, tree) || tree.head !== removal.head ||
            (exists && (!this.hasRegisteredPath(row, row.checkout) || await gitCommon(cwd) !== row.common ||
             await gitCommit(cwd, "HEAD") !== removal.head))) {
          if (protectedWorkspace && exists) return this.keep(row, ["unverified"], !!commit);
          return this.abandon(row);
        }
        if (exists) {
          const bytes = await this.measure(row);
          const discard = removal.discard;
          const runtime = this.options.runtime(row.id);
          const terminalAt = cleanupTerminalAt(row, runtime);
          const integrated = (!discard || protectedWorkspace) && await this.integration(row, git, removal.head);
          if (protectedWorkspace) {
            const blockers = await protectedWorkspaceBlockers(row.path, row.common, tree, `refs/heads/${row.branch}`);
            if (!integrated || terminalAt === null || bytes === undefined) blockers.add("unverified");
            if (bytes !== undefined) row.bytes = bytes;
            if (blockers.size) return this.keep(row, blockers, !!commit);
          }
          removal.bytes = bytes ?? fail("unavailable");
          const status = await workspaceStatus(row.path, cwd).catch(error => {
            if (!protectedWorkspace) throw error;
            return null;
          });
          if (!status) return this.keep(row, ["unverified"], !!commit);
          if (protectedWorkspace && (status.modified || status.untracked)) {
            return this.keep(row, ["changes"], !!commit);
          }
          const safe = discard
            ? this.options.now() < discard.expiresAt && this.discardBinding(row, removal.head, status, runtime.generation, discard.expiresAt).bind === discard.bind
            : !status.modified && !status.untracked && !!integrated;
          if (!safe) return this.abandon(row);
          if (!await visibleWorkspaceIndex(row.path)) {
            if (protectedWorkspace) return this.keep(row, ["unverified"], !!commit);
            return this.abandon(row);
          }
          if (removal.scheduled) {
            const after = this.after;
            if (after === "off" || !integrated || terminalAt === null ||
              Math.max(terminalAt, integrated.at) + cleanupDelays[after] > this.options.now()) {
              return this.abandon(row);
            }
          }
        }
        if (exists) {
          this.update(row);
          if (await gitCommit(cwd, "HEAD") !== removal.head) return this.abandon(row);
        }
        if (this.isBusy(row)) {
          if (commit) fail("busy");
          return;
        }
        const result = await git("worktree", "remove", ...(removal.discard && !protectedWorkspace ? ["--force"] : []), "--", row.path);
        if (protectedWorkspace && result.exitCode !== 0 && await present(row.path)) {
          const blockers = await protectedWorkspaceBlockers(row.path, row.common, tree, `refs/heads/${row.branch}`);
          if (!blockers.size) blockers.add("unverified");
          return this.keep(row, blockers, !!commit);
        }
        if (result.exitCode !== 0) fail("unavailable");
      } else if (await present(row.path)) {
        return this.abandon(row);
      }
      if (!this.options.activeOwner()) fail("denied");
      const { trees } = await this.verifyRepository(row);
      if (trees.some(tree => tree.path === row.path) || await present(row.path)) fail("unavailable");
      const ref = `refs/heads/${row.branch}`;
      const integrated = removal.integration && await this.integration(row, git, removal.head);
      if (integrated && !trees.some(tree => tree.branch === ref) && this.options.activeOwner()) {
        // If the tip has moved since inspection, compare-and-delete fails and preserves it.
        await git("update-ref", "-d", ref, removal.head);
      }
      row.cleaned = { bytes: removal.bytes, at: this.options.now() };
      row.bytes = 0;
      row.cleanAt = null;
      row.discard = null;
      delete row.removal;
      delete row.cleanupBlockers;
      this.options.store.durable(() => {
        this.save(row);
        commit?.();
      });
      this.publishCleaned(row);
    } finally {
      this.removing.delete(row.id);
    }
  }

  private abandon(row: Workspace): void {
    delete row.removal;
    this.update(row);
    fail("stale");
  }

  private publishCleaned(row: Workspace): void {
    const writer = this.options.writer(row.id);
    if (!writer || !this.options.activeOwner()) return;
    writer.atomic(() => {
      this.publish(row, "cleaned", undefined, writer);
      if (!this.options.store.item(row.id, WORKSPACE_CLEANED)) {
        writer.write({
          item: WORKSPACE_CLEANED, kind: "notice", status: "completed", ts: row.cleaned!.at,
          data: { code: "worktree_cleaned", workspace: row.id, freedBytes: row.cleaned!.bytes },
        });
      }
    }, true);
  }

  async command(body: WorkspaceCommand, commit: () => void): Promise<void> {
    if (!this.options.activeOwner()) fail("denied");
    if (body.op === "workspace_cleanup_settings") {
      const previous = this.after;
      this.options.store.durable(() => {
        this.options.store.log.db.run("INSERT OR REPLACE INTO workspace_cleanup VALUES (?, ?)", [this.options.owner, body.after]);
        commit();
      });
      // Recompute deadlines without applying cleanup as a side effect of changing settings.
      if (previous !== body.after) await this.refresh("view");
    } else if (body.action === "clean_completed") {
      await this.refresh("now");
      commit();
    } else {
      const { workspace: id, action } = body;
      await this.serial(id, async () => {
        const row = this.get(id);
        if (!row) fail("not_found");
        using reservation = this.options.reserveProject?.(row.project);
        if (!row.gitDir || !this.options.writer(id)) fail("not_found");
        if (action === "pin" || action === "unpin") {
          if (row.cleaned || row.removal) fail("stale");
          const pinned = action === "pin";
          row.pinned = pinned;
          if (pinned) row.cleanAt = null;
          this.options.store.durable(() => { this.save(row); commit(); });
          await this.inspect(row, "view").catch(this.options.error);
        } else {
          await this.inspect(row, action === "discard" ? "discard" : "now", body.discardBind, commit);
          commit();
        }
      });
    }
    this.options.changed();
  }

  private async refresh(policy: "schedule" | "view" | "now"): Promise<void> {
    await Promise.all(this.ids().map(id =>
      this.serial(id, async () => {
        const row = this.get(id);
        if (row && this.options.activeOwner() && this.options.projectAvailable?.(row.project) !== false) await this.inspect(row, policy);
      }).catch(this.options.error)));
  }

  sweep(): Promise<void> {
    return this.tick ??= this.refresh("schedule").finally(() => {
      this.tick = undefined;
      this.options.changed();
    });
  }

  observe(id: string): void {
    if (!this.get(id)) return;
    void this.serial(id, async () => {
      const row = this.get(id);
      if (row && this.options.activeOwner() && this.options.projectAvailable?.(row.project) !== false) await this.inspect(row, "view");
    }).then(this.options.changed).catch(this.options.error);
  }

  async stop(): Promise<void> {
    await this.tick;
    await Promise.allSettled(this.tails.values());
  }
}
