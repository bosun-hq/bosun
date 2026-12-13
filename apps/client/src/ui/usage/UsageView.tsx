// The usage page (#53; Usage-Cost and Usage-Limits boards): the content of the workspace panel. The
// breadcrumb, filters, range, view switch, refresh and close live in the window's top bar
// (UsageBar); nothing else sits above the content.
import { computed, effect, platform, Scroll, signal, Text, View } from "nsh";
import { runtimeReadingSections, RuntimeUsageReadings } from "./RuntimeUsageReadings";
import { Button } from "../kit";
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

function HistoryImport(props: { store: Store }) {
  const { store } = props;
  const sending = signal(false);
  const failed = signal(false);
  const target = () => store.machines().find(m => m.usageImport &&
    (!store.limits.usageMachine() || m.id === store.limits.usageMachine()));
  const active = () => target()?.usageImport === "running";
  const busy = () => sending() || active();
  const offline = () => !target()?.online || store.connection() !== "connected";
  const start = async () => {
    const machine = target();
    const actions = store.source.commandActions;
    if (!machine || !actions?.importUsageHistory || busy() || offline()) return;
    sending.set(true);
    failed.set(false);
    try {
      await actions.importUsageHistory(machine.id);
      await store.reloadMachines().catch(() => {});
    } catch { failed.set(true); }
    finally { sending.set(false); }
  };
  const message = () => {
    if (offline()) return "本机服务离线，恢复连接后可导入。";
    if (active()) return "正在后台导入历史用量，可以离开此页。";
    if (failed() || target()?.usageImport === "failed") return "历史用量导入失败，可重试。";
    if (target()?.usageImport === "complete") return "上次导入已完成。再次导入可更新历史统计。";
    return "仅在导入时读取本机已启用 Agent 的历史用量，不导入对话。";
  };
  return <If when={target() && store.source.commandActions?.importUsageHistory && !store.source.readOnly}>
    <View testID="usage-import" class="flex-row flex-wrap items-center gap-3">
      <Text role="summary" class="min-w-0 flex-1 text-xs leading-5 text-description">{message()}</Text>
      <Button compact testID="usage-import-start" variant="secondary" disabled={busy() || offline()}
        label={busy() ? "导入中…" : "导入历史用量"} onPress={() => void start()} />
    </View>
  </If>;
}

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
          <Each of={s.machines().filter(m => (!l.usageMachine() || l.usageMachine() === m.id) &&
            (!l.usageRuntime() || l.usageRuntime() === LOGIN_PROBE_RUNTIME.label) && codexProbeFailed(m))} key={m => m.id}>
            {machine => <View class="flex-row items-center gap-2">
              <RuntimeLogo runtime={LOGIN_PROBE_RUNTIME.label} size={16} />
              <RuntimeRetry id={`usage-recheck:${machine().id}`} machine={s.machineLabel(machine().id)}
                offline={!machine().online || !!machine().presenceUnknown || s.connection() !== "connected"}
                onRetry={() => recheckRuntimes(s, machine().id)} />
            </View>}
          </Each>
          <If when={l.usageTab() !== "limits"}><HistoryImport store={s} /></If>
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
