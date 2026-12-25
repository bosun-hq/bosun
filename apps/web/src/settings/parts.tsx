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
