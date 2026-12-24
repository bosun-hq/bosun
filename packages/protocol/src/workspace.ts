import { canonicalBytes } from "@bosun/crypto";
import { fromB64u } from "./b64.ts";
import { ProtocolError } from "./errors.ts";
import type { RecordBody } from "./types.ts";

export const WORKSPACE_ITEM = "itm_workspace";
export const WORKSPACE_ATTACHMENT_ITEM = "itm_workspace_attachment";
export const WORKSPACE_CLEANED = "itm_worktree_cleaned";
export const WORKSPACE_CLEANUP_DELAYS = ["off", "1h", "2h", "6h", "24h"] as const;
export const WORKSPACE_CLIENT_OPS: ReadonlySet<string> = new Set(["workspace_cleanup_settings", "workspace_action", "project_workspaces"]);
/** Threads the writer attaches to one workspace, counted with those being attached (§5.11). */
export const MAX_WORKSPACE_ATTACHMENTS = 32;
export const PROJECT_WORKSPACES_MAX_BYTES = 64 * 1024;
const states = ["active", "kept", "eligible", "cleaned"] as const;
const cleanupBlockers = ["changes", "stash", "detached_commits", "unverified"] as const;
const actions = ["pin", "unpin", "clean_now", "discard", "clean_completed"] as const;
const id = /^[A-Za-z0-9_.:-]{1,128}$/;
export const isWorkspaceCommit = (value: unknown): value is string =>
  typeof value === "string" && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(value);

export type WorkspaceSelection = { workspace?: "shared" | "worktree"; base?: string; worktree?: never };
export type WorkspaceAttachSelection = { workspace: "attach"; worktree: string; base?: never };
export type WorkspaceCleanupAfter = typeof WORKSPACE_CLEANUP_DELAYS[number];
export type WorkspaceCleanup = { after: WorkspaceCleanupAfter; bytes: number };
export type WorkspaceCleanupBlocker = typeof cleanupBlockers[number];
export type WorkspaceView = {
  /** Work that exists only in this worktree: changes that are not committed, and commits that are not pushed. */
  dirty?: boolean; unpushed?: number;
  id: string; owner: string; branch: string; baseCommit: string; pinned: boolean;
  state: typeof states[number]; cleanAt: number | null;
  bytes?: number; cleanupBlockers?: WorkspaceCleanupBlocker[];
  /** Threads are attached or being attached to the workspace, so it is not cleaned. `attached` names the committed ones. */
  held?: true; attached?: string[];
} & ({ head: string; statusSummary: { modified: number; untracked: number }; discardBind: string; discardExpiresAt: number }
  | { head?: never; statusSummary?: never; discardBind?: never; discardExpiresAt?: never });
export type WorkspaceAction =
  | { action: "clean_completed"; workspace?: never; discardBind?: never }
  | { action: "pin" | "unpin" | "clean_now"; workspace: string; discardBind?: never }
  | { action: "discard"; workspace: string; discardBind: string };
export type WorkspaceCommand = { op: "workspace_cleanup_settings"; after: WorkspaceCleanupAfter }
  | ({ op: "workspace_action" } & WorkspaceAction);

function object(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
}

function includes<T extends readonly string[]>(values: T, value: unknown): value is T[number] {
  return typeof value === "string" && (values as readonly string[]).includes(value);
}

function count(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isId(value: unknown): value is string {
  return typeof value === "string" && id.test(value);
}

function bind(value: unknown): value is string {
  if (typeof value !== "string" || value.length !== 43) return false;
  try { return fromB64u(value).length === 32; } catch { return false; }
}

/** The opaque id `thread_create` attaches to: a managed workspace's id, or a user-made worktree's `wtl_` id. */
export const isWorktreeId = (value: unknown): value is string =>
  typeof value === "string" && /^(?:thr_[A-Za-z0-9_-]{1,100}|wtl_[a-z2-7]{26})$/.test(value);

/** The `workspace` fields of a thread creation. `attach` says whether this command accepts attaching an existing worktree. */
export function parseWorkspaceSelection(body: Record<string, unknown>, options: { attach: false }): WorkspaceSelection;
export function parseWorkspaceSelection(
  body: Record<string, unknown>, options: { attach: boolean },
): WorkspaceSelection | WorkspaceAttachSelection;
export function parseWorkspaceSelection(
  { workspace, base, worktree }: Record<string, unknown>, { attach }: { attach: boolean },
): WorkspaceSelection | WorkspaceAttachSelection {
  if (attach && workspace === "attach") {
    if (!isWorktreeId(worktree) || base !== undefined) throw new ProtocolError("invalid", "invalid");
    return { workspace, worktree };
  }
  if (worktree !== undefined || workspace !== undefined && workspace !== "shared" && workspace !== "worktree") {
    throw new ProtocolError("invalid", "invalid");
  }
  if (base !== undefined && (workspace !== "worktree" || typeof base !== "string" || base.length === 0 ||
    base.length > 1024 || base.includes("\0"))) throw new ProtocolError("invalid_base", "invalid_base");
  return { ...(workspace === "worktree" && { workspace }), ...(typeof base === "string" && { base }) };
}

export function parseWorkspaceCommand(body: Record<string, unknown>): WorkspaceCommand {
  const { op, action, workspace, discardBind, after } = body;
  const fields = Object.keys(body).length;
  if (op === "workspace_cleanup_settings" && fields === 2 && includes(WORKSPACE_CLEANUP_DELAYS, after)) {
    return { op, after };
  }
  if (op === "workspace_action" && includes(actions, action)) {
    if (action === "clean_completed" && fields === 2) return { op, action };
    if (action !== "clean_completed" && isId(workspace)) {
      if (action === "discard" && fields === 4 && bind(discardBind)) return { op, action, workspace, discardBind };
      if (action !== "discard" && fields === 3) return { op, action, workspace };
    }
  }
  throw new ProtocolError("invalid", "invalid");
}

export function readWorkspaceCleanup(raw: unknown): WorkspaceCleanup | undefined {
  const value = object(raw);
  if (value && includes(WORKSPACE_CLEANUP_DELAYS, value.after) && count(value.bytes)) {
    return { after: value.after, bytes: value.bytes };
  }
}

export function parseWorkspaceRecord(body: RecordBody): RecordBody {
  const { id, owner, branch, baseCommit, pinned, state, cleanAt, head, statusSummary, discardBind, discardExpiresAt,
    bytes, cleanupBlockers: blockers, held, attached, dirty, unpushed } = body.data;
  if (body.kind !== "workspace" || !isId(id) || !isId(owner) || branch !== `bosun/${id}` ||
      !isWorkspaceCommit(baseCommit) || typeof pinned !== "boolean" || !includes(states, state) ||
      (cleanAt !== null && !count(cleanAt))) throw new ProtocolError("invalid", "invalid");
  const data: WorkspaceView = { id, owner, branch, baseCommit, pinned, state, cleanAt };
  if (typeof dirty === "boolean") data.dirty = dirty;
  if (count(unpushed)) data.unpushed = unpushed;
  const showsDiscard = [head, statusSummary, discardBind, discardExpiresAt].some(value => value !== undefined);
  if (bytes !== undefined) {
    if (!count(bytes) || (state === "cleaned" && bytes !== 0)) throw new ProtocolError("invalid", "invalid");
    data.bytes = bytes;
  }
  if (blockers !== undefined) {
    if (state !== "kept" || cleanAt !== null || showsDiscard || !Array.isArray(blockers) ||
        !blockers.length || blockers.length > cleanupBlockers.length || new Set(blockers).size !== blockers.length ||
        !blockers.every(blocker => includes(cleanupBlockers, blocker))) throw new ProtocolError("invalid", "invalid");
    data.cleanupBlockers = blockers as WorkspaceCleanupBlocker[];
  }
  if (held !== undefined) {
    if (held !== true || state !== "kept" || cleanAt !== null || showsDiscard) throw new ProtocolError("invalid", "invalid");
    data.held = true;
  }
  if (attached !== undefined) {
    if (!data.held || !Array.isArray(attached) || !attached.length || attached.length > MAX_WORKSPACE_ATTACHMENTS ||
        !attached.every((thread, index) => isThreadId(thread) && (index === 0 || attached[index - 1]! < thread))) {
      throw new ProtocolError("invalid", "invalid");
    }
    data.attached = attached as string[];
  }
  if (showsDiscard) {
    const summary = object(statusSummary);
    if ((state !== "eligible" && state !== "kept") || !isWorkspaceCommit(head) || !summary ||
        !count(summary.modified) || !count(summary.untracked) || !bind(discardBind) || !count(discardExpiresAt)) {
      throw new ProtocolError("invalid", "invalid");
    }
    return { ...body, data: { ...data, head, statusSummary: { modified: summary.modified, untracked: summary.untracked }, discardBind, discardExpiresAt } };
  }
  return { ...body, data };
}

export type WorkspaceAttachmentView = {
  workspace: string; source: "managed" | "linked"; owner?: string; branch: string | null; state: "attached" | "missing";
};

export function parseWorkspaceAttachment(body: RecordBody): RecordBody {
  const { workspace, source, owner, branch, state } = body.data;
  if (!isWorktreeId(workspace) || (source !== "managed" && source !== "linked") ||
      workspace.startsWith("wtl_") !== (source === "linked") || (source === "managed" && !isThreadId(owner)) ||
      (branch !== null && !(isRef(branch) && branch.startsWith("refs/heads/"))) || typeof state !== "string") {
    throw new ProtocolError("invalid", "invalid");
  }
  // An unknown state reads as the terminal one.
  const data: WorkspaceAttachmentView = {
    workspace, source, ...(source === "managed" && { owner: owner as string }), branch,
    state: state === "attached" ? state : "missing",
  };
  return { ...body, data };
}

export function validateWorkspaceRecordOwner(body: RecordBody, thread: string, writer: string): void {
  if ((body.kind === "workspace" && (body.data.id !== thread || body.data.owner !== writer)) ||
      (body.kind === "workspace_attachment" && body.item !== WORKSPACE_ATTACHMENT_ITEM) ||
      (body.kind === "notice" && body.data.code === "worktree_cleaned" && body.data.workspace !== thread)) {
    throw new ProtocolError("invalid", "invalid");
  }
}

export function parseWorkspaceNotice(body: RecordBody): RecordBody {
  const { code, workspace, freedBytes } = body.data;
  if (!isId(workspace) || !count(freedBytes)) throw new ProtocolError("invalid", "invalid");
  return { ...body, data: { code, workspace, freedBytes } };
}

// ── `project_workspaces` (§5.11 "Listing") ────────────────────────────────────────────────────────────────────────

export type ProjectWorkspacesCommand = { op: "project_workspaces"; project: string };
const blockedReasons = ["busy", "identity", "unavailable", "full"] as const;
/** `unknown` stands for a reason this reader does not know: not attachable. */
export type ProjectWorktreeBlocked = typeof blockedReasons[number] | "unknown";
export type ProjectCheckout = {
  branch: string | null; head: string; dirty: boolean | null; threads: string[]; threadCount: number;
};
export type ProjectWorktree = ProjectCheckout & {
  worktree: string; source: "managed" | "linked"; owner?: string; task?: true; locked: boolean;
  state?: WorkspaceView["state"]; pinned?: boolean; blocked?: ProjectWorktreeBlocked; attachedCount: number;
  lastUsedAt: number | null;
};
export type ProjectBranch = { ref: string; head: string; at: number };
export type ProjectCommit = { commit: string; subject: string; at: number };
/** A workspace whose owner thread is deleted: shown, never attachable. */
export type RetainedWorktree = {
  worktree: string; owner: string; task?: true; branch: string | null; bytes?: number; attachedCount: number;
};
export type ProjectWorkspaces = {
  checkout: ProjectCheckout; worktrees: ProjectWorktree[]; branches: ProjectBranch[]; commits: ProjectCommit[];
  retained: RetainedWorktree[]; truncated: Record<"worktrees" | "branches" | "commits" | "retained", boolean>;
};

export function parseProjectWorkspacesCommand(body: Record<string, unknown>): ProjectWorkspacesCommand {
  const { op, project } = body;
  if (op === "project_workspaces" && typeof project === "string" && /^prj_[a-z0-9_-]{1,60}$/.test(project) &&
      Object.keys(body).every(key => key === "op" || key === "project" || key === "ckpt")) return { op, project };
  throw new ProtocolError("invalid", "invalid");
}

const encoder = new TextEncoder();
/** A fully qualified ref of at most 255 bytes of UTF-8 without control characters. */
function isRef(value: unknown): value is string {
  return typeof value === "string" && value.startsWith("refs/") && !/[\p{Cc}\p{Cs}]/u.test(value) &&
    encoder.encode(value).length <= 255;
}
function isThreadId(value: unknown): value is string {
  return typeof value === "string" && /^thr_[A-Za-z0-9_-]{1,100}$/.test(value);
}
/** No field of a listing may name a place on the writer. */
const locationKey = /path|director|folder|location|cwd|root|gitdir|commondir|^dir$|^common$/i;

class Invalid extends Error {}
function check<T>(value: unknown, valid: boolean): T {
  if (!valid) throw new Invalid();
  return value as T;
}
function entry(value: unknown): Record<string, unknown> {
  const out = object(value);
  return check(out, !!out && !Object.keys(out).some(key => locationKey.test(key)));
}
function list<T>(value: unknown, limit: number, read: (entry: Record<string, unknown>) => T): T[] {
  return check<unknown[]>(value, Array.isArray(value) && value.length <= limit).map(item => read(entry(item)));
}
const readCount = (value: unknown) => check<number>(value, count(value));
const readHead = (value: unknown) => check<string>(value, isWorkspaceCommit(value));
const readBranch = (value: unknown) => check<string | null>(value, value === null || isRef(value));
const flag = (value: unknown) => check<boolean>(value, typeof value === "boolean");
const task = (value: unknown) => {
  check(value, value === undefined || value === true);
  return value === true ? { task: true as const } : {};
};

function readUse(value: Record<string, unknown>): ProjectCheckout {
  const { branch, head, dirty, threads, threadCount } = value;
  const ids = check<unknown[]>(threads, Array.isArray(threads) && threads.length <= 8 && threads.every(isThreadId) &&
    new Set(threads).size === threads.length) as string[];
  return {
    branch: readBranch(branch), head: readHead(head), dirty: dirty === null ? null : flag(dirty), threads: ids,
    threadCount: check<number>(threadCount, count(threadCount) && threadCount >= ids.length),
  };
}

function readWorktree(value: Record<string, unknown>): ProjectWorktree {
  const { worktree, source, owner, locked, state, pinned, blocked, attachedCount, lastUsedAt } = value;
  const managed = source === "managed";
  check(source, managed || source === "linked");
  const id = check<string>(worktree, isWorktreeId(worktree) && (worktree as string).startsWith("wtl_") !== managed);
  return {
    worktree: id, source: source as ProjectWorktree["source"], ...readUse(value), locked: flag(locked),
    attachedCount: readCount(attachedCount), lastUsedAt: lastUsedAt === null ? null : readCount(lastUsedAt),
    ...(managed && { owner: check<string>(owner, isThreadId(owner)), ...task(value.task) }),
    ...(managed && state !== undefined && { state: check<WorkspaceView["state"]>(state, includes(states, state)) }),
    ...(managed && pinned !== undefined && { pinned: flag(pinned) }),
    ...(blocked !== undefined && { blocked: includes(blockedReasons, check(blocked, typeof blocked === "string"))
      ? blocked as ProjectWorktreeBlocked : "unknown" }),
  };
}

/** The private listing a writer seals to the requester; undefined when it is malformed or over its limits. */
export function readProjectWorkspaces(raw: unknown): ProjectWorkspaces | undefined {
  try {
    const value = entry(raw);
    if (canonicalBytes(value).length > PROJECT_WORKSPACES_MAX_BYTES) return;
    const truncated = entry(value.truncated);
    let local = 0;
    let remote = 0;
    const result: ProjectWorkspaces = {
      checkout: readUse(entry(value.checkout)),
      worktrees: list(value.worktrees, 32, readWorktree),
      branches: list(value.branches, 200, ({ ref, head, at }) => {
        const name = check<string>(ref, isRef(ref) && (ref.startsWith("refs/heads/") ? ++local : ++remote) <= 100 &&
          (ref.startsWith("refs/heads/") || ref.startsWith("refs/remotes/")));
        return { ref: name, head: readHead(head), at: readCount(at) };
      }),
      commits: list(value.commits, 30, ({ commit, subject, at }) => ({
        commit: readHead(commit),
        subject: check<string>(subject, typeof subject === "string" && !/[\p{Cc}\p{Cs}]/u.test(subject) &&
          encoder.encode(subject).length <= 120),
        at: readCount(at),
      })),
      retained: list(value.retained, 32, entry => ({
        worktree: check<string>(entry.worktree, isThreadId(entry.worktree)),
        owner: check<string>(entry.owner, isThreadId(entry.owner)), ...task(entry.task), branch: readBranch(entry.branch),
        ...(entry.bytes !== undefined && { bytes: readCount(entry.bytes) }),
        attachedCount: readCount(entry.attachedCount),
      })),
      truncated: {
        worktrees: flag(truncated.worktrees), branches: flag(truncated.branches), commits: flag(truncated.commits),
        retained: flag(truncated.retained),
      },
    };
    check(result, new Set(result.worktrees.map(row => row.worktree)).size === result.worktrees.length);
    return result;
  } catch {
    return;
  }
}
