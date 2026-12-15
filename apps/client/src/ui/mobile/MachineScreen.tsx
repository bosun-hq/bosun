import { Scroll, signal, Text, token, View } from "nsh";
import { runtimeLimitIsCurrent, type RuntimeSummary } from "@bosun/identity";
import { RuntimeDetail } from "../settings/RuntimeList";
import { RUNTIME_CREDENTIAL_STATEMENT } from "../../data/sign-in-commands";
import { runnableRuntimes } from "../../models";
import { compact } from "../../data/usageModel";
import { windowLabel, pct } from "../../data/limits";
import { runtimeNames, EXPERIMENTAL_TAG } from "../../data/runtime-labels";
import { measured } from "../measure";
import { touch } from "./touch";
import { runtimeById, type RuntimeId } from "../../data/runtime-registry";
import { cleanupOptions } from "../settings/machine-model";
import { privateNetworkControl, workspaceCleanupControl } from "../settings/MachinePage";
import { RuntimeUpdateSuggestion, updateChecksControl } from "../RuntimeUpdate";
import { Dot, Icon, RuntimeTile } from "../kit";
import type { MobileEnv } from "./env";
import { machineIcon } from "./format";
import { NavHeader, PillButton } from "./kit";
import { Block, PickerRow, SwitchRow } from "./settings/parts";
import { machineIsOnline, machinePresenceText, presenceKnown } from "./settings/settingsModel";
import type { Machine } from "../../data/types";
import type { Store } from "../../store";

function CleanupGroup(props: { machine: () => Machine; store: Store }) {
  const control = workspaceCleanupControl(props.machine, props.store);
  const open = signal(false);
  return (
    <If when={control.available()}>
      <Block label="工作区" testID="machine-workspace">
        <PickerRow testID="workspace-cleanup" label="自动清理隔离工作区" choices={cleanupOptions.map((option) => ({ id: option.value, label: option.label }))}
          value={control.value()!} open={open()} setOpen={open.set} onChange={(id) => void control.change(id as typeof cleanupOptions[number]["value"])} />
        <If when={control.failed()}><Text testID="workspace-cleanup-failed" class="px-3.5 pb-3 text-[15px] text-danger">未能保存，请重试。</Text></If>
      </Block>
    </If>
  );
}

function UpdateChecksGroup(props: { machine: () => Machine; store: Store }) {
  const control = updateChecksControl(props.machine, props.store);
  return <>
    <If when={control.state() === "operator_off"}>
      <Text testID="runtime-updates-operator-off" class="px-3.5 text-[13px] leading-[18px] text-description">运行时更新检查：已由这台机器的管理员关闭。</Text>
    </If>
    <If when={control.available()}>
      <Block testID="machine-runtime-updates">
        <SwitchRow testID="runtime-updates" label="检查运行时更新" checked={control.value()} disabled={control.disabled()}
          onChange={value => void control.change(value)} />
        <If when={control.failed()}><Text class="px-3.5 pb-3 text-[15px] text-danger">未能保存，请重试。</Text></If>
      </Block>
    </If>
  </>;
}

function PrivateNetworkGroup(props: { machine: () => Machine; store: Store }) {
  const control = privateNetworkControl(props.machine, props.store);
  return <If when={control.available()}>
    <Block label="连接" testID="machine-private-network">
      <SwitchRow testID="private-network" label="允许私网直连" checked={control.value()} disabled={control.disabled()}
        onChange={value => void control.change(value)} />
      <If when={control.failed()}><Text class="px-3.5 pb-3 text-[15px] text-danger">未能保存，请重试。</Text></If>
    </Block>
  </If>;
}

const num = { fontVariant: ["tabular-nums"] as ["tabular-nums"] };

function runtimeStatus(rt: RuntimeSummary, now: number) {
  if (rt.apiKeyAuth) return "API 密钥授权";
  const window = rt.limits.find(w => runtimeLimitIsCurrent(w, now) && (w.limited || w.remaining != null));
  if (window) return `${windowLabel(window.window)} ${window.limited ? "已达上限" : `剩余 ${pct(window.remaining!)}`}`;
  const reading = rt.nativeUsage?.find(r => r.unit === "%" || r.unit === "tokens");
  if (reading) return `${reading.label} ${compact(reading.value)}${reading.unit === "%" ? "%" : " token"}`;
  return "就绪";
}

// Read-only inventory. Details keep version, privacy and update information reachable.
function AvailableRuntimes(props: { env: MobileEnv; machine: Machine }) {
  const rows = () => runnableRuntimes(props.machine);
  return (
    <Block label="可用运行时" testID="machine-runtimes" footnote="运行时启停与用量来源请在该电脑的桌面端设置中管理。">
      <Each of={rows()} key={rt => rt.id}>{(rt, i) => {
        const label = runtimeNames[rt().id];
        const id = `settings-runtime:${props.machine.id}:${rt().id}`;
        const status = () => runtimeStatus(rt(), props.env.now());
        return (
          <View ref={touch(id)} testID={id} role="button" accessibilityLabel={[label, rt().version, status(), "详情"].filter(Boolean).join("，")}
            onPress={() => props.env.nav.push({ kind: "runtime", id: props.machine.id, runtime: rt().id })}
            class="min-h-[58px] flex-row items-center gap-3 px-3.5 py-2.5 active:bg-fill-weak" classList={{ "border-t border-hairline": i() > 0 }}>
            <RuntimeTile runtime={label} size={32} brand />
            <View class="min-w-0 flex-1 gap-0.5">
              <View class="flex-row flex-wrap items-center gap-1.5">
                <Text class="text-[15px] font-medium text-title">{label}</Text>
                <If when={runtimeById(rt().id)?.experimental}><Text class="rounded bg-fill-weak px-1 text-[11px] text-description">{EXPERIMENTAL_TAG}</Text></If>
                <If when={rt().version}>{version =>
                  <Text ref={measured(`row:runtime:${rt().id}:version`)} class="min-w-0 grow text-right font-mono text-xs text-description" style={num}>{version()}</Text>
                }</If>
              </View>
              <View ref={measured(`row:runtime:${rt().id}:login`)} class="flex-row items-center gap-1.5">
                <Dot color="bg-success" size={6} />
                <Text class="min-w-0 shrink text-[12.5px] text-description" style={num}>{status()}</Text>
              </View>
            </View>
          </View>
        );
      }}</Each>
      <If when={!rows().length}><Text class="px-3.5 py-4 text-sm text-description">暂无可用运行时</Text></If>
    </Block>
  );
}

export function MachineScreen(props: { env: MobileEnv; id: string }) {
  const { store, nav } = props.env;
  const machine = () => store.machine(props.id);
  return (
    <View testID="machine-screen" class="min-h-0 flex-1">
      <NavHeader title={machine()?.name ?? ""} backLabel="设置" onBack={nav.pop} />
      <Scroll testID="machine-scroll" class="min-h-0 flex-1" contentClass="gap-6 px-5 pt-3" contentStyle={{ paddingBottom: Math.max(props.env.bottomInset(), 32) }}>
        <If when={machine()} else={<Text testID="machine-missing" class="py-10 text-center text-[15px] text-description">这台机器已不在列表中</Text>}>
          {(current) => <>
            <View class="w-full items-center gap-2">
              <View class="items-center justify-center rounded-2xl border border-hairline bg-surface" style={{ width: 64, height: 64 }}>
                <Icon name={machineIcon(current())} size={32} color={token("body")} />
              </View>
              <Text testID="machine-name" role="header" class="max-w-full text-center text-[22px] font-bold leading-7 text-title">{current().name}</Text>
              <If when={machinePresenceText(current())}>
                <View class="max-w-full flex-row items-center justify-center gap-1.5">
                  <If when={presenceKnown(current())}><Dot color={machineIsOnline(current()) ? "bg-success" : "bg-fill-strong"} /></If>
                  <Text testID="machine-presence" class="min-w-0 shrink text-center text-[15px] leading-5 text-description">{machinePresenceText(current())}</Text>
                </View>
              </If>
            </View>
            <If when={current().runtimes}><AvailableRuntimes env={props.env} machine={current()} /></If>
            <RuntimeUpdateSuggestion machine={current()} store={store} />
            <UpdateChecksGroup machine={current} store={store} />
            <CleanupGroup machine={current} store={store} />
            <PrivateNetworkGroup machine={current} store={store} />
            <If when={store.inactiveMachines().find(entry => entry.machine.id === current().id)} else={
              <If when={!current().online && !current().presenceUnknown}>
                <Block label="旧设备管理" testID="mobile-machine-retire-block" footnote="隐藏后不计入在线统计与实时额度离线提示，历史对话与用量已保留，随时可恢复。">
                  <View class="flex-row items-center justify-between gap-3 px-3.5 py-3">
                    <Text class="min-w-0 flex-1 text-[15px] text-title">停用此离线设备</Text>
                    <PillButton testID="mobile-machine-retire" label="停用并隐藏" onPress={() => store.retireMachine(current().id)} />
                  </View>
                </Block>
              </If>
            }>{entry => (
              <Block label="旧设备状态" testID="mobile-machine-inactive-block">
                <View class="gap-2.5 px-3.5 py-3">
                  <Text class="text-[14px] leading-5 text-subtitle">
                    {entry().reason === "superseded"
                      ? `已与在线机器 ${(entry() as { reason: "superseded"; by: Machine }).by.name} 自动归并（共享已校验物理日志来源），历史对话与用量已保留。`
                      : current().presenceUnknown
                        ? "在线状态未知：当前无法确认该设备是否在线；它已停用并隐藏，历史对话与用量已保留。"
                        : "此离线设备已停用并隐藏，不计入在线统计或实时额度离线提示；历史对话与用量已保留。"}
                  </Text>
                  <If when={entry().reason === "retired"}>
                    <View class="flex-row">
                      <PillButton testID="mobile-machine-restore" label="恢复显示" onPress={() => store.restoreMachine(current().id)} />
                    </View>
                  </If>
                </View>
              </Block>
            )}</If>
          </>}
        </If>
      </Scroll>
    </View>
  );
}

export function RuntimeScreen(props: { env: MobileEnv; id: string; runtime: RuntimeId }) {
  const machine = () => props.env.store.machine(props.id);
  const runtime = () => runnableRuntimes(machine()).find(rt => rt.id === props.runtime);
  return <View class="min-h-0 flex-1">
    <NavHeader title={runtime() ? runtimeNames[props.runtime] : "运行时"} backLabel={machine()?.name ?? "机器"} onBack={props.env.nav.pop} />
    <Scroll class="min-h-0 flex-1" contentClass="p-4">
      <If when={runtime()} else={<Text class="text-description">此运行时暂不可用</Text>}>{rt =>
        <View class="gap-4">
          <Text class="text-[13px] leading-[18px] text-description">{RUNTIME_CREDENTIAL_STATEMENT}</Text>
          <RuntimeDetail machine={machine()!} runtime={rt()} store={props.env.store} now={props.env.now} usage={() => props.env.nav.push({kind: "runtime-usage", runtime: props.runtime})} />
        </View>
      }</If>
    </Scroll>
  </View>;
}
