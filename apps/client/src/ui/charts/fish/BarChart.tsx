// Fish Charts bars (#674): single, grouped and stacked columns on a canvas. A single bar is 62% of its
// slot (40px at most), grouped bars share up to 72% with a 2px gap, corners round to 20% of the short
// side (1.5 to 10px, half that in a stack); a stack's segments sit 2px apart and 2px above the baseline; a
// forecast column is hatched at 45 degrees. Inactive columns dim to 28% under the pointer and, while the
// legend focuses a series, the others dim to 15%. The columns grow from the baseline in 700ms, 22ms apart.
import { Animated, createAnimatedValue, computed, effect, reduceMotion, untracked } from "nsh";
import type { AnimatedValue, CanvasRenderingContext2D } from "nsh";
import { barLeft, barRadius, barWidth, foldTipRows, hatchLines, HATCH, segmentOpacity, stackSegments, TIP_OTHER_KEY, tooltipRowBudget, type BarMode } from "./geometry";
import { chartTargets } from "./chartTargets";
import { animateTo } from "../../motion";
import { barDelay, MOTION } from "./motion";
import { OTHER_TOKEN, type FishToken } from "./palette";
import { createReveal } from "./reveal";
import { yTicks } from "./scale";
import { createPlotState, FishPlot, glide, type PlotGeometry, type TipModel, type TipRow } from "./FishPlot";
import { fishColor } from "./style";

export type BarRow = {
  key: string;
  /** The label under the column. */
  label: string;
  /** The tooltip's title. */
  title: string;
  /** A value per series, in the order of `series`. */
  values: number[];
  /** The source has no figures for it: no bar, and the tooltip says so. */
  missing?: boolean;
  /** A forecast: hatched, not filled. */
  forecast?: boolean;
};

export type BarSeries = { key: string; label: string; token: FishToken };

export type BarChartProps = {
  testID: string;
  tooltipTestID?: string;
  rows: () => BarRow[];
  series: () => BarSeries[];
  mode?: BarMode;
  height?: number;
  /** A Y label: compact units. */
  tickLabel: (v: number) => string;
  /** A full value for the tooltip, with thousands separators. */
  valueText: (v: number) => string;
  /** The tooltip's text where the plain value is not all there is (a partial price); `series` null for the total. */
  tipValue?: (row: BarRow, series: number | null) => string;
  totalLabel?: string;
  /** The row the smallest series fold into when a tooltip would be taller than the plot. */
  otherLabel?: string;
  summary: () => string;
  missingText?: string;
  rowTestID?: (i: number) => string;
  rowLabel?: (row: BarRow) => string;
  /** Fixed Y ticks (percentages: 0, 25, 50, 75, 100) in place of rounded steps. */
  ticks?: number[];
  /** A separate set of focus controls replaces the legend without excluding data from totals. */
  focusedSeries?: () => string | null;
  /** Live reports start at their actual values and only animate updates. */
  transitionMs?: number;
};

export function BarChart(props: BarChartProps) {
  const state = createPlotState();
  const reveal = createReveal();
  if (props.transitionMs != null) reveal.start();
  const rows = () => props.rows();
  const series = () => props.series();
  const visible = computed(() => series().map((_, i) => i).filter((i) => !state.hidden().has(series()[i]!.key)));
  const mode = (): BarMode => props.mode ?? (series().length === 1 ? "single" : "stacked");
  const total = (r: BarRow) => visible().reduce((sum, s) => sum + (r.values[s] ?? 0), 0);
  const top = computed(() => Math.max(0, ...rows().map((r) => (mode() === "grouped" ? Math.max(0, ...visible().map((s) => r.values[s] ?? 0)) : total(r)))));
  const ticks = () => props.ticks ?? yTicks(top());
  const focusIndex = () => series().findIndex((s) => s.key === (props.focusedSeries?.() ?? state.focus()));

  // One animated value per column for its growth, one per segment for its opacity, both by the row's key. A new row
  // set (7, 30, 90 天, a filter) drops what the old one left behind.
  const progress = new Map<string, AnimatedValue>();
  type Dim = { column: number; nodes: Map<number, AnimatedValue>; targets: Map<number, number> };
  const alpha = new Map<string, Dim>();
  const targetOf = (column: number, s: number) => {
    const focus = focusIndex();
    if (props.focusedSeries && focus >= 0 && s !== focus) return 0.14;
    return segmentOpacity({ column, series: s, hover: state.hover(), focus: focus < 0 ? null : focus });
  };
  const progressOf = (key: string) => {
    let v = progress.get(key);
    if (!v) progress.set(key, (v = createAnimatedValue(reveal.started() ? 1 : 0)));
    return v;
  };
  const alphaOf = (key: string, column: number, s: number) => {
    let dim = alpha.get(key);
    if (!dim) alpha.set(key, (dim = { column, nodes: new Map(), targets: new Map() }));
    dim.column = column;
    let v = dim.nodes.get(s);
    if (!v) {
      const t = untracked(() => targetOf(column, s));
      dim.nodes.set(s, (v = createAnimatedValue(t)));
      dim.targets.set(s, t);
    }
    return v;
  };
  effect(() => {
    const keys = new Set(rows().map((r) => r.key));
    untracked(() => {
      for (const key of [...progress.keys()]) if (!keys.has(key)) progress.delete(key);
      for (const key of [...alpha.keys()]) if (!keys.has(key)) alpha.delete(key);
    });
  });
  effect(() => {
    // The pointer and legend control the opacity without filtering the data.
    const reduced = reduceMotion();
    state.hover();
    state.focus();
    props.focusedSeries?.();
    for (const dim of alpha.values()) {
      for (const [s, node] of dim.nodes) {
        const t = targetOf(dim.column, s);
        if (!reduced && dim.targets.get(s) === t) continue;
        dim.targets.set(s, t);
        if (props.transitionMs != null) void animateTo(node, t, props.transitionMs);
        else glide(node, t, MOTION.highlight);
      }
    }
  });
  effect(() => {
    // Once the chart is in view the columns grow in, each starting 22ms after the one before.
    if (props.transitionMs != null || !reveal.started()) return;
    untracked(() => {
      const n = rows().length;
      for (const [key, node] of progress) {
        const i = rows().findIndex((r) => r.key === key);
        if (reduceMotion()) node.set(1);
        else void node.timing(1, { duration: MOTION.barGrow, easing: MOTION.easing, delay: barDelay(Math.max(0, i), n) });
      }
    });
  });

  const coordinates = chartTargets();
  const marks = (cx: CanvasRenderingContext2D, g: PlotGeometry) => {
    const target = props.transitionMs == null ? null : coordinates(props.transitionMs);
    const list = rows();
    const all = series();
    const vis = visible();
    const m = mode();
    list.forEach((row, i) => {
      if (row.missing) return;
      const p = target ? null : progressOf(row.key);
      const slotX = g.x0 + i * g.slot;
      const fill = (s: number, x: number, w: number, y: number, h: number, round: number | number[]) => {
        const color = fishColor(all[s]!.token);
        const a = alphaOf(row.key, i, s);
        const key = `${i}:${all[s]!.key}`;
        const yN = target ? target(`y:${key}`, y) : Animated.add(Animated.multiply(p!, y - g.baseline), g.baseline);
        const hN = target ? target(`height:${key}`, h) : Animated.multiply(p!, h);
        cx.globalAlpha = a;
        cx.beginPath();
        cx.roundRect(x, yN, w, hN, round);
        if (row.forecast) {
          cx.save();
          cx.clip();
          cx.translate(x, yN);
          cx.strokeStyle = color;
          cx.lineWidth = HATCH.stroke;
          cx.beginPath();
          for (const l of hatchLines(w, h)) {
            cx.moveTo(l.x1, l.y1);
            cx.lineTo(l.x2, l.y2);
          }
          cx.stroke();
          cx.restore();
        } else {
          cx.fillStyle = color;
          cx.fill();
        }
        cx.globalAlpha = 1;
      };
      if (m === "stacked") {
        const w = barWidth(g.slot, "stacked");
        const left = slotX + (g.slot - w) / 2;
        for (const seg of stackSegments(vis.map((s) => row.values[s] ?? 0), g.y, g.baseline)) {
          fill(vis[seg.index]!, left, w, seg.y, seg.height, barRadius(w, seg.height, true));
        }
      } else {
        const groups = m === "grouped" ? vis.length : 1;
        const w = barWidth(g.slot, m, groups);
        vis.forEach((s, k) => {
          const h = g.y(row.values[s] ?? 0);
          if (h <= 0) return;
          const r = barRadius(w, h);
          fill(s, barLeft(slotX, g.slot, w, k, groups), w, g.baseline - h, h, [r, r, 0, 0]);
        });
      }
    });
  };

  const tip = (i: number): TipModel => {
    const row = rows()[i]!;
    if (row.missing) return { title: row.title, rows: [], note: props.missingText };
    const all = series();
    const vis = visible();
    const value = (s: number) => props.tipValue?.(row, s) ?? props.valueText(row.values[s] ?? 0);
    const totalText = props.tipValue?.(row, null) ?? props.valueText(total(row));
    if (all.length === 1) return { title: row.title, main: totalText, rows: [] };
    // More rows than fit in the plot's height fold the smallest into one Other row, so the tooltip never reaches the legend.
    const rowsOut = foldTipRows<TipRow>(
      vis.map((s) => ({ v: row.values[s] ?? 0, row: { key: all[s]!.key, label: all[s]!.label, value: value(s), token: all[s]!.token } })),
      tooltipRowBudget(props.height ?? 200, mode() !== "grouped"),
      (sum) => ({ key: TIP_OTHER_KEY, label: props.otherLabel ?? "其他", value: props.valueText(sum), token: OTHER_TOKEN }),
    );
    return {
      title: row.title,
      rows: rowsOut,
      total: mode() === "grouped" ? undefined : { label: props.totalLabel ?? "合计", value: totalText },
    };
  };

  const labels = computed(() => rows().map((r) => r.label));
  const missing = () => {
    let n = 0;
    while (n < rows().length && rows()[n]!.missing) n++;
    return n;
  };
  return (
    <FishPlot
      testID={props.testID}
      tooltipTestID={props.tooltipTestID}
      summary={props.summary}
      state={state}
      reveal={reveal}
      kind="bar"
      count={() => rows().length}
      labels={labels}
      ticks={ticks}
      tickLabel={props.tickLabel}
      height={props.height}
      legend={() => props.focusedSeries ? [] : series().map((s) => ({ key: s.key, label: s.label, token: s.token }))}
      tip={tip}
      rowTestID={props.rowTestID}
      rowLabel={(i) => props.rowLabel?.(rows()[i]!)}
      missing={missing}
      missingText={props.missingText}
      marks={marks}
    />
  );
}
