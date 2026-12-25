import type { DiffLine, ThreadSummary, UnifiedFileDiff } from "../types.ts";

type Author = "user" | "agent";

/** What a Thread has to do and why. It is stored as a record of the Thread, and its agent works from it. */
export interface ThreadBrief {
  /** Counts saves. A save has to name the one it was based on. */
  rev: number;
  text: string;
  /** Who wrote this version. */
  by: Author;
  ts: number;
}

/** Work written down for later. It belongs to the project's main chat, and has no machine or agent yet. */
export interface ProjectTicket {
  id: string;
  rev: number;
  title: string;
  /** The brief its Thread starts with. */
  text: string;
  by: Author;
  createdAt: number;
  updatedAt: number;
  /** Started or deleted. */
  closed: boolean;
}

/** Limit of a brief and of a ticket as JSON, and of all open tickets of a project. */
export const MAX_BRIEF_BYTES = 64 * 1024;
export const MAX_TICKET_TITLE = 200;

/** Counts what the machine will store. */
export const briefBytes = (text: string): number => new TextEncoder().encode(JSON.stringify(text)).length + 512;

const author = (value: unknown): Author => (value === "agent" ? "agent" : "user");
const isRev = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

export function readThreadBrief(data: Record<string, unknown>, ts: number): ThreadBrief | undefined {
  if (!isRev(data.rev) || typeof data.text !== "string") return undefined;
  return { rev: data.rev, text: data.text, by: author(data.by), ts };
}

export function readProjectTicket(data: Record<string, unknown>, ts: number): ProjectTicket | undefined {
  const { id, rev, title, text, createdAt } = data;
  if (typeof id !== "string" || !isRev(rev) || typeof title !== "string" || !title.trim()) return undefined;
  return {
    id,
    rev,
    title,
    text: typeof text === "string" ? text : "",
    by: author(data.by),
    createdAt: typeof createdAt === "number" ? createdAt : ts,
    updatedAt: ts,
    closed: data.state !== "open",
  };
}

export function newTicketId(): string {
  return `tkt_${crypto.randomUUID().replaceAll("-", "")}`;
}

/** `tickets` with one of them added or replaced, unless a newer version of it is known. */
export function withTicket(tickets: readonly ProjectTicket[] = [], ticket: ProjectTicket): ProjectTicket[] {
  const known = tickets.find(t => t.id === ticket.id);
  if (known && known.rev > ticket.rev) return [...tickets];
  return [...tickets.filter(t => t !== known), ticket];
}

/**
 * The tickets of a main chat that nobody started or deleted, newest first. The Thread that a ticket became names it,
 * so the ticket goes from the list even when the main chat's machine has not heard of it yet.
 */
export function openTickets(chat: ThreadSummary | undefined, threads: readonly ThreadSummary[]): ProjectTicket[] {
  if (!chat?.tickets?.length) return [];
  const started = new Set(threads.flatMap(t => [t, ...(t.earlier ?? [])]).flatMap(t => t.ticketId ?? []));
  return chat.tickets.filter(t => !t.closed && !started.has(t.id)).sort((a, b) => b.createdAt - a.createdAt);
}

/** Whether a thread is a Thread of a project that has a main chat. Its machine keeps a brief only for those. */
export function canHaveBrief(thread: ThreadSummary, threads: readonly ThreadSummary[]): boolean {
  if (thread.role === "project") return false;
  const parent = thread.parentThreadId;
  return Boolean(thread.homeThreadId)
    || Boolean(parent && threads.some(t => t.role === "project" && [t, ...(t.earlier ?? [])].some(e => e.id === parent)));
}

/** The first text of a document, without its headings and Markdown signs, for a list. */
export function briefHeadline(text: string): string {
  const lines = text.split("\n");
  for (const line of [...lines.filter(l => !l.trimStart().startsWith("#")), ...lines]) {
    const plain = line.replace(/^[\s#>*+-]+(\[[ x]\]\s*)?/, "").replace(/[*_`]/g, "").trim();
    if (plain) return plain;
  }
  return "";
}

const CONTEXT_LINES = 2;
/** Above this, the changed part is shown as replaced as a whole. */
const MAX_COMPARED = 1_000_000;

/** What changed between two versions of a document, line by line. */
export function diffTexts(path: string, before: string, after: string): UnifiedFileDiff {
  const lines = (text: string) => (text ? text.replace(/\n$/, "").split("\n") : []);
  const [a, b] = [lines(before), lines(after)];
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start += 1;
  let end = 0;
  while (end < a.length - start && end < b.length - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end += 1;
  const [n, m] = [a.length - start - end, b.length - start - end];

  // `same[i][j]` is the longest common part of what is left after i lines of the old and j lines of the new text.
  const compare = n * m <= MAX_COMPARED;
  const same = Array.from({ length: compare ? n + 1 : 0 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; compare && i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      same[i]![j] = a[start + i] === b[start + j] ? same[i + 1]![j + 1]! + 1 : Math.max(same[i + 1]![j]!, same[i]![j + 1]!);
    }
  }
  const all: DiffLine[] = [];
  const keep = (i: number, j: number) => all.push({ type: "context", oldLine: i + 1, newLine: j + 1, text: a[i]! });
  for (let i = 0; i < start; i += 1) keep(i, i);
  let [i, j] = [0, 0];
  while (i < n || j < m) {
    if (compare && i < n && j < m && a[start + i] === b[start + j]) keep(start + i++, start + j++);
    else if (i < n && (j === m || !compare || same[i + 1]![j]! >= same[i]![j + 1]!)) {
      all.push({ type: "del", oldLine: start + i + 1, text: a[start + i++]! });
    } else all.push({ type: "add", newLine: start + j + 1, text: b[start + j++]! });
  }
  for (let k = end; k > 0; k -= 1) keep(a.length - k, b.length - k);

  const near = all.map((_, at) => all.slice(Math.max(0, at - CONTEXT_LINES), at + CONTEXT_LINES + 1).some(l => l.type !== "context"));
  return {
    path,
    kind: "update",
    added: all.filter(l => l.type === "add").length,
    removed: all.filter(l => l.type === "del").length,
    lines: all.flatMap((line, at): DiffLine[] => (near[at] ? [line] : near[at - 1] ? [{ type: "hunk", text: "…" }] : [])),
  };
}

/** What a Thread or main chat that moved here still has to take over from the threads before it. */
export function carriedNotes(head: ThreadSummary, earlier: readonly ThreadSummary[]): Pick<ThreadSummary, "brief" | "tickets"> {
  const brief = head.brief ?? earlier.findLast(t => t.brief)?.brief;
  const known = new Set(head.tickets?.map(t => t.id));
  const older = head.role === "project" ? earlier.toReversed().flatMap(t => t.tickets ?? []) : [];
  const missing = older.flatMap(t => {
    if (known.has(t.id)) return [];
    known.add(t.id);
    return t.closed ? [] : [{ ...t, rev: 0 }];
  });
  return {
    ...(brief ? { brief: head.brief ?? { ...brief, rev: 0 } } : {}),
    ...(missing.length > 0 ? { tickets: [...(head.tickets ?? []), ...missing] } : {}),
  };
}

/** Changes that a data source saves. Both fail with `conflict` when `rev` is no longer the current one. */
export type ThreadBriefEdit = Pick<ThreadBrief, "rev" | "text">;
export type ProjectTicketEdit = Pick<ProjectTicket, "id" | "rev" | "title" | "text">;
