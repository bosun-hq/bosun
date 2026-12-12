import { Animated, computed, createAnimatedValue, signal, Text, token, View } from "nsh";
import { compact, grouped, money, type Metric, type TokenTypeKey, type TokenTypeRow } from "../../data/usageModel";
import { TOKEN_TYPE_LABELS, type Tile } from "../../data/usageView";
import { followValue } from "../motion";
import { tooltipShadow } from "../charts/fish/style";

const num = { fontVariant: ["tabular-nums"] as ["tabular-nums"] };
const heading = "text-[13.5px] font-medium text-title";
type Segment = { id: string; amount: number; color: string };
type Part = Segment & { label: string; value: string; note?: string; tip?: string };

// A type keeps its place and tone across both metrics, even when its rank
// changes or a different runtime reports fewer types.
const tones = {
  output: "title", input: "subtitle", cacheRead: "description", cacheWrite: "helper",
} as const satisfies Record<TokenTypeKey, string>;
const order = Object.keys(tones) as TokenTypeKey[];
export function tokenSegments(rows: TokenTypeRow[] | null) {
  return order.flatMap(key => {
    const row = rows?.find(r => r.key === key);
    return row ? [{ ...row, color: token(tones[key]) }] : [];
  });
}

/** Keep the track and the 2pt gutters fixed. Only the native transforms of its
 * segments change. A layout resize updates one shared multiplier synchronously. */
export function RatioStrip(props: { segments: () => Segment[]; onHover?: (id: string) => void }) {
  const width = createAnimatedValue(0);
  const slices = computed(() => {
    const parts = props.segments().filter(p => p.amount > 0);
    const total = parts.reduce((sum, p) => sum + p.amount, 0);
    let offset = 0;
    return parts.map((p, slot) => {
      const share = p.amount / total;
      const slice = { ...p, slot, offset, share };
      offset += share;
      return slice;
    });
  });
  return (
    <If when={slices().length > 0}>
      <View class="h-1.5 overflow-hidden rounded-full">
        <View class="relative flex-1" style={{ marginRight: 2 * (slices().length - 1) }}
          onLayout={e => width.set(e.bounds.size.width)}>
          <Each of={slices()} key={p => p.id}>{slice => {
            const start = followValue(() => slice().offset, 240);
            const scaleX = followValue(() => slice().share, 240);
            const gutter = followValue(() => slice().slot * 2, 240);
            const translateX = Animated.add(Animated.multiply(width, start), gutter);
            return <View class="absolute inset-0" testID={`strip:${slice().id}`}
              onMouseEnter={() => props.onHover?.(slice().id)}
              style={{ backgroundColor: slice().color, transformOrigin: "left center", transform: [{ translateX }, { scaleX }] }} />;
          }}</Each>
        </View>
      </View>
    </If>
  );
}

function Strip(props: { parts: () => Part[]; types?: boolean }) {
  const hover = signal<string | null>(null);
  const current = () => props.parts().find(p => p.id === hover());
  return (
    <View testID={props.types ? "token-type-rows" : "speed-rows"} class="relative gap-3" onMouseLeave={() => hover.set(null)}>
      <RatioStrip segments={props.parts} onHover={id => hover.set(id)} />
      <View class="flex-row flex-wrap gap-x-5 gap-y-2">
        <Each of={props.parts()} key={p => p.id}>{p =>
          <View testID={p().id} class="flex-row flex-wrap items-center gap-1.5" onMouseEnter={() => hover.set(p().id)}>
            <View class="h-2 w-2 rounded-[2px]" style={{ backgroundColor: p().color }} />
            <Text class="text-xs text-description">{p().label}</Text>
            <Text class="text-xs font-medium text-title" style={num}>{p().value}</Text>
            <If when={p().note}><Text class="text-[11px] text-description" style={num}>{p().note}</Text></If>
          </View>
        }</Each>
      </View>
      <If when={current()?.tip}>{tip =>
        <View testID={props.types ? "token-type-tooltip" : "speed-tooltip"} class="absolute left-0 max-w-full rounded-[10px] bg-popover px-3 py-2"
          style={{ bottom: "100%", boxShadow: tooltipShadow(), pointerEvents: "none" }}>
          <Text class="text-xs text-title" style={num}>{tip()}</Text>
        </View>
      }</If>
    </View>
  );
}

export function TypeBreakdown(props: { rows: () => TokenTypeRow[] | null; partial: () => boolean; metric: () => Metric }) {
  const priced = () => props.metric() === "cost";
  const parts = computed(() => tokenSegments(props.rows()).map(row => {
    const label = TOKEN_TYPE_LABELS[row.key];
    const cost = row.cost === null ? "—" : money(row.cost) + (row.partial ? " · 部分" : "");
    return {
      id: `token-type:${row.key}`, color: row.color, label,
      value: priced() ? cost : compact(row.tokens),
      amount: priced() ? row.cost ?? 0 : row.tokens,
      note: priced() ? `${compact(row.tokens)} token` : undefined,
      tip: [label, `${grouped(row.tokens)} token`, priced() && cost].filter(Boolean).join(" · "),
    };
  }));
  return (
    <View testID="by-token-type" class="gap-3">
      <Text class={heading}>{priced() ? "按类型统计的费用" : "按类型统计的 token"}</Text>
      <If when={parts().length > 0} else={<Text class="text-xs text-description">暂无数据</Text>}>
        <Strip parts={parts} types />
        <If when={props.partial()}><Text class="text-xs text-description">仅含有模型明细的用量。</Text></If>
      </If>
    </View>
  );
}

// costUsd already includes all reported premiums. The residual is not a standard-speed
// subtotal: it may include both unknown speeds and the base cost of fast requests.
export function SpeedBreakdown(props: { total: number; extra: number | null; tile: Tile }) {
  const parts = computed(() => {
    if (props.extra === null) return [];
    const rest = Math.max(0, props.total - props.extra);
    return [
      { id: "speed-other", color: token("title"), label: "其余费用", value: money(rest), amount: rest, tip: "总费用减去已记录的快速模式溢价。" },
      { id: "tile-fast-extra", color: token("subtitle"), label: "快速模式额外花费", value: props.tile.value, amount: props.extra, tip: props.tile.tooltip },
    ];
  });
  return (
    <View testID="by-speed" class="gap-3">
      <Text class={heading}>按速度统计的费用</Text>
      <If when={props.extra !== null} else={
        <View testID="tile-fast-extra" class="flex-row flex-wrap gap-2" tooltip={props.tile.tooltip}>
          <Text class="text-xs text-description">快速模式额外花费</Text>
          <Text class="text-xs text-description">暂无数据</Text>
        </View>
      }>
        <Strip parts={parts} />
      </If>
    </View>
  );
}
