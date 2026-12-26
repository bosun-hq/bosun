// A ranking: one 30px row for each entry, its name on the left and its figure at the bar's end. The bars grow from zero,
// and the row under the pointer keeps its ink while the others dim.
import React, { useState } from "react";
import { formatValue, type BarChart } from "../spec.ts";
import { useWidth } from "../useWidth.ts";
import { barWidth, HBAR, hbarColumns, hbarDomain, hbarHeight, hbarRadii, hbarRowAt, hbarSpan, segmentOpacity, textWidth, tooltipPlacement } from "./geometry.ts";
import { tipSizeOf, Tooltip, useReveal, type TipModel } from "./plot.tsx";

/** The bars start 22 ms apart, closer in a long ranking so that the last one still starts within 600 ms. */
const barDelay = (index: number, count: number) => (count <= 1 ? 0 : Math.round(index * Math.min(22, 600 / (count - 1))));

export function HBarChart({ chart }: { chart: BarChart }) {
  const [ref, width] = useWidth<HTMLDivElement>(600);
  const started = useReveal(ref);
  const [hover, setHover] = useState<number | null>(null);
  const { bars } = chart;
  const text = (v: number) => formatValue(v, chart.y);
  const height = hbarHeight(bars.length);
  const thickness = barWidth(HBAR.row, "single");
  const domain = hbarDomain(bars.map(b => b.value));
  const labelWidth = Math.max(0, ...bars.map(b => textWidth(b.label, 12))) + 4;
  // The estimate is for plain text, and the figures are heavier and even, so they get room to spare.
  const valueWidth = Math.max(0, ...bars.map(b => textWidth(text(b.value), 11))) * 1.3 + 8;
  const columns = hbarColumns(width, labelWidth, valueWidth, domain.min < 0);
  const spanOf = (value: number) => {
    const s = hbarSpan(value, domain, columns.trackWidth);
    const zero = columns.trackX + s.zero;
    return { zero, length: s.width, start: value < 0 ? zero - s.width : zero, end: value < 0 ? zero - s.width : zero + s.width };
  };
  const hovered = hover === null ? undefined : bars[hover];
  const model: TipModel | null = hovered ? { title: hovered.label, main: text(hovered.value), rows: [] } : null;
  const size = model && tipSizeOf(model);
  const at = hovered && spanOf(hovered.value);
  return (
    <div
      ref={ref}
      className="md-bars"
      role="img"
      aria-label={`${chart.title || "条形图"}：${bars.map(b => `${b.label} ${text(b.value)}`).join("，")}`}
      style={{ height }}
      onPointerMove={e => setHover(hbarRowAt(e.clientY - e.currentTarget.getBoundingClientRect().top, bars.length))}
      onPointerLeave={() => setHover(null)}
    >
      <div className="md-bars__hotspot" data-shown={hover !== null} style={{ height: HBAR.row, transform: `translateY(${(hover ?? 0) * HBAR.row}px)` }} />
      {bars.map((bar, i) => {
        const span = spanOf(bar.value);
        const negative = bar.value < 0;
        const delay = `${barDelay(i, bars.length)}ms`;
        return (
          <React.Fragment key={i}>
            <span className="truncate md-bars__label" style={{ top: i * HBAR.row, width: columns.label, lineHeight: `${HBAR.row}px` }}>{bar.label}</span>
            <i
              data-open={started}
              style={{
                left: span.start,
                top: i * HBAR.row + (HBAR.row - thickness) / 2,
                width: span.length,
                height: thickness,
                borderRadius: hbarRadii(span.length, thickness, negative).map(r => `${r}px`).join(" "),
                transformOrigin: negative ? "right" : "left",
                transitionDelay: `${delay}, 0ms`,
                opacity: segmentOpacity({ column: i, series: 0, hover, focus: null }),
              }}
            />
            <b
              data-open={started}
              style={{
                left: negative ? span.zero - 6 - valueWidth : span.zero + 6,
                width: valueWidth,
                top: i * HBAR.row,
                lineHeight: `${HBAR.row}px`,
                textAlign: negative ? "right" : "left",
                transform: started ? `translateX(${negative ? -span.length : span.length}px)` : "none",
                transitionDelay: `${delay}, 0ms`,
              }}
            >
              {text(bar.value)}
            </b>
          </React.Fragment>
        );
      })}
      {model && size && at && (
        <Tooltip
          model={model}
          at={tooltipPlacement({
            anchorX: Math.max(at.zero, at.end) + valueWidth + 6,
            leftX: Math.min(at.zero, at.end),
            top: hover! * HBAR.row + (HBAR.row - size.height) / 2,
            width: size.width,
            height: size.height,
            area: { width, height },
          })}
        />
      )}
    </div>
  );
}
