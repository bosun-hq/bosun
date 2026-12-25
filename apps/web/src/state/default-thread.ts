import { useEffect, useRef, useState } from "react";
import type { BosunDataSource, ThreadId, ThreadSummary } from "@bosun/client-core";

/** How long a first sign-in may wait for the newest thread before it opens what is there. */
export const FIRST_SYNC_WAIT_MS = 3_000;

/**
 * The thread that is open while the person has not chosen one. It stays open: threads that arrive or change
 * later do not take its place. On a first sign-in the threads come one by one, so it waits for them.
 */
export function useDefaultThread(source: BosunDataSource | null | undefined): { id: ThreadId | null; waiting: boolean } {
  const kept = useRef<{ source: BosunDataSource; id: ThreadId } | null>(null);
  const [waitedFor, setWaitedFor] = useState<BosunDataSource | null>(null);
  const ready = useRef<BosunDataSource | null>(null);
  // Threads of an earlier session are there before the connection is.
  const loading = ready.current !== source && source?.connection() === "connected" && source.threadsLoading?.() === true && waitedFor !== source;
  useEffect(() => {
    if (!loading || !source) return;
    const timer = setTimeout(() => setWaitedFor(source), FIRST_SYNC_WAIT_MS);
    return () => clearTimeout(timer);
  }, [loading, source]);

  // Later threads load as well, and by then the person works in what is open.
  if (source?.connection() === "connected" && !loading) ready.current = source;
  if (!source) return { id: null, waiting: false };
  const threads = source.threads();
  const open = (thread: ThreadSummary) => !thread.archived && !thread.parentThreadId;
  if (kept.current?.source !== source || !threads.some(t => t.id === kept.current!.id && open(t))) {
    kept.current = null;
    const first = threads.find(open) ?? threads.find(t => !t.parentThreadId) ?? threads[0];
    if (!first || loading) return { id: null, waiting: Boolean(loading) };
    // An archived or lone thread is shown for want of another, and makes room for the next one.
    if (!open(first)) return { id: first.id, waiting: false };
    kept.current = { source, id: first.id };
  }
  return { id: kept.current!.id, waiting: false };
}

/** How long a thread may take to arrive after the page knows its ID, as a new one does. */
export const MISSING_THREAD_MS = 2_000;

/** Whether `id` has been absent for a while, for example because it was open before this device joined the account again. */
export function useMissingThread(source: BosunDataSource | null | undefined, id: ThreadId | null): boolean {
  const [missing, setMissing] = useState<ThreadId | null>(null);
  const absent = Boolean(source && id && source.connection() === "connected" && !source.thread(id) && !source.isThreadDeleted?.(id));
  useEffect(() => {
    if (!absent) return setMissing(null);
    const timer = setTimeout(() => setMissing(id), MISSING_THREAD_MS);
    return () => clearTimeout(timer);
  }, [absent, id]);
  return absent && missing === id;
}
