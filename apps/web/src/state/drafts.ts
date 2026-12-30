import { useSyncExternalStore } from "react";
import {
  changeDrafts,
  clearStoredDrafts,
  loadDrafts,
  type AccountSettingsStore,
  type DraftQuote,
  type DraftTarget,
  type StoredDraft,
  type ThreadId,
} from "@bosun/client-core";

/** What one input box holds. */
export interface Draft {
  threadId?: ThreadId;
  text: string;
  quotes?: readonly DraftQuote[];
  /** Names of its files, which are not kept. */
  files?: readonly string[];
  /** Before the conversation exists: where it is to run, and with what. */
  target?: DraftTarget | undefined;
}
export type Drafts = Readonly<Record<string, Draft>>;

interface Scope {
  account: string;
  store: AccountSettingsStore;
  channel?: BroadcastChannel | undefined;
  /** What the store has of the input boxes, once it was read. */
  saved?: Map<string, StoredDraft>;
}

const WRITE_MS = 300;
const STORAGE_KEY = "bosun.web.drafts.v1";
const NONE: readonly StoredDraft[] = [];

let scope: Scope | null = null;
let shown: Drafts = {};
let timer: ReturnType<typeof setTimeout> | undefined;
/** Messages that an earlier run sent, and that nothing has confirmed. */
let unconfirmed: readonly StoredDraft[] = NONE;
/** Messages that this page is sending. */
const sending = new Set<string>();
const listeners = new Set<() => void>();

/** Drafts in the browser's own storage, for a source without an account store. It holds one account at a time. */
export function browserDraftStore(storage: Storage): AccountSettingsStore {
  const read = (account: string | null): unknown => {
    try {
      const stored = JSON.parse(storage.getItem(STORAGE_KEY) ?? "null") as { account?: string; drafts?: unknown } | null;
      return stored?.account === account ? stored?.drafts ?? null : null;
    } catch {
      return null;
    }
  };
  const store: AccountSettingsStore = {
    getSetting: async account => read(account),
    setSetting: (account, key, value) => store.updateSetting(account, key, () => value),
    updateSetting: async (account, _key, update) => {
      const drafts = update(read(account));
      if (drafts === null || drafts === undefined) storage.removeItem(STORAGE_KEY);
      else storage.setItem(STORAGE_KEY, JSON.stringify({ account, drafts }));
    },
  };
  return store;
}

const isEmpty = (draft: Draft) => !draft.text.trim() && !draft.quotes?.length && !draft.files?.length;
const contentOf = ({ threadId, text, quotes, files, target }: Draft) => ({
  ...(threadId ? { threadId } : {}),
  text,
  ...(quotes?.length ? { quotes: [...quotes] } : {}),
  ...(files?.length ? { files: [...files] } : {}),
  ...(target ? { target } : {}),
});
const same = (a: Draft, b: Draft) => JSON.stringify(contentOf(a)) === JSON.stringify(contentOf(b));

function showUnconfirmed(next: readonly StoredDraft[]): void {
  unconfirmed = next;
  for (const listener of listeners) listener();
}

function flush(): void {
  clearTimeout(timer);
  timer = undefined;
  const at = scope;
  const { saved } = at ?? {};
  if (!at || !saved) return;
  const drafts = new Map(Object.entries(shown).filter(([, draft]) => !isEmpty(draft)));
  const remove = [...saved.keys()].filter(id => !drafts.has(id));
  const put = [...drafts].flatMap(([id, draft]) => {
    const before = saved.get(id);
    return before && same(before, draft) ? [] : [{ id, ...contentOf(draft), at: Date.now() }];
  });
  if (put.length === 0 && remove.length === 0) return;
  for (const id of remove) saved.delete(id);
  for (const entry of put) saved.set(entry.id, entry);
  changeDrafts(at.store, at.account, { put, remove }).catch(() => {
    // The next change writes them again.
    for (const { id } of put) saved.delete(id);
  });
}

/** Tells what the input boxes hold now. It is written a moment later, or when the page goes away. */
export function keepDrafts(drafts: Drafts): void {
  shown = drafts;
  if (scope?.saved) timer ??= setTimeout(flush, WRITE_MS);
}

/** Another new conversation's input box: `new`, or `new:` and its project, with `#` and a random part when there are several. */
const anotherBox = (id: string) => `${id.replace(/#[0-9a-f-]{36}$/, "")}#${crypto.randomUUID()}`;

/**
 * Moves what was typed for new conversations before there was an account into the account that signed in. Drafts of a
 * conversation stay, because that conversation is not in the account.
 */
export async function adoptUnsignedDrafts(from: AccountSettingsStore, to: AccountSettingsStore, account: string): Promise<void> {
  const typed = (await loadDrafts(from, "")).filter(entry => !entry.threadId && !entry.sent);
  if (typed.length === 0) return;
  const taken = new Set((await loadDrafts(to, account)).map(entry => entry.id));
  await changeDrafts(to, account, { put: typed.map(entry => (taken.has(entry.id) ? { ...entry, id: anotherBox(entry.id) } : entry)) });
  await changeDrafts(from, "", { remove: typed.map(entry => entry.id) });
}

/**
 * Brings back what the signed-in account left unsent on this device. `restore` gets it once, and can give an entry
 * another input box when its own is gone. The result ends this, and leaves everything on the device.
 */
export function openDrafts(
  account: string,
  store: AccountSettingsStore,
  restore: (entries: readonly StoredDraft[]) => readonly StoredDraft[],
  /** Where drafts from before the sign-in are, if they are to come along. */
  unsigned?: AccountSettingsStore,
): () => void {
  const at: Scope = {
    account,
    store,
    channel: typeof BroadcastChannel === "undefined" ? undefined : new BroadcastChannel(`bosun.web.drafts:${account}`),
  };
  if (at.channel) {
    at.channel.onmessage = ({ data }: MessageEvent<string>) => showUnconfirmed(unconfirmed.filter(entry => entry.id !== data));
  }
  scope = at;
  showUnconfirmed(NONE);
  const hide = () => {
    if (document.visibilityState === "hidden") flush();
  };
  window.addEventListener("pagehide", flush);
  document.addEventListener("visibilitychange", hide);
  const adopted = unsigned && account ? adoptUnsignedDrafts(unsigned, store, account).catch(() => {}) : Promise.resolve();
  void adopted.then(() => loadDrafts(store, account)).catch(() => []).then(entries => {
    if (scope !== at) return;
    const written = entries.filter(entry => !entry.sent);
    const placed = restore(written);
    at.saved = new Map(placed.map(entry => [entry.id, entry]));
    showUnconfirmed(entries.filter(entry => entry.sent && !sending.has(entry.id)));
    const moved = placed.filter(entry => !written.includes(entry));
    if (moved.length > 0) {
      const remove = written.filter(entry => !placed.includes(entry)).map(entry => entry.id);
      void changeDrafts(store, account, { put: moved, remove }).catch(() => {});
    }
    timer ??= setTimeout(flush, WRITE_MS);
  });
  return () => {
    window.removeEventListener("pagehide", flush);
    document.removeEventListener("visibilitychange", hide);
    if (scope === at) {
      flush();
      scope = null;
      showUnconfirmed(NONE);
    }
    at.channel?.close();
  };
}

/** Erases every draft of the account. */
export function clearDrafts(): void {
  const at = scope;
  clearTimeout(timer);
  timer = undefined;
  scope = null;
  showUnconfirmed(NONE);
  if (at) void clearStoredDrafts(at.store, at.account).catch(() => {});
}

/** Sends a message, and keeps it on the device until the result is known, in case the app closes before that. */
export async function sendKept(threadId: ThreadId, text: string, files: readonly string[], send: () => Promise<void>): Promise<void> {
  const at = scope;
  if (!at) return send();
  const id = `sent:${crypto.randomUUID()}`;
  sending.add(id);
  const stored = changeDrafts(at.store, at.account, {
    put: [{ id, threadId, text, ...(files.length > 0 ? { files: [...files] } : {}), at: Date.now(), sent: true }],
  }).catch(() => {});
  try {
    await send();
  } finally {
    // The input box has the text again after a failure.
    void stored.then(() => forget(at, id)).catch(() => {}).then(() => sending.delete(id));
  }
}

async function forget(at: Scope, id: string): Promise<void> {
  // Signing out has erased them.
  await changeDrafts(at.store, at.account, { remove: [id] });
  if (scope === at) at.channel?.postMessage(id);
}

/** Deletes the copy of a message whose result is unknown. */
export async function dropUnconfirmed(id: string): Promise<void> {
  if (!scope) return;
  await forget(scope, id);
  showUnconfirmed(unconfirmed.filter(entry => entry.id !== id));
}

export function useUnconfirmed(threadId: ThreadId): readonly StoredDraft[] {
  const all = useSyncExternalStore(
    listener => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => unconfirmed,
  );
  return all.filter(entry => entry.threadId === threadId);
}
