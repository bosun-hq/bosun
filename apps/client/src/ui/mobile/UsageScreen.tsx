// Mobile-Usage: a large header 用量 (with refresh, which re-reads the machines' reports), the 费用 / token / 限制 control
// and the page of the chosen view. The view and the range live in the store's limit state, as on the desktop, so a deep link
// to the limits (a limit notice's 详情) lands on 限制. The board shows 限制 first.
import { computed, Scroll, signal, View } from "nsh";
import { asGroup } from "../a11y";
import { USAGE_RANGES, type Metric, type UsageRange } from "../../data/usageModel";
import type { UsageTab } from "../../limitStore";
import { ChoiceSheet } from "./ChoiceSheet";
import type { MobileEnv } from "./env";
import { FilterPill, HeaderButton, LargeHeader } from "./kit";
import { UsageCost, HitSegmented } from "./UsageCost";
import { runtimeReadingSections, RuntimeUsageReadings } from "../usage/RuntimeUsageReadings";
import { UsageLimits } from "./UsageLimits";

const tabs: readonly { id: UsageTab; title: string }[] = [
  { id: "cost", title: "费用" },
  { id: "tokens", title: "token" },
  { id: "limits", title: "限制" },
];

export function UsageScreen(props: { env: MobileEnv }) {
  const { store } = props.env;
  const limits = store.limits;
  limits.usageTab.set("limits");
  const sections = runtimeReadingSections(store);
  const choosing = signal(false);
  const rangeLabel = computed(() => USAGE_RANGES.find((r) => r.id === limits.usageRange())?.label ?? "");
  const metric = (): Metric => (limits.usageTab() === "tokens" ? "tokens" : "cost");
  return (
    <View testID="usage-screen" class="min-h-0 flex-1">
      <LargeHeader title="用量"
        trailing={<HeaderButton icon="refresh" label="刷新" testID="usage-refresh" onPress={() => { limits.refreshUsage(); void store.reloadMachines(); void store.refreshQuota({ manual: true }); }} />} />
      <View class="mt-2 px-5">
        <HitSegmented testID="usage-tab" label="视图" items={tabs.map((t) => t.title)} selected={tabs.findIndex((t) => t.id === limits.usageTab())}
          onChange={(i) => limits.usageTab.set(tabs[i]!.id)} />
      </View>
      <If when={limits.usageTab() !== "limits"}>
        <View class="min-w-0 flex-row px-5">
          <FilterPill testID="usage-range" label={rangeLabel()} onPress={() => choosing.set(true)} />
        </View>
      </If>
      <Scroll {...asGroup} testID="usage-scroll" accessibilityLabel="用量" class="min-h-0 flex-1" contentClass="px-5 pb-6 pt-2">
        <RuntimeUsageReadings sections={sections} quota={limits.usageTab() === "limits"} />
        <If when={limits.usageTab() === "limits"} else={<UsageCost env={props.env} metric={metric} hasReadings={sections().length > 0} />}>
          <UsageLimits env={props.env} />
        </If>
      </Scroll>
      <ChoiceSheet open={choosing()} title="时间范围" choices={USAGE_RANGES.map((r) => ({ id: r.id, label: r.label }))} selected={limits.usageRange()}
        onSelect={(id) => limits.usageRange.set(id as UsageRange)} onClose={() => choosing.set(false)} />
    </View>
  );
}
