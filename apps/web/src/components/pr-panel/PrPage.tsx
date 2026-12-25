import { useEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { Icon } from "../Icon.tsx";
import { useModalFocus } from "../useModalFocus.ts";
import { PrPanel, type PrPanelProps } from "./PrPanel.tsx";

/** A pull request or issue over the whole window, on a phone. */
export function PrPage({ onClose, ...shown }: PrPanelProps & { onClose: () => void }) {
  const page = useRef<HTMLDivElement>(null);
  useModalFocus(page);
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      event.preventDefault();
      close.current();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  const { kind, number } = shown.target;
  const title = `${kind === "pr" ? "PR" : "Issue"} #${number}`;
  return createPortal(
    <div ref={page} className="pr-page" role="dialog" aria-modal="true" aria-label={title} data-testid="pr-page" tabIndex={-1}>
      <div className="pr-page__bar">
        <button type="button" className="pr-page__back" aria-label="返回" onClick={onClose}><Icon name="chevron-left" size={20} /></button>
        <strong>{title}</strong>
      </div>
      <PrPanel key={`${kind}:${shown.target.repo}#${number}`} {...shown} />
    </div>,
    document.body,
  );
}
