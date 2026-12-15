// The phone and desktop share one scoped report, the same chart preference and price rules.
import { computed, Text, View } from "nsh";
import { usageHistory, type LiveUsageHistory } from "../../data/usage-history";
import {
  cacheSavings, compact, detailRows, modelsCoverUsage, money, percent, tokenTypes, totals,
  type DetailMode, type Metric, type TokenTypeKey,
} from "../../data/usageModel";
import { runtimeColor } from "../charts/fish/color";
import { RuntimeLogo } from "../RuntimeLogo";
import { RatioStrip, tokenSegments } from "../usage/TokenTypeCard";
import { segmentGlide, segmentLabel } from "../segments";
import { UsageChart } from "../usage/UsageChart";
import { runtimeReadingSections } from "../usage/RuntimeUsageReadings";
import type { MobileEnv } from "./env";
import { TOUCH } from "./kit";
import { touch } from "./touch";
import { readAs, reportNotes, summaryOf } from "./usageCostModel";

const num = { fontVariant: ["tabular-nums"] as ["tabular-nums"] };
const all = { machineId: null, runtime: null };
const heading = "text-[13px] font-medium text-title";
const typeLabels: Record<TokenTypeKey, string> = { input: "输入", cacheRead: "缓存读", cacheWrite: "缓存写", output: "输出" };
const shortMoney = (n: number) => {
  const amount = Math.abs(n);
  return (n < 0 ? "−" : "") + (amount >= 1000 ? `US$${compact(amount)}` : money(amount));
};

type BodyProps = { env: MobileEnv; report: () => LiveUsageHistory; metric: () => Metric };

/** 34pt visible track, 44pt hit areas. */
export function HitSegmented(props: { items: readonly string[]; selected: number; onChange: (index: number) => void; label: string; testID: string }) {
  const glide = segmentGlide(7, true);
  return (
    <View role="radiogroup" accessibilityLabel={props.label} testID={props.testID} class="relative" style={{ height: TOUCH }}>
      <View class={`absolute left-0 right-0 h-[34px] ${glide.railClass}`} style={{ top: 5 }} />
      <View class="relative flex-row gap-0.5 px-0.5">
        <View class={glide.thumbClass} style={glide.style()} />
        <Each of={props.items}>{(title, i) => {
          const on = () => props.selected === i();
          const binding = glide.item(on);
          const id = `${props.testID}:${i()}`;
          return (
            <View {...binding} ref={touch(id)} role="radio" testID={id} accessibilityLabel={title()} accessibilityState={{ checked: on() }}
              onPress={() => props.onChange(i())} class="flex-1 justify-center" style={{ height: TOUCH, minWidth: TOUCH }}>
              <View class="h-[30px] items-center justify-center">
                <Text class={`text-[13px] ${segmentLabel(on())}`}>{title()}</Text>
              </View>
            </View>
          );
        }}</Each>
      </View>
    </View>
  );
}

function Breakdown(props: BodyProps) {
  const summary = computed(() => summaryOf(props.report(), all, props.metric()));
  const total = computed(() => totals(props.report().usage, all, props.report().buckets));
  const counts = computed(() => tokenTypes(props.report().usage, all, props.report().buckets));
  const covered = () => modelsCoverUsage(props.report().usage, all, props.report().buckets);
  const stats = computed(() => {
    const read = counts()?.find(item => item.key === "cacheRead");
    const saved = cacheSavings(props.report().usage, all, props.report().buckets);
    return [
      { label: "缓存读取", value: read || covered() ? compact(read?.tokens ?? 0) : "—" },
      { label: "输出", value: compact(total().output) },
      props.metric() === "cost"
        ? { label: "缓存节省", value: saved === null ? "—" : shortMoney(saved) }
        : { label: "请求", value: compact(total().requests) },
    ];
  });
  const parts = computed(() => {
    const byCost = props.metric() === "cost";
    return tokenSegments(counts()).map(item => {
      const amount = byCost ? item.cost : item.tokens;
      const value = amount === null ? "未定价" : byCost ? shortMoney(amount) : compact(amount);
      return { id: item.key, label: typeLabels[item.key], color: item.color, amount: amount ?? 0, value, partial: byCost && item.partial };
    });
  });
  const subtitle = () => [
    summary().note,
    props.metric() === "cost" && `${compact(total().requests)} 次请求`,
    `${new Set(props.report().usage.map(r => r.runtime)).size} 个运行时`,
  ].filter(Boolean).join(" · ");
  return (
    <>
      <View testID="usage-total" class="gap-3 border-b border-hairline pb-3.5 pt-1">
        <View accessible accessibilityLabel={readAs(summary().label, summary().value, subtitle())} class="gap-0.5">
          <View testID="usage-total-value">
            <Text class="text-[32px] font-semibold leading-9 text-title" style={num}>{summary().value}</Text>
          </View>
          <Text class="text-xs leading-4 text-description" style={num}>{subtitle()}</Text>
        </View>
        <View testID="usage-stats" class="flex-row gap-2">
          <Each of={stats()} key={stat => stat.label}>{stat =>
            <View accessible accessibilityLabel={readAs(stat().label, stat().value)} class="min-w-0 flex-1 gap-0.5">
              <Text class="text-[11.5px] text-description">{stat().label}</Text>
              <Text class="text-[14px] font-semibold text-title" style={num}>{stat().value}</Text>
            </View>
          }</Each>
        </View>
      </View>
      <UsageChart report={props.report} metric={props.metric} store={props.env.store} mobile />
      <If when={parts().length > 0}>
        <View testID="usage-types" class="gap-1.5">
          <Text role="header" class={heading}>按类型分布</Text>
          <RatioStrip segments={parts} />
          <View class="flex-row flex-wrap gap-x-3 gap-y-1.5">
            <Each of={parts()} key={item => item.id}>{item =>
              <View class="flex-row items-center gap-1">
                <View class="h-1.5 w-1.5 rounded-[3px]" style={{ backgroundColor: item().color }} />
                <Text class="text-[11.5px] text-description">{item().label}</Text>
                <Text class="text-[11.5px] font-medium text-title" style={num}>{item().value}</Text>
              </View>
            }</Each>
          </View>
          <If when={!covered() || parts().some(item => item.partial)}>
            <Text class="text-xs text-description">部分请求缺少明细，分布仅统计有记录的部分。</Text>
          </If>
        </View>
      </If>
    </>
  );
}

function Details(props: BodyProps) {
  const { store } = props.env;
  const limits = store.limits;
  const hasModels = () => props.report().usage.some(r => r.models?.length);
  const modes = (): DetailMode[] => hasModels() ? ["model", "machine", "day"] : ["machine", "day"];
  const labels = () => ({ model: "模型", machine: "机器", day: limits.usageRange() === "24h" ? "小时" : "天" });
  const mode = () => !hasModels() && limits.usageDetail() === "model" ? "machine" : limits.usageDetail();
  const detail = computed(() => detailRows(props.report().usage, all, mode(), props.metric(), id => store.machineLabel(id)));
  return (
    <View testID="usage-detail">
      <View class="flex-row items-center justify-between gap-2">
        <Text role="header" class={heading}>{mode() === "model" ? "模型排行" : "明细"}</Text>
        <View style={{ width: modes().length * 56 }}>
          <HitSegmented testID="usage-detail-mode" label="明细分组" items={modes().map(id => labels()[id])}
            selected={modes().indexOf(mode())} onChange={i => limits.usageDetail.set(modes()[i]!)} />
        </View>
      </View>
      <Each of={detail()} key={row => row.key}>{(row, i) => {
        const amount = () => props.metric() === "tokens" ? compact(row().tokens) :
          row().cost == null ? "未定价" : shortMoney(row().cost!) + (row().unpriced ? " · 部分" : "");
        const share = () => row().share == null ? "" : percent(row().share!);
        return (
          <View accessible accessibilityLabel={readAs(row().label, amount(), share(), row().runtimes.join("、"))}
            testID={`usage-detail:row:${row().key}`} class="flex-row items-center gap-2.5 py-[9px]" classList={{ "border-t border-hairline": i() > 0 }}>
            <View class="min-w-0 flex-1 gap-1">
              <View class="flex-row items-center gap-1.5">
                <If when={mode() === "model"}><Text class="text-[13px] text-description" style={num}>{i() + 1}</Text></If>
                <If when={row().runtimes.length === 1}><RuntimeLogo runtime={row().runtimes[0]!} size={14} /></If>
                <Text class="min-w-0 flex-1 text-[13px] text-title" style={num}>{row().label}</Text>
              </View>
              <If when={(row().share ?? 0) > 0}>
                <View class="h-0.5 rounded-[2px]" style={{ width: `${(row().share ?? 0) * 100}%`,
                  backgroundColor: runtimeColor(row().runtimes[0] ?? "") }} />
              </If>
            </View>
            <View class="shrink-0 items-end gap-0.5">
              <Text class="text-[13px] font-semibold text-title" style={num}>{amount()}</Text>
              <If when={mode() !== "model"}><Text class="text-xs text-description" style={num}>{share()}</Text></If>
            </View>
          </View>
        );
      }}</Each>
      <If when={!detail().length}><Text testID="usage-detail:empty" class="py-3 text-sm text-description">暂无数据</Text></If>
    </View>
  );
}

export function UsageCost(props: { env: MobileEnv; metric: () => Metric }) {
  const { store } = props.env;
  const l = store.limits;
  const readings = runtimeReadingSections(store);
  const history = computed(() => {
    if (!store.usageConsent.canReadUsage()) return null;
    l.usageStamp();
    l.now();
    return usageHistory(store.usageConsent.allMachinesForUsage(), { machineId: l.usageMachine(), runtime: l.usageRuntime(), account: l.usageAccount() }, l.source.now(), l.usageRange());
  });
  return (
    <View testID={`usage-${props.metric()}`} class="gap-3.5">
      <If when={history()?.usage.length ? history() : null} else={
        <Text testID={history() ? "usage-history-empty" : "usage-history-unavailable"} class="py-5 text-center text-sm text-description">
          {readings().length ? "暂无历史数据" : "暂无数据"}
        </Text>
      }>{report => <>
        <Breakdown env={props.env} report={report} metric={props.metric} />
        <Details env={props.env} report={report} metric={props.metric} />
      </>}</If>
      <Each of={history() ? reportNotes(history()!) : []}>{note =>
        <Text testID="usage-note" class="text-xs leading-4 text-description">{note()}</Text>
      }</Each>
      <If when={props.metric() === "tokens"}>
        <Each of={readings()} key={section => section.runtime}>{section =>
          <View testID={`usage-readings:${section().runtime}`} class="gap-2 py-2">
            <View class="flex-row items-center gap-1.5">
              <If when={section().runtime !== "所有运行时"}><RuntimeLogo runtime={section().runtime} size={16} /></If>
              <Text role="header" class="min-w-0 flex-1 text-sm font-medium text-title">{section().runtime}</Text>
              <Text class="text-xs text-description">来源单独上报</Text>
            </View>
            <Each of={section().blocks}>{block =>
              <View class="gap-1.5 border-b border-hairline py-2">
                <If when={block().title}><Text class={heading}>{block().title}</Text></If>
                <Each of={block().lines}>{line =>
                  <View class="flex-row flex-wrap items-baseline justify-between gap-1.5">
                    <Text class="text-[13px] text-subtitle">{line().label}</Text>
                    <Text class="text-[13px] font-medium text-title" style={num} accessibilityLabel={line().exact}>{line().value}</Text>
                  </View>
                }</Each>
                <If when={block().updated}><Text class="text-xs text-description" style={num}>{block().updated}</Text></If>
              </View>
            }</Each>
          </View>
        }</Each>
      </If>
    </View>
  );
}
