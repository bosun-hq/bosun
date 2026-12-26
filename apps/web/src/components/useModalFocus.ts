import { useEffect, useRef, type RefObject } from "react";

const FOCUSABLE = "input:not([type=file]), textarea, select, button, a[href], [tabindex]";

/**
 * Keeps Tab inside an open dialog, and gives the focus back to where it was when the dialog closes.
 * A dialog that can hide and come back passes `shown`.
 */
export function useModalFocus(dialog: RefObject<HTMLElement | null>, shown = true): void {
  // Read while rendering: `autoFocus` moves the focus before effects run.
  const opener = useRef<Element | null>(null);
  const wasShown = useRef(false);
  if (shown && !wasShown.current) opener.current = document.activeElement;
  wasShown.current = shown;

  useEffect(() => {
    if (!shown) return;
    const back = opener.current;
    const onTab = (e: KeyboardEvent) => {
      // A dialog that waits behind another one is hidden.
      if (e.key !== "Tab" || !dialog.current || dialog.current.closest("[hidden]")) return;
      const items = [...dialog.current.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(
        el => el.tabIndex >= 0 && !el.matches(":disabled"),
      );
      const first = items[0];
      const last = items[items.length - 1];
      if (!first || !last) return;
      const active = document.activeElement;
      const outside = active === dialog.current || !dialog.current.contains(active);
      if (e.shiftKey ? active === first || outside : active === last || outside) {
        e.preventDefault();
        (e.shiftKey ? last : first).focus();
      }
    };
    window.addEventListener("keydown", onTab);
    return () => {
      window.removeEventListener("keydown", onTab);
      if (back instanceof HTMLElement && back !== document.body && back.isConnected) back.focus();
      // What opened it is gone, like a menu that closed: the keyboard goes on where the person writes.
      const nowhere = document.activeElement === null || document.activeElement === document.body;
      if (nowhere && !document.querySelector('[aria-modal="true"]')) {
        document.querySelector<HTMLElement>('[data-testid="composer-input"]')?.focus({ preventScroll: true });
      }
    };
  }, [dialog, shown]);
}
