// 按 token 类型 (Usage-Cost, cost view only) on Fish Charts (#674): the board's rows (type, token, cost) with a thin
// bar under the type, drawn on one canvas in the single-series ink on the grid track. The bars grow from zero once
// about 20% of the card is in view (at once with reduced motion), the pointer's row takes the hotspot and the Fish
// tooltip while the other bars dim, like `HBarChart`'s rows; they share its tokens, geometry and motion.
import { Animated, Canvas, cleanup, computed, createAnimatedValue, effect, reduceMotion, signal, Text, untracked, View } from "nsh";
import type { AnimatedValue, CanvasRenderingContext2D, ViewRef } from "nsh";
import type { TokenTypeLine } from "../../data/usageView";
import { FishCard } from "../charts/fish/Card";
import { glide } from "../charts/fish/FishPlot";
import { barDelay, MOTION } from "../charts/fish/motion";
import { guardedDraw } from "../charts/fish/guard";
import { createReveal } from "../charts/fish/reveal";
import { segmentOpacity, tooltipPlacement } from "../charts/fish/geometry";
import { SINGLE_TOKEN } from "../charts/fish/palette";
import { fishColor } from "../charts/fish/style";
import { TooltipView, tipSizeOf, type TipModel } from "../charts/fish/Tooltip";

const ROW = 52;
const BAR = 4;
/** Where the bar sits in its row: under the type's name. */
const BAR_Y = 34;
const TOKEN_W = 84;
const COST_W = 132;
const num = { fontVariant: ["tabular-nums"] as ["tabular-nums"] };

function Rows(props: { lines: () => TokenTypeLine[] }) {
  const reveal = createReveal();
  const width = signal(600);
  const hover = signal<number | null>(null);
  const lines = () => props.lines();
  const height = computed(() => lines().length * ROW);
  // The type column's bar track: the card less the token and cost columns and the gap before them.
  const track = computed(() => Math.max(10, width() - TOKEN_W - COST_W - 16));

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
    const keys = new Set<string>(lines().map((r) => r.key));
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
      const n = lines().length;
      for (const [key, node] of progress) {
        const i = lines().findIndex((r) => r.key === key);
        if (reduceMotion()) node.set(1);
        else void node.timing(1, { duration: MOTION.barGrow, easing: MOTION.easing, delay: barDelay(Math.max(0, i), n) });
      }
    });
  });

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
      if (hotShown) glide(hotY, i * ROW, MOTION.hotspot);
      else hotY.set(i * ROW);
      hotShown = true;
      glide(hotA, 1, MOTION.highlight);
    });
  });

  const model = computed<TipModel | null>(() => {
    const i = hover();
    const r = i === null ? undefined : lines()[i];
    if (!r) return null;
    return { title: r.label, main: r.cost, rows: [{ key: "tokens", label: "token", value: r.tokens, token: SINGLE_TOKEN }] };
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
      const r = i === null ? undefined : lines()[i];
      if (!r) {
        tipShown = false;
        return;
      }
      const at = tooltipPlacement({
        anchorX: track() * r.bar + 6, leftX: 0, top: i! * ROW + (ROW - size.h) / 2,
        width: size.w, height: size.h, area: { width: w, height: h },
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
    cx.roundRect(-8, hotY, width() + 16, ROW, 8);
    cx.fill();
    cx.globalAlpha = 1;
    const trackColor = fishColor("fish-grid");
    const ink = fishColor(SINGLE_TOKEN);
    lines().forEach((r, i) => {
      const y = i * ROW + BAR_Y;
      cx.fillStyle = trackColor;
      cx.beginPath();
      cx.roundRect(0, y, track(), BAR, BAR / 2);
      cx.fill();
      const length = track() * r.bar;
      if (!(length > 0)) return;
      cx.globalAlpha = alphaOf(r.key, i);
      cx.fillStyle = ink;
      cx.beginPath();
      cx.roundRect(0, y, Animated.multiply(progressOf(r.key), Math.max(BAR, length)), BAR, BAR / 2);
      cx.fill();
      cx.globalAlpha = 1;
    });
  };

  const hoverAt = (y: number) => hover.set(y >= 0 && y < height() ? Math.floor(y / ROW) : null);
  return (
    <View
      testID="token-type-rows"
      ref={(v: ViewRef) => reveal.bind(v)}
      class="w-full"
      style={{ height: height() }}
      onLayout={(e) => width.set(e.bounds.size.width)}
      onMouseEnter={(e) => hoverAt(e.position.y)}
      onMouseMove={(e) => hoverAt(e.position.y)}
      onMouseLeave={() => hover.set(null)}
    >
      <Canvas class="absolute" style={{ left: 0, top: 0, width: width(), height: height(), pointerEvents: "none" }} draw={guardedDraw(draw)} />
      <Each of={lines()} key={(r) => r.key}>
        {(line, i) => (
          <View
            testID={`token-type:${line().key}`}
            class="absolute flex-row border-t border-hairline"
            style={{ left: 0, right: 0, top: i() * ROW, height: ROW, pointerEvents: "none" }}
          >
            <View class="min-w-0 flex-1 pr-4 pt-2.5"><Text class="truncate text-sm text-title">{line().label}</Text></View>
            <View class="shrink-0 items-end justify-center" style={{ width: TOKEN_W }}>
              <Text class="text-right text-sm text-subtitle" style={num}>{line().tokens}</Text>
            </View>
            <View class="shrink-0 items-end justify-center" style={{ width: COST_W }}>
              <Text class={`text-right text-sm ${line().costMuted ? "text-description" : "font-semibold text-title"}`} style={num}>{line().cost}</Text>
              <If when={line().partial}><Text class="text-xs text-description">部分</Text></If>
            </View>
          </View>
        )}
      </Each>
      <If when={model()}>
        {(m) => <TooltipView testID="token-type-tooltip" model={m} width={tipSize().w} x={tipX} y={tipY} />}
      </If>
    </View>
  );
}

const ESTIMATE = "按标准 API 价格估算。未定价模型的 token 不计入费用，未按模型报告的用量不计入。";

/** The card: its board columns, then the rows, or 暂无数据 when no model breakdown covers the selection. `partial`:
 * the breakdown leaves some of the selected usage out, so the card says it counts only what the models reported. */
export function TokenTypeCard(props: { lines: () => TokenTypeLine[] | null; partial: () => boolean }) {
  const head = "h-9 justify-center";
  return (
    <FishCard testID="by-token-type" title="按 token 类型" caption={props.lines() && props.partial() ? "仅含按模型统计的用量" : undefined}
      tooltip={ESTIMATE} class="min-w-[280px] flex-1">
      <View class="flex-row items-center">
        <View class={`min-w-0 flex-1 ${head}`}><Text class="text-sm font-medium text-description">类型</Text></View>
        <View class={`shrink-0 items-end ${head}`} style={{ width: TOKEN_W }}><Text class="text-sm font-medium text-description">token</Text></View>
        <View class={`shrink-0 items-end ${head}`} style={{ width: COST_W }}><Text class="text-sm font-medium text-description">费用</Text></View>
      </View>
      <If when={props.lines()} else={
        <View class="h-[45px] justify-center border-t border-hairline"><Text class="text-sm text-description">暂无数据</Text></View>
      }>
        {(lines) => <Rows lines={lines} />}
      </If>
    </FishCard>
  );
}
