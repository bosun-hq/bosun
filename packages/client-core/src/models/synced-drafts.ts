import type { MetaDraft } from "@bosun/protocol";
import type { BosunDataSource, SyncedDraft, ThreadSummary } from "../types.ts";

const DRAFT = "draft:";
const MAX_BYTES = 65_536;

/** What each device has typed for a thread and not sent, from the thread's synced fields. */
export function syncedDraftsOf(fields: Readonly<Record<string, { value: unknown; at: number } | undefined>>): SyncedDraft[] {
  return Object.entries(fields).flatMap(([field, entry]) => {
    const text = (entry?.value as MetaDraft | null | undefined)?.text;
    return field.startsWith(DRAFT) && typeof text === "string" && text ? [{ device: field.slice(DRAFT.length), text, at: entry!.at }] : [];
  });
}

export const draftField = (device: string) => `${DRAFT}${device}` as const;

/** The value of a device's own field. An empty text clears it, and so does one that is too long to be synced. */
export const draftValue = (text: string | null): MetaDraft | null =>
  text?.trim() && new TextEncoder().encode(text).length <= MAX_BYTES ? { text, refs: [], attachments: [] } : null;

/** Whether the thread already shows this text as what the device typed. */
export const isPublished = (thread: ThreadSummary | undefined, device: string, value: MetaDraft | null): boolean =>
  (thread?.drafts?.find(draft => draft.device === device)?.text ?? null) === (value?.text ?? null);

/** The newest text that waits on another device of the account. What a removed device typed is not shown. */
export function draftElsewhere(source: BosunDataSource, thread: ThreadSummary): (SyncedDraft & { name: string }) | undefined {
  const devices = new Map(source.devices().map(device => [device.device, device]));
  return (thread.drafts ?? [])
    .flatMap(draft => {
      const device = devices.get(draft.device);
      return device && !device.current && device.revokedAt === undefined ? [{ ...draft, name: device.name }] : [];
    })
    .sort((a, b) => b.at - a.at)[0];
}

/** Takes back everything this device has published. */
export async function clearPublishedDrafts(source: BosunDataSource): Promise<void> {
  const own = source.devices().find(device => device.current)?.device;
  const threads = source.threads().flatMap(thread => [...(thread.earlier ?? []), thread]);
  for (const thread of threads) {
    if (thread.drafts?.some(draft => draft.device === own)) await source.publishDraft?.(thread.id, null);
  }
}
