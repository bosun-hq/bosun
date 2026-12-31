import React, { useEffect, useRef } from "react";
import { X } from "lucide-react";
import { composes } from "./composing.ts";
import { ActionForm } from "./kit.tsx";
import { useModalFocus } from "./useModalFocus.ts";

/** The window that a task is written, started or grouped in. */
export function TicketModal({
  title,
  testId,
  busy,
  onClose,
  onSubmit,
  footer,
  children,
}: {
  title: string;
  testId: string;
  busy: boolean;
  onClose: () => void;
  onSubmit: () => unknown;
  footer: React.ReactNode;
  children: React.ReactNode;
}) {
  const dialog = useRef<HTMLFormElement>(null);
  useModalFocus(dialog);
  const close = () => {
    if (!busy) onClose();
  };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented && !composes(e)) close();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });
  useEffect(() => {
    if (!dialog.current?.contains(document.activeElement)) dialog.current?.focus();
  }, []);
  return (
    <div
      className="bosun-modal-backdrop"
      data-testid={testId}
      onMouseDown={e => {
        if (e.target === e.currentTarget) close();
      }}
    >
      <ActionForm
        ref={dialog}
        className="bosun-modal"
        role="dialog"
        aria-modal="true"
        aria-label={title}
        tabIndex={-1}
        onSubmit={e => {
          e.stopPropagation();
          return onSubmit();
        }}
      >
        <header className="bosun-modal__head">
          <h2 className="bosun-modal__title">{title}</h2>
          <button type="button" className="bosun-modal__close" aria-label="关闭" onClick={close} disabled={busy}>
            <X size={16} strokeWidth={1.8} aria-hidden="true" />
          </button>
        </header>
        <div className="bosun-modal__body">{children}</div>
        <footer className="bosun-modal__foot">{footer}</footer>
      </ActionForm>
    </div>
  );
}
