import { fromB64u } from "./b64.ts";
import { ProtocolError } from "./errors.ts";
import type { RecordBody } from "./types.ts";

export const WORKSPACE_ITEM = "itm_workspace";
export const WORKSPACE_CLEANED = "itm_worktree_cleaned";
export const WORKSPACE_CLEANUP_DELAYS = ["off", "1h", "2h", "6h", "24h"] as const;
export const WORKSPACE_CLIENT_OPS: ReadonlySet<string> = new Set(["workspace_cleanup_settings", "workspace_action"]);
const states = ["active", "kept", "eligible", "cleaned"] as const;
const cleanupBlockers = ["changes", "stash", "detached_commits", "unverified"] as const;
const actions = ["pin", "unpin", "clean_now", "discard", "clean_completed"] as const;
const id = /^[A-Za-z0-9_.:-]{1,128}$/;
export const isWorkspaceCommit = (value: unknown): value is string =>
  typeof value === "string" && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(value);

export type WorkspaceSelection = { workspace?: "shared" | "worktree"; base?: string };
export type WorkspaceCleanupAfter = typeof WORKSPACE_CLEANUP_DELAYS[number];
export type WorkspaceCleanup = { after: WorkspaceCleanupAfter; bytes: number };
export type WorkspaceCleanupBlocker = typeof cleanupBlockers[number];
export type WorkspaceView = {
  id: string; owner: string; branch: string; baseCommit: string; pinned: boolean;
  state: typeof states[number]; cleanAt: number | null;
  bytes?: number; cleanupBlockers?: WorkspaceCleanupBlocker[];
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

export function parseWorkspaceSelection({ workspace, base }: Record<string, unknown>): WorkspaceSelection {
  if (workspace !== undefined && workspace !== "shared" && workspace !== "worktree") throw new ProtocolError("invalid", "invalid");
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
    bytes, cleanupBlockers: blockers } = body.data;
  if (body.kind !== "workspace" || !isId(id) || !isId(owner) || branch !== `bosun/${id}` ||
      !isWorkspaceCommit(baseCommit) || typeof pinned !== "boolean" || !includes(states, state) ||
      (cleanAt !== null && !count(cleanAt))) throw new ProtocolError("invalid", "invalid");
  const data: WorkspaceView = { id, owner, branch, baseCommit, pinned, state, cleanAt };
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

export function validateWorkspaceRecordOwner(body: RecordBody, thread: string, writer: string): void {
  if ((body.kind === "workspace" && (body.data.id !== thread || body.data.owner !== writer)) ||
      (body.kind === "notice" && body.data.code === "worktree_cleaned" && body.data.workspace !== thread)) {
    throw new ProtocolError("invalid", "invalid");
  }
}

export function parseWorkspaceNotice(body: RecordBody): RecordBody {
  const { code, workspace, freedBytes } = body.data;
  if (!isId(workspace) || !count(freedBytes)) throw new ProtocolError("invalid", "invalid");
  return { ...body, data: { code, workspace, freedBytes } };
}
