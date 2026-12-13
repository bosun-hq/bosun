// The usage page (#53; Usage-Cost and Usage-Limits boards): the content of the workspace panel. The
// breadcrumb, filters, range, view switch, refresh and close live in the window's top bar
// (UsageBar); nothing else sits above the content.
import { computed, effect, platform, Scroll, Text, View } from "nsh";
import { runtimeReadingSections, RuntimeUsageReadings } from "./RuntimeUsageReadings";
import { asGroup } from "../a11y";
import { usageAccounts, usageHistory } from "../../data/usage-history";
import type { Store } from "../../store";
import { CostTab } from "./CostTab";
import { UsageHeatmap } from "./UsageHeatmap";
import { LiveQuotaTab } from "./LiveQuotaTab";
import { PAGE_MAX_WIDTH } from "./detailColumns";
import { measured } from "../measure";
import { UsageSwitches, usageCompact, usageStacked } from "./UsageBar";

export function UsageView(props: { store: Store }) {
  const s = props.store;
  const l = s.limits;
  const scope = () => ({ machineId: l.usageMachine(), runtime: l.usageRuntime() });
  const availableAccounts = computed(() => usageAccounts(s.machines(), scope(), l.usageTab() === "limits"));
  const history = computed(() => {
    l.usageStamp();
    l.now();
    return usageHistory(s.machines(), { ...scope(), account: l.usageAccount() }, l.source.now(), l.usageRange());
  });
  if (platform.os === "ios") s.sidebarOpen.set(false);
  effect(() => {
    const selected = l.usageMachine();
    if (selected !== null && !s.machines().some(machine => machine.id === selected)) {
      l.usageMachine.set(null);
    }
  });
  effect(() => {
    const selected = l.usageAccount();
    if (selected !== null && !availableAccounts().includes(selected)) l.usageAccount.set(null);
  });
  const metric = () => (l.usageTab() === "tokens" ? "tokens" as const : "cost" as const);
  const sections = runtimeReadingSections(s);
  const empty = () => sections().length ? "暂无历史数据" : "暂无数据";
  const note = "text-sm text-description";
  return (
    <View testID="usage-view" class="flex-1">
      <Scroll {...asGroup} testID="usage-scroll" accessibilityLabel="用量" class="flex-1" contentClass={`items-center pb-[52px] ${usageCompact(s) ? "px-5 pt-6" : "px-11 pt-[30px]"}`}>
        <View class="w-full gap-7" style={{ maxWidth: PAGE_MAX_WIDTH }}>
          <If when={usageStacked(s)}>
            <View ref={measured("usage-switches")} class="flex-row flex-wrap items-center gap-2"><UsageSwitches store={s} /></View>
          </If>
          <If when={l.usageTab() === "limits"} else={
            <If when={history()} else={
              <Text testID="usage-history-unavailable" class={note}>{empty()}</Text>
            }>
              {report => (
                <View class="gap-6">
                  <If when={report().stale || report().partial || report().foldedAccounts}>
                    <View class="gap-1">
                      <If when={report().stale || report().partial}>
                        <Text testID="usage-history-partial" class={note}>部分机器的统计缺失或尚未更新。</Text>
                      </If>
                      <If when={report().foldedAccounts}>
                        <Text class={note}>部分账号的记录仅计入所有账号的合计。</Text>
                      </If>
                    </View>
                  </If>
                  <If when={report().usage.length > 0} else={
                    <Text testID="usage-history-empty" class={note}>{empty()}</Text>
                  }>
                    <CostTab store={s} report={report} metric={metric} />
                  </If>
                </View>
              )}
            </If>
          }>
            <LiveQuotaTab store={s} account={l.usageAccount} sections={sections} />
          </If>
          <If when={l.usageTab() === "tokens"}><UsageHeatmap store={s} /></If>
          <If when={l.usageTab() === "tokens" && sections().length}>
            <RuntimeUsageReadings sections={sections} quota={false} />
          </If>
        </View>
      </Scroll>
    </View>
  );
}
