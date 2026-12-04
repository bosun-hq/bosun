// Whether a run of calls is open, on the desktop's `ToolRun` and the phone's `WorkLogRow` alike: the reader's own choice (the
// store's card state `run`) wins; until there is one, a run holding a failed call opens by itself and shows only its failures
// (cards/ToolCalls). A search hit or a jump to one of its calls opens a shut run once per jump. Opening or shutting holds a row in
// place (ui/hold-anchor.ts: the run's line, or a pending approval card in view), and shutting forgets the window (what was
// revealed, the held block, the failures-only escape) so the next opening starts from the newest steps.
import { effect, untracked } from "nsh";
import { WINDOW_CARD, WINDOW_RESET } from "../../data/run-window";
import type { ToolCall } from "../../data/types";
import type { Store } from "../../store";
import { holdFor } from "../hold-anchor";

export function runOpening(s: Store, id: () => string, calls: () => readonly ToolCall[]) {
  const failed = () => calls().some(call => call.status === "failed");
  const chosen = () => s.card<boolean | undefined>(id(), "run", undefined);
  const open = () => chosen() ?? failed();
  /** Open on its own account (a failure, nobody chose): only the failures are shown. */
  const byItself = () => chosen() === undefined && failed();
  // A hit or a jump on one of its calls opens a shut run, once per jump: the highlight fading out while the hit stays marked, or
  // a reader who shut the run meanwhile, must not open it again.
  effect(() => {
    const target = s.highlight() ?? s.match()?.itemId;
    const run = untracked(id);
    if (!target) {
      if (untracked(() => s.card<string | undefined>(run, WINDOW_CARD.open, undefined))) s.setCard(run, { [WINDOW_CARD.open]: undefined });
      return;
    }
    if (untracked(() => s.card<string | undefined>(run, WINDOW_CARD.open, undefined)) === target) return;
    if (!untracked(calls).some(call => call.id === target)) return;
    s.setCard(run, { [WINDOW_CARD.open]: target, ...(!untracked(open) && { run: true }) });
  });
  /** Opens or shuts the run, holding what the reader is looking at. */
  // Presses queue behind the hold of the one before (ui/hold-anchor.ts runs holds one after the other) and read the live state when
  // they run, so a quick double tap toggles twice instead of reading the same state twice. `next` is given only by 收起.
  const toggle = (next?: boolean) => holdFor(s, id(), () => {
    const to = next ?? !open();
    s.setCard(id(), { run: to, ...(!to && WINDOW_RESET) });
  });
  /** Shut from its end: the run's line is put back in view if it could not be held (the thread ended there) and the reader did not scroll. */
  const close = () => void toggle(false).then(result => { if (result !== "cancelled") s.showRow(id()); });
  return { open, byItself, toggle, close };
}
