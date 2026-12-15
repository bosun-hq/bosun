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

export const DEFAULT_MAX_IN_MEMORY_THREADS = 5;
export const DEFAULT_MAX_ITEMS_PER_THREAD = 400;
const MAX_COLD_INTERACTIVE_ITEMS = 64;

export interface LedgerOptions {
  /** Maximum number of hot threads retaining full non-interactive item payloads in RAM. Default: 5. */
  maxHotThreads?: number;
  /** Maximum number of cached items per hot thread before oldest non-interactive entries are pruned. Default: 400. */
  maxItemsPerThread?: number;
}

function isRetainedGuard(item: TimelineItem): boolean {
  return progress(item) !== null || item.kind === "subtask";
}

type Entry = { item: TimelineItem; seq: number };
type Metadata = { run: string | null; queued: QueuedMessage[]; summary: ThreadSummary };
type Thread = {
  items: Map<string, Entry>;
  snapSeq: number;
  metadata: { [K in keyof Metadata]?: { value: Metadata[K]; seq: number } };
};

export class Ledger {
  private readonly threads = new Map<ThreadId, Thread>();
  /** Insertion-order LRU of threads currently holding full item payloads in `items`. */
  private readonly hotItemThreads = new Set<ThreadId>();
  private readonly maxHotThreads: number;
  private readonly maxItemsPerThread: number;
  private activeThread: ThreadId | null = null;

  constructor(options?: LedgerOptions) {
    this.maxHotThreads = Math.max(1, options?.maxHotThreads ?? DEFAULT_MAX_IN_MEMORY_THREADS);
    this.maxItemsPerThread = Math.max(16, options?.maxItemsPerThread ?? DEFAULT_MAX_ITEMS_PER_THREAD);
  }

  private thread(id: ThreadId): Thread {
    let t = this.threads.get(id);
    if (!t) this.threads.set(id, (t = { items: new Map(), snapSeq: -1, metadata: {} }));
    return t;
  }

  /** Pins the selected thread in the hot LRU set and compacts excess cold threads. */
  setActiveThread(id: ThreadId | null): void {
    this.activeThread = id;
    if (id && (this.threads.get(id)?.items.size ?? 0) > 0) this.touchHot(id);
    this.evictColdThreads(id ?? undefined);
  }

  touchThread(id: ThreadId): void {
    if ((this.threads.get(id)?.items.size ?? 0) > 0) {
      this.touchHot(id);
      this.evictColdThreads(id);
    }
  }

  hotThreadCount(): number {
    return this.hotItemThreads.size;
  }

  itemCount(id: ThreadId): number {
    return this.threads.get(id)?.items.size ?? 0;
  }

  clearItems(id: ThreadId): void {
    this.threads.get(id)?.items.clear();
    this.hotItemThreads.delete(id);
  }

  /** Drops all cached items, sequence watermarks, and metadata for a permanently deleted thread. */
  retireThread(id: ThreadId): void {
    this.threads.delete(id);
    this.hotItemThreads.delete(id);
    if (this.activeThread === id) this.activeThread = null;
  }

  private touchHot(id: ThreadId): void {
    this.hotItemThreads.delete(id);
    this.hotItemThreads.add(id);
  }

  private pruneThreadItems(t: Thread): void {
    if (t.items.size <= this.maxItemsPerThread) return;
    for (const [itemId, entry] of [...t.items]) {
      if (t.items.size <= this.maxItemsPerThread) break;
      if (!isRetainedGuard(entry.item)) t.items.delete(itemId);
    }
  }

  private compactColdThread(id: ThreadId): void {
    this.hotItemThreads.delete(id);
    const t = this.threads.get(id);
    if (!t || t.items.size === 0) return;
    // Drop non-interactive message/tool payloads so cold background threads hold no heavy history in RAM,
    // while keeping interactive status-regression guards (approvals, questions, plans, secrets) and subtasks.
    for (const [itemId, entry] of [...t.items]) {
      if (!isRetainedGuard(entry.item)) t.items.delete(itemId);
    }
    if (t.items.size > MAX_COLD_INTERACTIVE_ITEMS) {
      let excess = t.items.size - MAX_COLD_INTERACTIVE_ITEMS;
      for (const itemId of [...t.items.keys()]) {
        if (excess <= 0) break;
        t.items.delete(itemId);
        excess--;
      }
    }
  }

  private evictColdThreads(protectId?: ThreadId): void {
    if (this.hotItemThreads.size <= this.maxHotThreads) return;
    for (const candidateId of [...this.hotItemThreads]) {
      if (this.hotItemThreads.size <= this.maxHotThreads) break;
      if (candidateId === protectId || candidateId === this.activeThread) continue;
      this.compactColdThread(candidateId);
    }
  }

  /** Whether `item` at `seq` may replace what is held: newer, and not backwards in status. */
  private newer(held: Entry | undefined, item: TimelineItem, seq: number): boolean {
    return !held || (seq > held.seq && !regresses(held.item, item));
  }

  /** An item event. Returns the item to show, or null when it is stale (older than, or behind,
   * the version already applied) and must not be shown. */
  event(threadId: ThreadId, item: TimelineItem, seq: number): TimelineItem | null {
    const t = this.thread(threadId);
    if (!this.newer(t.items.get(item.id), item, seq)) return null;
    t.items.delete(item.id);
    t.items.set(item.id, { item, seq });
    this.touchHot(threadId);
    this.pruneThreadItems(t);
    this.evictColdThreads(threadId);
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
    if (held || isRetainedGuard(item)) {
      t.items.delete(item.id);
      t.items.set(item.id, { item, seq });
      this.touchHot(threadId);
      this.pruneThreadItems(t);
      this.evictColdThreads(threadId);
    }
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
