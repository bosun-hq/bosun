// Where the floating details card sits relative to the thread column (#603, Desktop-Thread / Desktop-Panels).
// Pure: no nsh import. apps/client is ignored by `bun test` (bunfig.toml), so its tests live in
// tests/client-details/.

/** The details popover's width. */
export const DETAILS_WIDTH = 340;
/** The card floats 12pt inside the thread panel's top and right edge. */
export const DETAILS_INSET = 12;
/** Clear space between the card and the thread column's gutter. */
export const DETAILS_GAP = 12;
/** What an open card takes from the panel's width: the thread column is centred in the rest (Desktop-Thread). */
export const DETAILS_RESERVE = DETAILS_WIDTH + DETAILS_INSET + DETAILS_GAP;
/** The narrowest thread column the card may leave: composer, cards and their buttons still fit. */
export const MIN_THREAD_COLUMN = 480;

/**
 * - `hidden`: closed, not measured yet, or a saved "open" that cannot sit beside the column and was not asked for in
 *   this session (nothing is drawn; the saved preference is left as it is).
 * - `beside`: open and the column fits beside it; the card floats over the reserved right margin and never over content.
 * - `overlay`: open, the column cannot fit beside it (narrow window, right panel docked) and the person asked for the
 *   card in this session: it floats over the content with a dimmed scrim, above the composer.
 */
export type DetailsMode = "hidden" | "beside" | "overlay";

export function detailsMode(input: { open: boolean; panelWidth: number; askedThisSession: boolean }): DetailsMode {
  if (!input.open || !(input.panelWidth > 0)) return "hidden";
  if (input.panelWidth - DETAILS_RESERVE >= MIN_THREAD_COLUMN) return "beside";
  return input.askedThisSession ? "overlay" : "hidden";
}

/** The width taken from the thread column: only while the card sits beside it. */
export const detailsReserve = (mode: DetailsMode) => (mode === "beside" ? DETAILS_RESERVE : 0);

/** What the top-bar toggle does. `shown` is what the person sees (the mode is not `hidden`), `preference` the saved
 * open / closed. A saved "open" that is not drawn (too narrow, not asked for) opens on the press instead of being
 * flipped shut. */
export function detailsToggle(input: { shown: boolean; preference: boolean }): { preference: boolean; asked: boolean } {
  return input.shown ? { preference: false, asked: false } : { preference: true, asked: true };
}

/** Asked for by a press (the 详情 action of a limit row, leaving the diff review): always open, always asked. */
export const detailsShow = (): { preference: true; asked: true } => ({ preference: true, asked: true });

/** "Asked for in this session" is kept per thread, and per layout (a split has its own preference). */
export const detailsAskedKey = (threadId: string | null, splitOpen: boolean) => `${threadId ?? ""}${splitOpen ? "#split" : ""}`;

/** The card's maximum height: the panel box minus the insets, and in an overlay also minus the composer dock, so an
 * overlay never covers the composer's controls. */
export const detailsMaxHeight = (input: { area: number; mode: DetailsMode; composerDock: number }) =>
  Math.max(0, input.area - 2 * DETAILS_INSET - (input.mode === "overlay" ? Math.max(0, input.composerDock) : 0));
