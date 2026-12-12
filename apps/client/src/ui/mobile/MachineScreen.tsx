import { Scroll, signal, Text, token, View } from "nsh";
import { installed, RuntimeDetail, RuntimeRows } from "../settings/RuntimeList";
import { runtimeById, type RuntimeId } from "../../data/runtime-registry";
import { cleanupOptions } from "../settings/machine-model";
import { UsageSources } from "../settings/UsageSources";
import { privateNetworkControl, workspaceCleanupControl } from "../settings/MachinePage";
import { RuntimeUpdateSuggestion, updateChecksControl } from "../RuntimeUpdate";
import { Dot, Icon } from "../kit";
import type { MobileEnv } from "./env";
import { machineIcon } from "./format";
import { NavHeader } from "./kit";
import { Block, PickerRow, SwitchRow } from "./settings/parts";
import { RUNTIME_CREDENTIAL_STATEMENT } from "../../data/sign-in-commands";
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
            <If when={current().runtimes}>
              <Block label="智能体" testID="machine-runtimes" footnote={RUNTIME_CREDENTIAL_STATEMENT}>
                <RuntimeRows machine={current()} store={store} push={runtime => nav.push({ kind: "runtime", id: current().id, runtime })} />
              </Block>
            </If>
            <If when={current().machineSettings?.usageSources && store.source.commandActions?.addUsageSource}><UsageSources machine={current()} store={store} /></If>
            <RuntimeUpdateSuggestion machine={current()} store={store} />
            <UpdateChecksGroup machine={current} store={store} />
            <CleanupGroup machine={current} store={store} />
            <PrivateNetworkGroup machine={current} store={store} />
          </>}
        </If>
      </Scroll>
    </View>
  );
}

export function RuntimeScreen(props: { env: MobileEnv; id: string; runtime: RuntimeId }) {
  const machine = () => props.env.store.machine(props.id);
  const runtime = () => machine() && installed(machine()!).find(rt => rt.id === props.runtime);
  return <View class="min-h-0 flex-1">
    <NavHeader title={runtimeById(props.runtime)?.label ?? ""} backLabel={machine()?.name ?? "机器"} onBack={props.env.nav.pop} />
    <Scroll class="min-h-0 flex-1" contentClass="p-4">
      <If when={runtime()} else={<Text class="text-description">机器未上报这个智能体</Text>}>{rt =>
        <RuntimeDetail machine={machine()!} runtime={rt()} store={props.env.store} now={props.env.now} usage={() => props.env.nav.push({kind: "runtime-usage", runtime: props.runtime})} />
      }</If>
    </Scroll>
  </View>;
}
