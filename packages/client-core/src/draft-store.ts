import type { AccountSettingsStore } from "./indexeddb-local-store.ts";
import type { DraftQuote } from "./models/quotes.ts";
import type { PermissionMode } from "@bosun/protocol";
import type { WorkspaceChoice } from "./models/new-thread-workspace.ts";
import type { MachineId, ModelChoice, ThreadId } from "./types.ts";

const SETTING_DRAFTS = "drafts.v0";

/** Where the text for a new conversation goes, and what is to answer it. It stays until the person picks something else. */
export interface DraftTarget {
  machineId: MachineId;
  machineName: string;
  projectId?: string;
  projectName?: string;
  /** The machine that `projectId` is on, when the chosen one does not have the project. */
  projectOn?: MachineId;
  /** Started without a repository, so that one that shows up later does not take the draft. */
  scratch?: boolean;
  choice?: ModelChoice;
  /** Only what the person picked for this draft. Otherwise the default counts. */
  permissionMode?: PermissionMode;
  /** The folder it is to work in, with the branch or working tree that was picked. */
  workspace?: WorkspaceChoice;
  base?: string | null;
  worktree?: string;
}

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
  target?: DraftTarget;
  at: number;
  /** It was sent, and nothing has said yet whether it arrived. */
  sent?: true;
}

const isDraft = (entry: unknown): entry is StoredDraft => {
  const { id, text } = (entry ?? {}) as Partial<StoredDraft>;
  return typeof id === "string" && typeof text === "string";
};
const MODES: readonly PermissionMode[] = ["read_only", "approval_required", "auto_edit", "full_access"];
const WORKSPACES: readonly WorkspaceChoice[] = ["scratch", "main", "worktree", "attach"];
const isTarget = (value: unknown): value is DraftTarget => {
  const { machineId, machineName, choice, ...more } = (value ?? {}) as Partial<DraftTarget>;
  const known = (list: readonly string[], text: unknown) => text === undefined || (typeof text === "string" && list.includes(text));
  return typeof machineId === "string" && typeof machineName === "string"
    && (choice === undefined || (typeof choice?.runtimeId === "string" && typeof choice.runtime === "string"))
    && known(MODES, more.permissionMode) && known(WORKSPACES, more.workspace);
};
/** One that cannot be read is left out, and the text stays. */
const readable = ({ target, ...entry }: StoredDraft): StoredDraft => (isTarget(target) ? { ...entry, target } : entry);
const listOf = (stored: unknown): StoredDraft[] => (Array.isArray(stored) ? stored.filter(isDraft).map(readable) : []);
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
