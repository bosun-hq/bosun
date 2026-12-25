import { useEffect, useRef, useState } from "react";
import { clearPublishedDrafts, draftElsewhere, type BosunDataSource, type ThreadId, type ThreadSummary } from "@bosun/client-core";

const WAIT_MS = 400;
const TAKEN_KEY = "bosun.web.takenDrafts.v1";
const TAKEN_MAX = 100;

/** Shows the account's other devices what is typed in a thread. What was there when the thread opened is not news. */
export function usePublishedDraft(source: BosunDataSource, threadId: ThreadId, text: string, on: boolean): void {
  const shown = useRef<{ threadId: ThreadId; text: string }>(undefined);
  const pending = useRef<{ timer: ReturnType<typeof setTimeout>; publish: () => void }>(undefined);
  const flush = () => {
    const waits = pending.current;
    pending.current = undefined;
    clearTimeout(waits?.timer);
    waits?.publish();
  };
  useEffect(() => {
    if (!on || !source.publishDraft) {
      clearTimeout(pending.current?.timer);
      pending.current = shown.current = undefined;
      return;
    }
    const before = shown.current;
    if (before?.threadId !== threadId) flush();
    shown.current = { threadId, text };
    if (before?.threadId !== threadId || before.text === text) return;
    clearTimeout(pending.current?.timer);
    // The text stays on this device whatever comes of it, and the next change tries again.
    pending.current = { publish: () => void source.publishDraft!(threadId, text || null).catch(() => {}), timer: setTimeout(flush, WAIT_MS) };
  }, [source, threadId, text, on]);
  useEffect(() => flush, []);
}

/** Takes back what other devices were shown, when the person turns the sync off. */
export function useDraftSyncOff(source: BosunDataSource | undefined, on: boolean): void {
  const was = useRef(on);
  useEffect(() => {
    if (was.current && !on && source) void clearPublishedDrafts(source).catch(() => {});
    was.current = on;
  }, [source, on]);
}

const readTaken = (): Record<string, number> => {
  try {
    return JSON.parse(localStorage.getItem(TAKEN_KEY) ?? "{}") as Record<string, number>;
  } catch {
    return {};
  }
};

/** The text that waits on another device, until the person takes it or puts it aside here. */
export function useDraftElsewhere(source: BosunDataSource, thread: ThreadSummary | undefined, on: boolean) {
  const [, changed] = useState(0);
  const draft = on && thread ? draftElsewhere(source, thread) : undefined;
  const key = `${thread?.id}:${draft?.device}`;
  if (!draft || (readTaken()[key] ?? 0) >= draft.at) return undefined;
  const settle = () => {
    try {
      const entries = Object.entries({ ...readTaken(), [key]: draft.at }).sort(([, a], [, b]) => b - a).slice(0, TAKEN_MAX);
      localStorage.setItem(TAKEN_KEY, JSON.stringify(Object.fromEntries(entries)));
    } catch { /* It is offered again. */ }
    changed(n => n + 1);
  };
  return { ...draft, settle };
}
