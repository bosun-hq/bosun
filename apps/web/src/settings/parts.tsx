import React, { useEffect, useState, type ReactNode } from "react";
import type { Machine } from "@bosun/client-core";
import { DesktopSegGroup } from "../screens/UsageTab.tsx";

/** A titled part of a settings page. */
export function Section({ title, action, children }: { title: string; action?: ReactNode; children: ReactNode }) {
  return (
    <section className="set-section">
      <div className="set-section__head"><h2>{title}</h2>{action}</div>
      <div>{children}</div>
    </section>
  );
}

export const reachable = (machine: Machine): boolean => machine.online && !machine.presenceUnknown;

/** Which machine the sections below are about. Not drawn for a single one. */
export function MachineTabs({ id, machines, value, onChange }: { id: string; machines: readonly Machine[]; value: string; onChange: (id: string) => void }) {
  if (machines.length < 2) return null;
  return (
    <DesktopSegGroup label="选择机器" testId={id} role="tablist" value={value}
      options={machines.map(machine => ({ id: machine.id, label: machine.name }))} onChange={onChange} />
  );
}

/** The time, again each minute. */
export function useNow(): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, []);
  return now;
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
