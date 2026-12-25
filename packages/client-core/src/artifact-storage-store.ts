import type { AccountSettingsStore } from "./indexeddb-local-store.ts";

const SETTING = "artifact_storage.v0";
const keyOf = (artifact: string) => `${SETTING}:${artifact}`;

/** What the page of one artifact may keep, as in a browser. */
export const MAX_ARTIFACT_STORAGE_BYTES = 5 * 1024 * 1024;
/** What all pages of an account may keep on this device. */
export const MAX_ARTIFACT_STORAGE_TOTAL_BYTES = 20 * 1024 * 1024;

interface KeptArtifact {
  id: string;
  /** When its page last wrote. */
  at: number;
  bytes: number;
}

const encoder = new TextEncoder();
export const artifactStorageBytes = (values: Record<string, string>): number => encoder.encode(JSON.stringify(values)).byteLength;

/** What the page of an artifact kept on this device (its `localStorage`). */
export async function loadArtifactStorage(store: AccountSettingsStore, account: string, artifact: string): Promise<Record<string, string>> {
  const stored = await store.getSetting(account, keyOf(artifact));
  if (!stored || typeof stored !== "object" || Array.isArray(stored)) return {};
  return Object.fromEntries(Object.entries(stored).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
}

/** Returns the artifacts whose pages lost what they kept, the longest unused first, because there was no room for all. */
export async function saveArtifactStorage(
  store: AccountSettingsStore, account: string, artifact: string, values: Record<string, string>, at: number,
): Promise<string[]> {
  const empty = Object.keys(values).length === 0;
  await store.setSetting(account, keyOf(artifact), empty ? null : values);
  let dropped: string[] = [];
  await store.updateSetting(account, SETTING, stored => {
    const others = (Array.isArray(stored) ? (stored as KeptArtifact[]) : []).filter(entry => entry.id !== artifact);
    const kept = empty ? others : [...others, { id: artifact, at, bytes: artifactStorageBytes(values) }];
    kept.sort((a, b) => a.at - b.at);
    dropped = [];
    let total = kept.reduce((sum, entry) => sum + entry.bytes, 0);
    while (total > MAX_ARTIFACT_STORAGE_TOTAL_BYTES && kept.length > 1) {
      const oldest = kept.shift()!;
      total -= oldest.bytes;
      dropped.push(oldest.id);
    }
    return kept.length > 0 ? kept : null;
  });
  for (const id of dropped) await store.setSetting(account, keyOf(id), null);
  return dropped;
}
