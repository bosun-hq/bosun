import React, { useState } from "react";
import { Icon } from "../components/Icon.tsx";
import { ChoiceSheet } from "../components/Sheets.tsx";
import "../styles/settings-phone.css";

/** A caption, a card of rows, and a note under it. */
export function Group({ label, action, note, testId, children }: {
  label?: string; action?: React.ReactNode; note?: string; testId?: string; children: React.ReactNode;
}) {
  return (
    <section data-testid={testId}>
      {label && <div className="section-label"><span>{label}</span>{action}</div>}
      <div className="settings-group">{children}</div>
      {note && <p className="settings-note">{note}</p>}
    </section>
  );
}

export function ValueRow({ label, value, danger, testId, onClick }: {
  label: string; value?: string; danger?: boolean; testId: string; onClick: () => void;
}) {
  return (
    <button type="button" className="settings-row" data-testid={testId} data-danger={danger || undefined} onClick={onClick}>
      <span className="settings-row__title">{label}</span>
      {value && <span className="settings-row__value truncate">{value}</span>}
      {!danger && <Icon name="chevron-right" size={14} color="var(--helper)" />}
    </button>
  );
}

/** Shows what is chosen, and offers the choices in a sheet. */
export function PickerRow<T extends string>({ label, value, choices, testId, disabled, onChange }: {
  label: string; value: T; choices: readonly { id: T; label: string }[]; testId: string; disabled?: boolean; onChange: (value: T) => void;
}) {
  const [open, setOpen] = useState(false);
  return <>
    <button type="button" className="settings-row" data-testid={testId} disabled={disabled} onClick={() => setOpen(true)}>
      <span className="settings-row__title">{label}</span>
      <span className="settings-row__value truncate">{choices.find(choice => choice.id === value)?.label}</span>
      <Icon name="chevrons" size={12} color="var(--description)" />
    </button>
    <ChoiceSheet open={open} title={label} selected={value} choices={choices} testId={`${testId}-sheet`}
      onSelect={next => next !== value && onChange(next)} onClose={() => setOpen(false)} />
  </>;
}
