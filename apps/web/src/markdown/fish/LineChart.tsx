// Lines and areas: 1.5px monotone lines with round caps, a 9% gradient under an area, and a dashed guide with a dot for a
// single line. The line opens left to right in 1.1 s and the area fades in after it has started.
import React, { useId, useState } from "react";
import { chartAxis, chartSeries, tickText } from "../axis.ts";
import { formatValue, type XYChart } from "../spec.ts";
import { useWidth } from "../useWidth.ts";
import {
  canHide, clamp, foldTipRows, monotonePath, plotColumnAt, runsOf, TIP_OTHER_KEY, toggleHidden, tooltipPlacement, tooltipRowBudget,
  type Point,
} from "./geometry.ts";
import { OTHER_TOKEN } from "./palette.ts";
import { fishVar, Legend, tipSizeOf, Tooltip, useReveal, type TipModel, type TipRow } from "./plot.tsx";
import { isSmallChart, labelTarget, smallLabels, thinLabels, yGutter } from "./scale.ts";

const PLOT_TOP = 8;
const LABEL_ROW = 26;
const LABEL_WIDTH = 56;

/** The labels under the plot: evenly thinned, kept inside it, and never over each other. */
function xLabels(count: number, x0: number, plotWidth: number, small: boolean) {
  const slot = plotWidth / Math.max(1, count);
  const maxLeft = Math.max(x0, x0 + plotWidth - LABEL_WIDTH);
  const placed = (small ? smallLabels(count) : thinLabels(count, labelTarget("line", plotWidth))).map(i => {
    const ideal = x0 + (i + 0.5) * slot - LABEL_WIDTH / 2;
    const align: "left" | "right" | "center" = ideal < x0 ? "left" : ideal > maxLeft ? "right" : "center";
    return { i, left: clamp(ideal, x0, maxLeft), align };
  });
  if (placed.length <= 2) return placed;
  const last = placed[placed.length - 1]!;
  const out = [placed[0]!];
  for (const label of placed.slice(1, -1)) {
    if (label.left >= out[out.length - 1]!.left + LABEL_WIDTH + 4 && label.left + LABEL_WIDTH + 4 <= last.left) out.push(label);
  }
  if (last.left >= out[out.length - 1]!.left + LABEL_WIDTH + 4) out.push(last);
  return out;
}

export function LineChart({ chart, height }: { chart: XYChart; height: number }) {
  const id = useId();
  const [ref, width] = useWidth<HTMLDivElement>(600);
  const started = useReveal(ref);
  const [hover, setHover] = useState<number | null>(null);
  const [hidden, setHidden] = useState<ReadonlySet<string>>(new Set());

  const axis = chartAxis(chart);
  const series = chartSeries(chart);
  const visible = series.filter(s => !hidden.has(s.key));
  const tick = tickText(chart.y);
  const x0 = yGutter(axis.ticks.map(tick));
  const plotWidth = Math.max(40, width - x0);
  const count = chart.x.length;
  const slot = plotWidth / Math.max(1, count);
  const baseline = PLOT_TOP + height;
  const yOf = (v: number) => baseline - ((v - axis.min) / (axis.max - axis.min)) * height;
  const xOf = (i: number) => x0 + (i + 0.5) * slot;
  const zeroY = yOf(clamp(0, axis.min, axis.max));
  const runs = (values: (number | null)[]) =>
    runsOf(values).map(run => run.values.map((v, k): Point => ({ x: xOf(run.start + k), y: yOf(v) })));

  const tip = (i: number): TipModel => {
    const title = chart.x[i] ?? "";
    const items = visible.flatMap(s => {
      const v = s.values[i];
      return v === null || v === undefined ? [] : [{ v, row: { key: s.key, label: s.label, value: formatValue(v, chart.y), token: s.token } }];
    });
    if (series.length === 1 && items.length === 1) return { title, main: items[0]!.row.value, rows: [] };
    // More rows than fit in the plot's height fold the smallest into one.
    return {
      title,
      rows: foldTipRows<TipRow>(items, tooltipRowBudget(height, false), sum => ({
        key: TIP_OTHER_KEY, label: "其他", value: formatValue(sum, chart.y), token: OTHER_TOKEN,
      })),
    };
  };
  const model = hover !== null && hover < count ? tip(hover) : null;
  const size = model && tipSizeOf(model);
  const only = visible.length === 1 && hover !== null ? visible[0]! : null;
  const dot = only ? only.values[hover!] ?? null : null;

  return (
    <div className="md-plot">
      <div
        ref={ref}
        className="md-plot__area"
        role="img"
        aria-label={`${chart.title || (chart.type === "area" ? "面积图" : "折线图")}：${series.map(s => s.label).join("、")}`}
        style={{ height: PLOT_TOP + height + LABEL_ROW }}
        onPointerMove={e => {
          const box = e.currentTarget.getBoundingClientRect();
          setHover(plotColumnAt(e.clientX - box.left, e.clientY - box.top, { x0, top: PLOT_TOP, width: plotWidth, height, count }));
        }}
        onPointerLeave={() => setHover(null)}
      >
        {chart.bands.map(band => (
          <div key={`${band.from}:${band.to}`} className="md-plot__band" style={{ left: x0 + band.from * slot, width: (band.to - band.from + 1) * slot, top: PLOT_TOP, height }} />
        ))}
        <svg width={width} height={PLOT_TOP + height + 2} aria-hidden>
          <defs>
            <clipPath id={`${id}clip`}>
              <rect className="md-plot__opening" data-open={started} x={x0 - 4} y={0} width={plotWidth + 8} height={baseline + 8} style={{ transformOrigin: `${x0 - 4}px 0` }} />
            </clipPath>
            {chart.type === "area" && visible.map(s => {
              // Strongest at the line's farthest point, and nothing at zero.
              const far = s.values.reduce<number>((acc, v) => (v !== null && Math.abs(v) > Math.abs(acc) ? v : acc), 0);
              return (
                <linearGradient key={s.key} id={`${id}${s.key}`} gradientUnits="userSpaceOnUse" x1={0} x2={0} y1={axis.min >= 0 ? PLOT_TOP : yOf(far)} y2={zeroY}>
                  <stop offset={0} stopColor={fishVar(s.token)} stopOpacity={0.09} />
                  <stop offset={1} stopColor={fishVar(s.token)} stopOpacity={0} />
                </linearGradient>
              );
            })}
          </defs>
          {axis.ticks.filter(t => Math.round(yOf(t)) !== Math.round(zeroY)).map(t => (
            <rect key={t} x={x0} y={Math.round(yOf(t))} width={plotWidth} height={1} fill="var(--fish-grid)" />
          ))}
          <rect x={x0} y={Math.round(zeroY)} width={plotWidth} height={1} fill="var(--fish-baseline)" />
          <rect className="md-plot__hotspot" data-shown={hover !== null} y={PLOT_TOP} width={slot} height={height} rx={6} style={{ transform: `translateX(${x0 + (hover ?? 0) * slot}px)` }} />
          <g clipPath={`url(#${id}clip)`} fill="none" strokeLinecap="round" strokeLinejoin="round">
            {visible.map(s => (
              <React.Fragment key={s.key}>
                {chart.type === "area" && runs(s.values).filter(run => run.length > 1).map((run, i) => (
                  <path key={`area${i}`} className="md-plot__fill" data-open={started} fill={`url(#${id}${s.key})`} d={`${monotonePath(run)} L${run[run.length - 1]!.x} ${zeroY} L${run[0]!.x} ${zeroY} Z`} />
                ))}
                {runs(s.values).map((run, i) => (
                  <path key={i} stroke={fishVar(s.token)} strokeWidth={1.5} d={run.length > 1 ? monotonePath(run) : `M${run[0]!.x} ${run[0]!.y} h0.01`} />
                ))}
              </React.Fragment>
            ))}
          </g>
          {only && dot !== null && (
            <g>
              <line x1={x0} x2={x0 + plotWidth} y1={yOf(dot)} y2={yOf(dot)} stroke="var(--fish-baseline)" strokeDasharray="3 3" />
              <circle cx={xOf(hover!)} cy={yOf(dot)} r={4.5} fill={fishVar(only.token)} stroke="var(--card)" strokeWidth={2} />
            </g>
          )}
        </svg>
        {axis.ticks.map(t => (
          <span key={t} className="md-plot__tick" style={{ left: 0, width: Math.max(0, x0 - 6), top: yOf(t) - 7, textAlign: "right" }}>{tick(t)}</span>
        ))}
        {xLabels(count, x0, plotWidth, isSmallChart(width, height)).map(label => (
          <span key={label.i} className="md-plot__tick" data-active={hover === label.i} style={{ left: label.left, width: LABEL_WIDTH, top: baseline + 8, textAlign: label.align }}>{chart.x[label.i]}</span>
        ))}
        {chart.bands.map(band => (
          <span key={`${band.from}:${band.to}`} className="md-plot__tick" style={{ left: x0 + band.from * slot, width: (band.to - band.from + 1) * slot, top: PLOT_TOP + 4, textAlign: "center" }}>{band.label}</span>
        ))}
        {model && size && (
          <Tooltip
            model={model}
            at={tooltipPlacement({ anchorX: x0 + (hover! + 1) * slot, leftX: x0 + hover! * slot, top: PLOT_TOP + 4, width: size.width, height: size.height, area: { width, height: baseline + 8 } })}
          />
        )}
      </div>
      {series.length > 1 && (
        <Legend
          items={series}
          hidden={hidden}
          onToggle={key => {
            if (canHide(series.map(s => s.key), hidden, key)) setHidden(toggleHidden(hidden, key));
          }}
        />
      )}
    </div>
  );
}
