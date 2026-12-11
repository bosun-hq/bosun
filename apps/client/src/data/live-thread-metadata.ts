import type { ThreadMetaView } from "@bosun/identity";
import type { ReadPosition, WorkStatus } from "@bosun/protocol";
import type { DataEvent, ThreadMetadata } from "./types";

type Entry = {
  epoch?: number;
  view: ThreadMetadata | null;
  timer?: ReturnType<typeof setTimeout>;
  reading: boolean;
  dirty: boolean;
};

function display(view: ThreadMetaView, ownDevice: string): ThreadMetadata | null {
  const { title, ticket, workStatus, pinned, archived, readUpTo } = view.fields;
  const metadata: ThreadMetadata = {};
  if (typeof title?.value === "string" && title.value.trim()) metadata.title = title.value;
  if (ticket) metadata.ticket = typeof ticket.value === "string" && ticket.value.trim() ? ticket.value.trim() : null;
  if (workStatus) metadata.workStatus = workStatus.value as WorkStatus | null;
  if (typeof pinned?.value === "boolean") metadata.pinned = pinned.value;
  if (typeof archived?.value === "boolean") metadata.archived = archived.value;
  // The verifier checks the exact readUpTo schema. This position is for display only.
  if (readUpTo) metadata.readUpTo = readUpTo.value as ReadPosition;
  const draft = view.newestDraft;
  if (draft && (draft.value.text || draft.value.refs.length || draft.value.attachments.length)) {
    const device = draft.author === ownDevice ? "这台设备" : `设备 …${draft.author.slice(-8)}`;
    metadata.syncedDraft = {
      device, text: draft.value.text, refs: draft.value.refs.length, attachments: draft.value.attachments.length,
    };
  }
  return Object.keys(metadata).length ? metadata : null;
}

/** Refresh the view of proofs already in the encrypted store, independently of relay replay. */
export class LiveThreadMetadata {
  private readonly entries = new Map<string, Entry>();
  private readonly listeners = new Set<(event: DataEvent) => void>();
  private stopped = false;

  constructor(
    private readonly ownDevice: string,
    private readonly read: (thread: string) => Promise<ThreadMetaView>,
  ) {}

  subscribe(listener: (event: DataEvent) => void): () => void {
    if (this.stopped) return () => {};
    this.listeners.add(listener);
    for (const [threadId, entry] of this.entries) {
      if (entry.view) listener({ type: "thread-meta", threadId, metadata: entry.view });
    }
    return () => { this.listeners.delete(listener); };
  }

  observe(thread: string): void {
    if (!this.entries.has(thread)) this.invalidate(thread);
  }

  head(thread: string, epoch: number): void {
    if (this.entries.get(thread)?.epoch === epoch) return;
    this.invalidate(thread);
    const entry = this.entries.get(thread);
    if (entry) entry.epoch = epoch;
  }

  invalidate(thread: string): void {
    if (this.stopped) return;
    let entry = this.entries.get(thread);
    if (!entry) {
      entry = { view: null, reading: false, dirty: true };
      this.entries.set(thread, entry);
    }
    entry.dirty = true;
    if (!entry.reading) this.schedule(thread, entry, 0);
  }

  retire(thread: string): void {
    clearTimeout(this.entries.get(thread)?.timer);
    this.entries.delete(thread);
  }

  invalidateAll(): void {
    for (const thread of this.entries.keys()) this.invalidate(thread);
  }

  revalidateList(): void {
    const cleared: string[] = [];
    for (const [thread, entry] of this.entries) {
      this.invalidate(thread);
      if (!entry.view) continue;
      entry.view = null;
      cleared.push(thread);
    }
    // Clear all cached views before notifying listeners, which may subscribe another view.
    for (const thread of cleared) this.publish(thread, null);
  }

  stop(): void {
    this.stopped = true;
    for (const { timer } of this.entries.values()) clearTimeout(timer);
    this.entries.clear();
    this.listeners.clear();
  }

  private schedule(thread: string, entry: Entry, delay: number): void {
    clearTimeout(entry.timer);
    entry.timer = setTimeout(() => { void this.refresh(thread, entry); }, delay);
  }

  private async refresh(threadId: string, entry: Entry): Promise<void> {
    entry.reading = true;
    entry.dirty = false;
    let view: ThreadMetaView | null = null;
    try { view = await this.read(threadId); } catch { /* Leave the underlying cached thread usable. */ }
    entry.reading = false;
    if (this.stopped || this.entries.get(threadId) !== entry) return;
    if (entry.dirty) {
      this.schedule(threadId, entry, 0);
      return;
    }
    const metadata = view ? display(view, this.ownDevice) : null;
    if (JSON.stringify(entry.view) !== JSON.stringify(metadata)) {
      entry.view = metadata;
      this.publish(threadId, metadata);
    }
    if (!this.stopped && !entry.dirty && view?.retryAt != null) {
      // Check sooner after a wall-clock correction and avoid overflow on very distant timestamps.
      this.schedule(threadId, entry, Math.min(60_000, Math.max(1, view.retryAt - Date.now())));
    }
  }

  private publish(threadId: string, metadata: ThreadMetadata | null): void {
    for (const listener of this.listeners) {
      try { listener({ type: "thread-meta", threadId, metadata }); } catch { /* Independent UI subscriber. */ }
    }
  }
}
