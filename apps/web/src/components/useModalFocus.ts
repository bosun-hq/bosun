import { useEffect, useState, type RefObject } from "react";

const FOCUSABLE = "input:not([type=file]), textarea, select, button, a[href], [tabindex]";

/** Keeps Tab inside an open dialog, and gives the focus back to where it was when the dialog closes. */
export function useModalFocus(dialog: RefObject<HTMLElement | null>): void {
  // Read while rendering: `autoFocus` moves the focus before effects run.
  const [opener] = useState(() => document.activeElement);

  useEffect(() => {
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
      const outside = !dialog.current.contains(active);
      if (e.shiftKey ? active === first || outside : active === last || outside) {
        e.preventDefault();
        (e.shiftKey ? last : first).focus();
      }
    };
    window.addEventListener("keydown", onTab);
    return () => {
      window.removeEventListener("keydown", onTab);
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus();
    };
  }, [dialog, opener]);
}
