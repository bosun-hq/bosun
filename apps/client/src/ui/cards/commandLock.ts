// Shared folding + fail-closed render-verification state machine for every approval command surface
// (desktop ApprovalCard, CompactApproval, SubtaskCard, and their iPhone counterparts).
import { signal } from "nsh";
import { folded, hiddenCue, needsFold } from "./approvalView";

export function createCommandLock(options: {
  /** Whether command verification currently governs approval on this card. */
  active: () => boolean;
  /** Complete command text to verify before approval can unlock. */
  text: () => string;
  /** Stable request identity (`id|request|bind`) so recycled rows never inherit verification or wrap state. */
  identity: () => string;
  /** Whether the user has unfolded the command. */
  unfolded: () => boolean;
  setUnfolded: (next: boolean) => void;
  /** Whether an overlay (such as the thread-details popover) covers this card's timeline. */
  covered?: () => boolean;
}) {
  const wrapState = signal<{ key: string; wrapped: boolean }>({ key: "", wrapped: false });
  const renderedKey = signal<string | null>(null);

  const baseKey = () => `${options.identity()}|${options.text()}`;
  const stateKey = () => `${baseKey()}|${options.unfolded() ? "open" : "folded"}`;

  const wrapped = () => {
    const current = wrapState();
    return current.key === baseKey() && current.wrapped;
  };

  const setWrapped = (value: boolean) => {
    const key = baseKey();
    const current = wrapState();
    if (current.key === key && current.wrapped === value) return;
    wrapState.set({ key, wrapped: value });
  };

  const staticallyFolded = () => needsFold(options.text());
  const clamped = () => staticallyFolded() || wrapped();
  const showFoldedPreview = () => staticallyFolded() && !options.unfolded();

  const previewText = () => {
    const cut = folded(options.text());
    return `${cut}${cut.endsWith("…") ? "" : " …"}`;
  };

  const cue = () => !clamped() || options.unfolded()
    ? ""
    : staticallyFolded() ? hiddenCue(options.text(), folded(options.text())) : "内容较长，未完全显示";

  const locked = () => {
    if (!options.active()) return false;
    if (options.covered?.() || !options.text()) return true;
    if (clamped() && !options.unfolded()) return true;
    return renderedKey() !== stateKey();
  };

  const onRenderedFor = (expectedKey: string) => (verified: string | null, _reason?: "failed" | "clamped" | "verifying") => {
    // Null verification also arrives during teardown, when the item may be gone.
    if (verified !== null && expectedKey === stateKey() && verified === options.text()) {
      renderedKey.set(expectedKey);
    } else if (renderedKey() === expectedKey) {
      renderedKey.set(null);
    }
  };

  const toggle = () => {
    renderedKey.set(null);
    options.setUnfolded(!options.unfolded());
  };

  return {
    clamped,
    staticallyFolded,
    showFoldedPreview,
    previewText,
    cue,
    locked,
    stateKey,
    onRenderedFor,
    setWrapped,
    toggle,
  };
}
