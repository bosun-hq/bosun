import type { IdentitySettingsStore } from "./indexeddb-local-store.ts";
import type { DiffNote } from "./models/diff-notes.ts";
import type { ThreadId } from "./types.ts";

const SETTING_DIFF_NOTES = "diff_notes.v0";

export interface StoredDiffNote {
  threadId: ThreadId;
  note: DiffNote;
}

const listOf = (stored: unknown): StoredDiffNote[] => (Array.isArray(stored) ? (stored as StoredDiffNote[]) : []);
const orNothing = (list: StoredDiffNote[]) => (list.length > 0 ? list : null);

/** The notes this account has not sent yet, in the order they were written. */
export async function loadDiffNotes(store: IdentitySettingsStore, account: string): Promise<StoredDiffNote[]> {
  return listOf(await store.getSetting(account, SETTING_DIFF_NOTES));
}

/** Writes only what changed, because another tab can have notes that this one does not know yet. */
export function changeDiffNotes(
  store: IdentitySettingsStore,
  account: string,
  { put = [], remove = [] }: { put?: readonly StoredDiffNote[]; remove?: readonly string[] },
): Promise<void> {
  return store.updateSetting(account, SETTING_DIFF_NOTES, stored => {
    const next = new Map(listOf(stored).map(entry => [entry.note.id, entry]));
    for (const entry of put) next.set(entry.note.id, entry);
    for (const id of remove) next.delete(id);
    return orNothing([...next.values()]);
  });
}

/** Notes quote the thread's code, so they go when the thread is deleted. */
export function forgetDiffNotes(store: IdentitySettingsStore, account: string, threadIds: readonly ThreadId[]): Promise<void> {
  return store.updateSetting(account, SETTING_DIFF_NOTES, stored =>
    orNothing(listOf(stored).filter(entry => !threadIds.includes(entry.threadId))),
  );
}

export function clearStoredDiffNotes(store: IdentitySettingsStore, account: string): Promise<void> {
  return store.setSetting(account, SETTING_DIFF_NOTES, null);
}
