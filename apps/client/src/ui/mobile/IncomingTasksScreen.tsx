// Phone inbox screen and shared entry row for signed incoming task-admission offers (Issue #967).
import { computed, Scroll, Text, token, View } from "nsh";
import { IncomingTasks } from "../IncomingTasks";
import { isPendingOffer } from "../incomingTasksModel";
import { Icon } from "../kit";
import type { MobileEnv } from "./env";
import { GroupRow, NavHeader, StatePill } from "./kit";

/** Compact inbox entry row shared by `ThreadList` (when pending > 0) and `SubtaskList` (always when `incomingTasks` exists). */
export function IncomingEntryRow(props: { env: MobileEnv; testID: string; alwaysShow?: boolean }) {
  const { env, testID, alwaysShow } = props;
  const { store, nav } = env;
  const readNow = env.incomingNow ?? env.now;
  const open = () => { store.clearIncomingFocus(); nav.push({ kind: "incoming" }); };
  const info = computed(() => {
    const entries = store.incomingTasks?.entries() ?? [];
    const pending = entries.filter((e) => isPendingOffer(e, readNow()));
    const n = pending.length;
    return {
      show: !!store.incomingTasks && (!!alwaysShow || n > 0),
      pending: n,
      border: n > 0 ? "border-warning-border" : "border-hairline",
      icon: n > 0 ? token("warning-fg") : token("description"),
      label: n > 0 ? `接单请求，${n} 条待处理` : "接单请求",
      sub: n === 1 ? `${store.machineLabel(pending[0]!.request.source)} → ${store.machineLabel(pending[0]!.request.target)}` : n > 1 ? `${n} 条等待你允许` : "",
      tail: entries.length > 0 ? `${entries.length} 条` : "无",
    };
  });
  return (
    <If when={info().show}>
      <View class={`mt-2 overflow-hidden rounded-2xl border bg-surface ${info().border}`}>
        <GroupRow testID={testID} tall={info().pending > 0} label={info().label} onPress={open}>
          <Icon name="shield" size={16} color={info().icon} />
          <View class="min-w-0 flex-1">
            <Text class="truncate text-sm font-medium leading-5 text-title">接单请求</Text>
            <If when={info().sub}><Text class="truncate text-xs leading-4 text-description">{info().sub}</Text></If>
          </View>
          <If when={info().pending > 0} else={<Text class="text-xs text-description">{info().tail}</Text>}>
            <StatePill testID={`${testID}:badge`} text={`${info().pending} 条待处理`} tone="warning" />
          </If>
        </GroupRow>
      </View>
    </If>
  );
}

export function IncomingTasksScreen(props: { env: MobileEnv }) {
  const { store, nav, settingsAccount, now, bottomInset } = props.env;
  const devices = settingsAccount?.devices;
  return (
    <View testID="incoming-tasks-screen" class="min-h-0 flex-1">
      <NavHeader title="接单请求" onBack={nav.pop} />
      <If when={store.connection() !== "connected"}>
        <Text testID="incoming-offline-banner" class="px-5 py-1.5 text-xs leading-4 text-warning-fg">当前已离线，重新连接后可处理接单请求。</Text>
      </If>
      <Scroll class="min-h-0 flex-1" contentClass="px-5 pt-2" contentStyle={{ paddingBottom: Math.max(bottomInset(), 24) }}>
        <IncomingTasks mobile store={store} inbox={store.incomingTasks} now={now} devices={devices} />
      </Scroll>
    </View>
  );
}
