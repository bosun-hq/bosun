import { effect, signal, Text, View, windowSize } from "nsh";
import { runtimeLimitIsCurrent, type RuntimeSummary } from "@bosun/identity";
import type { WorkspaceCleanupAfter } from "@bosun/protocol";
import type { Machine } from "../../data/types";
import type { Store } from "../../store";
import { UsageSources } from "./UsageSources";
import { Button, Dot, RuntimeTile } from "../kit";
import { measured } from "../measure";
import { Glyph } from "./AccountPage";
import { machineEditor } from "./machine-editor";
import { cleanupOptions, machineStatus, resetText } from "./machine-model";
import { McpSections } from "./McpSection";
import { EditNote, IntakeSections, RenameDialog, type RemovalTarget, type RenameTarget } from "./MachineIntake";
import { Choice, Section, SettingRow, Toggle } from "./parts";
import type { LocalService } from "../local-service/service";
import { LocalServiceSection } from "../local-service/SettingsSection";
import { ScratchSection } from "./ScratchSection";
import { EXPERIMENTAL_TAG, runtimeNames } from "../../data/runtime-labels";
import { runtimeRowBlock } from "../../data/native-profiles";
import { runtimeById, settingsRuntimes } from "../../data/runtime-registry";
import { RUNTIME_CREDENTIAL_STATEMENT } from "../../data/sign-in-commands";
import { SignInButton } from "../SignInSheet";
import { RuntimeUpdateLines, RuntimeUpdateSettingRow, RuntimeUpdateSuggestion } from "../RuntimeUpdate";

/** One runtime of one machine, as the board draws it. Shared by the machine page and the runtimes page. */
export function RuntimeRow(props: { id: RuntimeSummary["id"]; machine: Machine; last?: boolean; install?: boolean;
  /** For the update hint's actions; `leave` closes the page when a terminal opens. */ store?: Store | undefined; leave?: (() => void) | undefined }) {
  const runtime = () => (props.machine.installedRuntimes ?? props.machine.runtimes)?.find(runtime => runtime.id === props.id);
  const prefs = () => props.machine.machineSettings?.runtimePreferences;
  const details = signal(false);
  const failed = signal(false);
  const busy = signal(false);
  const limit = () => runtime()?.limits.find(limit => limit.remaining !== null && runtimeLimitIsCurrent(limit, Date.now()));
  const privacy = () => {
    const privacy = runtime()?.privacy;
    const state = (value: boolean | null | undefined) => value === false ? "已关闭" : value === true ? "已开启" : undefined;
    const parts = [state(privacy?.sessionLogUpload) && `会话日志上传${state(privacy?.sessionLogUpload)}`,
      state(privacy?.telemetry) && `遥测${state(privacy?.telemetry)}`].filter(Boolean);
    return parts.join("，");
  };
  return <View testID={`settings-runtime:${props.machine.id}:${props.id}`}
    class={`min-h-[65px] flex-row items-center gap-4 px-1 py-3 ${props.last ? "" : "border-b border-hairline"}`}>
    <If when={prefs()}><RuntimeTile runtime={runtimeNames[props.id]} size={20} brand /></If>
    <View class="min-w-0 flex-1 gap-0.5">
      <View class="flex-row flex-wrap items-baseline gap-x-2 gap-y-0.5"
        {...(prefs() && {role: "button" as const, accessibilityLabel: runtimeNames[props.id] + " 详情", onPress: () => details.set(!details())})}>
        <Text class="shrink-0 text-sm font-medium" classList={{ "text-title": !!runtime(), "text-subtitle": !runtime() }}>{runtimeNames[props.id]}</Text>
        <If when={runtime()?.version}><Text class="min-w-0 shrink font-mono text-xs text-description">{runtime()?.version}</Text></If>
        <If when={runtimeById(props.id)?.experimental}><Text testID={`settings-runtime-tag:${props.id}`} class="shrink-0 text-xs text-description">{EXPERIMENTAL_TAG}</Text></If>
      </View>
      <If when={runtime()} else={<Text class="text-xs leading-4 text-description">这台机器上未安装</Text>}>
        <If when={runtimeById(props.id)?.settings.privacy && privacy()}><Text class="text-xs leading-4 text-description">{privacy()}</Text></If>
        <If when={runtimeRowBlock(props.id, runtime(), "")}>
          {(reason) => <Text testID={`settings-runtime-blocked:${props.machine.id}:${props.id}`} class="text-xs leading-4 text-warning-fg">{reason()}</Text>}
        </If>
        <If when={limit()}>{(item) => {
          const fillPct = () => Math.round(Math.max(0, Math.min(1, item().remaining ?? 0)) * 100);
          return <View class="mt-1 flex-row flex-wrap items-center gap-x-2.5 gap-y-1">
            <View ref={measured(`desk:settings-rt-track:${props.id}`)} accessibilityLabel={`额度剩余 ${Math.round((item().remaining ?? 0) * 100)}%`}
              class="h-1 min-w-[100px] max-w-[240px] flex-1 overflow-hidden rounded-full bg-fill">
              <View ref={measured(`desk:settings-rt-fill:${props.id}`)} class="h-1 rounded-full bg-primary" style={{ width: `${fillPct()}%` }} />
            </View>
            <Text class="shrink-0 text-xs leading-4 text-description">{`剩余 ${Math.round((item().remaining ?? 0) * 100)}%${item().resetAt ? `，${resetText(item().resetAt!, Date.now())}` : ""}`}</Text>
          </View>;
        }}</If>
        <If when={details()}><Text class="text-xs text-description">{runtime()?.path ?? "路径未知"} · {runtime()?.healthy === false ? "不可用" : runtime()?.healthy ? "可用" : "状态未知"}</Text></If>
        <RuntimeUpdateLines id={props.id} machine={props.machine} store={props.store} leave={props.leave} />
      </If>
    </View>
    <If when={runtime()?.login === "logged_in" || runtime()?.login === "logged_out"}>
      <View class="shrink-0 flex-row items-center gap-1.5">
        <Dot color={runtime()?.login === "logged_in" ? "bg-success" : "bg-helper"} />
        <Text class="text-sm text-subtitle">{runtime()?.login === "logged_in" ? "已登录" : "未登录"}</Text>
      </View>
    </If>
    <If when={runtime() && prefs() && props.store?.source.commandActions?.setRuntimeEnabled}>
      <Button label="详情" compact variant="tertiary" onPress={() => details.set(!details())} />
      <Toggle id={`runtime-enabled:${props.machine.id}:${props.id}`} label={`启用 ${runtimeNames[props.id]}`}
        value={!prefs()?.disabled.includes(props.id)} disabled={busy() || !props.machine.online}
        onChange={async enabled => {
          busy.set(true);
          failed.set(false);
          try { await props.store!.source.commandActions!.setRuntimeEnabled!(props.machine.id, props.id, enabled, prefs()!.revision); }
          catch { failed.set(true); }
          finally { busy.set(false); }
        }} />
      <If when={failed()}><Text class="text-xs text-danger">未能保存，请重试。</Text></If>
    </If>
    <If when={prefs() && runtime()?.login === "unknown"}><Text class="text-xs text-description">登录状态未知</Text></If>
    <SignInButton machine={props.machine} runtime={props.id} />
  </View>;
}

/**
 * State of the automatic cleanup of this machine's isolated workspaces (#315). Offered only while the machine is reachable,
 * reports the setting, and this client can sign the command. The iPhone machine page shares it.
 */
export function workspaceCleanupControl(machine: () => Machine, store: Store) {
  const set = () => store.source.commandActions?.workspaceCleanupSettings;
  const cleanup = () => machine().workspaceCleanup;
  const chosen = signal<WorkspaceCleanupAfter | undefined>(undefined);
  const failed = signal(false);
  // A newer inventory from the machine is the confirmation: drop the optimistic value.
  let seen = cleanup()?.after;
  effect(() => {
    const after = cleanup()?.after;
    if (after !== seen) { seen = after; chosen.set(undefined); }
  });
  const change = async (after: WorkspaceCleanupAfter) => {
    const send = set();
    if (!send || after === (chosen() ?? cleanup()?.after)) return;
    failed.set(false);
    chosen.set(after);
    try { await send(machine().id, after); } catch { chosen.set(undefined); failed.set(true); }
  };
  return {
    available: () => !!(cleanup() && set() && machine().online && !machine().presenceUnknown),
    value: () => chosen() ?? cleanup()?.after,
    failed,
    change,
  };
}

function WorkspaceCleanupRow(props: { machine: Machine; store: Store }) {
  const control = workspaceCleanupControl(() => props.machine, props.store);
  return <If when={control.available()}>
    <Section title="工作区">
      <SettingRow label="自动清理隔离工作区" last>
        <Choice id="settings-workspace-cleanup" label="自动清理隔离工作区" value={control.value()!}
          options={cleanupOptions} onChange={value => void control.change(value)} />
      </SettingRow>
      <If when={control.failed()}><Text testID="settings-workspace-cleanup-failed" class="px-1 pt-2 text-sm text-danger">未能保存，请重试。</Text></If>
    </Section>
  </If>;
}

export function privateNetworkControl(machine: () => Machine, store: Store) {
  const inFlight = signal(false);
  const failed = signal(false);
  const saved = signal<boolean | undefined>(undefined);
  let seen = machine().directLanEnabled;
  effect(() => {
    const current = machine().directLanEnabled;
    if (seen !== current) { seen = current; saved.set(undefined); }
  });
  const set = () => store.source.commandActions?.setPrivateNetwork;
  const value = () => saved() ?? machine().directLanEnabled ?? false;
  const available = () => machine().directLanEnabled !== undefined && !!set();
  const disabled = () => inFlight() || !machine().online || machine().presenceUnknown === true;
  const change = async (enabled: boolean) => {
    const send = set();
    if (!send || !available() || disabled() || enabled === value()) return;
    const id = machine().id;
    failed.set(false);
    inFlight.set(true);
    try {
      await send(id, enabled);
      if (id === machine().id) saved.set(enabled);
    } catch { failed.set(true); }
    finally { inFlight.set(false); }
  };
  return { available, disabled, value, failed, change };
}

function PrivateNetworkRow(props: { machine: Machine; store: Store }) {
  const control = privateNetworkControl(() => props.machine, props.store);
  return <If when={control.available()}>
    <Section title="连接">
      <SettingRow label="允许私网直连" detail="在同一个局域网或 Tailscale 网络内优先直连。" last>
        <Toggle id="settings-private-network" label="允许私网直连" value={control.value()} disabled={control.disabled()}
          onChange={value => void control.change(value)} />
      </SettingRow>
      <If when={control.failed()}><Text class="px-1 pt-2 text-sm text-danger">未能保存，请重试。</Text></If>
    </Section>
  </If>;
}

/** One machine's runtime rows, in settings order: a runtime listed only where it is reported has none elsewhere. */
export function RuntimeRows(props: { machine: Machine; install?: boolean; store?: Store | undefined; leave?: (() => void) | undefined }) {
  const listed = () => settingsRuntimes(props.machine.installedRuntimes ?? props.machine.runtimes ?? []).filter(row => !props.machine.installedRuntimes || props.machine.installedRuntimes.some(rt => rt.id === row.id));
  return <Each of={listed()}>{(runtime, index) =>
    <RuntimeRow id={runtime().id} machine={props.machine} install={props.install} last={index() === listed().length - 1}
      store={props.store} leave={props.leave} />}</Each>;
}

/** Header, runtimes, the board's intake and removal sections, and workspace cleanup. */
export function MachinePage(props: { machine: Machine; store?: Store; onRemove?: (target: RemovalTarget) => void; leave?: () => void;
  /** Given only to the page of this Mac, and only where the host supplies the local-service port. */ localService?: LocalService }) {
  const status = () => machineStatus(props.machine);
  const editor = props.store ? machineEditor(() => props.machine, props.store) : undefined;
  const renaming = signal<RenameTarget | null>(null);
  return <View testID="settings-machine-page" class="gap-8">
    <View class="flex-row items-center gap-4">
      <View class="h-14 w-14 shrink-0 items-center justify-center"><Glyph name={props.machine.os === "Linux" ? "server" : /mini/i.test(props.machine.name) ? "mini" : "notebook"} size={24} /></View>
      <View class="min-w-0 flex-1 gap-0.5">
        <Text testID="settings-machine-name" class="text-xl font-medium leading-7 text-title">{props.machine.name}</Text>
        <If when={status()}>
          <View class="flex-row items-center gap-1.5">
            <Dot color={props.machine.online && !props.machine.presenceUnknown ? "bg-success" : "bg-fill-strong"} />
            <Text testID="settings-machine-status" class="min-w-0 flex-1 text-sm text-description">{status()}</Text>
          </View>
        </If>
        <If when={editor && !renaming()}>{() => <EditNote editor={editor!} edit="rename" />}</If>
      </View>
      <View class="shrink-0">
        <Button testID="settings-machine-rename" label="重命名" variant="tertiary" compact
          disabled={!editor || !editor.controls().rename.enabled || editor.busy()} onPress={() => renaming.set({ id: props.machine.id, name: props.machine.unnamed ? "" : props.machine.name })} />
      </View>
    </View>
    <If when={props.localService}>{service => <LocalServiceSection service={service()} />}</If>
    <If when={props.machine.runtimes}>
      <Section title="运行时">
        <RuntimeRows machine={props.machine} install store={props.store} leave={props.leave} />
        <If when={props.store?.source.commandActions?.addUsageSource && props.machine.machineSettings?.usageSources}>
          <UsageSources machine={props.machine} store={props.store!} />
        </If>
        <View class="px-1 pt-3"><Text testID="settings-runtimes-statement" class="text-xs leading-4 text-description">{RUNTIME_CREDENTIAL_STATEMENT}</Text></View>
        <If when={props.store}>{store => <>
          <RuntimeUpdateSuggestion machine={props.machine} store={store()} />
          <RuntimeUpdateSettingRow machine={props.machine} store={store()} />
        </>}</If>
      </Section>
    </If>
    <If when={props.store}>{store => <>
      <PrivateNetworkRow machine={props.machine} store={store()} />
      <WorkspaceCleanupRow machine={props.machine} store={store()} />
      {/* Hidden unless this machine advertises §5.2.2 and this client can sign its commands: no dead control. */}
      <If when={props.machine.scratchDirectoryManagement ? store().source.commandActions?.scratch : undefined}>
        {source => <ScratchSection machine={props.machine} store={store()} source={source()} />}
      </If>
      {/* Hidden unless this machine advertised `mcpServers` in its signed inventory (§5.10): no dead control. */}
      <McpSections machine={props.machine} store={store()} />
      <IntakeSections machine={props.machine} store={store()} editor={editor!}
        onRemove={props.onRemove} />
    </>}</If>
    <If when={editor && renaming()}>{() =>
      <RenameDialog editor={editor!} target={renaming()!} close={() => renaming.set(null)} />}</If>
  </View>;
}
