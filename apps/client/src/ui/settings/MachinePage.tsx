import { computed, effect, signal, Text, untracked, View } from "nsh";
import type { WorkspaceCleanupAfter } from "@bosun/protocol";
import type { IncomingTaskEntry } from "../../data/incoming-tasks";
import type { Machine } from "../../data/types";
import type { Store } from "../../store";
import { IncomingTasks, useIncomingClock } from "../IncomingTasks";
import { isPendingOffer, pendingIncomingCount } from "../incomingTasksModel";
import { Badge, Button, Dot } from "../kit";
import { Glyph } from "./AccountPage";
import { machineEditor } from "./machine-editor";
import { cleanupOptions, machineStatus } from "./machine-model";
import { EditNote, IntakeSections, RenameDialog, type RemovalTarget, type RenameTarget } from "./MachineIntake";
import { Choice, Section, SettingRow, Toggle } from "./parts";
import type { LocalService } from "../local-service/service";
import { LocalServiceSection } from "../local-service/SettingsSection";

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

function MachineIncomingSection(props: { machine: Machine; store: Store; inbox: NonNullable<Store["incomingTasks"]> }) {
  const now = useIncomingClock(props.inbox);
  const showAll = signal(false);
  let lastMachine = props.machine.id;
  effect(() => {
    const id = props.machine.id;
    if (id !== lastMachine) {
      lastMachine = id;
      showAll.set(false);
    }
  });
  // Enable signed desktop approvals while the Settings incoming inbox is on screen without clobbering sibling surfaces.
  effect(() => props.store.enterIncomingSurface());
  const allEntries = () => props.inbox.entries();
  const machineEntries = computed(() => allEntries().filter(entry => entry.request.target === props.machine.id));
  const otherEntries = computed(() => allEntries().filter(entry => entry.request.target !== props.machine.id));
  const showingAll = () => showAll() || !!props.store.incomingFocus() || (machineEntries().length === 0 && allEntries().length > 0);
  const visibleEntries = computed(() => showingAll() ? allEntries() : machineEntries());
  const visible = signal<readonly IncomingTaskEntry[]>(untracked(visibleEntries));
  effect(() => { visible.set(visibleEntries()); });
  const scopedInbox: NonNullable<Store["incomingTasks"]> = {
    ...props.inbox,
    entries: visible,
  };
  const pendingCount = computed(() => pendingIncomingCount(visibleEntries(), now()));
  const otherPendingCount = computed(() => otherEntries().filter(entry => isPendingOffer(entry, now())).length);
  return (
    <View testID="settings-machine-incoming">
      <Section
        title="收到的跨机任务"
        action={
          <View class="flex-row items-center gap-2">
            <If when={pendingCount() > 0}>
              <Badge testID="settings-machine-incoming-badge" text={`待处理 ${pendingCount()}`} tone="warning" />
            </If>
            <If when={machineEntries().length > 0 && otherEntries().length > 0 && !props.store.incomingFocus()}>
              <Button
                testID="settings-machine-incoming-scope"
                label={showAll() ? "只看当前机器" : (otherPendingCount() > 0 ? `查看全部（另 ${otherPendingCount()} 条待处理）` : "查看全部机器")}
                variant="tertiary"
                compact
                onPress={() => showAll.update(value => !value)}
              />
            </If>
          </View>
        }
      >
        <View class="gap-2">
          <If when={!showAll() && !props.store.incomingFocus() && machineEntries().length === 0 && allEntries().length > 0}>
            <Text testID="settings-machine-incoming-other-hint" class="text-xs leading-4 text-description">
              当前机器暂无请求，以下显示账号下发往其他机器的接单请求。
            </Text>
          </If>
          <IncomingTasks store={props.store} inbox={scopedInbox} />
        </View>
      </Section>
    </View>
  );
}

/** Machine status, local service, intake and removal sections, and workspace cleanup. */
export function MachinePage(props: { machine: Machine; store?: Store; onRemove?: (target: RemovalTarget) => void;
  /** Given only to the page of this Mac, and only where the host supplies the local-service port. */ localService?: LocalService }) {
  const status = () => machineStatus(props.machine);
  const editor = props.store ? machineEditor(() => props.machine, props.store) : undefined;
  const renaming = signal<RenameTarget | null>(null);
  const inactive = () => props.store?.inactiveMachines().find(entry => entry.machine.id === props.machine.id);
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
          disabled={!editor || !editor.controls().rename.enabled || editor.busy()} onPress={() => renaming.set({ id: props.machine.id, name: props.machine.unnamed ? "" : (props.machine.rawName ?? props.machine.name) })} />
      </View>
    </View>
    <If when={inactive()}>{entry => (
      <View testID={entry().reason === "superseded" ? "settings-machine-superseded-banner" : "settings-machine-retired-banner"}
        class="flex-row flex-wrap items-center justify-between gap-3 rounded-xl border border-hairline bg-fill-weak px-4 py-3">
        <View class="min-w-0 flex-1 gap-0.5">
          <Text class="text-sm font-medium text-title">
            {entry().reason === "superseded"
              ? `已自动归并至在线机器 ${(entry() as { reason: "superseded"; by: Machine }).by.name}`
              : props.machine.presenceUnknown
                ? "已停用并隐藏（在线状态未知）"
                : "此离线设备已停用并隐藏"}
          </Text>
          <Text class="text-xs leading-4 text-description">
            {entry().reason === "superseded"
              ? `该离线记录与 ${(entry() as { reason: "superseded"; by: Machine }).by.name} 共享已校验的物理日志来源，已从在线数量与实时额度中归并；历史对话与用量已保留。`
              : props.machine.presenceUnknown
                ? "当前无法确认该设备是否在线；它已从在线数量与实时额度中隐藏，历史对话与用量仍完整保留。"
                : "该设备不再计入在线数量或实时额度离线提示，历史对话与用量仍完整保留。"}
          </Text>
        </View>
        <If when={entry().reason === "retired" && props.store}>
          <Button testID="settings-machine-restore" label="恢复显示" variant="secondary" compact
            onPress={() => props.store!.restoreMachine(props.machine.id)} />
        </If>
      </View>
    )}</If>
    <If when={props.localService}>{service => <LocalServiceSection service={service()} />}</If>
    <If when={props.store}>{store => <>
      <PrivateNetworkRow machine={props.machine} store={store()} />
      <WorkspaceCleanupRow machine={props.machine} store={store()} />
      <If when={store().incomingTasks}>{inbox =>
        <MachineIncomingSection machine={props.machine} store={store()} inbox={inbox()} />}</If>
      <IntakeSections machine={props.machine} store={store()} editor={editor!}
        onRemove={props.onRemove} />
    </>}</If>
    <If when={editor && renaming()}>{() =>
      <RenameDialog editor={editor!} target={renaming()!} close={() => renaming.set(null)} />}</If>
  </View>;
}
