// Which threads work in the same directory (Part A counting rule), from the summaries this client already has. The count
// never claims more than the client knows:
// - A thread with its own workspace item works in that worktree.
// - A project thread works in the project's checkout only when its signed header names the checkout (`project.path`). The
//   writer omits that path for every thread bound to another directory: one that owns a worktree whose item has not
//   reached this device yet, or a binding this client cannot read (a record kind it does not know). Such a thread's
//   binding is unresolved and it is counted nowhere.
// - A scratch thread's directory is its own; imported history is never counted.
// - Checkouts are told apart by machine and project id. Two project ids registered for one directory count separately,
//   so a count is a lower bound over the threads this device has synced, and the UI words it that way.
// Pure, so `bun test` covers it.
import type { ThreadBadge, ThreadSummary } from "./types";

type Shareable = Pick<ThreadSummary, "id" | "location" | "workspace" | "attachment" | "archived" | "imported" | "badge" | "updatedAt">;

/** The directory a thread works in, or null when it is never shared (scratch, imported history, no project) or its binding is
 * unresolved (a project thread whose header does not name the checkout and that has no workspace item here). */
export function directoryKey(thread: Pick<Shareable, "location" | "workspace" | "attachment" | "imported">): string | null {
  if (thread.imported !== undefined || thread.location.scratch) return null;
  const machine = thread.location.machineId;
  if (thread.workspace) return `ws:${machine}/${thread.workspace.id}`;
  // An attached thread works in the owner's worktree, or in a user-made one.
  const { attachment } = thread;
  if (attachment) return `${attachment.source === "managed" ? "ws" : "wl"}:${machine}/${attachment.workspace}`;
  if (thread.location.projectId && thread.location.path) return checkoutKey(machine, thread.location.projectId);
  return null;
}

/** The key of a project's registered checkout on a machine: what a new 主目录 thread would share. */
export const checkoutKey = (machineId: string, projectId: string): string => `co:${machineId}/${projectId}`;

const counts = (thread: Shareable) => thread.archived !== true && thread.imported === undefined;

/** A sharer is running while its badge says it is working or waiting for an approval. */
export const isRunning = (badge: ThreadBadge): boolean => badge === "running" || badge === "waiting_approval";

/** Running ones first, then the most recently updated. */
const order = (a: Shareable, b: Shareable) => Number(isRunning(b.badge)) - Number(isRunning(a.badge)) || b.updatedAt - a.updatedAt;

/** The unarchived threads that use the directory `key`, ordered running first. */
export type SharingIndex = ReadonlyMap<string, readonly ThreadSummary[]>;

export function sharingIndex(threads: readonly ThreadSummary[]): SharingIndex {
  const index = new Map<string, ThreadSummary[]>();
  for (const thread of threads) {
    const key = directoryKey(thread);
    if (key === null || !counts(thread)) continue;
    const list = index.get(key);
    if (list) list.push(thread); else index.set(key, [thread]);
  }
  for (const list of index.values()) list.sort(order);
  return index;
}

/** The other unarchived, non-imported threads in the same directory as `thread`. */
export function sharers<T extends Shareable>(thread: Shareable, threads: readonly T[]): T[] {
  const key = directoryKey(thread);
  if (key === null) return [];
  return threads.filter(other => other.id !== thread.id && counts(other) && directoryKey(other) === key).sort(order);
}

/** `sharers` read from an index built once per thread list. */
export function indexedSharers(thread: Shareable, index: SharingIndex): readonly ThreadSummary[] {
  const key = directoryKey(thread);
  return key === null ? [] : (index.get(key) ?? []).filter(other => other.id !== thread.id);
}

/** The threads a new 主目录 thread on `projectId` would share its checkout with. */
export function checkoutSharers(machineId: string, projectId: string, index: SharingIndex): readonly ThreadSummary[] {
  return index.get(checkoutKey(machineId, projectId)) ?? [];
}

export function runningSharers<T extends Pick<Shareable, "badge">>(list: readonly T[]): T[] {
  return list.filter(thread => isRunning(thread.badge));
}

/** What the tooltip says about the count's limits. */
export const SHARING_LIMITS = "只统计这台设备已同步、能确定所在目录的线程；同一目录登记为多个项目时分开计算";

/** `主目录 · 另有 N 个本机已同步线程`, or just 主目录 when no synced thread uses it. */
export function sharedLabel(count: number): string {
  return count > 0 ? `主目录 · 另有 ${count} 个本机已同步线程` : "主目录";
}

/** The chip's line: how many other synced threads use this directory. */
export function sharersLine(count: number): string | null {
  return count > 0 ? `本机已同步的线程中，另有 ${count} 个使用此目录` : null;
}

/** The warning under the choice when some sharers are running; null otherwise. Information only: sending is never blocked. */
export function runningWarning(running: number): string | null {
  return running > 0 ? `本机已同步的线程中有 ${running} 个正在主目录运行，可能互相改动文件` : null;
}
