// The usage page (#53; Usage-Cost and Usage-Limits boards): the content of the workspace panel. The
// breadcrumb, filters, range, view switch, refresh and close live in the window's top bar
// (UsageBar); nothing else sits above the content.
import { computed, effect, platform, Scroll, Text, View } from "nsh";
import { runtimeReadingSections, RuntimeUsageReadings } from "./RuntimeUsageReadings";
import { HistoryImportIntroduction } from "./HistoryImport";
import { LOGIN_PROBE_RUNTIME } from "../../data/runtime-registry";
import { codexProbeFailed } from "../../models";
import { RuntimeLogo } from "../RuntimeLogo";
import { RuntimeRetry, recheckRuntimes } from "../RuntimeRetry";
import { asGroup } from "../a11y";
import { usageAccounts, usageHistory } from "../../data/usage-history";
import type { Store } from "../../store";
import { CostTab } from "./CostTab";
import { UsageHeatmap } from "./UsageHeatmap";
import { LiveQuotaTab } from "./LiveQuotaTab";
import { PAGE_MAX_WIDTH } from "./detailColumns";
import { measured } from "../measure";
import { UsageSwitches, usageCompact, usageStacked } from "./UsageBar";
import { UsageConsentDenied, UsageConsentPrompt } from "./UsageConsent";

export function UsageView(props: { store: Store }) {
  const s = props.store;
  const l = s.limits;
  const scope = () => ({ machineId: l.usageMachine(), runtime: l.usageRuntime() });
  const usageMachines = s.usageConsent.machinesForUsage;
  const scopedMachines = () => l.usageTab() === "limits" ? usageMachines() : s.usageConsent.allMachinesForUsage();
  const availableAccounts = computed(() => {
    if (!s.usageConsent.canReadUsage()) return [];
    l.usageStamp();
    l.now();
    return usageAccounts(scopedMachines(), scope(), {
      liveOnly: l.usageTab() === "limits",
      now: l.source.now(),
      range: l.usageRange(),
    });
  });
  const history = computed(() => {
    if (!s.usageConsent.canReadUsage()) return null;
    l.usageStamp();
    l.now();
    return usageHistory(s.usageConsent.allMachinesForUsage(), { ...scope(), account: l.usageAccount() }, l.source.now(), l.usageRange());
  });
  if (platform.os === "ios") s.sidebarOpen.set(false);
  effect(() => {
    const selected = l.usageMachine();
    if (selected !== null && !scopedMachines().some(machine => machine.id === selected)) {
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
      <If when={s.usageConsent.canReadUsage()}><HistoryImportIntroduction store={s} /></If>
      <Scroll {...asGroup} testID="usage-scroll" accessibilityLabel="用量" class="flex-1" contentClass={`items-center pb-[52px] ${usageCompact(s) ? "px-5 pt-6" : "px-11 pt-[30px]"}`}>
        <View class="w-full gap-7" style={{ maxWidth: PAGE_MAX_WIDTH }}>
          <If when={usageStacked(s)}>
            <View ref={measured("usage-switches")} class="flex-row flex-wrap items-center gap-2"><UsageSwitches store={s} /></View>
          </If>
          <If when={s.usageConsent.needsPrompt()}>
            <UsageConsentPrompt store={s} />
          </If>
          <If when={s.usageConsent.denied()}>
            <UsageConsentDenied store={s} />
          </If>
          <If when={s.usageConsent.canReadUsage()}>
            <>
              <Each of={usageMachines().filter(m => (!l.usageMachine() || l.usageMachine() === m.id) &&
                (!l.usageRuntime() || l.usageRuntime() === LOGIN_PROBE_RUNTIME.label) && codexProbeFailed(m))} key={m => m.id}>
                {machine => <View class="flex-row items-center gap-2">
                  <RuntimeLogo runtime={LOGIN_PROBE_RUNTIME.label} size={16} />
                  <RuntimeRetry id={`usage-recheck:${machine().id}`} machine={s.machineLabel(machine().id)}
                    offline={!machine().online || !!machine().presenceUnknown || s.connection() !== "connected"}
                    onRetry={() => recheckRuntimes(s, machine().id)} />
                </View>}
              </Each>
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
                      <If when={report().unresolvedLegacyMachines?.length}>
                        <Text testID="usage-history-legacy-excluded" class={note}>
                          {`已从多机合计中排除缺少来源校验的旧版记录：${report().unresolvedLegacyMachines!.map(m => m.name).join("、")}（可在机器筛选中单独查看）。`}
                        </Text>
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
            </>
          </If>
        </View>
      </Scroll>
    </View>
  );
}
