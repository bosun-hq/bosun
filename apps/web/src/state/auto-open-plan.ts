import { useEffect } from "react";
import { PANEL_DRAWER_BREAKPOINT } from "./right-panel.ts";

const KEY = "bosun.web.shown-questions.v1";
const KEPT = 300;

function readShown(): string[] {
  try {
    const shown: unknown = JSON.parse(window.localStorage.getItem(KEY) ?? "[]");
    return Array.isArray(shown) ? shown.filter(id => typeof id === "string") : [];
  } catch {
    return [];
  }
}

/**
 * Opens the panel the first time that a question waits. While one that was shown still waits, a new one does not open it
 * again: whoever closed the panel has the line at the top.
 */
export function useAutoOpenPlan(open: ((itemId: string) => void) | undefined, questions: readonly string[]): void {
  const ids = questions.join("\n");
  useEffect(() => {
    if (!open || !ids || window.innerWidth < PANEL_DRAWER_BREAKPOINT) return;
    const shown = readShown();
    const fresh = questions.filter(id => !shown.includes(id));
    if (fresh.length === 0) return;
    try {
      window.localStorage.setItem(KEY, JSON.stringify([...shown, ...fresh].slice(-KEPT)));
    } catch {
      // Without a memory it would open again and again.
      return;
    }
    // Not over something that the person types into there.
    const busy = document.activeElement?.closest(".bosun-split-pane")?.matches(":focus-within") && /^(INPUT|TEXTAREA)$/.test(document.activeElement.tagName);
    if (fresh.length === questions.length && !busy) open(fresh[0]!);
  }, [ids, Boolean(open)]);
}
