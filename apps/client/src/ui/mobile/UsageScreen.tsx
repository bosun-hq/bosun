// Keep the filters in the same store as the report and the machine's usage links.
import { computed, effect, Scroll, signal, Text, token, View } from "nsh";
import { asGroup } from "../a11y";
import { Icon } from "../kit";
import { RuntimeLogo } from "../RuntimeLogo";
import { usageBarRuntimes } from "../../data/usage-history";
import { codexProbeFailed } from "../../models";
import { LOGIN_PROBE_RUNTIME } from "../../data/runtime-registry";
import { CodexProbeRetry } from "./CodexProbeRetry";
import { USAGE_RANGES, type Metric, type UsageRange } from "../../data/usageModel";
import type { UsageTab } from "../../limitStore";
import { ChoiceSheet } from "./ChoiceSheet";
import type { MobileEnv } from "./env";
import { HeaderButton, TOUCH } from "./kit";
import { touch } from "./touch";
import { UsageCost, HitSegmented } from "./UsageCost";
import { UsageLimits } from "./UsageLimits";
import { UsageHeatmap } from "../usage/UsageHeatmap";
import { UsageConsentDenied, UsageConsentPrompt } from "../usage/UsageConsent";

const tabs: readonly { id: UsageTab; title: string }[] = [
  { id: "cost", title: "费用" },
  { id: "tokens", title: "token" },
  { id: "limits", title: "限制" },
];

type Filter = "machine" | "runtime" | "range";
const titles = { machine: "环境", runtime: "提供方", range: "时间范围" };

function FilterButton(props: { id: Filter; label: string; runtime?: string | null; onPress: () => void }) {
  const id = `usage-${props.id}`;
  return (
    <View testID={id} ref={touch(id)} role="button" accessibilityLabel={`${titles[props.id]}：${props.label}`}
      onPress={props.onPress} class="shrink-0 justify-center" style={{ minHeight: TOUCH, minWidth: TOUCH }}>
      <View class="h-7 shrink-0 flex-row items-center gap-1 rounded-[8px] bg-fill-weak px-2 active:bg-fill-medium">
        <If when={props.runtime}>{runtime => <RuntimeLogo runtime={runtime()} size={14} />}</If>
        <Text class="shrink-0 whitespace-nowrap text-xs font-medium text-title" style={{ fontVariant: ["tabular-nums"] }}>{props.label}</Text>
        <View class="shrink-0"><Icon name="chevronDown" size={12} color={token("description")} /></View>
      </View>
    </View>
  );
}

export function UsageScreen(props: { env: MobileEnv; withHeader?: boolean }) {
  const { store } = props.env;
  const limits = store.limits;
  // A pushed runtime detail has already selected the appropriate tab and filters.
  if (!props.withHeader) limits.usageTab.set("limits");
  const choosing = signal<Filter | null>(null);
  const usageMachines = store.usageConsent.machinesForUsage;
  const scopedMachines = () => limits.usageTab() === "limits"
    ? usageMachines() : store.usageConsent.allMachinesForUsage();
  const retryHosts = computed(() => !limits.usageRuntime() || limits.usageRuntime() === LOGIN_PROBE_RUNTIME.label
    ? usageMachines().filter(m => (!limits.usageMachine() || limits.usageMachine() === m.id) && codexProbeFailed(m))
    : []);
  const machines = computed(() => [
    { id: null, label: "所有环境" },
    ...store.machines().map(m => ({ id: m.id, label: m.name })),
    ...(limits.usageTab() === "limits" ? [] : store.inactiveMachines().map(entry => ({
      id: entry.machine.id,
      label: `${entry.machine.name}（${entry.reason === "superseded" ? "已合并" : "已停用"}）`,
    }))),
  ]);
  const providers = computed(() => [
    { id: null, label: "所有提供方" },
    ...(store.usageConsent.canReadUsage() ? usageBarRuntimes(scopedMachines(), limits.usageMachine(), limits.usageTab(), store.verifiedLogins()).map(row => ({ ...row, runtime: row.label })) : []),
  ]);
  const options = { machine: machines, runtime: providers, range: () => USAGE_RANGES };
  const values = { machine: limits.usageMachine, runtime: limits.usageRuntime, range: limits.usageRange };
  const label = (id: Filter) => options[id]().find(row => row.id === values[id]())?.label ?? options[id]()[0]!.label;
  effect(() => {
    if (!machines().some(row => row.id === limits.usageMachine())) limits.usageMachine.set(null);
    if (!providers().some(row => row.id === limits.usageRuntime())) limits.usageRuntime.set(null);
  });
  const choose = (id: string | null) => {
    if (choosing() === "range") limits.usageRange.set(id as UsageRange);
    else {
      limits.usageAccount.set(null);
      if (choosing() === "machine") limits.usageMachine.set(id);
      if (choosing() === "runtime") limits.usageRuntime.set(id);
    }
  };
  const metric = (): Metric => limits.usageTab() === "tokens" ? "tokens" : "cost";
  return (
    <View testID="usage-screen" class="min-h-0 flex-1 bg-surface">
      <View class="h-[52px] flex-row items-center gap-1 pl-4 pr-2">
        <If when={!props.withHeader}><Text role="header" class="shrink-0 text-[21px] font-semibold text-title">用量</Text></If>
        <Scroll horizontal scrollbar={false} class="min-w-0 flex-1" contentClass="grow flex-row items-center justify-end gap-1.5">
          <FilterButton id="machine" label={label("machine")} onPress={() => choosing.set("machine")} />
          <FilterButton id="runtime" label={label("runtime")} runtime={limits.usageRuntime()} onPress={() => choosing.set("runtime")} />
          <If when={limits.usageTab() !== "limits"}>
            <FilterButton id="range" label={label("range")} onPress={() => choosing.set("range")} />
          </If>
        </Scroll>
        <HeaderButton icon="refresh" label="刷新" testID="usage-refresh"
          onPress={() => {
            if (!store.usageConsent.canReadUsage()) return;
            limits.refreshUsage();
            void store.reloadMachines();
            void store.refreshQuota({ manual: true });
          }} />
      </View>
      <View class="px-[18px]">
        <HitSegmented testID="usage-tab" label="视图" items={tabs.map(t => t.title)} selected={tabs.findIndex(t => t.id === limits.usageTab())}
          onChange={i => limits.usageTab.set(tabs[i]!.id)} />
      </View>
      <Scroll {...asGroup} testID="usage-scroll" accessibilityLabel="用量" class="min-h-0 flex-1" contentClass="px-[18px] pt-2"
        contentStyle={{ paddingBottom: Math.max(props.env.bottomInset(), 24) }}>
        <If when={store.usageConsent.needsPrompt()}>
          <UsageConsentPrompt store={store} mobile />
        </If>
        <If when={store.usageConsent.denied()}>
          <UsageConsentDenied
            store={store}
            mobile
            onOpenSettings={() => props.env.nav.push({ kind: "settings", page: "usage-consent" })}
          />
        </If>
        <If when={store.usageConsent.canReadUsage()}>
          <>
            <Each of={retryHosts()} key={machine => machine.id}>{machine =>
              <CodexProbeRetry store={store} machine={machine()} showName={store.machines().length > 1} />
            }</Each>
            <If when={limits.usageTab() === "limits"} else={<UsageCost env={props.env} metric={metric} />}>
              <UsageLimits env={props.env} />
            </If>
            <If when={limits.usageTab() === "tokens"}><UsageHeatmap store={store} mobile /></If>
          </>
        </If>
      </Scroll>
      <ChoiceSheet open={choosing() !== null} title={titles[choosing() ?? "range"]} choices={options[choosing() ?? "range"]()}
        selected={values[choosing() ?? "range"]()} onSelect={choose} onClose={() => choosing.set(null)} />
    </View>
  );
}
