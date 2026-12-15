// What a person can do with one thread from its "…" menu: rename it (a signed `title` edit), pin and unpin it (a signed
// `pinned` edit), archive and unarchive it (a signed `archived` edit; protocol §6, any active client may sign them) and, only
// where the thread's writer offers it, permanent deletion. Pure
// TypeScript with no UI imports, so `bun test` covers it from tests/client-thread-actions.
//
// Archiving is reversible and needs no confirmation. Deletion is the signed `thread_delete` command (§5.2.4, #731); its
// entry is drawn only for a thread whose writer machine advertises `threadDeletion: true` in its signed inventory.

import type { WorkStatus } from "@bosun/protocol";
import type { TaskStatus } from "./sidebar-tasks";

export type ThreadMenuEntryId = "rename" | "status_todo" | "status_review" | "status_clear" | "pin" | "unpin" | "archive" | "unarchive" | "delete";

export type ThreadMenuEntry = { id: ThreadMenuEntryId; label: string; danger?: true; disabled?: true };

export const threadMenuLabels: Record<ThreadMenuEntryId, string> = {
  rename: "重命名",
  status_todo: "标记为待做",
  status_review: "标记为待验收",
  status_clear: "恢复默认状态",
  pin: "置顶",
  unpin: "取消置顶",
  archive: "归档",
  unarchive: "取消归档",
  delete: "删除线程",
};

/** The entries of a thread's menu, in order: the reversible one first, the destructive one last. An empty list means
 * the thread has no menu at all (no control is drawn for an operation the source cannot perform). Archiving is a signed
 * edit the relay must take, so while this client is not connected its entry is drawn but disabled: the sidebar footer
 * already says why. */
export function threadMenuEntries(input: {
  archived: boolean; canArchive: boolean; canDelete: boolean; connected: boolean;
  /** Rename and pin are the same kind of signed edit as archive; a thread that cannot take one (imported history for a
   * title, a revoked writer, a read-only source) leaves them out. Absent means not offered. */
  pinned?: boolean; canPin?: boolean; canRename?: boolean;
  canWorkStatus?: boolean; workStatus?: WorkStatus | null; taskStatus?: TaskStatus;
}): ThreadMenuEntry[] {
  const entries: ThreadMenuEntry[] = [];
  const edit = (entry: ThreadMenuEntry): ThreadMenuEntry => input.connected ? entry : { ...entry, disabled: true };
  if (input.canRename) entries.push(edit({ id: "rename", label: threadMenuLabels.rename }));
  if (input.canWorkStatus && !input.archived) {
    if (input.taskStatus !== "todo" && input.workStatus !== "todo") entries.push(edit({ id: "status_todo", label: threadMenuLabels.status_todo }));
    if (input.taskStatus !== "review" && input.workStatus !== "review") entries.push(edit({ id: "status_review", label: threadMenuLabels.status_review }));
    if (input.workStatus != null || input.taskStatus === "review") entries.push(edit({ id: "status_clear", label: threadMenuLabels.status_clear }));
  }
  if (input.canPin) entries.push(edit(input.pinned ? { id: "unpin", label: threadMenuLabels.unpin } : { id: "pin", label: threadMenuLabels.pin }));
  if (input.canArchive) {
    const entry: ThreadMenuEntry = input.archived ? { id: "unarchive", label: threadMenuLabels.unarchive } : { id: "archive", label: threadMenuLabels.archive };
    entries.push(input.connected ? entry : { ...entry, disabled: true });
  }
  if (input.canDelete) entries.push({ id: "delete", label: threadMenuLabels.delete, danger: true });
  return entries;
}

/** What an entry says while its signed edit is in flight. */
export function threadMenuProgress(id: ThreadMenuEntryId): string {
  switch (id) {
    case "rename": return "正在重命名…";
    case "pin": return "正在置顶…";
    case "unpin": return "正在取消置顶…";
    case "archive": return "正在归档…";
    case "unarchive": return "正在取消归档…";
    default: return "正在删除…";
  }
}

/** The edit a pin entry makes: the new value of the `pinned` field. */
export function pinnedTarget(id: "pin" | "unpin"): boolean {
  return id === "pin";
}

/** §6: a `title` is at most 200 Unicode code points (not UTF-16 units: an emoji counts once). */
export const TITLE_MAX = 200;

export function titleLength(text: string): number {
  return [...text].length;
}

/** What the rename dialog would save: the trimmed text, or why it cannot be saved. An empty title is not a rename (the
 * thread keeps its name), and one equal to `current` sends nothing. */
export function titleEdit(input: string, current?: string): { ok: true; title: string } | { ok: false; reason: "empty" | "too_long" | "unchanged" } {
  const title = input.trim();
  if (!title) return { ok: false, reason: "empty" };
  if (titleLength(title) > TITLE_MAX) return { ok: false, reason: "too_long" };
  if (current !== undefined && title === current.trim()) return { ok: false, reason: "unchanged" };
  return { ok: true, title };
}

/** The counter under the rename field: shown only near the limit, so a short title has nothing to read. */
export function titleCounter(input: string): string | undefined {
  const length = titleLength(input.trim());
  return length > TITLE_MAX - 20 ? `${length} / ${TITLE_MAX}` : undefined;
}

export const TITLE_TOO_LONG = `标题最多 ${TITLE_MAX} 个字`;

/** The edit a menu entry makes: the new value of the `archived` field. */
export function archivedTarget(id: "archive" | "unarchive"): boolean {
  return id === "archive";
}

/** The sidebar's 已归档 section: its heading carries the count. */
export function archivedHeading(count: number): string {
  return `已归档 · ${count}`;
}

/** Why a signed edit did not go out, in words that say what to do. `code` is a `ProtocolError` code; nothing from the
 * error's own message reaches the screen, so a path or an id can never leak into the interface. */
export function threadActionFailure(error: unknown): string {
  const code = typeof error === "object" && error !== null && "code" in error ? String((error as { code: unknown }).code) : "";
  switch (code) {
    case "unknown_thread": return "线程还没有同步完成，稍后重试。";
    case "backpressure": return "待同步的修改太多，稍后重试。";
    case "stale_key": case "missing_key": return "线程密钥正在更新，稍后重试。";
    case "fork": case "list_behind": case "needs_recovery": return "设备列表还没有同步好，暂时不能修改。";
    case "unsupported_op": return "这个设备暂时不能修改线程。";
    default: return "没有保存成功，请重试。";
  }
}

/** A single in-flight edit per thread: a press while one is running is ignored, and asking for the value the thread
 * already has sends nothing (so a double press, or a press that raced the echo of the first, cannot flip it back). */
export function shouldSendArchive(input: { current: boolean | undefined; target: boolean; busy: boolean; pending?: boolean | undefined }): boolean {
  return !input.busy && input.pending !== input.target && (input.current ?? false) !== input.target;
}

/** The same rule for a pin: one edit in flight per thread, nothing sent for the value the thread already shows. */
export const shouldSendPin = shouldSendArchive;

/** A queued edit shows as pending until the relay returns it. After this long without the echo the person is told the
 * edit is still queued (it stays in the durable outbox and goes out when the connection allows). */
export const ARCHIVE_ECHO_TIMEOUT_MS = 30_000;
export const ARCHIVE_SLOW = "同步较慢，修改仍在排队，连接恢复后生效。";
export const ARCHIVE_UNCERTAIN = "不确定修改有没有送达，请再试一次。";

/** Whether a queued archive edit still waits for the relay: the thread does not show the requested value yet. */
export function archiveWaiting(input: { pending: boolean | undefined; current: boolean | undefined }): boolean {
  return input.pending !== undefined && (input.current ?? false) !== input.pending;
}

/** What deletion tells the person before it runs (§5.2.4). It is permanent on the writer and the account service, on every
 * device. It does not reach what already left the thread: copies in other threads, downloads and backups. Subtask threads
 * of the same machine go with it; a subtask on another machine has to be deleted first, or nothing is deleted. An imported
 * thread loses only Bosun's copy (and is not imported again); a scratch thread's directory is NOT removed by this; where the machine offers directory
 * management (`scratchManaged`) the line says it can be removed there; otherwise the project folder and its workspaces stay. */
export function threadDeleteLines(kind: { imported: boolean; scratch: boolean; scratchManaged?: boolean }): string[] {
  return [
    "这会永久删除这个线程和它的全部聊天记录，所有设备上都会移除，无法恢复",
    "已复制到其他线程、下载到本地或备份里的内容不会随之删除",
    "这台机器上的子任务线程会一并删除；有子任务线程在别的机器上时，需要先分别删除它们，否则这次删除不会执行",
    kind.imported
      ? "只删除 Bosun 里的这份副本，T3、Claude、Codex 里的原始会话不受影响，也不会再被导入"
      : kind.scratch ? (kind.scratchManaged ? "这个线程的临时目录不会被删除，可以之后在机器设置里单独移除" : "这个线程的临时目录不会被删除")
        : "项目文件夹、独立工作区和里面的文件都不会被删除",
  ];
}

/** How a signed deletion ended, as far as this client can honestly say. Only `deleted` means the thread is gone: a bare
 * `unknown_thread` from a writer proves nothing about the account service's copy, so it is `failed` (§5.2.4). */
export type ThreadDeleteOutcome =
  /** `accepted: applied`: the writer retired it and the account service confirmed the purge. */
  | { kind: "deleted" }
  /** A run, an approval, queued work, a terminal or a subtask is still active; nothing was deleted. */
  | { kind: "busy" }
  /** The writer machine is not reachable; nothing was sent. */
  | { kind: "offline" }
  /** Another machine is this thread's writer (or the root of this request). */
  | { kind: "not_target" }
  /** The signed deadline had passed before the writer started; nothing was deleted. */
  | { kind: "expired" }
  /** The writer refused the body or deadline: the usual cause is a clock more than a minute off. */
  | { kind: "invalid" }
  /** The writer cannot delete now, for instance because a subtask thread has another writer; nothing was changed. */
  | { kind: "unavailable" }
  /** The writer does not offer §5.2.4. */
  | { kind: "unsupported" }
  /** The command may or may not have been applied (`indeterminate: delivery_unknown`, or no authenticated answer). */
  | { kind: "unknown" }
  /** The command never left this client. */
  | { kind: "not_sent" }
  /** The device list is frozen after a fork (§11.2): signing is paused until recovery. Nothing was sent. */
  | { kind: "paused" }
  /** The device list is still catching up. Nothing was sent. */
  | { kind: "behind" }
  /** The writer refused this device (`not_client`) or its device list (`fork`, `missing_checkpoint`, `wrong_account`): a repeat cannot succeed. */
  | { kind: "refused" }
  | { kind: "failed" };

export const threadDeleteMessages: Record<Exclude<ThreadDeleteOutcome["kind"], "deleted">, string> = {
  busy: "线程或它的子任务还有运行中、等你处理或排队的事，包括打开着的终端和预览。什么都没有删除，结束后再删除。",
  offline: "运行线程的机器离线，命令没有发出，恢复后再删除。",
  not_target: "这个线程不归这台机器管理，什么都没有删除。",
  expired: "确认已过期，什么都没有删除，请重试。",
  invalid: "机器拒绝了这个命令，什么都没有删除。两台设备的时钟相差超过一分钟时也会这样。",
  unavailable: "这台机器现在无法删除这个线程，什么都没有改动。子任务线程在别的机器上时，需要先分别删除它们。",
  unsupported: "这台机器不支持永久删除线程。",
  unknown: "不确定有没有删除，机器可能仍在处理。可以稍后看看线程是否还在，也可以再确认一次。",
  not_sent: "命令没有发出，请重试。",
  paused: "设备列表出现分叉，签名命令已暂停，命令没有发出。",
  behind: "设备列表还没有同步完，命令没有发出，稍后重试。",
  refused: "机器拒绝了这个设备或它的设备列表，重试也不会成功。请先检查设备状态。",
  failed: "没有删除，请重试。",
};

/** Whether the person may press the confirmation again. Every press signs a new command with a new deadline; a retry
 * after `unknown` is safe because the writer joins a deletion that is already under way instead of starting another. */
export function canRetryDelete(kind: ThreadDeleteOutcome["kind"]): boolean {
  return kind === "busy" || kind === "offline" || kind === "expired" || kind === "invalid" || kind === "unavailable" || kind === "unknown" ||
    kind === "not_sent" || kind === "behind" || kind === "failed";
}

/** Formats the user and assistant messages of a thread into clean Markdown for "复制对话内容". */
export function formatThreadMarkdown(
  title: string,
  items: readonly { kind: string; md?: string; subagent?: string }[],
): string {
  const parts: string[] = [];
  const heading = title.trim();
  if (heading) parts.push(`# ${heading}`);
  for (const item of items) {
    if (item.subagent) continue;
    if (item.kind !== "user" && item.kind !== "assistant") continue;
    const body = (item.md ?? "").trim();
    if (!body) continue;
    parts.push(`## ${item.kind === "user" ? "用户" : "助手"}\n\n${body}`);
  }
  return parts.join("\n\n");
}
