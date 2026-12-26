import { useState } from "react";
import { createPortal } from "react-dom";
import { tidyMenu, useOwnPresses, type MenuEntry, type MenuItems } from "./Menu.tsx";
import { ErrorLine, Spinner } from "./kit.tsx";
import { BottomSheet } from "./Primitives.tsx";
import "../styles/menu-sheet.css";

/** A menu on the phone: its entries in a card that comes up from the bottom. Entries that would open under another stand in the list. */
export function MenuSheet({ title, items, testId, onClose }: { title: string; items: MenuItems; testId?: string | undefined; onClose: () => void }) {
  const [busy, setBusy] = useState<string>();
  const [error, setError] = useState<string>();
  const own = useOwnPresses();
  const entries = tidyMenu(items).flatMap(item => item === "rule" ? [] : item.items ?? [item]);
  const choose = (item: MenuEntry) => {
    setError(undefined);
    const result = item.onSelect?.() as Promise<unknown> | undefined;
    if (typeof result?.then !== "function") return onClose();
    setBusy(item.id);
    result.then(onClose, (reason: unknown) => {
      setBusy(undefined);
      setError(reason instanceof Error && reason.message ? reason.message : "没有成功，请重试。");
    });
  };
  return createPortal(
    // The press belongs to the sheet, not to the row that it opened from.
    <div {...own} onClick={event => event.stopPropagation()} onPointerDown={event => event.stopPropagation()}>
      <BottomSheet open title={title} onClose={onClose} {...(testId ? { testId } : {})}>
        <div className="menu-sheet">
          {entries.map(item => (
            <button
              key={item.id} type="button" data-testid={item.id} data-danger={item.danger || undefined}
              disabled={item.disabled || busy !== undefined} aria-busy={busy === item.id || undefined} onClick={() => choose(item)}
            >
              <span>{item.label}{item.note && <small>{item.note}</small>}</span>
              {busy === item.id ? <Spinner size={16} /> : item.detail && <small className="tabular">{item.detail}</small>}
            </button>
          ))}
        </div>
        {error && <ErrorLine>{error}</ErrorLine>}
      </BottomSheet>
    </div>,
    document.body,
  );
}
