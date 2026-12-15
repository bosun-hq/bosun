import { USAGE_CALENDAR_WEEKS } from "@bosun/identity";
import { computed, effect, Scroll, type ScrollRef, signal, Text, token, View } from "nsh";
import { usageHistory } from "../../data/usage-history";
import { heatMetrics, usageHeatmap, type HeatMetric } from "../../data/usage-heatmap";
import type { Store } from "../../store";
import { columnGroups } from "../columnGroups";
import { HitSegmented } from "../mobile/UsageCost";
import { Seg, SegGroup } from "./UsageBar";

const labels = ["Token", "请求", "费用"];
const weekdays = ["周一", "", "周三", "", "周五", "", "周日"];
const tick = "text-[11px] text-description";
const shades = [1, 0.25, 0.48, 0.73, 1];
const shade = (level: number) => ({
  backgroundColor: token(level ? "fish-3" : "fill-weak"),
  opacity: shades[level],
});

/** A fixed calendar independent of the short range used by the chart above it. */
export function UsageHeatmap(props: { store: Store; mobile?: boolean }) {
  const limits = props.store.limits;
  const metric = signal<HeatMetric>("tokens");
  const active = signal<string | null>(null);
  const width = signal(props.mobile ? 300 : 880);
  const step = () => Math.max(props.mobile ? 26 : 13, width() / USAGE_CALENDAR_WEEKS);
  const gap = () => step() >= 16 ? 3 : 2;
  const square = () => Math.max(4, Math.floor(step() - gap()));
  const weekdaySlots = [0, 1, 2, 3, 4, 5, 6] as const;
  const history = computed(() => {
    if (!props.store.usageConsent.canReadUsage()) return null;
    limits.usageStamp();
    limits.now();
    return usageHistory(props.store.usageConsent.allMachinesForUsage(), {
      machineId: limits.usageMachine(), runtime: limits.usageRuntime(), account: limits.usageAccount(),
    }, limits.source.now(), "calendar");
  });
  const weeks = computed(() => {
    const report = history();
    return report ? usageHeatmap(report, metric()) : [];
  });
  const weekSlots = computed(() => weeks().map((week, slot) => ({ week, slot })));
  const selection = computed(() => {
    const day = active();
    return day && weeks().flatMap(week => week.days).find(cell => cell?.day === day)?.label;
  });
  const choose = (value: HeatMetric) => { active.set(null); metric.set(value); };
  let area: ScrollRef | undefined;
  // Start a scrollable grid on the current week. Switching measures preserves the scroll position.
  const first = computed(() => weeks()[0]?.start);
  effect(() => {
    const x = step() * USAGE_CALENDAR_WEEKS - width();
    if (!first() || x < 1) return;
    const frame = requestAnimationFrame(() => area?.scrollTo({ x, animated: false }));
    return () => cancelAnimationFrame(frame);
  });
  return (
    <If when={weeks().length > 0}>
      <View testID="usage-heatmap" role="group" accessibilityLabel="用量热力图"
        class="gap-2.5 rounded-2xl border border-hairline bg-surface p-3.5" classList={{ "mt-3.5": !!props.mobile }}>
        <View class={props.mobile ? "gap-1" : "flex-row flex-wrap items-center justify-between gap-2"}>
          <View class="gap-0.5">
            <Text role="header" class="text-sm font-medium text-title">用量热力图</Text>
            <Text class="text-xs text-description">最近 {USAGE_CALENDAR_WEEKS} 周的每日用量</Text>
          </View>
          <If when={props.mobile} else={
            <SegGroup label="热力图指标">
              <Each of={heatMetrics}>{(key, i) =>
                <Seg testID={`heat-metric:${key()}`} label={labels[i()]!} on={metric() === key()} onPress={() => choose(key())} />
              }</Each>
            </SegGroup>
          }>
            <HitSegmented testID="heat-metric" label="热力图指标" items={labels}
              selected={heatMetrics.indexOf(metric())} onChange={i => choose(heatMetrics[i]!)}/>
          </If>
        </View>
        <View class="flex-row">
          <View class="w-8 pt-5">
            <Each of={weekdays}>{label =>
              <View class="justify-center" style={{ height: step() }}>
                <Text class={tick}>{label()}</Text>
              </View>
            }</Each>
          </View>
          <View class="min-w-0 flex-1" onLayout={e => width.set(e.bounds.size.width)}>
            <Scroll horizontal scrollbar={false} testID="heat-weeks" ref={node => { area = node; }}>
              <View class="flex-row" style={{ width: step() * USAGE_CALENDAR_WEEKS }}
                onMouseLeave={() => { if (!props.mobile) active.set(null); }}>
                <Each of={columnGroups(weekSlots())} key="index">{group =>
                  <Each of={group()} key={entry => entry.slot}>{entry => {
                    const week = () => entry().week;
                    return (
                      <View style={{ width: step() }}>
                        <View class="h-5">
                          <If when={week().month}>
                            <Text class={`absolute left-0 top-0 w-9 ${tick}`}>{week().month}</Text>
                          </If>
                        </View>
                        <Each of={weekdaySlots} key={dayIndex => dayIndex}>{dayIndex => {
                          const cell = () => week().days[dayIndex()] ?? null;
                          const level = () => cell()?.level ?? 0;
                          const selected = () => {
                            const c = cell();
                            return c !== null && active() === c.day;
                          };
                          return (
                            <View class="items-center justify-center" style={{ width: step(), height: step() }}
                              testID={cell() ? `heat-day:${cell()!.day}` : undefined}
                              accessibilityLabel={cell()?.label}
                              onMouseEnter={() => { if (!props.mobile) active.set(cell()?.day ?? null); }}
                              onPress={() => { const c = cell(); if (c) active.set(c.day); }}>
                              <View class="rounded-[3px]" style={{
                                width: square(),
                                height: square(),
                                backgroundColor: token(level() ? "fish-3" : "fill-weak"),
                                opacity: shades[level()] ?? 1,
                                borderWidth: selected() ? 1 : 0,
                                borderColor: token("title"),
                              }} />
                            </View>
                          );
                        }}</Each>
                      </View>
                    );
                  }}</Each>
                }</Each>
              </View>
            </Scroll>
          </View>
        </View>
        <View class="min-h-4 flex-row flex-wrap items-center justify-between gap-x-2 gap-y-1">
          <Text testID="heat-readout" class="text-xs tabular-nums text-description">{selection() ?? ""}</Text>
          <View class="flex-row items-center gap-[3px]">
            <Text class={tick}>少</Text>
            <Each of={shades}>{(_, i) => <View class="h-2.5 w-2.5 rounded-[3px]" style={shade(i())} />}</Each>
            <Text class={tick}>多</Text>
          </View>
        </View>
      </View>
    </If>
  );
}
