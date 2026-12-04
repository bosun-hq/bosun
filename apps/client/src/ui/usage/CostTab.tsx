import { computed, Text, View } from "nsh";
import {
  type DayRow,
  type DetailMode,
  isHourKey,
  type Metric,
  perDay,
  rangeText,
  SERIES,
  type UsageFilter,
} from "../../data/usageModel";
import {
  chartSummary, type CostDetailLine, type CostView, fullValue, type RuntimeLine, tipText, type TokenDetailLine,
  type UsageView, usageViewFor,
} from "../../data/usageView";
import type { LiveUsageHistory } from "../../data/usage-history";
import type { Runtime } from "../../data/types";
import type { Store } from "../../store";
import { BarChart, type BarRow } from "../charts/fish/BarChart";
import { FishCard } from "../charts/fish/Card";
import { runtimeToken } from "../charts/fish/runtimes";
import { compactNumber } from "../charts/fish/scale";
import { fishColor } from "../charts/fish/style";
import { measured } from "../measure";

import { detailColumns } from "./detailColumns";
import { TokenTypeCard } from "./TokenTypeCard";
import { Seg, SegGroup, usageCompact, usageMainWidth } from "./UsageBar";

const num = { fontVariant: ["tabular-nums"] as ["tabular-nums"] };

function Tile(props: { label: string; value: string; note?: string; noteTone?: "success"; tooltip?: string; testID: string; empty?: boolean }) {
  return (
    <View ref={measured(`p5:${props.testID}`)} testID={props.testID} tooltip={props.tooltip} class="min-w-[216px] flex-1 gap-1 rounded-[14px] bg-fill-weak p-4">
      <Text class="text-sm text-subtitle">{props.label}</Text>
      <Text ref={measured(`p5:${props.testID}:val`)} class="line-clamp-1 text-[24px] font-semibold leading-8" classList={{ "text-title": !props.empty, "text-helper": !!props.empty }} style={num}>
        {props.value}
      </Text>
      <If when={props.note}>
        <Text class="text-xs leading-4" classList={{ "text-description": !props.noteTone, "text-success-fg": props.noteTone === "success" }}>{props.note}</Text>
      </If>
    </View>
  );
}

function Square(props: { runtime: Runtime | string; testID?: string }) {
  return <View testID={props.testID} class="h-2 w-2 shrink-0 rounded-[2px]" style={{ backgroundColor: fishColor(runtimeToken(props.runtime)) }} />;
}

/** Stacked columns per bucket: a day, or for 24 小时 an hour (Fish Charts: `BarChart`). The column under the
 * pointer is the hit target (its whole height) and gets the sliding hotspot; the tooltip lists every runtime of that
 * bucket in full numbers (tokens only in the token view, `tipText`). A bucket the source has no figures for is left
 * empty and says 暂无数据. */
function DailyChart(props: { rows: () => DayRow[]; metric: () => Metric; runtimes: () => Runtime[] }) {
  const hourly = () => isHourKey(props.rows()[0]?.day ?? "");
  const full = (v: number) => fullValue(props.metric(), v);
  const series = computed(() => props.runtimes().map((runtime) => ({ key: runtime, label: runtime, token: runtimeToken(runtime) })));
  const rows = computed<BarRow[]>(() => props.rows().map((r) => ({
    key: r.day,
    label: r.label,
    title: r.title,
    values: props.runtimes().map((runtime) => r.values[runtime] ?? 0),
    missing: r.missing,
  })));
  const displayed = (r: DayRow, runtime?: Runtime) => tipText(props.metric(), r, runtime);
  const byDay = (key: string) => props.rows().find((r) => r.day === key)!;
  const summary = () => chartSummary(props.metric(), hourly(), props.rows());
  return (
    <BarChart
      testID="usage-chart"
      tooltipTestID="usage-tooltip"
      rows={rows}
      series={series}
      tickLabel={compactNumber}
      valueText={full}
      tipValue={(row, s) => displayed(byDay(row.key), s === null ? undefined : props.runtimes()[s])}
      summary={summary}
      missingText="暂无数据"
      rowTestID={(i) => `usage-col:${i}`}
      rowLabel={(row) => (row.missing ? `${row.title}，暂无数据` : `${row.title}，合计 ${displayed(byDay(row.key))}`)}
    />
  );
}

/** The 按运行时 list: a bar split by runtime, then each runtime with its value and a line of facts (`runtimeLines`). */
function RuntimePanel(props: { lines: () => RuntimeLine[] }) {
  const parts = () => props.lines().filter((s) => s.flex > 0);
  return (
    <View testID="by-runtime" class="gap-4">
      <View class="h-2 flex-row">
        <Each of={parts()} key={(s) => s.key}>
          {(s, i) => (
            <View
              class="h-2"
              classList={{ "rounded-l-full": i() === 0, "rounded-r-full": i() === parts().length - 1 }}
              style={{ backgroundColor: fishColor(runtimeToken(s().key)), flexGrow: s().flex, flexBasis: 0, marginLeft: i() > 0 ? 2 : 0 }}
            />
          )}
        </Each>
      </View>
      <View class="gap-3.5">
        <Each of={props.lines()} key={(s) => s.key}>
          {(s) => (
            <View testID={`by-runtime:${s().key}`} class="gap-0.5">
              <View class="flex-row items-center gap-2">
                <Square runtime={s().key} testID={`by-runtime:${s().key}:dot`} />
                <Text class="min-w-0 flex-1 truncate text-sm font-semibold text-title">{s().label}</Text>
                <Text class="shrink-0 text-sm font-semibold text-title" style={num}>
                  {s().amount}
                </Text>
              </View>
              <Text class="pl-4 text-xs leading-4 text-description" style={num}>{s().facts}</Text>
            </View>
          )}
        </Each>
      </View>
    </View>
  );
}

/** 按速度: the report carries only the observed fast-mode premium (shown in its tile), not the spend or share per
 * speed, so the card draws its board columns with 暂无数据. Cost view only. */
function EmptyBreakdown(props: { testID: string; title: string; first: string; columns: string[] }) {
  return (
    <FishCard testID={props.testID} title={props.title} class="min-w-[260px] flex-1">
      <View class="flex-row items-center">
        <View class="min-w-0 flex-1 h-9 justify-center"><Text class="text-sm font-medium text-description">{props.first}</Text></View>
        <Each of={props.columns}>{(name) => <View class="h-9 w-[96px] shrink-0 items-end justify-center"><Text class="text-sm font-medium text-description">{name()}</Text></View>}</Each>
      </View>
      <View class="h-[45px] justify-center border-t border-hairline"><Text class="text-sm text-description">暂无数据</Text></View>
    </FishCard>
  );
}

const costOf = (r: CostDetailLine | TokenDetailLine): CostDetailLine | null => ("cost" in r ? r : null);

function DetailTable(props: { store: Store; view: () => UsageView; hourly: () => boolean }) {
  const l = props.store.limits;
  const modes: DetailMode[] = ["model", "machine", "day"];
  const label = (mode: DetailMode) => mode === "model" ? "模型" : mode === "machine" ? "机器" : props.hourly() ? "小时" : "天";
  const mode = l.usageDetail;
  const rows = (): (CostDetailLine | TokenDetailLine)[] => props.view().detail.rows;
  const priced = () => props.view().mode === "cost";
  // The columns follow the width the table really gets (the window less the open sidebar), not the window's.
  const columns = () => detailColumns(usageMainWidth(props.store), usageCompact(), priced());
  const cell = "h-9 justify-center";
  const head = (name: string, width: number, right = true) => (
    <View class={`shrink-0 ${right ? "items-end" : ""} ${cell}`} style={{ width }}><Text class="text-sm font-medium text-description">{name}</Text></View>
  );
  return (
    <View testID="usage-detail">
      <View class="flex-row flex-wrap items-center gap-2 border-b border-hairline px-4 py-3">
        <Text class="min-w-0 flex-1 text-[15px] font-semibold leading-5 text-title">明细</Text>
        <SegGroup label="明细分组">
          <Each of={modes} key={(m) => m}>
            {(m) => <Seg testID={`usage-detail:${m()}`} label={label(m())} on={mode() === m()} onPress={() => l.usageDetail.set(m())} />}
          </Each>
        </SegGroup>
      </View>
      <View ref={measured("usage-detail:table")}>
        <View class="flex-row items-center px-4">
          <View class={`min-w-0 flex-1 ${cell}`}><Text class="text-sm font-medium text-description">{label(mode())}</Text></View>
          <If when={columns().runtime > 0}>{head("运行时", columns().runtime, false)}</If>
          {head("token", columns().token)}
          <If when={columns().share > 0}>{head("占比", columns().share)}</If>
          <If when={priced()}>{head("费用", columns().cost)}</If>
        </View>
        <If when={rows().length === 0}>
          <View testID="usage-detail:empty" class="h-[45px] justify-center border-t border-hairline px-4">
            <Text class="text-sm text-description">暂无数据</Text>
          </View>
        </If>
        <Each of={rows()} key={(r) => r.key}>
          {(r) => (
            <View testID={`usage-detail:row:${r().key}`} class="min-h-[45px] flex-row items-center border-t border-hairline px-4 py-1.5">
              {/* The flexible column: a long name truncates and says itself in full. */}
              <View accessible ref={measured(`usage-detail:name:${r().key}`)} class="min-w-0 flex-1 justify-center pr-3" accessibilityLabel={r().label} tooltip={r().label}>
                <Text class="truncate text-sm text-title">{r().label}</Text>
              </View>
              <If when={columns().runtime > 0}>
                <View class="shrink-0 flex-row flex-wrap items-center gap-x-3" style={{ width: columns().runtime }}>
                  <Each of={r().runtimes} key={(rt) => rt}>
                    {(rt) => (
                      <View class="flex-row items-center gap-1.5">
                        <Square runtime={rt()} />
                        <Text class="text-sm text-subtitle">{rt()}</Text>
                      </View>
                    )}
                  </Each>
                </View>
              </If>
              <Text class="shrink-0 text-right text-sm text-subtitle" style={{ width: columns().token, ...num }}>{r().tokens}</Text>
              <If when={columns().share > 0}>
                <Text class={`shrink-0 text-right text-sm ${r().shareMuted ? "text-description" : "text-subtitle"}`} style={{ width: columns().share, ...num }}>{r().share}</Text>
              </If>
              {/* Cost view only. Fixed and right-aligned: the cost is never cut. */}
              <If when={costOf(r())}>
                {(line) => (
                  <View class="shrink-0 items-end" style={{ width: columns().cost }}>
                    <View ref={measured(`usage-detail:cost:${r().key}`)}>
                      <Text class={`text-right text-sm ${line().costMuted ? "text-description" : "font-semibold text-title"}`} style={num}>
                        {line().cost}
                      </Text>
                    </View>
                  </View>
                )}
              </If>
            </View>
          )}
        </Each>
      </View>
    </View>
  );
}

export function CostTab(props: { store: Store; metric: () => Metric; report: () => LiveUsageHistory }) {
  const l = props.store.limits;
  const filter = (): UsageFilter => ({ machineId: l.usageMachine(), runtime: l.usageRuntime(), account: l.usageAccount() });
  const hourly = () => l.usageRange() === "24h";
  const usage = () => props.report().usage;
  const covered = computed(() => new Set(props.report().days));
  const known = computed(() => new Set(usage().map(row => row.day)));
  const rows = computed(() => perDay(usage(), filter(), props.metric(), props.report().buckets)
    .map(row => ({ ...row, missing: !covered().has(row.day) && !known().has(row.day) })));
  const runtimes = () => SERIES.map(x => x.runtime).filter(runtime => usage().some(row => row.runtime === runtime));
  // Every word of the page that is not the chart's own comes from the view of the chosen switch (`usageViewFor`):
  // the token view is built without any money in it.
  const view = computed(() => usageViewFor(props.metric(), {
    report: props.report(), filter: filter(), detail: l.usageDetail(), hourly: hourly(),
    machineName: id => props.store.machineLabel(id),
  }));
  return (
    <View testID={`usage-${props.metric()}`} class="gap-6">
      <View class="flex-row flex-wrap gap-3">
        <Each of={view().tiles} key={(t) => t.id}>
          {(t) => <Tile testID={`tile-${t().id}`} label={t().label} value={t().value} note={t().note} noteTone={t().noteTone} tooltip={t().tooltip} empty={t().empty} />}
        </Each>
      </View>

      <If when={view().chart.visible}>
        <View class="flex-row flex-wrap gap-3">
          <FishCard
            testID="usage-chart-card"
            title={view().chart.title}
            caption={`${rangeText(props.report().buckets)} · ${view().chart.unit}`}
            class="min-w-[280px] flex-1"
          >
            <DailyChart rows={rows} metric={props.metric} runtimes={runtimes} />
          </FishCard>
          <FishCard title="按运行时" class="min-w-0" style={{ width: usageMainWidth(props.store) < 760 ? "100%" : 296, alignSelf: "flex-start" }}>
            <RuntimePanel lines={() => view().runtimes} />
          </FishCard>
        </View>
      </If>

      <If when={view().breakdowns}>
        <View class="flex-row flex-wrap gap-3">
          <TokenTypeCard lines={() => (view() as CostView).tokenTypes} partial={() => (view() as CostView).tokenTypesPartial} />
          <EmptyBreakdown testID="by-speed" title="按速度" first="模式" columns={["占比", "费用"]} />
        </View>
      </If>

      <DetailTable store={props.store} view={view} hourly={hourly} />
    </View>
  );
}
