// Mobile-Usage 费用 and token: the desktop CostTab's figures in one column of the board's grouped cards. The total of the
// chosen metric, the by-day columns, 按运行时 and 明细 by machine or day. The same report feeds all of them
// (data/usage-history.ts), so they always agree; a bucket nobody reported says 暂无数据 instead of drawing zero.
import { computed, signal, Text, View } from "nsh";
import { usageHistory } from "../../data/usage-history";
import { rangeText, type DetailMode, type Metric, type UsageFilter } from "../../data/usageModel";
import { chartHeading } from "../../data/usageView";
import { runtimeColor } from "../charts/fish/color";
import { measured } from "../measure";
import type { MobileEnv } from "./env";
import { Divider, Group, TOUCH } from "./kit";
import { touch } from "./touch";
import { chartOf, detailLines, labelledColumns, readAs, reportNotes, runtimeRows, summaryOf } from "./usageCostModel";

const num = { fontVariant: ["tabular-nums"] as ["tabular-nums"] };

/** The segmented control (36pt pill track, 32pt raised pill) inside 44pt touch targets. */
export function HitSegmented(props: { items: readonly string[]; selected: number; onChange: (index: number) => void; label: string; testID: string }) {
  return (
    <View role="radiogroup" accessibilityLabel={props.label} testID={props.testID} class="relative" style={{ height: TOUCH }}>
      <View class="absolute left-0 right-0 rounded-full border border-hairline bg-fill-weak" style={{ top: 4, height: 36 }} />
      <View class="flex-row px-0.5" style={{ height: TOUCH }}>
        <Each of={props.items.map((title, index) => ({ title, index }))} key={(item) => item.title}>
          {(item) => (
            <View ref={touch(`${props.testID}:${item().index}`)} role="radio" testID={`${props.testID}:${item().index}`} accessibilityLabel={item().title}
              accessibilityState={{ checked: props.selected === item().index }} onPress={() => props.onChange(item().index)}
              class="min-w-0 flex-1 justify-center" style={{ height: TOUCH }}>
              <View class="items-center justify-center rounded-full px-1.5" classList={{ "bg-surface shadow-xs": props.selected === item().index }} style={{ height: 32 }}>
                <Text class="max-w-full truncate text-[13px]" classList={{ "text-title": props.selected === item().index, "text-subtitle": props.selected !== item().index }}>{item().title}</Text>
              </View>
            </View>
          )}
        </Each>
      </View>
    </View>
  );
}

function Square(props: { runtime: string }) {
  return <View class="h-2 w-2 shrink-0 rounded-[2px]" style={{ backgroundColor: runtimeColor(props.runtime) }} />;
}

const PLOT_TOP = 8;
const PLOT_H = 140;
const LABEL_W = 40;
const LABEL_GAP = 4;

function Chart(props: { env: MobileEnv; report: () => NonNullable<ReturnType<typeof usageHistory>>; filter: () => UsageFilter; metric: () => Metric }) {
  const width = signal(252);
  const chart = computed(() => chartOf(props.report(), props.filter(), props.metric(), PLOT_H));
  const gutter = computed(() => {
    const maxLen = Math.max(0, ...chart().ticks.map((t) => t.label.length));
    return Math.min(76, Math.max(44, maxLen * 8 + 14));
  });
  const plotWidth = () => Math.max(1, width() - gutter());
  const band = () => plotWidth() / Math.max(1, chart().columns.length);
  const bar = () => Math.max(2, Math.min(chart().hourly ? 10 : 16, band() * 0.62));
  const missing = () => chart().columns.filter((c) => c.missing).length;
  const visibleLabels = computed(() => {
    const w = width();
    const g = gutter();
    const b = band();
    const cols = chart().columns;
    const candidates = [...labelledColumns(chart())].sort((a, z) => a - z);
    const leftOf = (i: number) => Math.max(g, Math.min(w - LABEL_W, g + (i + 0.5) * b - LABEL_W / 2));
    const kept: { index: number; left: number; label: string }[] = [];
    for (let k = 0; k < candidates.length; k++) {
      const idx = candidates[k]!;
      const left = leftOf(idx);
      const prev = kept[kept.length - 1];
      if (!prev || left >= prev.left + LABEL_W + LABEL_GAP) {
        kept.push({ index: idx, left, label: cols[idx]!.label });
      } else if (k === candidates.length - 1 && kept.length >= 2) {
        const beforePrev = kept[kept.length - 2]!;
        if (left >= beforePrev.left + LABEL_W + LABEL_GAP) {
          kept[kept.length - 1] = { index: idx, left, label: cols[idx]!.label };
        }
      }
    }
    return kept;
  });
  return (
    <View ref={measured("row:usage-chart")} accessible testID="usage-chart" accessibilityLabel={chart().summary} class="w-full" style={{ height: PLOT_TOP + PLOT_H + 26 }}
      onLayout={(e) => { if (e.bounds.size.width > 0) width.set(e.bounds.size.width); }}>
      <Each of={chart().ticks} key={(t) => String(t.value)}>
        {(t, i) => (
          <>
            <View class="absolute h-px" classList={{ "bg-border": t().value === 0, "bg-hairline": t().value !== 0 }} style={{ left: gutter(), right: 0, top: PLOT_TOP + t().y }} />
            <Text ref={measured(`row:usage-ytick:${i()}`)} class="absolute truncate text-right text-xs text-description"
              style={{ left: 0, width: gutter() - 8, top: PLOT_TOP + t().y - 7, ...num }}>{t().label}</Text>
          </>
        )}
      </Each>
      <View class="absolute flex-row" style={{ left: gutter(), right: 0, top: PLOT_TOP, height: PLOT_H }}>
        <Each of={chart().columns} key={(c) => c.key}>
          {(c, i) => (
            <View testID={`usage-col:${i()}`} class="h-full flex-1 items-center justify-end">
              <Each of={c().segments} key={(s) => s.runtime}>
                {(s, k) => (
                  <View testID={`usage-bar:${i()}:${s().runtime}`} classList={{ "rounded-t-[3px]": k() === 0 }}
                    style={{ backgroundColor: runtimeColor(s().runtime), width: bar(), height: s().height }} />
                )}
              </Each>
            </View>
          )}
        </Each>
      </View>
      <If when={missing() > 0 && missing() * band() >= 64}>
        <Text testID="usage-chart-missing" class="absolute text-center text-[13px] text-description"
          style={{ left: gutter(), width: missing() * band(), top: PLOT_TOP + PLOT_H / 2 - 8 }}>暂无数据</Text>
      </If>
      <Each of={visibleLabels()} key={(item) => String(item.index)}>
        {(item) => (
          <Text ref={measured(`row:usage-xlabel:${item().index}`)} class="absolute text-center text-xs text-description"
            style={{ left: item().left, width: LABEL_W, top: PLOT_TOP + PLOT_H + 8 }}>{item().label}</Text>
        )}
      </Each>
    </View>
  );
}

function Body(props: { env: MobileEnv; report: () => NonNullable<ReturnType<typeof usageHistory>>; metric: () => Metric }) {
  const { store } = props.env;
  const l = store.limits;
  const filter = (): UsageFilter => ({ machineId: null, runtime: null, account: null });
  const usage = () => props.report().usage;
  const hourly = () => l.usageRange() === "24h";
  const heading = () => chartHeading(props.metric(), props.report().hasPrice, hourly());
  const summary = computed(() => summaryOf(props.report(), filter(), props.metric()));
  const runtimes = computed(() => runtimeRows(usage(), filter(), props.metric(), props.report().buckets));
  const modes: DetailMode[] = ["machine", "day"];
  // The desktop table opens on 模型, which has no rows; the iPhone table has no such tab and shows 机器 then.
  const mode = () => (l.usageDetail() === "model" ? "machine" : l.usageDetail());
  const detail = computed(() => detailLines(usage(), filter(), mode(), props.metric(), (id) => store.machineLabel(id)));
  const parts = () => runtimes().filter((r) => r.flex > 0);
  return (
    <View testID={`usage-${props.metric()}`} class="gap-3.5">
      <Group testID="usage-total">
        <View accessible accessibilityLabel={readAs(summary().label, summary().value, summary().note)} class="gap-1 px-3.5 py-3">
          <Text class="text-[13px] text-subtitle">{summary().label}</Text>
          <View testID="usage-total-value"><Text class="text-[28px] font-semibold leading-9 text-title" style={num}>{summary().value}</Text></View>
          <Text class="text-[13px] leading-[18px] text-description" style={num}>{summary().note}</Text>
        </View>
      </Group>

      <If when={heading().visible}>
        <Group testID="usage-by-day">
          <View class="gap-3 px-3.5 pb-2 pt-3">
            <View class="gap-0.5">
              <Text role="header" class="text-[15px] font-semibold leading-5 text-title">{heading().title}</Text>
              <Text class="text-[13px] leading-[18px] text-description" style={num}>{`${rangeText(props.report().buckets)} · ${heading().unit}`}</Text>
            </View>
            <Chart env={props.env} report={props.report} filter={filter} metric={props.metric} />
          </View>
        </Group>

        <Group testID="by-runtime">
          <View class="gap-3 px-3.5 py-3">
            <Text role="header" class="text-[15px] font-semibold leading-5 text-title">按运行时</Text>
            <View class="h-2 flex-row">
              <Each of={parts()} key={(r) => r.runtime}>
                {(r, i) => (
                  <View class="h-2" classList={{ "rounded-l-full": i() === 0, "rounded-r-full": i() === parts().length - 1 }}
                    style={{ backgroundColor: runtimeColor(r().runtime), flexGrow: r().flex, flexBasis: 0, marginLeft: i() > 0 ? 2 : 0 }} />
                )}
              </Each>
            </View>
            <View class="gap-3">
              <Each of={runtimes()} key={(r) => r.runtime}>
                {(r) => (
                  <View accessible accessibilityLabel={readAs(r().runtime, r().amount, r().facts)} testID={`by-runtime:${r().runtime}`} class="gap-0.5">
                    <View class="flex-row items-center gap-2">
                      <Square runtime={r().runtime} />
                      <Text class="min-w-0 flex-1 truncate text-[15px] font-semibold text-title">{r().runtime}</Text>
                      <Text class="shrink-0 text-[15px] font-semibold text-title" style={num}>{r().amount}</Text>
                    </View>
                    <Text class="pl-4 text-[13px] leading-[18px] text-description" style={num}>{r().facts}</Text>
                  </View>
                )}
              </Each>
            </View>
          </View>
        </Group>
      </If>

      <Group testID="usage-detail">
        <View class="min-h-[52px] flex-row items-center gap-3 px-3.5 py-1">
          <Text role="header" class="min-w-0 flex-1 text-[15px] font-semibold leading-5 text-title">明细</Text>
          <View class="shrink-0" style={{ width: 132 }}>
            <HitSegmented testID="usage-detail-mode" label="明细分组" items={[ "机器", hourly() ? "小时" : "天" ]}
              selected={modes.indexOf(mode())} onChange={(i) => l.usageDetail.set(modes[i]!)} />
          </View>
        </View>
        <Each of={detail()} key={(r) => r.key}>
          {(r) => (
            <>
              <Divider />
              <View accessible accessibilityLabel={readAs(r().label, r().primary, r().facts)} testID={`usage-detail:row:${r().key}`} class="gap-0.5 px-3.5 py-2.5">
                <View class="flex-row items-center gap-3">
                  <Text class="min-w-0 flex-1 truncate text-[15px] text-title">{r().label}</Text>
                  <Text class="shrink-0 text-[15px]" classList={{ "font-semibold text-title": !r().muted, "text-description": r().muted }} style={num}>{r().primary}</Text>
                </View>
                <View class="flex-row items-center gap-2">
                  <Each of={r().runtimes} key={(rt) => rt}>{(rt) => <Square runtime={rt()} />}</Each>
                  <Text class="min-w-0 flex-1 truncate text-[13px] leading-[18px] text-description" style={num}>{r().facts}</Text>
                </View>
              </View>
            </>
          )}
        </Each>
        <If when={detail().length === 0}>
          <Divider />
          <Text testID="usage-detail:empty" class="px-3.5 py-3 text-[15px] text-description">暂无数据</Text>
        </If>
      </Group>

      <Notes report={props.report} />
    </View>
  );
}

function Notes(props: { report: () => NonNullable<ReturnType<typeof usageHistory>> }) {
  return (
    <Each of={reportNotes(props.report())} key={(note) => note}>
      {(note) => <Text testID="usage-note" class="px-1 text-[13px] leading-[18px] text-description">{note()}</Text>}
    </Each>
  );
}

/** 费用 or token (`metric`): the report of the machines in scope, or a plain 暂无数据. */
export function UsageCost(props: { env: MobileEnv; metric: () => Metric; hasReadings?: boolean }) {
  const { store } = props.env;
  const l = store.limits;
  const history = computed(() => {
    l.usageStamp();
    l.now();
    return usageHistory(store.machines(), { machineId: null, runtime: null, account: null }, l.source.now(), l.usageRange());
  });
  return (
    <If when={history()} else={<Text testID="usage-history-unavailable" class="py-10 text-center text-[15px] text-description">{props.hasReadings ? "暂无历史数据" : "暂无数据"}</Text>}>
      {(report) => (
        <If when={report().usage.length > 0} else={
          <View class="gap-3.5">
            <Text testID="usage-history-empty" class="py-10 text-center text-[15px] text-description">{props.hasReadings ? "暂无历史数据" : "暂无数据"}</Text>
            <Notes report={report} />
          </View>
        }>
          <Body env={props.env} report={report} metric={props.metric} />
        </If>
      )}
    </If>
  );
}
