import { isWorkStatus, type MetaDraft, type MetaState, type TicketMark, type WorkStatus } from "@bosun/protocol";
import type { BosunDataSource, ThreadSummary } from "../types.ts";
import { syncedDraftsOf } from "./synced-drafts.ts";
import type { WorkTask } from "./work-tasks.ts";

export type TaskMetaBody =
  | { field: "workStatus"; value: WorkStatus | null }
  | { field: "group"; value: string | null }
  | { field: "ticket"; value: string | null }
  | { field: `draft:${string}`; value: MetaDraft | null }
  | { field: `ticketMark:${string}`; value: TicketMark };

const MARK = "ticketMark:";

/** What the person said about a task, from the thread's synced fields and when each was set. */
export function taskMetaOf(
  fields: Readonly<Record<string, { value: unknown; at: number } | undefined>> = {},
): Pick<ThreadSummary, "workStatus" | "group" | "ticketKey" | "ticketMarks" | "drafts"> {
  const status = fields.workStatus;
  const group = fields.group?.value;
  const ticket = fields.ticket?.value;
  const marks = Object.entries(fields).flatMap(([field, entry]) =>
    field.startsWith(MARK) && entry?.value ? [[field.slice(MARK.length), entry.value as TicketMark] as const] : []);
  const drafts = syncedDraftsOf(fields);
  return {
    ...(isWorkStatus(status?.value) ? { workStatus: { value: status!.value as WorkStatus, at: status!.at } } : {}),
    ...(typeof group === "string" && group ? { group } : {}),
    ...(typeof ticket === "string" || ticket === null ? { ticketKey: ticket } : {}),
    ...(marks.length > 0 ? { ticketMarks: Object.fromEntries(marks) } : {}),
    ...(drafts.length > 0 ? { drafts } : {}),
  };
}

export function applyTaskMeta(summary: ThreadSummary, meta: MetaState | undefined): void {
  delete summary.workStatus;
  delete summary.group;
  delete summary.ticketKey;
  delete summary.ticketMarks;
  delete summary.drafts;
  Object.assign(summary, taskMetaOf(Object.fromEntries(
    Object.entries(meta ?? {}).flatMap(([field, entry]) => (entry ? [[field, { value: entry.value, at: entry.hlc.wall }]] : [])),
  )));
}

/** Whether nothing was ever asked of a thread's agent: it is a task that waits, and not a conversation. */
export function isNotStarted(thread: ThreadSummary): boolean {
  return thread.role !== "project"
    && !thread.running && thread.badge !== "running" && thread.waiting.length === 0
    && !thread.lastPreview?.trim()
    && [...(thread.earlier ?? []), thread].every(t => t.messageCount === 0);
}

const started = (task: WorkTask) => task.status !== "todo";

/** Whether the person can mark this task and put it into a group. A subtask without a thread can't be. */
export function canMarkTask(source: BosunDataSource, task: WorkTask): boolean {
  if (task.incoming || (task.subtask && !task.subtask.childThreadId)) return false;
  return Boolean(task.ticket ? source.setTicketMark : source.setThreadWorkStatus && source.setThreadGroup);
}

/** Marks a task as finished, or as not finished again. */
export async function setTaskDone(source: BosunDataSource, task: WorkTask, done: boolean): Promise<void> {
  if (task.ticket) await source.setTicketMark!(task.threadId, task.ticket.id, { done, group: task.group ?? null });
  else await source.setThreadWorkStatus!(task.threadId, done ? "done" : started(task) && !task.notStarted ? "review" : "todo");
}

/** Puts a task into a group, by the group's name. `null` takes it out. */
export async function setTaskGroup(source: BosunDataSource, task: WorkTask, group: string | null): Promise<void> {
  const name = group?.trim() || null;
  if (task.ticket) await source.setTicketMark!(task.threadId, task.ticket.id, { done: task.status === "done", group: name });
  else await source.setThreadGroup!(task.threadId, name);
}

/** The groups that tasks name, in the order of their names. */
export function taskGroups(tasks: readonly WorkTask[]): string[] {
  return [...new Set(tasks.flatMap(t => t.group ?? []))].sort((a, b) => a.localeCompare(b, "zh"));
}

/** Gives a group another name. Every task in it is moved. */
export async function renameTaskGroup(source: BosunDataSource, tasks: readonly WorkTask[], from: string, to: string): Promise<void> {
  for (const task of tasks) if (task.group === from && canMarkTask(source, task)) await setTaskGroup(source, task, to);
}
