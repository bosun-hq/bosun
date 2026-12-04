// Fish Charts horizontal bars (#674): a ranking. One series in the single-series ink, a 30px row each, the bar 62% of
// the row (the corner radius 20% of the short side, 1.5 to 10px, only at the end away from zero), the category left, its
// figure (11/500) at the bar's end. No grid and no axis: the figures say it. The pointer's row takes the hotspot and
// the tooltip, the other bars dim to 28%. The bars grow from zero in 700ms, 22ms apart, once about 20% of the chart is in view.
import { Animated, Canvas, cleanup, computed, createAnimatedValue, effect, reduceMotion, signal, Text, untracked, View } from "nsh";
import type { AnimatedValue, CanvasRenderingContext2D, ViewRef } from "nsh";
import { barWidth, HBAR, hbarColumns, hbarDomain, hbarHeight, hbarRadii, hbarRowAt, hbarSpan, segmentOpacity, textWidth, tooltipPlacement } from "./geometry";
import { barDelay, MOTION } from "./motion";
import type { FishToken } from "./palette";
import { createReveal } from "./reveal";
import { glide } from "./FishPlot";
import { guardedDraw } from "./guard";
import { fishColor, fishText } from "./style";
import { TooltipView, tipSizeOf, type TipModel } from "./Tooltip";

export type RankRow = { key: string; label: string; value: number };

export type HBarChartProps = {
  testID: string;
  tooltipTestID?: string;
  rows: () => RankRow[];
  /** A value as the chart reads it: beside its bar and in the tooltip. */
  valueText: (v: number) => string;
  summary: () => string;
  token?: FishToken;
  rowTestID?: (i: number) => string;
  /** Drawing threw (data the checks let through): see `FishPlotProps.onError`. */
  onError?: () => void;
};

export function HBarChart(props: HBarChartProps) {
  const reveal = createReveal();
  const width = signal(600);
  const hover = signal<number | null>(null);
  const rows = () => props.rows();
  const height = computed(() => hbarHeight(rows().length));
  const thickness = barWidth(HBAR.row, "single");
  const domain = computed(() => hbarDomain(rows().map((r) => r.value)));
  const columns = computed(() => {
    const rs = rows();
    const label = Math.max(0, ...rs.map((r) => textWidth(r.label, 12))) + 4;
    // The estimate is for plain text; the figure is 500 weight in tabular digits, so it gets room to spare (it never wraps).
    const value = Math.max(0, ...rs.map((r) => textWidth(props.valueText(r.value), 11))) * 1.3 + 8;
    return { ...hbarColumns(width(), label, value, domain().min < 0), value };
  });
  /** A bar's place: where it starts (at zero), where it ends, how long it is. */
  const spanOf = (value: number) => {
    const c = columns();
    const s = hbarSpan(value, domain(), c.trackWidth);
    const zero = c.trackX + s.zero;
    return { zero, length: s.width, end: value < 0 ? zero - s.width : zero + s.width };
  };

  // One animated value per bar for its growth and one for its opacity, by the row's key.
  const progress = new Map<string, AnimatedValue>();
  const alpha = new Map<string, { node: AnimatedValue; target: number; index: number }>();
  const progressOf = (key: string) => {
    let v = progress.get(key);
    if (!v) progress.set(key, (v = createAnimatedValue(reveal.started() ? 1 : 0)));
    return v;
  };
  const targetOf = (index: number) => segmentOpacity({ column: index, series: 0, hover: hover(), focus: null });
  const alphaOf = (key: string, index: number) => {
    let a = alpha.get(key);
    if (!a) {
      const target = untracked(() => targetOf(index));
      alpha.set(key, (a = { node: createAnimatedValue(target), target, index }));
    }
    a.index = index;
    return a.node;
  };
  effect(() => {
    const keys = new Set(rows().map((r) => r.key));
    untracked(() => {
      for (const key of [...progress.keys()]) if (!keys.has(key)) progress.delete(key);
      for (const key of [...alpha.keys()]) if (!keys.has(key)) alpha.delete(key);
    });
  });
  effect(() => {
    hover();
    for (const a of alpha.values()) {
      const t = targetOf(a.index);
      if (a.target === t) continue;
      a.target = t;
      glide(a.node, t, MOTION.highlight);
    }
  });
  effect(() => {
    if (!reveal.started()) return;
    untracked(() => {
      const n = rows().length;
      for (const [key, node] of progress) {
        const i = rows().findIndex((r) => r.key === key);
        if (reduceMotion()) node.set(1);
        else void node.timing(1, { duration: MOTION.barGrow, easing: MOTION.easing, delay: barDelay(Math.max(0, i), n) });
      }
    });
  });

  // The hotspot slides between rows (240ms) and fades in and out.
  const hotY = createAnimatedValue(0);
  const hotA = createAnimatedValue(0);
  let hotShown = false;
  effect(() => {
    const i = hover();
    untracked(() => {
      if (i === null) {
        hotShown = false;
        glide(hotA, 0, MOTION.highlight);
        return;
      }
      if (hotShown) glide(hotY, i * HBAR.row, MOTION.hotspot);
      else hotY.set(i * HBAR.row);
      hotShown = true;
      glide(hotA, 1, MOTION.highlight);
    });
  });

  // The tooltip: right of the figure, flipping left of the bar, 8px from the edges; it moves in 220ms.
  const model = computed<TipModel | null>(() => {
    const i = hover();
    const r = i === null ? undefined : rows()[i];
    return r ? { title: r.label, main: props.valueText(r.value), rows: [] } : null;
  });
  const tipSize = computed(() => tipSizeOf(model()));
  const tipX = createAnimatedValue(0);
  const tipY = createAnimatedValue(0);
  let tipShown = false;
  effect(() => {
    const i = hover();
    const size = tipSize();
    const w = width();
    const h = height();
    untracked(() => {
      const r = i === null ? undefined : rows()[i];
      if (!r) {
        tipShown = false;
        return;
      }
      const s = spanOf(r.value);
      const lo = Math.min(s.zero, s.end);
      const hi = Math.max(s.zero, s.end);
      const at = tooltipPlacement({
        anchorX: hi + columns().value + 6,
        leftX: lo,
        top: i! * HBAR.row + (HBAR.row - size.h) / 2,
        width: size.w,
        height: size.h,
        area: { width: w, height: h },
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
    void hotY.stop();
    void hotA.stop();
  });

  const draw = (cx: CanvasRenderingContext2D) => {
    cx.globalAlpha = hotA;
    cx.fillStyle = fishColor("fish-hover");
    cx.beginPath();
    cx.roundRect(0, hotY, width(), HBAR.row, 6);
    cx.fill();
    cx.globalAlpha = 1;
    const color = fishColor(props.token ?? "fish-single");
    rows().forEach((r, i) => {
      const s = spanOf(r.value);
      if (!(s.length > 0)) return;
      const negative = r.value < 0;
      const p = progressOf(r.key);
      const a = alphaOf(r.key, i);
      const x = negative ? Animated.add(Animated.multiply(p, -s.length), s.zero) : s.zero;
      cx.globalAlpha = a;
      cx.fillStyle = color;
      cx.beginPath();
      cx.roundRect(x, i * HBAR.row + (HBAR.row - thickness) / 2, Animated.multiply(p, s.length), thickness, hbarRadii(s.length, thickness, negative));
      cx.fill();
      cx.globalAlpha = 1;
    });
  };

  const hoverAt = (y: number) => hover.set(hbarRowAt(y, rows().length));
  const valueAt = (i: number) => rows()[i]?.value ?? 0;
  const keyAt = (i: number) => rows()[i]?.key ?? String(i);
  const indices = computed(() => rows().map((_, i) => i));
  return (
    <View
      accessible
      testID={props.testID}
      accessibilityLabel={props.summary()}
      ref={(v: ViewRef) => reveal.bind(v)}
      class="w-full"
      style={{ height: height() }}
      onLayout={(e) => width.set(e.bounds.size.width)}
      onMouseEnter={(e) => hoverAt(e.position.y)}
      onMouseMove={(e) => hoverAt(e.position.y)}
      onMouseLeave={() => hover.set(null)}
    >
      <Canvas class="absolute" style={{ left: 0, top: 0, width: width(), height: height(), pointerEvents: "none" }} draw={guardedDraw(draw, props.onError)} />
      <Each of={indices()} key={(i) => rows()[i]?.key ?? String(i)}>
        {(i) => (
          <>
            <View
              testID={props.rowTestID?.(i())}
              class="absolute justify-center"
              style={{ left: 0, width: columns().label, top: i() * HBAR.row, height: HBAR.row, pointerEvents: "none" }}
            >
              <Text class="truncate text-subtitle" style={{ ...fishText.legend }}>{rows()[i()]?.label}</Text>
            </View>
            <If when={reveal.started()}>
              <View
                class="absolute justify-center"
                style={{
                  left: valueAt(i()) < 0 ? spanOf(0).zero - 6 - columns().value : spanOf(0).zero + 6,
                  width: columns().value,
                  top: i() * HBAR.row,
                  height: HBAR.row,
                  pointerEvents: "none",
                  // The figure rides the end of its bar while the bar grows.
                  transform: [{ translateX: Animated.multiply(progressOf(keyAt(i())), valueAt(i()) < 0 ? -spanOf(valueAt(i())).length : spanOf(valueAt(i())).length) }],
                }}
              >
                <Text class="text-title" style={{ ...fishText.barValue, textAlign: valueAt(i()) < 0 ? "right" : "left" }}>
                  {props.valueText(valueAt(i()))}
                </Text>
              </View>
            </If>
          </>
        )}
      </Each>
      <If when={model()}>
        {(m) => <TooltipView testID={props.tooltipTestID} model={m} width={tipSize().w} x={tipX} y={tipY} />}
      </If>
    </View>
  );
}
