import type { BosunDataSource, ThreadId, ThreadSummary, TimelineItem } from "../types.ts";
import { makeSafeExcerpt, matchesAll, queryWords, stripMarkdown } from "./text-search.ts";

export interface ProjectSearchHit {
  id: string;
  kind: "title" | "result" | "message" | "decision";
  /** The thread as the list shows it. Absent for a decision that the user wrote. */
  thread?: ThreadSummary;
  /** Where the text is: an earlier part of a thread that moved has its own ID. */
  threadId?: ThreadId;
  itemId?: string;
  /** Who wrote a message. */
  from?: "user" | "agent";
  snippet: string;
  ts: number;
}

const textOf = (item: TimelineItem): string | undefined =>
  item.kind === "user" || item.kind === "assistant" || item.kind === "thread_result" ? item.md : undefined;

/** Threads with messages that this device does not have, so that they cannot be searched. */
export function incompleteThreads(source: BosunDataSource): ThreadSummary[] {
  return source.threads().filter(thread =>
    [...(thread.earlier ?? []), thread].some(t => !source.thread(t.id) || source.isThreadIncomplete?.(t.id)));
}

/**
 * Searches titles, messages, conclusions and decisions. `source` shows only the project, as `projectSource` returns it.
 * Titles come first, then conclusions and decisions, then messages, each with the newest first.
 */
export function searchProject(source: BosunDataSource, query: string): ProjectSearchHit[] {
  const words = queryWords(query);
  const threads = source.threads();
  const hits: ProjectSearchHit[] = [];
  if (words.length === 0) return hits;

  const match = (raw: string): string | null => {
    // Most text does not match, and removing the markup is the slow part.
    if (!matchesAll(words, [raw])) return null;
    const plain = stripMarkdown(raw);
    return matchesAll(words, [plain]) ? makeSafeExcerpt(plain, words[0]) : null;
  };
  const threadById = new Map(threads.flatMap(t => [t, ...(t.earlier ?? [])].map(member => [member.id, t] as const)));

  for (const thread of threads) {
    if (matchesAll(words, [thread.title])) {
      const snippet = makeSafeExcerpt(thread.result?.summary ?? thread.lastPreview ?? "");
      hits.push({ id: `title:${thread.id}`, kind: "title", thread, threadId: thread.id, snippet, ts: thread.updatedAt });
    }
    for (const member of [...(thread.earlier ?? []), thread]) {
      for (const item of source.thread(member.id)?.items ?? []) {
        const text = textOf(item);
        const snippet = text ? match(text) : null;
        if (!snippet) continue;
        hits.push({
          id: `${member.id}:${item.id}`,
          kind: item.kind === "thread_result" ? "result" : "message",
          thread,
          threadId: member.id,
          itemId: item.id,
          ...(item.kind === "thread_result" ? {} : { from: item.kind === "user" ? "user" as const : "agent" as const }),
          snippet,
          ts: item.ts,
        });
      }
    }
    for (const decision of thread.projectContext?.decisions ?? []) {
      const snippet = match(decision.text);
      const by = decision.thread ? threadById.get(decision.thread) : undefined;
      if (snippet) {
        hits.push({
          id: `decision:${decision.id}`, kind: "decision", ...(by ? { thread: by, threadId: by.id } : {}), snippet, ts: decision.ts,
        });
      }
    }
  }
  const rank = (hit: ProjectSearchHit) => (hit.kind === "title" ? 0 : hit.kind === "message" ? 2 : 1);
  return hits.sort((a, b) => rank(a) - rank(b) || b.ts - a.ts);
}
