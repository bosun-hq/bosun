import { effect, lifecycle, untracked } from "nsh";

/** Create in the app's render scope so UIKit scene updates remain reactive after async enrollment. */
export function watchIosRelay() {
  const listeners = new Set<(foreground: boolean) => void>();
  let foreground = lifecycle() !== "background";
  effect(() => {
    const next = lifecycle() !== "background";
    if (foreground === next) return;
    foreground = next;
    untracked(() => { for (const notify of listeners) notify(foreground); });
  });
  return (notify: (foreground: boolean) => void) => {
    listeners.add(notify);
    notify(foreground);
    return () => { listeners.delete(notify); };
  };
}
