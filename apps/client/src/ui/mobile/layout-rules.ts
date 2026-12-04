// The phone's layout arithmetic (nsh-free, so it is tested in plain bun): what a card button needs, when a foot of buttons wraps, how big
// the big digits may be, and the gutter of the thread list's rows.

/** The gutter (and, doubled, the gap) a thread row and a card share on the phone: 20pt at the sides, 8pt between two cards. */
export const ROW_GUTTER = 20;

/** A button that grows is never narrower than its own label (CJK characters at the label's size) plus its 20pt padding on each side. */
export const buttonMinWidth = (label: string, large = false): number => Array.from(label).length * (large ? 17 : 15) + 40;

/** Whether a foot of growing buttons does not fit one row of `inner` points (the buttons break to a second line instead of clipping their labels). */
export const footWraps = (labels: readonly string[], inner: number, gap = 8, large = false): boolean =>
  labels.reduce((sum, label) => sum + buttonMinWidth(label, large), 0) + gap * Math.max(0, labels.length - 1) > inner;

/** The font size of the SAS digits: the board's 44pt, smaller only when `text` (with its letter spacing) would not fit `width`. */
export function digitsSize(width: number, chars: number, base = 44): number {
  if (!(width > 0)) return base;
  const perChar = 0.6 + 6 / 44;
  return Math.max(24, Math.min(base, Math.floor(width / (Math.max(1, chars) * perChar))));
}

/** Keyboard- and landscape-safe metrics for input bottom sheets (rename device, change server URL).
 * Never double-counts bottom safe area when the keyboard is up, and clamps lift so the input stays on screen. */
export function inputSheetLayout(metrics: {
  windowWidth: number;
  windowHeight: number;
  keyboardHeight: number;
  topInset: number;
  bottomInset: number;
  minContentHeight?: number;
  restingBottom?: number;
}): { compact: boolean; inlineActions: boolean; paddingBottom: number; maxHeight: number } {
  const minContent = metrics.minContentHeight ?? 150;
  const resting = metrics.restingBottom ?? 20;
  const height = metrics.windowHeight > 0 ? metrics.windowHeight : 844;
  const availableHeight = Math.max(180, height - metrics.topInset - 8);
  const keyboard = Math.max(0, metrics.keyboardHeight);
  const landscape = metrics.windowWidth > height && height < 500;
  const compact = landscape || availableHeight - keyboard < 260;
  const inlineActions = landscape && metrics.windowWidth >= 560;
  const maxLift = Math.max(0, availableHeight - minContent);
  const paddingBottom = keyboard > 0
    ? Math.min(keyboard + 8, maxLift)
    : Math.max(metrics.bottomInset, resting);
  return { compact, inlineActions, paddingBottom, maxHeight: availableHeight };
}
