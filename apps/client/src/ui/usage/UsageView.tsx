// The usage page (#53; Usage-Cost and Usage-Limits boards): the content of the workspace panel. The
// breadcrumb, filters, range, view switch, refresh and close live in the window's top bar
// (UsageBar); nothing else sits above the content.
import { computed, effect, platform, Scroll, Text, View } from "nsh";
import { runtimeNames } from "../../data/runtime-registry";
import { UsageReading } from "../settings/UsageSources";
import { asGroup } from "../a11y";
import { rangeLength } from "../../data/usageModel";
import { usageAccounts, usageHistory } from "../../data/usage-history";
import type { Store } from "../../store";
import { CostTab } from "./CostTab";
import { LiveQuotaTab } from "./LiveQuotaTab";
import { measured } from "../measure";
import { UsageSwitches, usageCompact, usageStacked } from "./UsageBar";

export function UsageView(props: { store: Store }) {
  const s = props.store;
  const l = s.limits;
  const scope = () => ({ machineId: l.usageMachine(), runtime: l.usageRuntime() });
  const availableAccounts = computed(() => usageAccounts(s.machines(), scope()));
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
  const note = "text-sm text-description";
  return (
    <View testID="usage-view" class="flex-1">
      <Scroll {...asGroup} testID="usage-scroll" accessibilityLabel="用量" class="flex-1" contentClass={`items-center pb-16 pt-10 ${usageCompact() ? "px-4" : "px-6"}`}>
        <View class="w-full gap-6" style={{ maxWidth: l.usageTab() === "limits" ? 960 : 1120 }}>
          <RuntimeUsageReadings store={s} />
          <If when={usageStacked(s)}>
            <View ref={measured("usage-switches")} class="flex-row flex-wrap items-center gap-2"><UsageSwitches store={s} /></View>
          </If>
          <If when={l.usageTab() === "limits"} else={
            <If when={history()} else={
              <Text testID="usage-history-unavailable" class={note}>暂无数据</Text>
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
                    <Text testID="usage-history-empty" class={note}>暂无数据</Text>
                  }>
                    <CostTab store={s} report={report} metric={metric} />
                  </If>
                </View>
              )}
            </If>
          }>
            <LiveQuotaTab store={s} account={l.usageAccount} />
          </If>
        </View>
      </Scroll>
    </View>
  );
}

export function RuntimeUsageReadings(props: { store: Store }) {
  const s = props.store, l = s.limits;
  const scope = () => ({ machineId: l.usageMachine(), runtime: l.usageRuntime() });
  const firstDay = () => new Date(l.source.now() - (rangeLength(l.usageRange()) - 1) * 86_400_000).toISOString().slice(0, 10);
  return <>
    <Each of={s.machines().filter(m => !scope().machineId || scope().machineId === m.id)}>{m =>
      <Each of={(m().machineSettings?.usageSources ?? []).filter(r => m().runtimes?.some(rt =>
        (r.runtime === "all" || r.runtime === rt.id) && (!scope().runtime || scope().runtime === runtimeNames[rt.id])))}>
        {r => <UsageReading report={r()} />}
      </Each>
    }</Each>
    <Each of={s.machines().filter(m => !scope().machineId || scope().machineId === m.id)}>{m =>
      <Each of={(m().runtimes ?? []).filter(rt => rt.nativeUsage?.length && (!scope().runtime || scope().runtime === runtimeNames[rt.id]))}>{rt =>
        <View class="gap-1">
          <Text class="text-sm text-title">{m().name} · {runtimeNames[rt().id]}</Text>
          <Each of={rt().nativeUsage ?? []}>{item =>
            <Text class="text-xs text-description">{item().label} · {item().value}{item().unit}{item().resetAt ? " · " + new Date(item().resetAt!).toLocaleString() + " 重置" : ""}</Text>
          }</Each>
        </View>
      }</Each>
    }</Each>
    <If when={l.usageTab() === "tokens"}>
      <Each of={s.machines().filter(m => !scope().machineId || scope().machineId === m.id)}>{m =>
        <Each of={(m().runtimes ?? []).filter(rt => (rt.turnUsage?.length || rt.contextUsage) && (!scope().runtime || scope().runtime === runtimeNames[rt.id]))}>{rt =>
          <View class="gap-1">
            <Text class="text-sm text-title">{m().name} · {runtimeNames[rt().id]}</Text>
            <If when={rt().contextUsage}>{context =>
              <Text class="text-xs text-description">最近上下文 · {context().used} / {context().size} tokens</Text>
            }</If>
            <Each of={(rt().turnUsage ?? []).filter(row => row.day >= firstDay())}>{row =>
              <Text class="text-xs text-description">{row().day} · {row().thread || "当日合计"} · 输入 {row().input} · 输出 {row().output} · 缓存 {row().cached}</Text>
            }</Each>
          </View>
        }</Each>
      }</Each>
    </If>
  </>;
}
