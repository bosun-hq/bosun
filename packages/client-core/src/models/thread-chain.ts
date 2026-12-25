import type { ThreadId, ThreadSummary } from "../types.ts";
import { carriedNotes } from "./thread-brief.ts";

/** What the machine that writes a thread last said about moving it. */
export interface ThreadMoveRecord {
  state: "moving" | "moved" | "cancelled";
  to: ThreadId;
  /** When the machine wrote it. */
  at?: number;
}

export function readThreadMove(data: unknown, at?: number): ThreadMoveRecord | undefined {
  if (typeof data !== "object" || data === null) return undefined;
  const { state, to } = data as Record<string, unknown>;
  if ((state !== "moving" && state !== "moved" && state !== "cancelled") || typeof to !== "string" || !to) return undefined;
  return { state, to, ...(at !== undefined ? { at } : {}) };
}

/**
 * The thread that carries on from this one. The writer's own record decides, then what a device of the user signed.
 * A thread that only claims to continue this one never counts, since any machine can claim that.
 */
export function successorOf(thread: Pick<ThreadSummary, "id" | "move" | "movedTo">): ThreadId | undefined {
  const to = thread.move?.state === "moved" ? thread.move.to : thread.movedTo;
  return to && to !== thread.id ? to : undefined;
}

/** Whether the thread takes no new messages because it is moving or was moved. */
export function isThreadHandedOver(thread: Pick<ThreadSummary, "id" | "move" | "movedTo">): boolean {
  return thread.move?.state === "moving" || successorOf(thread) !== undefined;
}

export interface ThreadChains {
  /** One entry for each chain: its last readable thread, with the readable threads before it in `earlier`. */
  heads: ThreadSummary[];
  /** The thread that now stands for this one. A thread that never moved stands for itself. */
  current(id: ThreadId): ThreadId;
  /** Every readable thread of the chain, oldest first. */
  members(id: ThreadId): ThreadId[];
}

/** Orders threads the same way on every device. A thread of unknown age counts as the newest. */
function newerThan(a: ThreadSummary, b: ThreadSummary): boolean {
  const [x, y] = [a.createdAt ?? Infinity, b.createdAt ?? Infinity];
  return x === y ? a.id > b.id : x > y;
}

/**
 * Joins threads that moved between machines, so that each chain shows as one thread.
 *
 * A successor this device cannot read yet leaves the older thread in the list. Once a successor is deleted for good,
 * the threads before it go too, even while their own machine has not deleted them yet.
 */
export function buildThreadChains(
  threads: readonly ThreadSummary[],
  isDeleted: (id: ThreadId) => boolean = () => false,
): ThreadChains {
  const byId = new Map(threads.map(t => [t.id, t]));
  const next = new Map<ThreadId, ThreadId>();
  for (const thread of threads) {
    const to = successorOf(thread);
    if (to && (byId.has(to) || isDeleted(to))) next.set(thread.id, to);
  }
  // Damaged data can form a ring. It opens after its newest thread, so that the thread stays reachable.
  const checked = new Set<ThreadId>();
  for (const thread of threads) {
    const path = new Set<ThreadId>();
    let id: ThreadId | undefined = thread.id;
    while (id && !checked.has(id) && !path.has(id)) {
      path.add(id);
      id = next.get(id);
    }
    if (id && path.has(id)) {
      const ring = [...path].slice([...path].indexOf(id)).map(member => byId.get(member)!);
      next.delete(ring.reduce((newest, t) => (newerThan(t, newest) ? t : newest)).id);
    }
    for (const member of path) checked.add(member);
  }

  const headOf = (id: ThreadId): ThreadId => {
    let head = id;
    for (let to = next.get(head); to; to = next.get(head)) head = to;
    return head;
  };
  const before = new Map<ThreadId, ThreadSummary[]>();
  for (const [from, to] of next) before.set(to, [...(before.get(to) ?? []), byId.get(from)!]);

  /** Two threads can name the same successor. The one it says it continues is its past, and the other joins before that. */
  const earlierOf = (head: ThreadSummary): ThreadSummary[] => {
    const out: ThreadSummary[] = [];
    const visit = (thread: ThreadSummary) => {
      const previous = [...(before.get(thread.id) ?? [])].sort((a, b) =>
        Number(a.id === thread.continues) - Number(b.id === thread.continues) || (newerThan(a, b) ? 1 : -1));
      for (const entry of previous) {
        visit(entry);
        out.push(entry);
      }
    };
    visit(head);
    return out;
  };

  const heads: ThreadSummary[] = [];
  const membersByHead = new Map<ThreadId, ThreadId[]>();
  for (const thread of threads) {
    if (next.has(thread.id)) continue;
    const earlier = earlierOf(thread);
    membersByHead.set(thread.id, [...earlier.map(t => t.id), thread.id]);
    if (earlier.length === 0) {
      heads.push(thread);
      continue;
    }
    // A main chat that has not received its project's context yet shows the one it is about to take over.
    const context = thread.projectContext ?? (thread.role === "project"
      ? earlier.findLast(t => t.projectContext)?.projectContext
      : undefined);
    const edits = [...earlier, thread].flatMap(t => t.contextEdits ?? []);
    heads.push({
      ...thread,
      earlier,
      ...(edits.length > 0 ? { contextEdits: edits } : {}),
      ...(context ? { projectContext: thread.projectContext ?? { ...context, rev: 0 } } : {}),
      ...carriedNotes(thread, earlier),
    });
  }
  return {
    heads,
    current: id => (byId.has(id) ? headOf(id) : id),
    members: id => membersByHead.get(headOf(id)) ?? [id],
  };
}

const HISTORY_BYTES = 32 * 1024;

/** The end of a text, cut at a character so that it fits. */
function tailWithin(text: string, bytes: number): string {
  const all = new TextEncoder().encode(text);
  if (all.length <= bytes) return text;
  let start = all.length - bytes;
  while (start < all.length && (all[start]! & 0xc0) === 0x80) start += 1;
  return new TextDecoder().decode(all.subarray(start));
}

/**
 * What the next agent reads about the conversation so far: what the user and the agent wrote, newest kept, and the
 * result when there is one. `snapshots` are the threads of the chain, oldest first.
 */
export function threadHistory(
  snapshots: readonly { summary: Pick<ThreadSummary, "result">; items: readonly { kind: string; md?: string; subtaskResult?: unknown }[] }[],
): string {
  const size = (text: string) => new TextEncoder().encode(text).length;
  const result = snapshots.findLast(s => s.summary.result)?.summary.result?.summary;
  const ending = result ? tailWithin(`Result:\n${result}`, HISTORY_BYTES / 4) : "";
  let room = HISTORY_BYTES - size(ending) - 2;
  const parts: string[] = ending ? [ending] : [];
  const messages = snapshots.flatMap(s => s.items).filter(i => (i.kind === "user" || i.kind === "assistant") && i.md?.trim());
  for (const item of messages.reverse()) {
    const label = item.kind === "user" ? (item.subtaskResult ? "Subtask result:\n" : "User:\n") : "Assistant:\n";
    const text = item.md!.trim();
    const needed = size(label) + size(text) + 2;
    if (needed > room) {
      const left = room - size(label) - 2 - 3;
      if (left > 200) parts.unshift(`${label}…${tailWithin(text, left)}`);
      break;
    }
    parts.unshift(label + text);
    room -= needed;
  }
  return parts.join("\n\n");
}
