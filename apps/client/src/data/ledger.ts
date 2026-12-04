// Reconcile each thread's timeline, composer and sidebar state by revision across reads and events.
import type { QueuedMessage, ThreadId, ThreadSummary, TimelineItem } from "./types";

/** How far an interactive item has got; it never goes back (waiting → resolved → deleted). */
function progress(item: TimelineItem): number | null {
  switch (item.kind) {
    case "approval":
      return item.state === "pending" ? 0 : 1;
    case "question":
    case "plan_review":
      return item.state === "waiting" ? 0 : 1;
    case "secret":
      return item.state === "waiting" ? 0 : item.state === "deleted" ? 2 : 1;
    default:
      return null;
  }
}

/** Whether replacing `held` with `next` would move an item's status backwards. */
export function regresses(held: TimelineItem, next: TimelineItem): boolean {
  const a = progress(held);
  const b = progress(next);
  return a !== null && b !== null && b < a;
}

type Entry = { item: TimelineItem; seq: number };
type Metadata = { run: string | null; queued: QueuedMessage[]; summary: ThreadSummary };
type Thread = {
  items: Map<string, Entry>;
  snapSeq: number;
  metadata: { [K in keyof Metadata]?: { value: Metadata[K]; seq: number } };
};

export class Ledger {
  private threads = new Map<ThreadId, Thread>();

  private thread(id: ThreadId): Thread {
    let t = this.threads.get(id);
    if (!t) this.threads.set(id, (t = { items: new Map(), snapSeq: -1, metadata: {} }));
    return t;
  }

  clearItems(id: ThreadId): void { this.threads.get(id)?.items.clear(); }

  /** Whether `item` at `seq` may replace what is held: newer, and not backwards in status. */
  private newer(held: Entry | undefined, item: TimelineItem, seq: number): boolean {
    return !held || (seq > held.seq && !regresses(held.item, item));
  }

  /** An item event. Returns the item to show, or null when it is stale (older than, or behind,
   * the version already applied) and must not be shown. */
  event(threadId: ThreadId, item: TimelineItem, seq: number): TimelineItem | null {
    const t = this.thread(threadId);
    if (!this.newer(t.items.get(item.id), item, seq)) return null;
    t.items.set(item.id, { item, seq });
    return item;
  }

  /** Record the metadata snapshot's sequence and report whether it is behind. */
  snapshot(threadId: ThreadId, seq: number): boolean {
    const t = this.thread(threadId);
    const behind = seq < t.snapSeq;
    t.snapSeq = Math.max(t.snapSeq, seq);
    return behind;
  }

  /** Reconcile a page row with newer live data. Retain interactive state without caching history. */
  read(threadId: ThreadId, item: TimelineItem, seq: number): TimelineItem {
    const t = this.thread(threadId);
    const held = t.items.get(item.id);
    if (held && (seq < held.seq || regresses(held.item, item))) return held.item;
    if (held || progress(item) !== null || item.kind === "subtask") t.items.set(item.id, { item, seq });
    return item;
  }

  /** Accept a newer value for a field unless a later snapshot already covers it. */
  updateMetadata<K extends keyof Metadata>(id: ThreadId, field: K, value: Metadata[K], seq: number): boolean {
    const t = this.thread(id);
    const held = t.metadata[field];
    if (seq < t.snapSeq || (held && seq <= held.seq)) return false;
    t.metadata = { ...t.metadata, [field]: { value, seq } };
    return true;
  }

  metadata<K extends keyof Metadata>(id: ThreadId, field: K): Metadata[K] | undefined {
    return this.threads.get(id)?.metadata[field]?.value;
  }
}
