// The frame of a Fish Charts plot (#674): horizontal grid lines with the zero baseline, Y labels in
// compact units, thinned X labels (the hovered one bold), the sliding hotspot, columns that take the pointer,
// the tooltip and the legend. A chart (bars, lines) draws its marks inside it through `marks`.
import { Animated, Canvas, cleanup, computed, createAnimatedValue, effect, signal, Text, untracked, View } from "nsh";
import type { AnimatedValue, CanvasRenderingContext2D, Signal, ViewRef } from "nsh";
import { isSmallChart, labelTarget, smallLabels, thinLabels, yGutter } from "./scale";
import type { LabelKind } from "./scale";
import { canHide, clamp, plotColumnAt, tooltipPlacement, toggleHidden } from "./geometry";
import { guardedDraw } from "./guard";
import { MOTION } from "./motion";
import type { FishToken } from "./palette";
import type { createReveal } from "./reveal";
import { fishColor, fishText } from "./style";
import { columnGroups } from "../../columnGroups";
import { animateTo } from "../../motion";
import { measured } from "../../measure";
import { Legend, type LegendItem } from "./Legend";
import { TooltipView, tipSizeOf, type TipModel, type TipRow } from "./Tooltip";

export type { TipModel, TipRow };

/** What the pointer, the legend and the user have chosen: shared by the plot and the marks in it. */
export type PlotState = {
  /** The column under the pointer. */
  hover: Signal<number | null>;
  /** The series key the legend hovers (the others dim). */
  focus: Signal<string | null>;
  /** The series keys the legend has turned off. */
  hidden: Signal<ReadonlySet<string>>;
};

export function createPlotState(): PlotState {
  return { hover: signal<number | null>(null), focus: signal<string | null>(null), hidden: signal<ReadonlySet<string>>(new Set()) };
}

/** Where the plot is, in the plot view's own coordinates. */
export type PlotGeometry = {
  /** Left of the plot (the Y labels' gutter). */
  x0: number;
  top: number;
  width: number;
  height: number;
  baseline: number;
  count: number;
  slot: number;
  /** The axis' bounds: the top of the plot, and its bottom (zero for bars). */
  min: number;
  max: number;
  /** A value in pixels of height above the bottom of the plot. */
  y: (value: number) => number;
  /** The zero line (or the bound nearest zero when the axis does not reach it), in pixels above the bottom. */
  zero: number;
};

export const PLOT_TOP = 8;
const LABEL_ROW = 26;

/** Moves an animated value: at once with reduced motion. */
export function glide(value: AnimatedValue, to: number, ms: number) {
  void animateTo(value, to, ms);
}

export type FishPlotProps = {
  testID: string;
  tooltipTestID?: string;
  summary: () => string;
  state: PlotState;
  reveal?: ReturnType<typeof createReveal>;
  kind: LabelKind;
  count: () => number;
  /** The label under each column. */
  labels: () => string[];
  ticks: () => number[];
  /** The axis' bounds when they are not the first and last tick (a chart that fixes them); the first tick below zero or above it also moves them. */
  domain?: () => { min: number; max: number };
  tickLabel: (v: number) => string;
  height?: number;
  /** Y labels and all but the first and last X label are left out. */
  small?: boolean;
  legend: () => LegendItem[];
  tip: (i: number) => TipModel;
  rowTestID?: (i: number) => string;
  rowLabel?: (i: number) => string | undefined;
  /** How many leading columns have no data, and what to say over them. */
  missing?: () => number;
  missingText?: string;
  /** The hotspot slides between columns (bars); lines draw their own guide. */
  hotspot?: boolean;
  /** "move": one handler on the plot finds the column under the pointer (long rows of points); "columns" (the default): a view per column. */
  pointer?: "columns" | "move";
  /** Marked stretches of columns (from..to, both included): a quiet band behind the marks with its label at the top. */
  bands?: () => { from: number; to: number; label: string }[];
  /** Draws the marks, above the grid and the hotspot. */
  marks: (cx: CanvasRenderingContext2D, g: PlotGeometry) => void;
  /** Called (once, after the frame) when drawing throws: the plot draws nothing more and the owner can show something else (a table). */
  onError?: () => void;
};


export function FishPlot(props: FishPlotProps) {
  const state = props.state;
  const width = signal(600);
  const plotH = () => props.height ?? 200;
  const ticks = computed(() => props.ticks());
  const gutter = computed(() => (props.small ? 0 : yGutter(ticks().map(props.tickLabel))));
  const geo = computed<PlotGeometry>(() => {
    const t = ticks();
    const d = props.domain?.();
    const min = d ? d.min : Math.min(0, t[0] ?? 0);
    const top = d ? d.max : t[t.length - 1] || 1;
    const max = top > min ? top : min + 1;
    const count = props.count();
    const w = Math.max(40, width() - gutter());
    const h = plotH();
    return {
      x0: gutter(),
      top: PLOT_TOP,
      width: w,
      height: plotH(),
      baseline: PLOT_TOP + plotH(),
      count,
      slot: w / Math.max(1, count),
      min,
      max,
      y: (v: number) => ((v - min) / (max - min)) * h,
      zero: ((clamp(0, min, max) - min) / (max - min)) * h,
    };
  });

  // The hotspot slides between columns (240ms, the chart's easing) and fades in and out.
  const hotX = createAnimatedValue(0);
  const hotA = createAnimatedValue(0);
  let hotShown = false;
  effect(() => {
    const i = state.hover();
    const g = geo();
    untracked(() => {
      if (i === null) {
        hotShown = false;
        glide(hotA, 0, MOTION.highlight);
        return;
      }
      if (hotShown) glide(hotX, g.slot * i, MOTION.hotspot);
      else hotX.set(g.slot * i);
      hotShown = true;
      glide(hotA, 1, MOTION.highlight);
    });
  });

  // The tooltip: 10px right of the hotspot, flipping left, 8px from the edges; it moves in 220ms.
  const model = computed(() => {
    const i = state.hover();
    return i === null || i >= props.count() ? null : props.tip(i);
  });
  const tipSize = computed(() => tipSizeOf(model()));
  const tipX = createAnimatedValue(0);
  const tipY = createAnimatedValue(0);
  let tipShown = false;
  effect(() => {
    const i = state.hover();
    const g = geo();
    const size = tipSize();
    untracked(() => {
      if (i === null) {
        tipShown = false;
        return;
      }
      const at = tooltipPlacement({
        anchorX: g.x0 + (i + 1) * g.slot,
        leftX: g.x0 + i * g.slot,
        top: g.top + 4,
        width: size.w,
        height: size.h,
        area: { width: width(), height: g.baseline + 8 },
      });
      if (tipShown) {
        glide(tipX, at.left, MOTION.tooltip);
        glide(tipY, at.top, MOTION.tooltip);
      } else {
        tipX.set(at.left);
        tipY.set(at.top);
      }
      tipShown = true;
    });
  });
  cleanup(() => {
    void hotX.stop();
    void hotA.stop();
  });

  const draw = (cx: CanvasRenderingContext2D) => {
    const g = geo();
    const grid = fishColor("fish-grid");
    const base = fishColor("fish-baseline");
    const zeroY = Math.round(g.baseline - g.zero);
    for (const t of ticks()) {
      const y = Math.round(g.baseline - g.y(t));
      if (y === zeroY) continue;
      cx.fillStyle = grid;
      cx.fillRect(g.x0, y, g.width, 1);
    }
    // The baseline is zero, or the bound nearest zero when the axis does not reach it.
    cx.fillStyle = base;
    cx.fillRect(g.x0, zeroY, g.width, 1);
    if (props.hotspot !== false) {
      cx.globalAlpha = hotA;
      cx.fillStyle = fishColor("fish-hover");
      cx.beginPath();
      cx.roundRect(hotAt(g), g.top, g.slot, g.height, 6);
      cx.fill();
      cx.globalAlpha = 1;
    }
    props.marks(cx, g);
  };
  // The hotspot's left edge is an animated value: the slot offset plus the plot's left.
  const hotAt = (g: PlotGeometry) => Animated.add(hotX, g.x0);

  // Only the plot's own height takes the pointer: not the X labels under it.
  const hoverAt = (x: number, y: number) => state.hover.set(plotColumnAt(x, y, geo()));

  const LABEL_W = 56;
  const labelIndices = computed(() => {
    const g = geo();
    if (props.small || isSmallChart(width(), g.height)) return smallLabels(g.count);
    return thinLabels(g.count, labelTarget(props.kind, g.width));
  });
  const xLabelLayout = computed(() => {
    const g = geo();
    const minLeft = g.x0;
    const maxLeft = Math.max(g.x0, g.x0 + g.width - LABEL_W);
    const positioned = labelIndices().map((i) => {
      const ideal = g.x0 + (i + 0.5) * g.slot - LABEL_W / 2;
      const left = Math.max(minLeft, Math.min(maxLeft, ideal));
      const align = ideal < minLeft ? "text-left" : ideal > maxLeft ? "text-right" : "text-center";
      return { i, left, align };
    });
    if (positioned.length <= 2) return positioned;
    const last = positioned[positioned.length - 1]!;
    const out = [positioned[0]!];
    for (let k = 1; k < positioned.length - 1; k++) {
      const cur = positioned[k]!;
      const prev = out[out.length - 1]!;
      if (cur.left >= prev.left + LABEL_W + 4 && cur.left + LABEL_W + 4 <= last.left) out.push(cur);
    }
    if (last.left >= out[out.length - 1]!.left + LABEL_W + 4) out.push(last);
    return out;
  });
  const columns = computed(() => Array.from({ length: geo().count }, (_, i) => i));
  const hasLegend = () => props.legend().length > 1;
  const missingWidth = () => (props.missing?.() ?? 0) * geo().slot;

  return (
    <View class="w-full" style={{ gap: 16 }}>
      <View
        accessible
        testID={props.testID}
        accessibilityLabel={props.summary()}
        ref={(v: ViewRef) => { props.reveal?.bind(v); measured(`desk:fish-plot:${props.testID}`)(v); }}
        class="w-full"
        style={{ height: PLOT_TOP + plotH() + LABEL_ROW }}
        onLayout={(e) => width.set(e.bounds.size.width)}
        onMouseLeave={() => state.hover.set(null)}
        onMouseEnter={props.pointer === "move" ? (e) => hoverAt(e.position.x, e.position.y) : undefined}
        onMouseMove={props.pointer === "move" ? (e) => hoverAt(e.position.x, e.position.y) : undefined}
      >
        <Each of={props.bands?.() ?? []} key={(b) => `${b.from}:${b.to}`}>
          {(b) => (
            <View
              class="absolute items-center"
              style={{
                left: geo().x0 + b().from * geo().slot,
                width: (b().to - b().from + 1) * geo().slot,
                top: geo().top,
                height: geo().height,
                backgroundColor: fishColor("fish-previous"),
                opacity: 0.35,
                pointerEvents: "none",
              }}
            />
          )}
        </Each>
        <Canvas class="absolute" style={{ left: 0, top: 0, width: width(), height: PLOT_TOP + plotH() + 2, pointerEvents: "none" }} draw={guardedDraw(draw, props.onError)} />
        <If when={!props.small}>
          <Each of={ticks()} key={(t) => String(t)}>
            {(t) => (
              <Text
                class="absolute truncate text-right text-description"
                style={{ ...fishText.tick, left: 0, width: Math.max(0, gutter() - 6), top: geo().baseline - geo().y(t()) - 7 }}
              >
                {props.tickLabel(t())}
              </Text>
            )}
          </Each>
        </If>
        <Each of={xLabelLayout()} key={(entry) => String(entry.i)}>
          {(entry) => (
            <Text
              ref={measured(`desk:fish-xlabel:${props.testID}:${entry().i}`)}
              class={`absolute truncate ${entry().align}`}
              classList={{ "text-title": state.hover() === entry().i, "text-description": state.hover() !== entry().i }}
              style={{
                ...(state.hover() === entry().i ? fishText.tickActive : fishText.tick),
                left: entry().left,
                width: LABEL_W,
                top: geo().baseline + 8,
              }}
            >
              {props.labels()[entry().i] ?? ""}
            </Text>
          )}
        </Each>
        <Each of={props.bands?.() ?? []} key={(b) => `label:${b.from}:${b.to}`}>
          {(b) => (
            <Text
              testID={`${props.testID}-band:${b().from}`}
              class="absolute truncate text-center text-description"
              style={{ ...fishText.tick, left: geo().x0 + b().from * geo().slot, width: (b().to - b().from + 1) * geo().slot, top: geo().top + 4, pointerEvents: "none" }}
            >
              {b().label}
            </Text>
          )}
        </Each>
        <Each of={props.pointer === "move" ? [] : columnGroups(columns())} key="index">{group =>
          <Each of={group()} key={(i) => String(i)}>
            {(i) => (
              <View
                testID={props.rowTestID?.(i())}
                accessibilityLabel={props.rowLabel?.(i())}
                onMouseEnter={() => state.hover.set(i())}
                style={{ position: "absolute", left: geo().x0 + i() * geo().slot, top: geo().top, width: geo().slot, height: geo().height }}
              />
            )}
          </Each>
        }</Each>
        <If when={props.missing && props.missingText && missingWidth() >= 64}>
          <Text
            testID={`${props.testID}-missing`}
            class="absolute text-center text-description"
            style={{ ...fishText.caption, left: geo().x0, width: missingWidth(), top: geo().top + geo().height / 2 - 9, pointerEvents: "none" }}
          >
            {props.missingText}
          </Text>
        </If>
        <If when={model()}>
          {(m) => <TooltipView testID={props.tooltipTestID} model={m} width={tipSize().w} x={tipX} y={tipY} />}
        </If>
      </View>
      <If when={hasLegend()}>
        <Legend
          testID={`${props.testID}-legend`}
          items={props.legend}
          hidden={() => state.hidden()}
          focus={() => state.focus()}
          onFocus={(key) => state.focus.set(key)}
          onToggle={(key) => {
            if (canHide(props.legend().map((item) => item.key), state.hidden(), key)) state.hidden.set(toggleHidden(state.hidden(), key));
          }}
        />
      </If>
    </View>
  );
}
