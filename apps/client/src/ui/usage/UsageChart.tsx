import { computed, effect, signal, Text, token, View, type CanvasRenderingContext2D } from "nsh";
import { chartStyle } from "../../data/chatSettings";
import type { Runtime } from "../../data/types";
import type { LiveUsageHistory } from "../../data/usage-history";
import { grouped, isHourKey, money, perDay, percent, rangeText, type DayRow, type Metric } from "../../data/usageModel";
import { chartHeading, chartSummary, fullValue, runtimeLines, tipText } from "../../data/usageView";
import type { Store } from "../../store";
import { BarChart } from "../charts/fish/BarChart";
import { runtimeColor } from "../charts/fish/color";
import { createPlotState, FishPlot, type PlotGeometry } from "../charts/fish/FishPlot";
import { chartTargets } from "../charts/fish/chartTargets";
import { runtimeToken } from "../charts/fish/runtimes";
import { compactNumber, thinLabels, yTicks } from "../charts/fish/scale";
import { tooltipShadow } from "../charts/fish/style";
import { RuntimeLogo } from "../RuntimeLogo";
import { opacityTransition } from "../motion";
import { measured, measuredAs } from "../measure";
import { columnGroups } from "../columnGroups";

const num = { fontVariant: ["tabular-nums"] as ["tabular-nums"] };
const tick = "text-[11px] text-description";
const heading = "text-[13.5px] font-medium text-title";
const all = { machineId: null, runtime: null };
type Inputs = { report: () => LiveUsageHistory; metric: () => Metric; store: Store; mobile?: boolean };

// usageHistory already scoped the report to the chosen machine, runtime, account and time range.
// Every style includes the same empty buckets and distinguishes absent observations from true zeros.
function chartData(props: Inputs) {
  const width = signal(props.mobile ? 350 : 900);
  const activeCell = signal<{ runtime: Runtime; day: string } | null>(null);
  const rows = computed(() => {
    const { days, usage, buckets } = props.report();
    const known = new Set([...days, ...usage.map(u => u.day)]);
    return perDay(usage, all, props.metric(), buckets).map(r => ({ ...r, missing: !known.has(r.day) }));
  });
  const hourly = () => isHourKey(rows()[0]?.day ?? "");
  const lines = computed(() => {
    const { usage, buckets } = props.report();
    const series = runtimeLines(props.metric(), usage, all, buckets);
    const total = series.reduce((sum, line) => sum + line.flex, 0);
    return series.map(line => {
      const observations = usage.filter(r => r.runtime === line.key);
      const priced = props.metric() === "tokens" || observations.some(r => r.requests > r.unpriced);
      return {
        ...line, runtime: line.key as Runtime,
        requests: grouped(observations.reduce((n, r) => n + r.requests, 0)),
        share: !priced || total === 0 ? "—" : percent(line.flex / total),
      };
    });
  });
  const max = computed(() => Math.max(0, ...rows().map(r => Math.max(...Object.values(r.values)))));
  const summary = () => chartSummary(props.metric(), hourly(), rows());
  const title = () => chartHeading(props.metric(), props.report().hasPrice, hourly());
  const exact = (r: DayRow, runtime?: Runtime) => r.missing ? "暂无数据" :
    tipText(props.metric(), r, runtime) + (props.metric() === "tokens" ? " token" : "");
  return { width, rows, lines, max, summary, title, exact, activeCell, metric: props.metric,
    phone: () => !!props.mobile || width() < 520, compact: () => width() < 800 };
}
type Chart = ReturnType<typeof chartData>;

function TimeScale(props: { data: Chart; short?: boolean }) {
  const d = props.data;
  const ticks = computed(() =>
    thinLabels(d.rows().length, props.short || d.compact() ? 3 : 5).map((index, slot) => ({ index, slot })),
  );
  return (
    <View class="min-w-0 flex-1 flex-row justify-between">
      <Each of={ticks()} key={t => t.slot}>
        {t => {
          const ref = measuredAs(() => `row:usage-xlabel:${t().index}`);
          return <Text ref={ref} class={tick} style={num}>{d.rows()[t().index]?.label ?? ""}</Text>;
        }}
      </Each>
    </View>
  );
}

function SeriesLogo(props: { runtime: string }) {
  return <RuntimeLogo runtime={props.runtime} size={14} testID={`by-runtime:${props.runtime}:logo`} />;
}

const chartDuration = 220;
const densityOpacity = (intensity: number) => 0.18 + intensity * 0.82;

// A pulse and its matching density cell are two encodings of one observation. The hit area
// occupies the entire bucket so a tiny value or an unavailable day is still easy to inspect.
function Cells(props: { data: Chart; runtime: Runtime; first: boolean; matrix?: boolean }) {
  const d = props.data;
  const width = signal(300);
  const activate = (day: string) => d.activeCell.set({ runtime: props.runtime, day });
  const clear = () => { if (d.activeCell()?.runtime === props.runtime) d.activeCell.set(null); };
  const height = () => props.matrix || d.phone() ? 22 : 36;
  const tooltip = computed(() => {
    const cell = d.activeCell();
    if (!cell || cell.runtime !== props.runtime) return null;
    const i = d.rows().findIndex(row => row.day === cell.day);
    const row = d.rows()[i];
    if (!row) return null;
    const w = Math.min(248, width());
    const x = (i + 0.5) * width() / d.rows().length;
    return { row, left: Math.max(0, Math.min(width() - w, x - w / 2)), width: w };
  });
  // Read the shared scale, geometry and colors once per lane. Slot keys
  // retain hit targets across ranges while replacing their dates and values.
  const groups = computed(() => {
    const rows = d.rows(), runtime = props.runtime, max = d.max(), h = height();
    const gap = Math.min(d.phone() ? 2 : 3, width() / Math.max(1, rows.length) * 0.28);
    const color = runtimeColor(runtime), empty = token("fill"), cost = d.metric() === "cost";
    const columns = rows.map((row, slot) => {
      const value = row.values[runtime];
      const intensity = max > 0 ? value / max : 0;
      const unpriced = cost && !row.priced[runtime] && !!row.unpriced[runtime];
      return {
        day: row.day, slot,
        label: `${row.title}，${runtime}，${d.exact(row, runtime)}`,
        style: {
          height: props.matrix ? h : Math.max(2, Math.round(intensity * h)),
          backgroundColor: value ? color : empty,
          opacity: row.missing || unpriced ? 0 : props.matrix && value ? densityOpacity(intensity) : 1,
          marginHorizontal: Math.max(0.5, gap / 2),
          borderRadius: props.matrix ? 3 : 2,
        },
      };
    });
    return columnGroups(columns);
  });
  return (
    <View ref={measured(`lane:${props.runtime}`)} class="relative flex-row" onLayout={e => width.set(e.bounds.size.width)}
      style={{ height: height() }} onMouseLeave={clear}>
      <Each of={groups()} key="index">{group =>
        <Each of={group()} key="index">{column => {
          const slot = column().slot;
          return <View ref={slot === 0 ? measured(`lane:${props.runtime}:first`) : undefined}
            class="min-w-0 flex-1 justify-end hover:bg-fill-weak"
            testID={props.matrix ? `usage-cell:${props.runtime}:${slot}` : props.first ? `usage-col:${slot}` : `usage-col:${props.runtime}:${slot}`}
            accessibilityLabel={column().label}
            onMouseEnter={() => activate(column().day)}
            onPress={() => { if (d.phone()) { if (tooltip()?.row.day === column().day) clear(); else activate(column().day); } }}>
            <View testID={`usage-bar:${slot}:${props.runtime}`} style={column().style} />
          </View>;
        }}</Each>
      }</Each>
      <If when={tooltip()}>{tip =>
        <View testID="usage-tooltip" class="absolute gap-1 rounded-[10px] bg-popover px-3 py-2"
          style={{ left: tip().left, width: tip().width, bottom: height() + 4, boxShadow: tooltipShadow(), pointerEvents: "none" }}>
          <Text class="text-xs text-description" style={num}>{tip().row.title}</Text>
          <View class="flex-row flex-wrap justify-between gap-x-2">
            <Text class="text-xs text-subtitle">{props.runtime}</Text>
            <Text class="text-xs font-medium text-title" style={num}>{d.exact(tip().row, props.runtime)}</Text>
          </View>
        </View>
      }</If>
    </View>
  );
}

function Swimlanes(props: { data: Chart }) {
  const d = props.data;
  const left = () => d.compact() ? 150 : 200;
  const right = () => d.compact() ? 96 : 110;
  const gap = () => d.compact() ? 10 : 20;
  return (
    <View role="group" ref={measured("row:usage-chart")} testID="usage-chart" accessibilityLabel={d.summary()}>
      <If when={!d.phone()}>
        <View class="flex-row items-center pb-2" style={{ gap: gap() }}>
          <Text class={tick} style={{ width: left() }}>运行时</Text>
          <TimeScale data={d} />
          <Text class={`${tick} text-right`} style={{ width: right() }}>{d.metric() === "tokens" ? "token / 占比" : "费用 / 占比"}</Text>
        </View>
      </If>
      <Each of={d.lines()} key={line => line.key}>
        {(line, i) => (
          <View testID={`by-runtime:${line().key}`} class="border-t border-hairline hover:bg-fill-weak"
            accessible accessibilityLabel={`${line().label}，${line().amount}，${line().facts}`}>
            <If when={d.phone()} else={
              <View class="flex-row items-center py-3.5" style={{ gap: gap() }}>
                <View class="gap-0.5" style={{ width: left() }}>
                  <View class="flex-row items-center gap-2">
                    <SeriesLogo runtime={line().key} />
                    <Text class={heading}>{line().label}</Text>
                  </View>
                  <Text class="pl-[22px] text-[11.5px] text-description" style={num}>{`${line().requests} 次请求`}</Text>
                  <If when={line().fastExtraUsd != null}>
                    <Text class="pl-[22px] text-[11.5px] text-description" style={num}>{`快速模式额外 ${money(line().fastExtraUsd ?? 0)}`}</Text>
                  </If>
                </View>
                <View class="min-w-0 flex-1"><Cells data={d} runtime={line().runtime} first={i() === 0} /></View>
                <View class="items-end gap-0.5" style={{ width: right() }}>
                  <Text class="text-sm font-semibold text-title" style={num}>{line().amount}</Text>
                  <Text class={tick} style={num}>{line().share}</Text>
                </View>
              </View>
            }>
              <View class="gap-[7px] py-[11px]">
                <View class="flex-row items-center gap-2">
                  <SeriesLogo runtime={line().key} />
                  <Text class={heading}>{line().label}</Text>
                  <Text class={`min-w-0 flex-1 ${tick}`} style={num}>{line().share}</Text>
                  <Text class="text-sm font-semibold text-title" style={num}>{line().amount}</Text>
                </View>
                <Cells data={d} runtime={line().runtime} first={i() === 0} />
              </View>
            </If>
          </View>
        )}
      </Each>
      <If when={d.phone()}><View class="flex-row"><TimeScale data={d} short /></View></If>
    </View>
  );
}

function Stacked(props: { data: Chart }) {
  const d = props.data;
  const focus = signal<string | null>(null);
  effect(() => { if (!d.lines().some(line => line.key === focus())) focus.set(null); });
  const series = computed(() => d.lines().map(line => ({ key: line.key, label: line.label, token: runtimeToken(line.key) })));
  const rows = computed(() => d.rows().map(r => ({
    key: r.day, title: r.title, label: r.label, missing: r.missing,
    values: d.lines().map(line => r.values[line.runtime]),
  })));
  const byDay = computed(() => new Map(d.rows().map(row => [row.day, row])));
  return (
    <View testID="usage-stacked" class="gap-4">
      <View class="flex-row flex-wrap">
        <Each of={d.lines()} key={line => line.key}>{line =>
          <View class="p-1" style={{ width: d.compact() ? "50%" : "25%" }}>
            <View role="button" testID={`by-runtime:${line().key}`} accessibilityLabel={`聚焦 ${line().label}，${line().amount}，${line().facts}`}
              accessibilityState={{ selected: focus() === line().key }} tooltip={line().facts}
              onPress={() => focus.set(focus() === line().key ? null : line().key)}
              class={`gap-1 rounded-[12px] border px-3 py-2.5 hover:bg-fill ${focus() === line().key ? "border-border bg-fill" : "border-fill-weak bg-fill-weak"}`}
              style={{ opacity: focus() !== null && focus() !== line().key ? 0.42 : 1, ...opacityTransition(chartDuration) }}>
              <View class="flex-row flex-wrap items-center gap-x-1.5">
                <View testID={`by-runtime:${line().key}:dot`} class="h-2 w-2 shrink-0 rounded-full" style={{ backgroundColor: runtimeColor(line().key) }} />
                <SeriesLogo runtime={line().key} />
                <Text class="min-w-0 flex-1 truncate text-[13px] font-medium text-title">{line().label}</Text>
                <Text class={tick} style={num}>{line().share}</Text>
              </View>
              <Text class="text-[17px] font-semibold text-title" style={num}>{line().amount}</Text>
              <View class="flex-row flex-wrap items-center justify-between gap-x-1">
                <Text class={tick} style={num}>{`${line().requests} 次请求`}</Text>
                <If when={focus() === line().key}><Text class="text-[11px] font-medium text-subtitle">已聚焦</Text></If>
              </View>
            </View>
          </View>
        }</Each>
      </View>
      <BarChart transitionMs={chartDuration} testID="usage-chart" tooltipTestID="usage-tooltip" rows={rows} series={series}
        focusedSeries={focus} height={d.phone() ? 156 : 196} tickLabel={compactNumber}
        valueText={v => fullValue(d.metric(), v)}
        tipValue={(r, i) => d.exact(byDay().get(r.key)!, i === null ? undefined : d.lines()[i]?.runtime)}
        summary={d.summary} missingText="暂无数据" rowTestID={i => `usage-col:${i}`}
        rowLabel={r => `${r.title}，${d.exact(byDay().get(r.key)!)}`} />
    </View>
  );
}

function Cumulative(props: { data: Chart }) {
  const d = props.data;
  const series = computed(() => {
    let amount = 0;
    let partial = false;
    return d.rows().map(r => {
      amount += r.total;
      partial ||= r.missing || (d.metric() === "cost" && Object.values(r.unpriced).some(n => n > 0));
      return { row: r, amount, partial };
    });
  });
  const total = () => series().at(-1)?.amount ?? 0;
  const coordinates = chartTargets();
  const draw = (cx: CanvasRenderingContext2D, g: PlotGeometry) => {
    const target = coordinates(chartDuration);
    const rise = g.y(total());
    cx.strokeStyle = token("helper");
    cx.lineWidth = 1;
    cx.beginPath();
    for (let x = 0; x < g.width; x += 7) {
      cx.moveTo(g.x0 + x, g.baseline - rise * x / g.width);
      const end = Math.min(x + 3, g.width);
      cx.lineTo(g.x0 + end, g.baseline - rise * end / g.width);
    }
    cx.stroke();
    // Finish each observed run independently. A hole is not a drop back to zero.
    cx.strokeStyle = token("primary");
    cx.lineWidth = 1.8;
    cx.fillStyle = token("primary");
    const points = series();
    let startX = g.x0;
    for (const [i, point] of points.entries()) {
      if (point.row.missing) continue;
      const y = target(`step:${i}`, g.baseline - g.y(point.amount));
      const x = g.x0 + g.slot * i;
      if (i === 0 || points[i - 1]!.row.missing) {
        startX = x;
        cx.beginPath();
        cx.moveTo(x, target(`start:${i}`, g.baseline - g.y(point.amount - point.row.total)));
      }
      cx.lineTo(x, y);
      cx.lineTo(x + g.slot, y);
      if (i === points.length - 1 || points[i + 1]!.row.missing) {
        cx.stroke();
        cx.lineTo(x + g.slot, g.baseline);
        cx.lineTo(startX, g.baseline);
        cx.globalAlpha = 0.06;
        cx.fill();
        cx.globalAlpha = 1;
      }
    }
  };
  return (
    <View testID="usage-cumulative-matrix" class={d.compact() ? "gap-6" : "flex-row gap-9"}>
      <View class="min-w-0 gap-3" style={{ flexGrow: 1.15, flexBasis: d.compact() ? "auto" : 0 }}>
        <View class="flex-row items-center justify-between">
          <Text class={heading}>{d.metric() === "tokens" ? "累计 token" : "累计费用"}</Text>
          <Text class={tick}>虚线表示均匀速率</Text>
        </View>
        <FishPlot testID="usage-chart" tooltipTestID="usage-tooltip" summary={d.summary}
          state={createPlotState()} kind="line" height={178}
          count={() => series().length} labels={() => d.rows().map(r => r.label)}
          ticks={() => yTicks(total())} tickLabel={compactNumber} legend={() => []}
          rowTestID={i => `usage-col:${i}`} rowLabel={i => d.rows()[i]?.title} marks={draw}
          tip={i => {
            const point = series()[i]!;
            if (point.row.missing) return { title: point.row.title, note: "暂无数据", rows: [] };
            const cumulative = fullValue(d.metric(), point.amount) + (d.metric() === "tokens" ? " token" : "");
            return { title: point.row.title, main: d.exact(point.row), rows: [],
              total: { label: point.partial ? "累计（部分）" : "累计", value: cumulative } };
          }} />
      </View>
      <View testID="usage-matrix" class="min-w-0 gap-3" style={{ flexGrow: 1, flexBasis: d.compact() ? "auto" : 0 }}>
        <View class="flex-row items-center justify-between gap-2">
          <Text class={heading}>活跃密度</Text>
          <View testID="usage-density-legend" class="flex-row items-center gap-1">
            <Text class={tick}>少</Text>
            <Each of={[0, 1 / 3, 2 / 3, 1]}>{level =>
              <View class="h-2.5 w-2.5 rounded-[3px] bg-subtitle" style={{ opacity: densityOpacity(level()) }} />
            }</Each>
            <Text class={tick}>多</Text>
          </View>
        </View>
        <Each of={d.lines()} key={line => line.key}>{line =>
          <View class="flex-row items-center gap-2" testID={`by-runtime:${line().key}`}
            accessible accessibilityLabel={`${line().label}，${line().amount}，${line().facts}`} tooltip={`${line().amount} · ${line().facts}`}>
            <View class="w-[92px] flex-row items-center gap-1.5">
              <SeriesLogo runtime={line().key} />
              <Text class="min-w-0 flex-1 truncate text-xs text-subtitle">{line().label}</Text>
            </View>
            <View class="min-w-0 flex-1"><Cells data={d} runtime={line().runtime} first={false} matrix /></View>
          </View>
        }</Each>
        <View class="flex-row pl-[100px]"><TimeScale data={d} short /></View>
      </View>
    </View>
  );
}

export function UsageChart(props: Inputs) {
  const data = chartData(props);
  const style = () => chartStyle(props.store.preferences.state().value);
  return (
    <If when={data.title().visible && data.lines().length > 0}>
      <View testID="usage-chart-card" class="gap-3" onLayout={e => data.width.set(e.bounds.size.width)}>
        <View class="flex-row flex-wrap items-center justify-between gap-1.5">
          <Text class={heading}>{data.title().title}</Text>
          <Text class={tick} style={num}>{`${rangeText(props.report().buckets)} · ${data.title().unit}`}</Text>
        </View>
        <View testID="by-runtime" class="gap-2">
          <If when={style() !== "stacked" && data.rows().some(row => row.missing)}>
            <Text class={tick} testID="usage-chart-missing">空白时段暂无数据</Text>
          </If>
          <If when={style() === "stacked"}><Stacked data={data} /></If>
          <If when={style() === "cumulative_matrix"}><Cumulative data={data} /></If>
          <If when={style() === "swimlanes"}><Swimlanes data={data} /></If>
        </View>
      </View>
    </If>
  );
}
