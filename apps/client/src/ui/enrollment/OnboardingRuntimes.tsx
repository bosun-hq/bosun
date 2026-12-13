import { cleanup, computed, effect, signal, Text, token, View, windowSize } from "nsh";
import { Switch } from "nsh/base";
import type { RuntimeSummary } from "@bosun/identity";
import { machineReachable } from "../../data/machine-settings";
import { profileOffer, runtimeRowBlock } from "../../data/native-profiles";
import { RUNTIMES, runtimeById, type ClientRuntime, type RuntimeId } from "../../data/runtime-registry";
import { signInCommands } from "../../data/sign-in-commands";
import { runnableRuntimes, runtimeAuthenticated } from "../../models";
import type { Store } from "../../store";
import { Button, CopyButton, Dot, Icon, ink, switchPosition } from "../kit";
import type { LocalService } from "../local-service/service";
import { SignInSteps } from "../SignInSheet";
import { openRuntimeDocs } from "../RuntimeUpdate";

const experimental = (entry: ClientRuntime) => !!(entry.experimental || entry.profile);
const listClass = "overflow-hidden rounded-2xl border border-hairline bg-surface shadow-xs";

export function runtimeSetup(store: Store, service: LocalService, next: () => void) {
  // The directory's installedRuntimes includes disabled CLIs. The writer filters out
  // uninstalled ones before publishing. Never substitute a different online machine.
  const machine = computed(() => store.machines().find(item => item.id === service.device()));
  const inventory = computed(() => machine()?.installedRuntimes ?? machine()?.runtimes);
  const rows = computed(() => (inventory() ?? []).filter(row =>
    runtimeById(row.id) && (!("installed" in row) || row.installed === true)));
  const saving = signal(false);
  const failed = signal<RuntimeId | null>(null);
  const refreshing = signal(false);
  const refreshFailed = signal(false);
  const localError = () => {
    const state = service.state();
    return state.status !== "ready" && state.status !== "starting" && state.status !== "restarting" ? service.banner()?.text ?? "本地服务暂不可用，请重试。" : undefined;
  };
  const scanning = computed(() => !localError() &&
    (refreshing() || inventory() == null || machine()?.runtimeScanPending === true || service.state().status !== "ready"));
  const slow = signal(false);
  effect(() => {
    slow.set(false);
    if (!scanning()) return;
    const timer = setTimeout(() => slow.set(true), 2000);
    return () => clearTimeout(timer);
  });
  const choices = signal<Record<string, boolean>>({});
  const edited = new Set<string>();
  const key = (id: RuntimeId, device = service.device()) => `${device}:${id}`;
  const choose = (id: RuntimeId, enabled: boolean) => {
    edited.add(key(id));
    choices.update(before => ({ ...before, [key(id)]: enabled }));
    failed.set(null);
  };
  const enabled = (rt: RuntimeSummary) => choices()[key(rt.id)] ??
    (!experimental(runtimeById(rt.id)!) && runtimeAuthenticated(rt) && rt.healthy !== false &&
      !machine()?.machineSettings?.runtimePreferences?.disabled.includes(rt.id));
  // Preview the selection using the same health, login and signed profile gates
  // as the workspace. A preference cannot override the daemon's operator policy.
  const projected = () => ({ name: machine()?.name ?? "这台机器", runtimes: rows(), taskProfileChildren: machine()?.taskProfileChildren });
  const ready = computed(() => runnableRuntimes(projected()).filter(enabled).length);
  const blocked = (rt: RuntimeSummary) => {
    if (!runtimeAuthenticated(rt)) return undefined;
    const offer = profileOffer(projected(), rt.id);
    return runtimeRowBlock(rt.id, rt, projected().name) ?? (offer && !offer.offered ? offer.reason :
      rt.healthy === false ? "健康检查未通过，请重新检测。" : undefined);
  };
  let disposed = false;
  cleanup(() => { disposed = true; });

  async function refresh() {
    if (refreshing() || saving()) return;
    refreshFailed.set(false);
    refreshing.set(true);
    try {
      if (localError()) {
        if (service.state().status === "disabled") await service.enable();
        else await service.retry();
      } else {
        const id = service.device();
        if (id && store.source.commandActions?.refreshRuntimes) await store.source.commandActions.refreshRuntimes(id);
      }
      if (!disposed) {
        await store.reloadMachines();
        if (!disposed && inventory()?.length === 0 && !localError()) failed.set(null);
      }
    } catch {
      if (!disposed) refreshFailed.set(true);
    } finally {
      if (!disposed) refreshing.set(false);
    }
  }

  // machine_runtime_set checks a machine-wide revision and advances it once per
  // accepted command. Inventory publication may lag the signed result. Keep only
  // this batch's acknowledgements for retries, never mutate the store's inventory.
  let accepted: { machine: string; revision: number; disabled: Set<string> } | undefined;
  const cannotContinue = () => scanning() || saving() || refreshing() || !!localError() ||
    (!rows().length && (!!failed() || refreshFailed()));
  async function save() {
    if (cannotContinue()) return;
    const target = machine();
    const desired = rows().map(rt => ({ id: rt.id, on: enabled(rt) }));
    if (!target) return;
    if (!desired.length) return next();
    saving.set(true);
    failed.set(null);
    for (const { id, on } of desired) {
      if (disposed) return;
      const current = machine();
      const prefs = current?.machineSettings?.runtimePreferences;
      if (prefs && (accepted?.machine !== target.id || prefs.revision >= accepted.revision)) {
        accepted = { machine: target.id, revision: prefs.revision, disabled: new Set(prefs.disabled) };
      }
      try {
        if (!current || current.id !== target.id || !prefs || !accepted || accepted.machine !== current.id ||
          !rows().some(row => row.id === id)) throw new Error("inventory changed");
        // An explicit opt-in is a preference even if the fresh daemon still
        // has that runtime enabled by default.
        if (accepted.disabled.has(id) === !on && !edited.has(key(id))) continue;
        const actions = store.source.commandActions;
        if (!machineReachable(current) || !actions?.setRuntimeEnabled) throw new Error("unavailable");
        await actions.setRuntimeEnabled(current.id, id, on, accepted.revision);
        edited.delete(key(id, target.id));
        accepted.revision++;
        if (on) accepted.disabled.delete(id);
        else accepted.disabled.add(id);
      } catch {
        if (disposed) return;
        await store.reloadMachines().catch(() => {});
        if (disposed) return;
        failed.set(id);
        saving.set(false);
        return;
      }
    }
    if (!disposed) await store.reloadMachines().catch(() => {});
    if (!disposed) {
      saving.set(false);
      if (machine()?.id !== target.id || localError() || scanning()) failed.set(desired[0]!.id);
      else next();
    }
  }
  return { machine, rows, choose, enabled, ready, blocked, scanning, slow, refreshing, refreshFailed, refresh, saving, failed, cannotContinue, save, localError };
}
type Setup = ReturnType<typeof runtimeSetup>;

function RuntimeRow(props: { rt: RuntimeSummary; model: Setup; first: boolean }) {
  const { model } = props;
  const entry = () => runtimeById(props.rt.id)!;
  const name = () => entry().label;
  const checked = () => model.enabled(props.rt);
  const translate = switchPosition(checked, 16);
  const loggedIn = () => runtimeAuthenticated(props.rt);
  const hasCommand = () => signInCommands(props.rt.id).length > 0;
  const expanded = signal(false);
  const profile = () => entry().profile;
  const machine = () => model.machine()?.name ?? "这台机器";
  return <View testID={`onboarding-runtime:${props.rt.id}`} class="gap-3 px-4 py-3.5"
    classList={{ "border-t border-hairline": !props.first }}>
    <View class="flex-row items-center gap-3">
      <View class="h-[34px] w-[34px] shrink-0 items-center justify-center rounded-[10px]"
        classList={entry().series ? { [entry().series!.tile]: true } : { "border border-hairline bg-fill-weak": true }}>
        <Icon decorative name={entry().series ? entry().mark.icon : "terminal"} size={16}
          color={entry().series ? token(entry().mark.color) : ink.subtitle} />
      </View>
      <View class="min-w-0 flex-1 gap-[3px]">
        <View class="flex-row flex-wrap items-center gap-x-2 gap-y-1">
          <Text class="text-sm font-medium leading-5 text-title">{name()}</Text>
          <If when={props.rt.version}><Text class="min-w-0 shrink truncate font-mono text-[11.5px] tabular-nums text-description">{props.rt.version}</Text></If>
          <If when={experimental(entry())}>
            <Text class="rounded-full border border-hairline bg-fill-weak px-[7px] py-px text-[11px] text-description">实验性</Text>
          </If>
        </View>
        <View class="flex-row items-center gap-[5px]">
          <Dot color={loggedIn() ? "bg-success" : "bg-helper"} />
          <Text class="min-w-0 flex-1 text-[12.5px] leading-4 text-subtitle">
            {props.rt.apiKeyAuth ? "API 密钥授权" : loggedIn() ? "已登录" : props.rt.login === "unknown" ? "状态待确认" :
              windowSize().width < 480 ? "未登录" : "未登录 · 登录后才显示在首页"}
          </Text>
        </View>
      </View>
      <If when={!loggedIn()}>
        <View role="button" testID={`onboarding-login:${props.rt.id}`} accessibilityState={{ expanded: expanded() }}
          accessibilityLabel={`${name()} 登录指引`} onPress={() => expanded.set(!expanded())}
          focusVisibleStyle={{ outlineWidth: 2, outlineOffset: 2, outlineColor: token("ring") }}
          class="h-7 shrink-0 justify-center rounded-full px-2 hover:bg-fill-weak active:bg-fill">
          <Text class="text-xs font-medium text-subtitle">{expanded() ? "收起" : hasCommand() ? "登录命令" : "登录指引"}</Text>
        </View>
      </If>
      <Switch testID={`onboarding-toggle:${props.rt.id}`} accessibilityLabel={`启用 ${name()}`} checked={checked()}
        disabled={model.saving()} onChange={({ checked }) => model.choose(props.rt.id, checked)}
        trackClass="h-[22px] w-[38px] shrink-0 justify-center rounded-full border border-hairline bg-fill-medium checked:border-primary checked:bg-primary disabled:opacity-50 focus-visible:ring-2 focus-visible:ring-ring"
        thumbStyle={{ translate }} thumbClass="ml-0.5 h-4 w-4 rounded-full bg-subtitle shadow-xs checked:bg-primary-foreground transition-transform duration-100 active:scale-x-[1.1] motion-reduce:transition-none motion-reduce:active:scale-x-100" />
    </View>
    <If when={checked() ? profile() : undefined}>{p =>
      <View testID={`onboarding-profile:${props.rt.id}`} class="gap-2 rounded-xl border border-hairline bg-fill-weak p-3">
        <Text class="text-[12.5px] leading-[18px] text-subtitle">
          {p().summary ?? p().statement(machine(), props.rt.relaysQuestions).slice(0, 2).join("")}
        </Text>
      </View>
    }</If>
    <If when={model.blocked(props.rt)}>{reason => <Text class="text-xs leading-4 text-warning-fg">{reason()}</Text>}</If>
    <If when={!loggedIn() && expanded()}>
      <View class="gap-2 rounded-xl border border-hairline bg-fill-weak p-3">
        <If when={hasCommand()} else={<Text class="text-[12.5px] leading-[18px] text-subtitle">{`请在本机打开 ${name()}，按提示完成授权后重新检测。`}</Text>}>
          <SignInSteps runtime={props.rt.id} machineName={machine()} />
        </If>
        <View class="items-start"><Button compact label="重新检测登录状态" testID={`onboarding-recheck:${props.rt.id}`}
          onPress={model.refresh} disabled={model.saving()} /></View>
      </View>
    </If>
    <If when={model.failed() === props.rt.id}>
      <View class="flex-row items-center gap-2">
        <Text role="alert" class="min-w-0 flex-1 text-xs leading-4 text-danger">{`未能保存 ${name()} 的设置，请重试。`}</Text>
        <Button compact testID="onboarding-save-retry" label="重试" onPress={model.save} />
      </View>
    </If>
  </View>;
}

function Group(props: { model: Setup; experimental: boolean }) {
  const rows = computed(() => props.model.rows().filter(rt => experimental(runtimeById(rt.id)!) === props.experimental));
  return <If when={rows().length > 0}>
    <View class="mt-6 gap-2">
      <View class="flex-row flex-wrap items-center justify-between gap-1">
        <Text class="text-[12.5px] font-medium text-subtitle">{props.experimental ? "已检测的实验性运行时" : "已检测 · 可直接启用"}</Text>
        <Text class="text-xs text-description">{props.experimental ? "默认关闭 · 按需开启" : "稳定运行时"}</Text>
      </View>
      <View class={listClass}>
        <Each of={rows()} key={rt => rt.id}>{(rt, i) => <RuntimeRow rt={rt()} model={props.model} first={i() === 0} />}</Each>
      </View>
    </View>
  </If>;
}

function Scanning(props: { slow: boolean }) {
  return <View role="group" testID="onboarding-scanning" accessibilityLabel="正在检测本机运行时" class="mt-6 gap-3">
    <View class={listClass}>
      <Each of={[120, 96, 140]}>{(width, index) =>
        <View class="flex-row items-center gap-3 px-4 py-3.5 animate-pulse motion-reduce:animate-none"
          classList={{ "border-t border-hairline": index() !== 0 }}>
          <View class="h-[34px] w-[34px] rounded-[10px] bg-fill" />
          <View class="min-w-0 flex-1 gap-1.5">
            <View class="h-3.5 max-w-full rounded-lg bg-fill" style={{ width: width() }} />
            <View class="h-[11px] max-w-full rounded-lg bg-fill" style={{ width: width() + 48 }} />
          </View>
          <View class="h-[22px] w-[38px] rounded-full bg-fill" />
        </View>
      }</Each>
    </View>
    <If when={props.slow}><Text role="summary" class="text-[13px] text-description">正在检测本机已安装的 CLI…</Text></If>
  </View>;
}

function installCommand(entry: ClientRuntime) {
  const npm = entry.updates?.routes?.find(route => route.kind === "npm_global");
  return npm && `npm install -g ${npm.package}`;
}

function InstallCommand(props: { command: string }) {
  return <View class="flex-row items-center gap-2 rounded-[9px] border border-hairline bg-surface px-2.5 py-[7px]">
    <View selectable class="min-w-0 flex-1"><Text class="font-mono text-[12.5px] tabular-nums text-title">{props.command}</Text></View>
    <CopyButton compact text={props.command} testID={`onboarding-copy:${props.command}`} />
  </View>;
}

function InstallHelp() {
  const open = signal(false);
  return <View class="mt-2 gap-2">
    <View class="items-start">
      <View role="button" testID="onboarding-supported" accessibilityLabel="查看全部支持的运行时"
        accessibilityState={{ expanded: open() }} onPress={() => open.set(!open())}
        focusVisibleStyle={{ outlineWidth: 2, outlineOffset: 2, outlineColor: token("ring") }}
        class="h-6 flex-row items-center gap-1 rounded-lg hover:bg-fill-weak active:bg-fill">
        <Icon name={open() ? "chevronDown" : "chevronRight"} size={14} color={ink.description} decorative />
        <Text class="text-xs font-medium tabular-nums text-description">{open() ? "收起安装说明" : `查看全部支持的 ${RUNTIMES.length} 个运行时`}</Text>
      </View>
    </View>
    <If when={open()}>
      <Each of={RUNTIMES}>{entry =>
        <View class="gap-2 border-t border-hairline py-2">
          <View class="flex-row flex-wrap items-center justify-between gap-2">
            <Text class="text-sm font-medium text-title">{entry().label}</Text>
            <If when={entry().updates?.docs}>{url => <Button compact label="安装说明" onPress={() => openRuntimeDocs(url())} />}</If>
          </View>
          <If when={installCommand(entry())} else={
            <If when={entry().updates?.updatedBy}><Text class="text-xs text-description">{entry().updates?.updatedBy}</Text></If>
          }>{command => <InstallCommand command={command()} />}</If>
        </View>
      }</Each>
    </If>
  </View>;
}

export function OnboardingRuntimes(props: { model: Setup }) {
  const { model } = props;
  const missing = () => RUNTIMES.length - model.rows().length;
  return <>
    <If when={model.localError()}>{error =>
      <Text role="alert" class="mt-6 text-sm leading-5 text-danger">{error()}</Text>
    }</If>
    <If when={model.scanning() && !model.rows().length}><Scanning slow={model.slow()} /></If>
    <If when={!model.localError() && (!model.scanning() || model.rows().length > 0)}>
      <If when={model.rows().length > 0} else={
        <View testID="onboarding-empty" class="mt-6 gap-3.5 rounded-2xl border border-hairline bg-surface px-6 py-7">
          <View class="h-9 w-9 items-center justify-center rounded-[10px] border border-hairline bg-fill-weak">
            <Icon name="terminal" size={18} color={ink.description} decorative />
          </View>
          <View class="gap-1">
            <Text class="text-[15px] font-medium text-title">本机暂未检测到已安装的 Agent CLI</Text>
            <Text class="text-[13px] leading-5 text-description">先安装至少一个受支持的 CLI，再点击重新检测。</Text>
          </View>
          <Each of={RUNTIMES.filter(rt => !experimental(rt))}>{entry =>
            <If when={installCommand(entry())}>{command => <InstallCommand command={command()} />}</If>
          }</Each>
          <View class="items-start">
            <Button testID="onboarding-rescan" variant="secondary" label="重新检测本机运行时" onPress={model.refresh} />
          </View>
        </View>
      }>
        <View testID={model.scanning() ? "onboarding-scanning" : "onboarding-ready"}>
          <Group model={model} experimental={false} />
          <Group model={model} experimental />
          <If when={model.scanning()} else={
            <View class="mt-3.5 flex-row items-start gap-2.5 rounded-xl bg-fill-weak px-3.5 py-[11px]">
              <Icon name="help" color={ink.description} decorative />
              <Text class="min-w-0 flex-1 text-[12.5px] leading-[18px] tabular-nums text-subtitle">
                {`${missing() > 0 ? `未安装的 ${missing()} 个其他运行时已自动隐藏。` : ""}可随时在「设置 › 运行时」中重新检测、启停或查看安装说明。`}
              </Text>
            </View>
          }>
            <Text role="summary" class="mt-3 text-[13px] text-description">{`已检测到 ${model.rows().length} 个运行时，正在检查其他 CLI…`}</Text>
          </If>
        </View>
      </If>
      <If when={!model.scanning()}><InstallHelp /></If>
    </If>
    <If when={model.refreshFailed()}><Text role="alert" class="mt-3 text-xs text-danger">重新检测失败，请稍后重试。</Text></If>
    <If when={model.failed() && !model.rows().some(row => row.id === model.failed())}>
      <Text role="alert" class="mt-3 text-xs text-danger">本机运行时已变化，请重新检测后重试。</Text>
    </If>
  </>;
}
