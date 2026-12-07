// "下一个等你处理的事项" (its key and its ⌘K command): opens the next item that waits for the user in the order of
// data/waiting-order.ts and puts the keyboard focus on its card. It only navigates: it never approves, declines, answers or
// sends, and a card's own keys work only once it has the focus (a focused card body arms none of them).
import { effect, signal, untracked } from "nsh";
import { firstWaitingItem, markOf, nextWaiting, type WalkMark } from "../data/waiting-order";
import type { Attention, Store } from "../store";

/** The item each window's walk showed last. */
const marks = new WeakMap<Store, WalkMark>();

/** The thread whose waiting card should take the focus once it is open, and when that was asked: the main thread or a subtask
 * shown in the right pane, so it is shared by both stores. A request older than `FOCUS_WINDOW_MS` is dropped. */
const focusRequest = signal<{ threadId: string; at: number } | null>(null);
const FOCUS_WINDOW_MS = 10_000;

export function goToNextWaiting(s: Store): void {
  const list: readonly Attention[] = untracked(s.waiting);
  const next = nextWaiting(list, marks.get(s) ?? null);
  if (!next) return;
  marks.set(s, markOf(next));
  const own = next.key === next.threadId;
  const target = own ? next.threadId : next.childThreadId;
  focusRequest.set(target ? { threadId: target, at: Date.now() } : null);
  if (own) {
    void s.select(next.threadId);
    return;
  }
  // A subtask's request opens in the right pane beside its parent: the parent comes first when another thread is open.
  void (async () => {
    if (untracked(s.selectedId) !== next.threadId) await s.select(next.threadId);
    await s.openSubtaskTab(next.threadId, next.key);
  })();
}

/** For a timeline: once the requested thread is the one it shows and its records are in, scrolls to the waiting card and
 * asks the card to take the keyboard focus (`focusRequest` in its card state). */
export function useWaitingFocus(s: Store): void {
  effect(() => {
    const request = focusRequest();
    if (!request || s.loadedId() !== request.threadId || !s.settled()) return;
    const items = s.items();
    untracked(() => {
      if (Date.now() - request.at > FOCUS_WINDOW_MS) {
        focusRequest.set(null);
        return;
      }
      const id = firstWaitingItem(items);
      if (!id) return;
      focusRequest.set(null);
      s.reveal(id);
      s.setCard(id, { focusRequest: request.at });
    });
  });
}

/** For a waiting card: the focus request the walk left in its card state (`TaskCard`'s `focusRequest`). A request that the
 * card could not take in time (it was folded into a row) is dropped, so a card that appears later never takes the focus. */
export function cardFocus(s: Store, id: () => string): { at: () => number; done: () => void } {
  return {
    at: () => {
      const at = s.card<number>(id(), "focusRequest", 0);
      return at && Date.now() - at <= FOCUS_WINDOW_MS ? at : 0;
    },
    done: () => s.setCard(id(), { focusRequest: 0 }),
  };
}
