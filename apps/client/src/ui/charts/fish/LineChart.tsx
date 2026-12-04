// Fish Charts lines and areas (#674): 1.5px monotone lines with round caps and joins, a 9% gradient area
// fading to nothing (14% per layer when stacked), a comparison line dashed 4/4 at 1.25px in the previous-period
// colour. A single line shows a dashed 3/3 guide and a 4.5px dot with a 2px card-colour stroke at the hovered
// column. The line draws in over 1.1s (a clip that opens left to right), the area fades in over 900ms after 350ms.
// For the time trends of the app: the PR checks' duration sparkline and the chart blocks in threads reuse it.
import { Animated, token, computed, createAnimatedValue, effect, reduceMotion, untracked } from "nsh";
import type { CanvasRenderingContext2D } from "nsh";
import { foldTipRows, monotoneSegments, runsOf, TIP_OTHER_KEY, tooltipRowBudget, type Point } from "./geometry";
import { MOTION } from "./motion";
import type { FishToken } from "./palette";
import { OTHER_TOKEN, PREVIOUS_TOKEN } from "./palette";
import { createReveal } from "./reveal";
import { yTicks } from "./scale";
import { createPlotState, FishPlot, glide, type PlotGeometry, type TipModel, type TipRow } from "./FishPlot";
import { fishColor } from "./style";

export type LineSeries = { key: string; label: string; token: FishToken; values: (number | null)[] };

export type LineChartProps = {
  testID: string;
  tooltipTestID?: string;
  /** The label under each column and the tooltip's title. */
  labels: () => string[];
  titles?: () => string[];
  series: () => LineSeries[];
  /** The previous period on the same axis: a dashed line under the current one. */
  previous?: () => (number | null)[];
  previousLabel?: string;
  /** The row the smallest series fold into when a tooltip would be taller than the plot. */
  otherLabel?: string;
  /** An area under each line (a single line: 9%; layers of a stack: 14%). */
  area?: boolean;
  stacked?: boolean;
  height?: number;
  small?: boolean;
  tickLabel: (v: number) => string;
  valueText: (v: number) => string;
  summary: () => string;
  rowTestID?: (i: number) => string;
  ticks?: number[];
  /** The axis' bounds when they are not the first and last tick (a fixed range), or when the axis starts below zero or above it. */
  domain?: () => { min: number; max: number };
  /** A handler on the plot instead of a view per column: for long rows of points. */
  pointer?: "columns" | "move";
  /** Marked stretches of columns behind the lines (an annotation like a lunch break). */
  bands?: () => { from: number; to: number; label: string }[];
  /** Drawing threw (data the checks let through): see `FishPlotProps.onError`. */
  onError?: () => void;
};

const hex = (alpha: number) => Math.round(alpha * 255).toString(16).padStart(2, "0");

export function LineChart(props: LineChartProps) {
  const state = createPlotState();
  const reveal = createReveal();
  const visible = computed(() => props.series().filter((s) => !state.hidden().has(s.key)));
  const top = computed(() => {
    const all = visible().flatMap((s) => s.values.filter((v): v is number => v !== null));
    const prev = (props.previous?.() ?? []).filter((v): v is number => v !== null);
    return Math.max(0, ...all, ...prev);
  });
  const ticks = () => props.ticks ?? yTicks(top());

  // The line opens left to right; the area fades in after it has started.
  const open = createAnimatedValue(reveal.started() ? 1 : 0);
  const fade = createAnimatedValue(reveal.started() ? 1 : 0);
  effect(() => {
    if (!reveal.started()) return;
    untracked(() => {
      if (reduceMotion()) {
        open.set(1);
        fade.set(1);
        return;
      }
      void open.timing(1, { duration: MOTION.lineDraw, easing: MOTION.easing });
      void fade.timing(1, { duration: MOTION.areaFade, easing: MOTION.easing, delay: MOTION.areaDelay });
    });
  });

  // The guide's dot follows the hovered column of a single line.
  let lastGeometry: PlotGeometry | null = null;
  const dotX = createAnimatedValue(0);
  const dotY = createAnimatedValue(0);
  const dotA = createAnimatedValue(0);
  let dotShown = false;
  effect(() => {
    const i = state.hover();
    const only = visible().length === 1 ? visible()[0]! : null;
    const v = i === null || !only ? null : only.values[i] ?? null;
    untracked(() => {
      if (v === null || i === null) {
        dotShown = false;
        glide(dotA, 0, MOTION.highlight);
        return;
      }
      const g = lastGeometry;
      if (!g) return;
      const x = g.x0 + (i + 0.5) * g.slot;
      const y = g.baseline - g.y(v);
      if (dotShown) {
        glide(dotX, x, MOTION.hotspot);
        glide(dotY, y, MOTION.hotspot);
      } else {
        dotX.set(x);
        dotY.set(y);
      }
      dotShown = true;
      glide(dotA, 1, MOTION.highlight);
    });
  });
  const path = (cx: CanvasRenderingContext2D, points: Point[]) => {
    cx.moveTo(points[0]!.x, points[0]!.y);
    if (points.length === 1) cx.lineTo(points[0]!.x + 0.01, points[0]!.y);
    for (const s of monotoneSegments(points)) cx.bezierCurveTo(s.c1.x, s.c1.y, s.c2.x, s.c2.y, s.to.x, s.to.y);
  };
  const pointsOf = (values: (number | null)[], g: PlotGeometry) =>
    runsOf(values).map((run) => run.values.map((v, k): Point => ({ x: g.x0 + (run.start + k + 0.5) * g.slot, y: g.baseline - g.y(v) })));

  const marks = (cx: CanvasRenderingContext2D, g: PlotGeometry) => {
    lastGeometry = g;
    const lines = visible();
    cx.save();
    cx.beginPath();
    cx.rect(g.x0 - 4, 0, Animated.multiply(open, g.width + 8), g.baseline + 8);
    cx.clip();
    cx.lineCap = "round";
    cx.lineJoin = "round";
    const prev = props.previous?.();
    if (prev) {
      cx.strokeStyle = fishColor(PREVIOUS_TOKEN);
      cx.lineWidth = 1.25;
      cx.setLineDash([4, 4]);
      for (const run of pointsOf(prev, g)) {
        cx.beginPath();
        path(cx, run);
        cx.stroke();
      }
      cx.setLineDash([]);
    }
    lines.forEach((s) => {
      const color = fishColor(s.token);
      if (props.area) {
        // The area hangs between the line and the zero line, strongest at the line's farthest point and fading to nothing at zero.
        const zeroY = g.baseline - g.zero;
        const farthest = s.values.reduce<number>((far, v) => (v !== null && Math.abs(v) > Math.abs(far) ? v : far), 0);
        const gradient = cx.createLinearGradient(0, g.min >= 0 ? g.top : g.baseline - g.y(farthest), 0, zeroY);
        const top = props.stacked ? 0.14 : 0.09;
        gradient.addColorStop(0, `${color.slice(0, 7)}${hex(top)}`);
        gradient.addColorStop(1, `${color.slice(0, 7)}00`);
        cx.globalAlpha = fade;
        cx.fillStyle = gradient;
        for (const run of pointsOf(s.values, g)) {
          if (run.length < 2) continue;
          cx.beginPath();
          path(cx, run);
          cx.lineTo(run[run.length - 1]!.x, zeroY);
          cx.lineTo(run[0]!.x, zeroY);
          cx.closePath();
          cx.fill();
        }
        cx.globalAlpha = 1;
      }
      cx.strokeStyle = color;
      cx.lineWidth = 1.5;
      for (const run of pointsOf(s.values, g)) {
        cx.beginPath();
        path(cx, run);
        cx.stroke();
      }
    });
    cx.restore();
    if (lines.length === 1) {
      // The guide and its dot sit above the clip.
      cx.globalAlpha = dotA;
      cx.strokeStyle = fishColor("fish-baseline");
      cx.lineWidth = 1;
      cx.setLineDash([3, 3]);
      cx.beginPath();
      cx.moveTo(g.x0, dotY);
      cx.lineTo(g.x0 + g.width, dotY);
      cx.stroke();
      cx.setLineDash([]);
      cx.beginPath();
      cx.arc(dotX, dotY, 4.5, 0, Math.PI * 2);
      cx.fillStyle = fishColor(lines[0]!.token);
      cx.fill();
      cx.strokeStyle = token("card");
      cx.lineWidth = 2;
      cx.stroke();
      cx.globalAlpha = 1;
    }
  };

  const tip = (i: number): TipModel => {
    const title = props.titles?.()[i] ?? props.labels()[i] ?? "";
    const items = visible().flatMap((s) => {
      const v = s.values[i];
      return v === null || v === undefined ? [] : [{ v, row: { key: s.key, label: s.label, value: props.valueText(v), token: s.token } }];
    });
    const prev = props.previous?.()[i];
    if (prev !== null && prev !== undefined) items.push({ v: prev, row: { key: "previous", label: props.previousLabel ?? "", value: props.valueText(prev), token: PREVIOUS_TOKEN } });
    if (props.series().length === 1 && items.length === 1 && !props.previous) return { title, main: items[0]!.row.value, rows: [] };
    // More rows than fit in the plot's height fold the smallest into one Other row (never taller than the plot).
    const rows = foldTipRows<TipRow>(items, tooltipRowBudget(props.height ?? 200, false), (sum) => ({
      key: TIP_OTHER_KEY,
      label: props.otherLabel ?? "其他",
      value: props.valueText(sum),
      token: OTHER_TOKEN,
    }));
    return { title, rows };
  };

  return (
    <FishPlot
      testID={props.testID}
      tooltipTestID={props.tooltipTestID}
      summary={props.summary}
      state={state}
      reveal={reveal}
      kind="line"
      count={() => props.labels().length}
      labels={props.labels}
      ticks={ticks}
      domain={props.domain}
      pointer={props.pointer}
      bands={props.bands}
      onError={props.onError}
      tickLabel={props.tickLabel}
      height={props.height}
      small={props.small}
      legend={() => props.series().map((s) => ({ key: s.key, label: s.label, token: s.token }))}
      tip={tip}
      rowTestID={props.rowTestID}
      marks={marks}
    />
  );
}
