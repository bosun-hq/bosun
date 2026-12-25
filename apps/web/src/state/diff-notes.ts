import { useSyncExternalStore } from "react";
import { withDiffNotes, type DiffNote, type ThreadId } from "@bosun/client-core";

type NotesByThread = Readonly<Record<ThreadId, readonly DiffNote[]>>;

// Notes quote code, so they are kept for this tab only: a reload keeps them, closing the tab does not.
const STORAGE_KEY = "bosun.web.diff-notes.v1";
const NONE: readonly DiffNote[] = [];

function readStored(): NotesByThread {
  try {
    const stored: unknown = JSON.parse(window.sessionStorage.getItem(STORAGE_KEY) ?? "{}");
    return stored && typeof stored === "object" ? (stored as NotesByThread) : {};
  } catch {
    return {};
  }
}

let notes = readStored();
const listeners = new Set<() => void>();

function update(next: NotesByThread): void {
  notes = Object.fromEntries(Object.entries(next).filter(([, list]) => list.length > 0));
  try {
    window.sessionStorage.setItem(STORAGE_KEY, JSON.stringify(notes));
  } catch {
    // They stay until the next reload.
  }
  for (const listener of listeners) listener();
}

export const diffNotesOf = (threadId: ThreadId): readonly DiffNote[] => notes[threadId] ?? NONE;
export const threadsWithDiffNotes = (): ThreadId[] => Object.keys(notes);

export function useDiffNotes(threadId: ThreadId | undefined): readonly DiffNote[] {
  return useSyncExternalStore(
    listener => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => (threadId ? diffNotesOf(threadId) : NONE),
  );
}

/** Adds or replaces a note. One without text is no note. */
export function saveDiffNote(threadId: ThreadId, note: DiffNote): void {
  const list = diffNotesOf(threadId);
  if (!note.text.trim()) removeDiffNote(threadId, note.id);
  else if (list.some(n => n.id === note.id)) update({ ...notes, [threadId]: list.map(n => (n.id === note.id ? note : n)) });
  else update({ ...notes, [threadId]: [...list, note] });
}

export function removeDiffNote(threadId: ThreadId, id: string): void {
  if (diffNotesOf(threadId).some(n => n.id === id)) update({ ...notes, [threadId]: diffNotesOf(threadId).filter(n => n.id !== id) });
}

/** Carries the notes of a thread over to the thread that goes on for it. */
export function moveDiffNotes(moves: ReadonlyMap<ThreadId, ThreadId>): void {
  for (const [from, to] of moves) {
    if (diffNotesOf(from).length > 0) update({ ...notes, [from]: [], [to]: [...diffNotesOf(to), ...diffNotesOf(from)] });
  }
}

export function clearDiffNotes(): void {
  if (threadsWithDiffNotes().length > 0) update({});
}

/** Sends a message with the thread's notes. They are taken out first, so a second message cannot carry them again. */
export async function sendWithDiffNotes(threadId: ThreadId, text: string, send: (text: string) => Promise<void>): Promise<void> {
  const taken = diffNotesOf(threadId);
  if (taken.length === 0) return send(text);
  update({ ...notes, [threadId]: [] });
  try {
    await send(withDiffNotes(text, taken));
  } catch (err) {
    update({ ...notes, [threadId]: [...taken, ...diffNotesOf(threadId)] });
    throw err;
  }
}
