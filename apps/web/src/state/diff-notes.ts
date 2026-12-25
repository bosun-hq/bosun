import { useSyncExternalStore } from "react";
import {
  changeDiffNotes,
  clearStoredDiffNotes,
  loadDiffNotes,
  withDiffNotes,
  type AccountSettingsStore,
  type DiffNote,
  type StoredDiffNote,
  type ThreadId,
} from "@bosun/client-core";

type NotesByThread = Readonly<Record<ThreadId, readonly DiffNote[]>>;

interface Scope {
  account: string;
  /** The account's own store on this device. Signing out erases it. */
  store?: AccountSettingsStore | undefined;
  /** Tells the other tabs that the store changed. It never carries a note. */
  channel?: BroadcastChannel | undefined;
  /** A write failed, so the store no longer has what the screen shows. */
  behind?: boolean;
}

// Notes quote code. Without an account store they stay in this tab: a reload keeps them, closing it does not.
const SESSION_KEY = "bosun.web.diff-notes.v1";
const NONE: readonly DiffNote[] = [];

let scope: Scope = { account: "" };
let notes: NotesByThread = {};
/** Counts the changes made here, so that an older read of the store never replaces them. */
let changes = 0;
let lastWrite: Promise<void> = Promise.resolve();
/** Notes that a message has taken. The store keeps them until it is sent, in case the tab closes before that. */
const taken = new Set<string>();
const listeners = new Set<() => void>();

function readSession(account: string): NotesByThread {
  try {
    const stored = JSON.parse(window.sessionStorage.getItem(SESSION_KEY) ?? "null") as { account?: string; notes?: NotesByThread } | null;
    return stored?.account === account && stored.notes ? stored.notes : {};
  } catch {
    return {};
  }
}

function writeSession(): void {
  try {
    if (scope.store || Object.keys(notes).length === 0) window.sessionStorage.removeItem(SESSION_KEY);
    else window.sessionStorage.setItem(SESSION_KEY, JSON.stringify({ account: scope.account, notes }));
  } catch {
    // They stay until the next reload.
  }
}

function show(next: NotesByThread): void {
  notes = Object.fromEntries(Object.entries(next).filter(([, list]) => list.length > 0));
  for (const listener of listeners) listener();
}

function write(at: Scope, action: (store: AccountSettingsStore) => Promise<void>): void {
  changes += 1;
  if (!at.store) return writeSession();
  lastWrite = action(at.store)
    .then(() => at.channel?.postMessage("changed"))
    .catch(() => {
      // They stay until the next reload.
      at.behind = true;
    });
}

const entriesOf = (all: NotesByThread): StoredDiffNote[] =>
  Object.entries(all).flatMap(([threadId, list]) => list.map(note => ({ threadId, note })));

function update(next: NotesByThread): void {
  const before = new Map(entriesOf(notes).map(entry => [entry.note.id, entry]));
  show(next);
  const after = entriesOf(notes);
  const put = after.filter(({ threadId, note }) => before.get(note.id)?.note !== note || before.get(note.id)?.threadId !== threadId);
  for (const { note } of after) before.delete(note.id);
  const { account } = scope;
  write(scope, store => changeDiffNotes(store, account, { put, remove: [...before.keys()] }));
}

async function refresh(): Promise<void> {
  const at = scope;
  if (!at.store || at.behind) return;
  try {
    let stored: StoredDiffNote[];
    let seen: number;
    do {
      seen = changes;
      stored = await loadDiffNotes(at.store, at.account);
      if (scope !== at || at.behind) return;
    } while (seen !== changes);
    const next: Record<ThreadId, DiffNote[]> = {};
    for (const { threadId, note } of stored) if (!taken.has(note.id)) (next[threadId] ??= []).push(note);
    show(next);
  } catch {
    // What is on the screen stays.
  }
}

/** Shows the notes of the account that is signed in. The result takes them off the screen, but not off the device. */
export function openDiffNotes(account: string, store?: AccountSettingsStore): () => void {
  const channel =
    store && typeof BroadcastChannel !== "undefined" ? new BroadcastChannel(`bosun.web.diff-notes:${account}`) : undefined;
  if (channel) channel.onmessage = () => void refresh();
  scope = { account, store, channel };
  show(store ? {} : readSession(account));
  // Whatever another account left in this tab goes.
  writeSession();
  void refresh();
  return () => {
    if (channel) {
      channel.onmessage = null;
      // Signing out ends here too, and the other tabs still have to hear of it.
      void lastWrite.then(() => channel.close());
    }
    scope = { account: "" };
    show({});
  };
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

/** Erases every note of the account, also in the other tabs. */
export function clearDiffNotes(): void {
  // A message that is still on its way must not bring its notes back.
  scope = { ...scope };
  show({});
  const { account } = scope;
  write(scope, store => clearStoredDiffNotes(store, account));
}

/** Sends a message with the thread's notes. They are taken out first, so a second message cannot carry them again. */
export async function sendWithDiffNotes(threadId: ThreadId, text: string, send: (text: string) => Promise<void>): Promise<void> {
  const list = diffNotesOf(threadId);
  if (list.length === 0) return send(text);
  const at = scope;
  const ids = list.map(note => note.id);
  for (const id of ids) taken.add(id);
  show({ ...notes, [threadId]: [] });
  try {
    await send(withDiffNotes(text, list));
  } catch (err) {
    for (const id of ids) taken.delete(id);
    if (scope === at) {
      show({ ...notes, [threadId]: [...list, ...diffNotesOf(threadId)] });
      if (at.store) void refresh();
      else writeSession();
    }
    throw err;
  }
  write(at, store => changeDiffNotes(store, at.account, { remove: ids }));
  void lastWrite.then(() => ids.forEach(id => taken.delete(id)));
}
