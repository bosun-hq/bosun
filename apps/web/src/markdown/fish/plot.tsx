// The parts that every chart of a message shares: when it starts to move, its tooltip and its legend.
import React, { useEffect, useRef, useState, type RefObject } from "react";
import { TIP, tooltipHeight, tooltipWidth } from "./geometry.ts";
import type { FishToken } from "./palette.ts";

export const fishVar = (token: FishToken) => `var(--${token})`;

/** Whether a chart has started to draw itself: once a fifth of it is in view, and at once where that cannot be told. */
export function useReveal(ref: RefObject<HTMLElement | null>): boolean {
  const [started, setStarted] = useState(false);
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof IntersectionObserver === "undefined") {
      setStarted(true);
      return;
    }
    const observer = new IntersectionObserver(entries => {
      if (!entries.some(entry => entry.isIntersecting)) return;
      setStarted(true);
      observer.disconnect();
    }, { threshold: 0.2 });
    observer.observe(el);
    return () => observer.disconnect();
  }, [ref]);
  return started;
}

export interface TipRow {
  key: string;
  label: string;
  value: string;
  token: FishToken;
}

export interface TipModel {
  title: string;
  /** The one value of a single series, large. */
  main?: string;
  rows: TipRow[];
}

/** The size a tooltip takes: its widest row and its rows. */
export function tipSizeOf(m: TipModel): { width: number; height: number } {
  const rows = m.rows.map(r => ({ label: r.label, value: r.value }));
  if (m.main) rows.push({ label: "", value: m.main });
  return { width: Math.min(300, tooltipWidth(rows, m.title)), height: tooltipHeight(m.rows.length, false, !!m.main) };
}

export function Tooltip({ model, at }: { model: TipModel; at: { left: number; top: number } }) {
  // It appears where it belongs, and only slides from there on.
  const settled = useRef(false);
  useEffect(() => {
    settled.current = true;
  }, []);
  return (
    <div
      className="md-tip"
      role="tooltip"
      data-settled={settled.current}
      style={{ width: tipSizeOf(model).width, transform: `translate(${at.left}px, ${at.top}px)`, lineHeight: `${TIP.row}px` }}
    >
      <div className="truncate md-tip__title">{model.title}</div>
      {model.main && <div className="truncate md-tip__main">{model.main}</div>}
      {model.rows.map(row => (
        <div key={row.key} className="md-tip__row">
          <i style={{ background: fishVar(row.token) }} />
          <span className="truncate">{row.label}</span>
          <b>{row.value}</b>
        </div>
      ))}
    </div>
  );
}

export function Legend({ items, hidden, onToggle }: {
  items: { key: string; label: string; token: FishToken }[];
  hidden: ReadonlySet<string>;
  onToggle: (key: string) => void;
}) {
  return (
    <div className="md-legend" role="group" aria-label="图例">
      {items.map(item => (
        <button key={item.key} type="button" role="checkbox" aria-checked={!hidden.has(item.key)} onClick={() => onToggle(item.key)}>
          <i style={{ background: fishVar(item.token) }} />
          <span className="truncate">{item.label}</span>
        </button>
      ))}
    </div>
  );
}
