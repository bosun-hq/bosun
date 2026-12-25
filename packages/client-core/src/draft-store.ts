import type { AccountSettingsStore } from "./indexeddb-local-store.ts";
import type { DraftQuote } from "./models/quotes.ts";
import type { ThreadId } from "./types.ts";

const SETTING_DRAFTS = "drafts.v0";

/** What was typed and not sent yet, or was on its way when the app closed. */
export interface StoredDraft {
  /** The input box it was typed in, or the message. */
  id: string;
  /** Absent before the conversation exists. */
  threadId?: ThreadId;
  text: string;
  quotes?: DraftQuote[];
  /** Names only. The files themselves are not kept. */
  files?: string[];
  at: number;
  /** It was sent, and nothing has said yet whether it arrived. */
  sent?: true;
}

const isDraft = (entry: unknown): entry is StoredDraft => {
  const { id, text } = (entry ?? {}) as Partial<StoredDraft>;
  return typeof id === "string" && typeof text === "string";
};
const listOf = (stored: unknown): StoredDraft[] => (Array.isArray(stored) ? stored.filter(isDraft) : []);
const orNothing = (list: StoredDraft[]) => (list.length > 0 ? list : null);

export async function loadDrafts(store: AccountSettingsStore, account: string): Promise<StoredDraft[]> {
  return listOf(await store.getSetting(account, SETTING_DRAFTS));
}

/** Writes only what changed, because another tab can have drafts that this one does not know. */
export function changeDrafts(
  store: AccountSettingsStore,
  account: string,
  { put = [], remove = [] }: { put?: readonly StoredDraft[]; remove?: readonly string[] },
): Promise<void> {
  return store.updateSetting(account, SETTING_DRAFTS, stored => {
    const next = new Map(listOf(stored).map(entry => [entry.id, entry]));
    for (const id of remove) next.delete(id);
    for (const entry of put) next.set(entry.id, entry);
    return orNothing([...next.values()]);
  });
}

/** Drafts go when their thread is deleted. */
export function forgetDrafts(store: AccountSettingsStore, account: string, threadIds: readonly ThreadId[]): Promise<void> {
  return store.updateSetting(account, SETTING_DRAFTS, stored =>
    orNothing(listOf(stored).filter(entry => !entry.threadId || !threadIds.includes(entry.threadId))),
  );
}

export function clearStoredDrafts(store: AccountSettingsStore, account: string): Promise<void> {
  return store.setSetting(account, SETTING_DRAFTS, null);
}
