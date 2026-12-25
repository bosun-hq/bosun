import React, { type ReactNode } from "react";

/** A titled part of a settings page. */
export function Section({ title, action, children }: { title: string; action?: ReactNode; children: ReactNode }) {
  return (
    <section className="set-section">
      <div className="set-section__head"><h2>{title}</h2>{action}</div>
      <div>{children}</div>
    </section>
  );
}

export const StateDot = ({ on }: { on: boolean }) => <span className="set-dot" data-on={on || undefined} />;

/** One setting: what it is on the left, its control on the right. */
export function Row({ label, detail, note, children, last = false }: {
  label: string; detail?: ReactNode; note?: ReactNode; children: ReactNode; last?: boolean;
}) {
  return (
    <div className={`bosun-setting-row${last ? " bosun-setting-row--last" : ""}`}>
      <div className="bosun-setting-row__info">
        <div className="bosun-setting-row__label">{label}</div>
        {detail && <div className="bosun-setting-row__detail">{detail}</div>}
        {note}
      </div>
      <div className="bosun-setting-row__control">{children}</div>
    </div>
  );
}
