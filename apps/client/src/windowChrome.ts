// The window's one top bar. Bosun draws it itself (Desktop-Window-Chrome): the system title bar is
// hidden so the native traffic lights float over the sidebar header, and no second bar, title text
// or frame sits above it. `nsh.json` asks for this too; asking again at run time keeps a host that
// opens its own default window (a development run) from adding a second bar.
import { currentWindow } from "nsh/desktop";

/** Height of the one top bar, in points. */
export const TOP_BAR_HEIGHT = 48;

export function hideSystemTitleBar(): void {
  try {
    currentWindow().set({ titleBar: { style: "hidden", height: TOP_BAR_HEIGHT } });
  } catch {
    // Headless runs and hosts without a window keep what they have.
  }
}
