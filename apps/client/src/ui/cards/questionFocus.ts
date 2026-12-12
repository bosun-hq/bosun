import { cleanup, signal, type Signal, untracked } from "nsh";
import type { Store } from "../../store";
import { imeComposing } from "../ime";

// NSH keeps the covered screens of a NavStack mounted. A registration owns
// exactly one entry, even when an older page unmounts before its successor.
function owners<T>() {
  const entries = new WeakMap<Store, Signal<T[]>>();
  function stack(store: Store) {
    let value = entries.get(store);
    if (!value) entries.set(store, value = signal<T[]>([]));
    return value;
  }
  return {
    push(store: Store, item: T) {
      const list = stack(store);
      list.set([...untracked(list), item]);
      cleanup(() => list.set(untracked(list).filter(entry => entry !== item)));
    },
    top: (store: Store) => stack(store)().at(-1),
  };
}

const composers = owners<{ focus: () => void; covered?: () => boolean }>();
export function registerQuestionFocus(store: Store, focus: () => void, covered?: () => boolean) {
  composers.push(store, { focus, covered });
}

export function returnQuestionFocus(s: Store) {
  const composer = composers.top(s);
  if (!composer || composer.covered?.() || imeComposing() || s.readOnly() ||
      s.searchOpen() || s.findOpen() || s.approvalReviewOpen() || s.chatSettingsOpen() ||
      s.lightbox() || s.preview() || s.chartFullscreen() || s.threadDeleteRequest() || s.taskRetryRequest()) return;
  composer.focus();
}

// A transcript, review or history without a dock keeps its own questions.
// A covered dock can neither render a second card nor erase the active id.
const docks = owners<() => string | undefined>();
export function registerQuestionDock(store: Store, id: () => string | undefined) {
  docks.push(store, id);
  return () => docks.top(store) === id;
}

export function questionInDock(store: Store) {
  return () => docks.top(store)?.();
}
