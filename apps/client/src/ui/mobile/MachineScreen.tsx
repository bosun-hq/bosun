// Mobile-Machine: one machine's header, its runtimes (version, login, DSH's privacy line, the quota bar) and, where this client
// can sign the command, the cleanup of its isolated workspaces. The board's 接单权限, 自动接受来自 and 移除这台机器 groups have no
// client operation on main (no policy read or write, no removal command), so they are not drawn, not even disabled.
import { Scroll, signal, Text, token, View } from "nsh";
import { runtimeById } from "../../data/runtime-registry";
import { cleanupOptions } from "../settings/machine-model";
import { UsageSources } from "../settings/UsageSources";
import { RuntimeRows, privateNetworkControl, workspaceCleanupControl } from "../settings/MachinePage";
import { RuntimeUpdateLines, RuntimeUpdateSuggestion, updateChecksControl } from "../RuntimeUpdate";
import { Dot, Icon, seriesColor } from "../kit";
import { measured } from "../measure";
import type { MobileEnv } from "./env";
import { machineIcon } from "./format";
import { NavHeader } from "./kit";
import { Block, PickerRow, Rule, SwitchRow } from "./settings/parts";
import { RUNTIME_CREDENTIAL_STATEMENT, signInCommands } from "../../data/sign-in-commands";
import { SignInChoiceSheet } from "./SignInChoiceSheet";
import { touch } from "./touch";
import { machineIsOnline, machinePresenceText, presenceKnown, runtimeSection, type RuntimeFacts } from "./settings/settingsModel";
import type { Machine } from "../../data/types";
import type { Store } from "../../store";

function RuntimeRow(props: { facts: RuntimeFacts; machine: Machine; signIn: () => void }) {
  const f = () => props.facts;
  const clamped = (value: number) => Math.max(0, Math.min(1, value));
  return (
    <View testID={`runtime:${f().id}`} class="gap-2 px-3.5 py-2.5" style={{ minHeight: 44 }}>
      <View class="flex-row items-center gap-2">
        <View class="min-w-0 flex-1 gap-0.5">
          <View class="min-w-0 flex-row items-center gap-1.5">
            <If when={f().installed}><Dot color={runtimeById(f().id)?.settings.dot ?? seriesColor(f().name)} size={8} /></If>
            <Text class="shrink-0 text-[17px] leading-[22px]" classList={{ "text-body": f().installed, "text-description": !f().installed }}>{f().name}</Text>
            <If when={f().version}><Text ref={measured(`row:runtime:${f().id}:version`)} class="min-w-0 shrink truncate font-mono text-[13px] text-description">{f().version}</Text></If>
          </View>
          <If when={f().privacy}><Text testID={`runtime-privacy:${f().id}`} class="text-[13px] leading-[18px] text-description">{f().privacy}</Text></If>
          <If when={f().tag}><Text testID={`runtime-tag:${f().id}`} class="text-[13px] leading-[18px] text-description">{f().tag}</Text></If>
          <If when={f().blocked}><Text testID={`runtime-blocked:${f().id}`} class="text-[13px] leading-[18px] text-warning-fg">{f().blocked}</Text></If>
        </View>
        <Text ref={measured(`row:runtime:${f().id}:login`)} class="shrink-0 text-[15px] text-description">{f().installed ? f().login ?? "" : "未安装"}</Text>
      </View>
      <If when={f().quota}>{(quota) => <>
        <View accessibilityLabel={`额度剩余 ${Math.round(quota().remaining * 100)}%`} class="h-1 flex-row rounded-full bg-fill">
          <View testID={`runtime-quota-bar:${f().id}`} class={`h-1 rounded-full ${seriesColor(f().name)}`} style={{ flexGrow: clamped(quota().remaining), flexBasis: 0 }} />
          <View style={{ flexGrow: 1 - clamped(quota().remaining), flexBasis: 0 }} />
        </View>
        <Text testID={`runtime-quota:${f().id}`} class="text-[13px] leading-[18px] text-description">{quota().text}</Text>
      </>}</If>
      {/* The phone shows the same lines and offers Copy only. */}
      <If when={f().installed}><RuntimeUpdateLines id={f().id} machine={props.machine} touch /></If>
      <If when={f().installed && signInCommands(f().id).length > 0}>
        <View ref={touch(`sign-in:${f().id}`)} role="button" testID={`sign-in:${f().id}`} accessibilityLabel={`${f().name} 登录方式`}
          onPress={props.signIn} class="-my-1 self-start justify-center active:opacity-70" style={{ minHeight: 44, minWidth: 44 }}>
          <Text class="text-[13px] font-semibold text-title">登录方式</Text>
        </View>
      </If>
    </View>
  );
}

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
  const signingIn = signal<RuntimeFacts["id"] | undefined>(undefined);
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
            <If when={current().machineSettings?.runtimePreferences} else={
            <If when={runtimeSection(current(), props.env.now()).length > 0}>
              <Block label="运行时" testID="machine-runtimes" footnote={RUNTIME_CREDENTIAL_STATEMENT}>
                <Each of={runtimeSection(current(), props.env.now())} key={(facts) => facts.id}>{(facts, index) => <>
                  <If when={index() > 0}><Rule /></If>
                  <RuntimeRow facts={facts()} machine={current()} signIn={() => signingIn.set(facts().id)} />
                </>}</Each>
              </Block>
            </If>
            }>
              <Block label="运行时"><RuntimeRows machine={current()} store={store} /></Block>
            </If>
            <If when={current().machineSettings?.usageSources && store.source.commandActions?.addUsageSource}><UsageSources machine={current()} store={store} /></If>
            <RuntimeUpdateSuggestion machine={current()} store={store} />
            <UpdateChecksGroup machine={current} store={store} />
            <CleanupGroup machine={current} store={store} />
            <PrivateNetworkGroup machine={current} store={store} />
          </>}
        </If>
      </Scroll>
      <If when={signingIn()}>{(runtime) => <SignInChoiceSheet machineName={machine()?.name ?? ""} runtime={runtime()} onClose={() => signingIn.set(undefined)} />}</If>
    </View>
  );
}
