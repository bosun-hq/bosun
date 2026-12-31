import type { ThreadId } from "@bosun/client-core";

const screens = new Map<ThreadId, ((itemId: string) => void)[]>();

/** The conversation of a thread that is on the screen. It takes the reader to an item. */
export function registerJump(threadId: ThreadId, jump: (itemId: string) => void): () => void {
  screens.set(threadId, [...screens.get(threadId) ?? [], jump]);
  return () => {
    const left = (screens.get(threadId) ?? []).filter(known => known !== jump);
    if (left.length) screens.set(threadId, left);
    else screens.delete(threadId);
  };
}

/** Returns whether the thread is on the screen. */
export function jumpIn(threadId: ThreadId, itemId: string): boolean {
  const jump = screens.get(threadId)?.[0];
  jump?.(itemId);
  return jump !== undefined;
}
