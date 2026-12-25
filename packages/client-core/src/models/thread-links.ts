import type { BosunDataSource, ThreadId, ThreadSummary } from "../types.ts";

/** A link between two Threads as one of them has it. */
export interface ThreadLink {
  thread: ThreadId;
  /** When it was last changed. The newest entry of both sides counts. */
  at: number;
  removed?: boolean;
}

/** The daemon refuses more. */
export const MAX_THREAD_LINKS = 16;

export function readThreadLinks(data: unknown): ThreadLink[] {
  const links = (data as { links?: unknown } | null)?.links;
  if (!Array.isArray(links)) return [];
  return links.flatMap(link => {
    const { thread, at, removed } = (link ?? {}) as Record<string, unknown>;
    return typeof thread === "string" && typeof at === "number" ? [{ thread, at, ...(removed === true ? { removed: true } : {}) }] : [];
  });
}

/** Joins what two copies of one thread say. An older change never wins. */
export function mergeThreadLinks(a: readonly ThreadLink[], b: readonly ThreadLink[]): ThreadLink[] {
  const newest = new Map<ThreadId, ThreadLink>();
  for (const link of [...a, ...b]) {
    const known = newest.get(link.thread);
    if (!known || link.at > known.at) newest.set(link.thread, link);
  }
  return [...newest.values()];
}

const chain = (thread: ThreadSummary) => [...(thread.earlier ?? []), thread];

interface Pair {
  other: ThreadSummary;
  at: number;
  linked: boolean;
}

/**
 * Every link of a thread, also removed ones, by the thread that now stands for the other side. Each side records its
 * own half, and a thread that moved leaves its half behind, so all of them are read.
 */
function pairsOf(threads: readonly ThreadSummary[], id: ThreadId): Pair[] {
  const byId = new Map(threads.flatMap(t => chain(t).map(member => [member.id, t] as const)));
  const own = byId.get(id);
  if (!own) return [];
  const pairs = new Map<ThreadId, Pair>();
  const add = (other: ThreadSummary | undefined, { at, removed }: ThreadLink) => {
    if (!other || other === own) return;
    const known = pairs.get(other.id);
    if (!known || at > known.at || (at === known.at && !removed)) pairs.set(other.id, { other, at, linked: !removed });
  };
  for (const link of chain(own).flatMap(member => member.links ?? [])) add(byId.get(link.thread), link);
  for (const thread of threads) {
    for (const link of chain(thread).flatMap(member => member.links ?? [])) {
      if (byId.get(link.thread) === own) add(thread, link);
    }
  }
  return [...pairs.values()];
}

/** The threads linked to this one, in the order they were linked. `threads` is what `BosunDataSource.threads` returns. */
export function linkedThreads(threads: readonly ThreadSummary[], id: ThreadId): ThreadSummary[] {
  return pairsOf(threads, id).filter(p => p.linked).sort((a, b) => a.at - b.at || (a.other.id < b.other.id ? -1 : 1)).map(p => p.other);
}

/** What one side of a link is told. */
export interface LinkHalf {
  /** The thread that records it. */
  on: ThreadSummary;
  links: ThreadLink[];
}

/** Both halves of a change to the link between two threads. */
export function linkHalves(threads: readonly ThreadSummary[], a: ThreadId, b: ThreadId, linked: boolean, now: number): LinkHalf[] {
  const head = (id: ThreadId) => threads.find(t => chain(t).some(member => member.id === id));
  const [from, to] = [head(a), head(b)];
  if (!from || !to || from === to) return [];
  // Also after what a device with a fast clock wrote.
  const at = Math.max(now, (pairsOf(threads, a).find(p => p.other === to)?.at ?? 0) + 1);
  return ([[from, to], [to, from]] as const).map(([on, other]) => {
    // Entries that still name an earlier thread of the chain go, so that the machine does not see two links.
    const older = chain(other).slice(0, -1).filter(t => on.links?.some(l => l.thread === t.id && !l.removed));
    return {
      on,
      links: [
        { thread: other.id, at, ...(linked ? {} : { removed: true }) },
        ...older.map(t => ({ thread: t.id, at, removed: true })),
      ],
    };
  });
}

/** What the other side's agent reads until its machine learns more. */
export function linkCard(thread: ThreadSummary): { title: string; state: string; summary?: string } {
  const started = chain(thread).some(t => t.messageCount > 0);
  const result = chain(thread).findLast(t => t.result)?.result;
  const busy = thread.running || thread.waiting.length > 0;
  return {
    title: thread.title,
    state: !started ? "not_started" : result && !busy ? "finished" : "in_progress",
    ...(result ? { summary: result.summary } : {}),
  };
}

/** Whether a machine keeps links. One of the two sides is enough. */
export function keepsLinks(source: Pick<BosunDataSource, "machines" | "linkThread">, thread: ThreadSummary): boolean {
  return Boolean(source.linkThread && !thread.location.machineRemoved &&
    source.machines().find(m => m.id === thread.location.machineId)?.supportsThreadLinks);
}
