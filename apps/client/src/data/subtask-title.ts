// What a subtask is called where a person reads it (sidebar nested row, timeline card, relationship row, notification): the
// first readable line of its own title, else of the instruction the child received, else 新线程. A task or attempt id is
// never a name, and a credential-looking word never reaches a title (the same rules as a thread's title, ./threadTitle).
// Pure, no UI imports: `bun test` covers it from tests/client-subagents.
import { explicitTitle, promptTitle, UNTITLED_THREAD } from "./threadTitle";

/** Longest subtask name, in characters, ellipsis included. A row truncates further to its own width. */
export const SUBTASK_TITLE_MAX = 60;

type Source = { title?: unknown; instruction?: unknown; task?: unknown; attempt?: unknown };

const text = (value: unknown): string => typeof value === "string" ? value : "";

/** The name of a subtask. `title` is the record's own title (the writer cuts the instruction to its first 256 bytes), and
 * `instruction` the sealed text the child received (`contextSent.text`); either may be missing, multi-line or an id. */
export function subtaskTitle({ title, instruction, task, attempt }: Source): string {
  const ids = new Set([text(task), text(attempt)].filter(Boolean));
  // The record's own title keeps its text (`Result<T, E>` stays); only the instruction fallback is read as a prompt (markdown,
  // quotes and code fences skipped). A title that is exactly the task or attempt id says nothing about the work.
  const own = ids.has(text(title).trim()) ? "" : explicitTitle(text(title), SUBTASK_TITLE_MAX);
  if (own && !ids.has(own)) return own;
  const line = ids.has(text(instruction).trim()) ? "" : promptTitle(text(instruction), SUBTASK_TITLE_MAX);
  return line && !ids.has(line) ? line : UNTITLED_THREAD;
}

/** A title a source handed over already formed (a fixture, a cached row): kept when it is a name, never when it is an id. */
export function subtaskName(title: unknown, ids: readonly unknown[] = []): string {
  return subtaskTitle({ title, task: ids[0], attempt: ids[1] });
}
