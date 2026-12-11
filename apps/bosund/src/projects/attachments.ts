// Attachment rows: the threads bound to a worktree they do not own. Every change to a row goes through this module, so
// that the row, the managed target's `roster` and discard binding, and `attach_seq` commit together.
import type { Database } from "bun:sqlite";
import { WORKSPACE_ATTACHMENT_ITEM, type RecordBody } from "@bosun/protocol";
import { ownedTransaction } from "../local-fences.ts";
import type { DirectoryIdentity } from "../terminal/cwd.ts";
import type { LinkedBinding } from "./linked-verify.ts";

export type AttachmentState = "prepared" | "attached" | "missing";
/** What a row binds: a user-made worktree's location and identities, or a managed workspace and its directory. */
export type LinkedData = LinkedBinding & { branch: string | null };
export type ManagedData = { workspace: string; path: string; branch: string | null };
export interface Attachment {
  thread: string;
  source: "managed" | "linked";
  /** The managed workspace id, or the `wtl_` id as admitted. */
  target: string;
  project: string;
  state: AttachmentState;
  /** The bound location and identities of a user-made worktree, or the managed workspace; and the branch. */
  data: Record<string, unknown>;
  /** The identity of the attached directory. A managed one may have no birth time ("0"). */
  root: DirectoryIdentity;
}

/** The thread's `workspace_attachment` item. It names no location. */
export function attachmentItem(
  { source, target }: Pick<Attachment, "source" | "target">, branch: string | null, state: "attached" | "missing", ts: number,
): RecordBody {
  return {
    item: WORKSPACE_ATTACHMENT_ITEM, kind: "workspace_attachment", status: "completed", ts,
    data: { workspace: target, source, ...(source === "managed" && { owner: target }), branch, state },
  };
}

/** Whether the target has a row in any state. A managed target with one takes no part in cleanup. */
export function isAttached(db: Database, target: string): boolean {
  return !!db.query("SELECT 1 FROM workspace_attachments WHERE target = ? LIMIT 1").get(target);
}

export function attachmentsOf(db: Database, target: string): { thread: string; state: AttachmentState }[] {
  return db.query<{ thread: string; state: AttachmentState }, [string]>(
    "SELECT thread, state FROM workspace_attachments WHERE target = ?",
  ).all(target);
}

/** The rows whose attached directory has this identity, whatever project or path names it. */
export function countAttached(db: Database, root: DirectoryIdentity, states: readonly AttachmentState[]): number {
  return db.query<{ state: AttachmentState }, [string, string, string]>(
    "SELECT state FROM workspace_attachments WHERE root_dev = ? AND root_ino = ? AND root_birth = ?",
  ).all(root.device, root.inode, root.birthtimeNs).filter(row => states.includes(row.state)).length;
}

/** The row that binds `thread` to a worktree it does not own. */
export function attachmentOf(db: Database, thread: string): Attachment | undefined {
  const row = db.query<Omit<Attachment, "data" | "root"> & { data: string; root_dev: string; root_ino: string; root_birth: string }, [string]>(
    "SELECT * FROM workspace_attachments WHERE thread = ?",
  ).get(thread);
  if (!row) return;
  const { data, root_dev: device, root_ino: inode, root_birth: birthtimeNs, ...attachment } = row;
  return { ...attachment, data: JSON.parse(data) as Record<string, unknown>, root: { device, inode, birthtimeNs } };
}

/** Increments with every row change, so a continuation can tell that its pre-check is stale. */
export function attachSeq(db: Database): number {
  return db.query<{ value: number }, []>("SELECT value FROM workspace_attach_seq WHERE id = 1").get()?.value ?? 0;
}

type Target = { source: "managed" | "linked"; target: string };

/** A managed target's `roster` only increases, and no discard binding issued before a change survives it. */
function changed(db: Database, { source, target }: Target): void {
  if (source === "managed") {
    db.query(`UPDATE isolated_workspaces SET data =
      json_set(data, '$.roster', COALESCE(json_extract(data, '$.roster'), 0) + 1, '$.discard', json('null')) WHERE id = ?`).run(target);
  }
  db.run("INSERT INTO workspace_attach_seq VALUES (1, 1) ON CONFLICT (id) DO UPDATE SET value = value + 1");
}

export function insertAttachment(db: Database, row: Attachment): void {
  ownedTransaction(db, () => {
    db.query("INSERT INTO workspace_attachments VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)").run(row.thread, row.source, row.target,
      row.project, row.state, JSON.stringify(row.data), row.root.device, row.root.inode, row.root.birthtimeNs);
    changed(db, row);
  });
}

/** `missing` is terminal: it never changes again. */
export function setAttachmentState(db: Database, thread: string, state: "attached" | "missing"): void {
  ownedTransaction(db, () => {
    const row = db.query<Target, [string, string, string]>(
      "UPDATE workspace_attachments SET state = ? WHERE thread = ? AND state <> ? AND state <> 'missing' RETURNING source, target",
    ).get(state, thread, state);
    if (row) changed(db, row);
  });
}

export function deleteAttachment(db: Database, thread: string): void {
  ownedTransaction(db, () => {
    const row = db.query<Target, [string]>("DELETE FROM workspace_attachments WHERE thread = ? RETURNING source, target").get(thread);
    if (row) changed(db, row);
  });
}
