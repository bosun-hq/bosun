import { computed, signal, Text, token, View } from "nsh";
import { compact, grouped, money, type Metric, type TokenTypeRow } from "../../data/usageModel";
import { TOKEN_TYPE_LABELS, type Tile } from "../../data/usageView";
import { tooltipShadow } from "../charts/fish/style";

const num = { fontVariant: ["tabular-nums"] as ["tabular-nums"] };
const heading = "text-[13.5px] font-medium text-title";
const palette = ["title", "subtitle", "description", "helper"] as const;
type Part = { id: string; label: string; value: string; amount: number; note?: string; tip?: string };

function Strip(props: { parts: () => Part[]; types?: boolean }) {
  const hover = signal<string | null>(null);
  const current = () => props.parts().find(p => p.id === hover());
  const color = (part: Part) => token(palette[props.parts().findIndex(p => p.id === part.id)] ?? "helper");
  const visible = computed(() => props.parts().filter(p => p.amount > 0));
  const total = computed(() => visible().reduce((sum, part) => sum + part.amount, 0));
  return (
    <View testID={props.types ? "token-type-rows" : "speed-rows"} class="relative gap-3" onMouseLeave={() => hover.set(null)}>
      <If when={visible().length > 0}>
        <View class="h-1.5 flex-row gap-0.5 overflow-hidden rounded-full">
          <Each of={visible()} key={p => p.id}>{p =>
            <View testID={`strip:${p().id}`} onMouseEnter={() => hover.set(p().id)}
              style={{ backgroundColor: color(p()), flexGrow: 100 * p().amount / total(), flexBasis: 0 }} />
          }</Each>
        </View>
      </If>
      <View class="flex-row flex-wrap gap-x-5 gap-y-2">
        <Each of={props.parts()} key={p => p.id}>{p =>
          <View testID={p().id} class="flex-row flex-wrap items-center gap-1.5" onMouseEnter={() => hover.set(p().id)}>
            <View class="h-2 w-2 rounded-[2px]" style={{ backgroundColor: color(p()) }} />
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
  const parts = computed(() => (props.rows() ?? []).map(row => {
    const label = TOKEN_TYPE_LABELS[row.key];
    const cost = row.cost === null ? "—" : money(row.cost) + (row.partial ? " · 部分" : "");
    return {
      id: `token-type:${row.key}`, label,
      value: priced() ? cost : compact(row.tokens),
      amount: priced() ? row.cost ?? 0 : row.tokens,
      note: priced() ? `${compact(row.tokens)} token` : undefined,
      tip: [label, `${grouped(row.tokens)} token`, priced() && cost].filter(Boolean).join(" · "),
    };
  }).sort((a, b) => b.amount - a.amount));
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
      { id: "speed-other", label: "其余费用", value: money(rest), amount: rest, tip: "总费用减去已记录的快速模式溢价。" },
      { id: "tile-fast-extra", label: "快速模式额外花费", value: props.tile.value, amount: props.extra, tip: props.tile.tooltip },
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
