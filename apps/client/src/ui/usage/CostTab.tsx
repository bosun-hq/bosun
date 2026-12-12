import { computed, signal, Text, View } from "nsh";
import type { LiveUsageHistory } from "../../data/usage-history";
import {
  compact, detailRows, fastModeExtra, grouped, modelsCoverUsage, money, percent, tokenTypes, totals,
  type DetailMode, type Metric, type TokenTypeKey,
} from "../../data/usageModel";
import { tilesFor, type Tile } from "../../data/usageView";
import type { Store } from "../../store";
import { runtimeColor } from "../charts/fish/color";
import { measured } from "../measure";
import { RuntimeMark } from "../ModelPicker";
import { detailColumns } from "./detailColumns";
import { SpeedBreakdown, TypeBreakdown } from "./TokenTypeCard";
import { Seg, SegGroup, usageCompact, usageMainWidth } from "./UsageBar";
import { UsageChart } from "./UsageChart";

const num = { fontVariant: ["tabular-nums"] as ["tabular-nums"] };
const all = { machineId: null, runtime: null };
type Inputs = { store: Store; metric: () => Metric; report: () => LiveUsageHistory };

function summaryData(props: Inputs) {
  const usage = () => props.report().usage;
  const buckets = () => props.report().buckets;
  const priced = () => props.metric() === "cost";
  const sums = computed(() => totals(usage(), all, buckets()));
  const runtimeCount = computed(() => new Set(usage().map(row => row.runtime)).size);
  const tiles = computed(() => tilesFor(props.metric(), props.report(), all));
  const tile = (id: Tile["id"]) => tiles().find(t => t.id === id)!;
  const types = computed(() => tokenTypes(usage(), all, buckets()));
  const partial = computed(() => !modelsCoverUsage(usage(), all, buckets()));
  const extra = computed(() => fastModeExtra(usage(), all, buckets()));
  const count = (key: TokenTypeKey) => {
    const rows = types();
    if (!rows) return "—";
    return compact(rows.find(r => r.key === key)?.tokens ?? 0) + (partial() ? " · 部分" : "");
  };
  const metrics = computed<TileLike[]>(() => [
    priced() ? tile("tokens") : { id: "input", label: "总输入", value: compact(sums().input) },
    { id: "read", label: "缓存读取", value: count("cacheRead") },
    { id: "uncached", label: "未缓存输入", value: count("input") },
    { id: "output", label: "输出", value: compact(sums().output) },
    priced() ? tile("cache-saved") : { id: "write", label: "缓存写入", value: count("cacheWrite") },
  ]);
  return { sums, runtimeCount, tile, types, partial, extra, metrics, headline: () => tiles()[0]! };
}

type TileLike = Omit<Tile, "id"> & { id: string };

function SummaryBand(props: { data: ReturnType<typeof summaryData>; compact: boolean }) {
  const d = props.data;
  const main = d.headline;
  const facts = () => [`${grouped(d.sums().requests)} 次请求`, `${d.runtimeCount()} 个运行时`, main().note].filter(Boolean).join(" · ");
  return (
    <View testID="usage-summary" class="flex-row flex-wrap items-end justify-between gap-x-7 gap-y-4 border-b border-hairline pb-5">
      <View ref={measured("p5:tile-total")} testID={`tile-${main().id}`} class="min-w-[216px] max-w-full gap-1"
        accessible accessibilityLabel={`${main().label}，${main().value}，${facts()}`}>
        <Text class="text-[11.5px] text-description">{main().label}</Text>
        <Text ref={measured("p5:tile-total:val")} class={`line-clamp-1 font-semibold text-title ${props.compact ? "text-[28px] leading-8" : "text-[34px] leading-10"}`}
          style={num} tooltip={main().value}>{main().value}</Text>
        <Text class="text-xs text-description" style={num}>{facts()}</Text>
      </View>
      <View class="max-w-full flex-row flex-wrap gap-x-7 gap-y-3">
        <Each of={d.metrics()} key={t => t.id}>{t =>
          <View testID={`tile-${t().id}`} class="gap-1" tooltip={t().tooltip}>
            <Text class="text-[11.5px] text-description">{t().label}</Text>
            <Text class={`text-[15px] font-semibold ${t().empty ? "text-helper" : "text-title"}`} style={num}>{t().value}</Text>
            <If when={t().note}>
              <Text class={`text-[11px] ${t().noteTone === "success" ? "text-success-fg" : "text-description"}`} style={num}>{t().note}</Text>
            </If>
          </View>
        }</Each>
      </View>
    </View>
  );
}

type Group = DetailMode | "project";

function DetailTable(props: Inputs) {
  const l = props.store.limits;
  const project = signal(false);
  const mode = (): Group => project() ? "project" : l.usageDetail();
  const modes: Group[] = ["model", "project", "machine", "day"];
  const select = (m: Group) => {
    project.set(m === "project");
    if (m !== "project") l.usageDetail.set(m);
  };
  const label = (m: Group) => m === "model" ? "模型" : m === "project" ? "项目" : m === "machine" ? "机器" : l.usageRange() === "24h" ? "小时" : "天";
  const rows = computed(() => detailRows(props.report().usage, all, l.usageDetail(), props.metric(), id => props.store.machineLabel(id)));
  const priced = () => props.metric() === "cost";
  const columns = () => detailColumns(usageMainWidth(props.store), usageCompact(props.store), priced());
  const head = "text-[11.5px] text-description";
  const rowClass = () => columns().wrap ? "gap-1.5" : "flex-row items-center";
  const figures = () => `flex-row items-center justify-end ${columns().wrap ? "flex-wrap" : "shrink-0"}`;
  return (
    <View testID="usage-detail" class="gap-3">
      <View class="flex-row flex-wrap items-center justify-between gap-2">
        <Text class="text-[13.5px] font-medium text-title">明细</Text>
        <SegGroup label="明细分组">
          <Each of={modes} key={m => m}>
            {m => <Seg testID={`usage-detail:${m()}`} label={label(m())} on={mode() === m()} onPress={() => select(m())} />}
          </Each>
        </SegGroup>
      </View>
      <If when={!project()} else={
        <Text testID="usage-detail:project-note" class="border-t border-hairline py-3 text-[13px] text-description">
          为保护隐私，用量报告不包含项目名称，无法按项目汇总。
        </Text>
      }>
        <View ref={measured("usage-detail:table")}>
          <View class={`${rowClass()} pb-2`}>
            <View class={`flex-row items-center ${columns().wrap ? "" : "min-w-0 flex-1"}`}>
              <Text class={head} style={{ width: columns().rank }}>#</Text>
              <Text class={head}>{label(mode())}</Text>
            </View>
            <View class={figures()}>
              <If when={priced()}><Text class={`text-right ${head}`} style={{ width: columns().cost }}>费用</Text></If>
              <Text class={`text-right ${head}`} style={{ width: columns().share }}>占比</Text>
              <Text class={`text-right ${head}`} style={{ width: columns().token }}>token</Text>
            </View>
          </View>
          <If when={!rows().length}>
            <Text testID="usage-detail:empty" class="border-t border-hairline py-3 text-[13px] text-description">暂无数据</Text>
          </If>
          <Each of={rows()} key={r => r.key}>{(r, i) =>
            <View testID={`usage-detail:row:${r().key}`} class={`${rowClass()} border-t border-hairline py-2.5 hover:bg-fill-weak`}>
              <View class={`flex-row items-center ${columns().wrap ? "" : "min-w-0 flex-1"}`}>
                <Text class="text-xs text-helper" style={{ width: columns().rank, ...num }}>{i() + 1}</Text>
                <View accessible ref={measured(`usage-detail:name:${r().key}`)} class="min-w-0 flex-1 gap-1.5 pr-3"
                  accessibilityLabel={`${r().label}，${r().runtimes.join("、")}`} tooltip={`${r().label} · ${r().runtimes.join("、")}`}>
                  <View class="flex-row items-center gap-1.5">
                    <Each of={r().runtimes} key={rt => rt}>{rt => <RuntimeMark runtime={rt()} />}</Each>
                    <Text class="min-w-0 flex-1 truncate text-[13px] text-title">{r().label}</Text>
                  </View>
                  <If when={l.usageDetail() === "model" && (r().share ?? 0) > 0}>
                    <View class="max-w-[220px]">
                      <View testID={`usage-detail:share:${r().key}`} class="h-0.5 min-w-[2px] rounded-full"
                        style={{ width: `${(r().share ?? 0) * 100}%`, backgroundColor: runtimeColor(r().runtimes[0]!) }} />
                    </View>
                  </If>
                </View>
              </View>
              <View class={figures()}>
                <If when={priced()}>
                  <View class="items-end" style={{ width: columns().cost }}>
                    <View ref={measured(`usage-detail:cost:${r().key}`)}>
                      <Text class={`text-right text-[13px] ${r().cost === null ? "text-description" : "font-semibold text-title"}`} style={num}>
                        {r().cost === null ? "未定价" : money(r().cost!) + (r().unpriced ? " · 部分" : "")}
                      </Text>
                    </View>
                  </View>
                </If>
                <Text class="text-right text-[13px] text-description" style={{ width: columns().share, ...num }}>{r().share === null ? "—" : percent(r().share!)}</Text>
                <Text class="text-right text-[13px] text-subtitle" style={{ width: columns().token, ...num }}>{compact(r().tokens)}</Text>
              </View>
            </View>
          }</Each>
        </View>
      </If>
    </View>
  );
}

export function CostTab(props: Inputs) {
  const d = summaryData(props);
  const compact = () => usageCompact(props.store);
  const split = () => props.metric() === "cost" && !compact();
  return (
    <View testID={`usage-${props.metric()}`} class="gap-7">
      <SummaryBand data={d} compact={compact()} />
      <UsageChart store={props.store} report={props.report} metric={props.metric} />
      <View class={split() ? "flex-row gap-9" : "gap-6"}>
        <View class={split() ? "min-w-0 flex-1" : ""}>
          <TypeBreakdown metric={props.metric} rows={d.types} partial={d.partial} />
        </View>
        <If when={props.metric() === "cost"}>
          <View class={split() ? "min-w-0 flex-1" : ""}>
            <SpeedBreakdown total={d.sums().cost} extra={d.extra()} tile={d.tile("fast-extra")} />
          </View>
        </If>
      </View>
      <DetailTable store={props.store} report={props.report} metric={props.metric} />
    </View>
  );
}
