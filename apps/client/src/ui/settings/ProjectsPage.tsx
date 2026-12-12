// Settings → 项目. One row per repository (the same remote on several machines is one project) with the
// machines that have it, then the isolated-workspace cleanup of each machine that supports it (#315).
// Controls exist only where the client has the operation: adding needs `addProject`, cleanup needs the
// signed command actions, and a row's "…" menu (移除项目) needs `ProjectSource.removeProject` and a registration on a machine
// whose signed inventory advertises `projectRemoval: true` (§5.2.3, #730): without both, the row has no menu.
import { effect, Scroll, signal, Text, token, View } from "nsh";
import { Popover } from "nsh/base";
import { WORKSPACE_CLEANUP_DELAYS, type WorkspaceCleanupAfter } from "@bosun/protocol";
import type { Project } from "../../data/projects";
import type { Machine } from "../../data/types";
import type { Store } from "../../store";
import { Button, Icon } from "../kit";
import { canRetryRemoval, projectRows, removeEntries, removeProjectLines, removeProjectMessages, removeRegistration, type ProjectRow, type ProjectRegistration, type RemoveEntry, type RemoveProjectOutcome } from "../../data/project-removal";
import { Bullets, DangerButton, Glyph, Modal } from "./AccountPage";
import { Choice, Section, SettingRow } from "./parts";
import { ACTION_LABEL, chipBadges, machineWorkspaces, WORKSPACE_LIST_LIMITS, type MachineWorkspaceRow } from "../../data/workspace-chip";
import { threadWorkspaceActions, WorkspaceConfirmDialogs } from "../WorkspaceChip";

export { projectRows, type ProjectRow } from "../../data/project-removal";

const delayLabels: Record<WorkspaceCleanupAfter, string> = {
  off: "不自动清理", "1h": "1 小时后清理", "2h": "2 小时后清理", "6h": "6 小时后清理", "24h": "24 小时后清理",
};
const delayOptions = WORKSPACE_CLEANUP_DELAYS.map(value => ({ value, label: delayLabels[value] }));

import { formatBytes } from "../../data/workspace-chip";
import { AttachedWorkspaceList } from "./AttachedWorkspaceList";
export { formatBytes };

type MenuItem = { id: string; label: string; run: () => void; danger?: boolean };

function RowMenu(props: { id: string; label: string; item?: MenuItem; items?: MenuItem[] }) {
  const open = signal(false);
  const items = () => props.items ?? (props.item ? [props.item] : []);
  return <Popover open={open()} onOpenChange={state => open.set(state.open)} placement="bottom" align="end"
    trigger={<View testID={`${props.id}-menu`} role="button" accessibilityLabel={props.label}
      class="h-8 w-8 shrink-0 items-center justify-center rounded-full hover:bg-fill-weak active:bg-fill"><Glyph name="more" size={18} tint="subtitle" /></View>}
    popupClass="w-[220px] gap-1 rounded-2xl border border-hairline bg-popover p-1 shadow-lg">
    <Each of={items()} key={(item) => item.id}>{(item) =>
      <View testID={`${props.id}-${item().id}`} role="button" accessibilityLabel={item().label}
        onPress={() => { open.set(false); item().run(); }}
        class="h-8 justify-center rounded-lg px-3 active:bg-fill-weak"><Text class={`text-sm ${item().danger ? "text-danger" : "text-title"}`}>{item().label}</Text></View>}</Each>
  </Popover>;
}

/** 工作区列表 under a machine's cleanup row: the workspaces this client knows there, collapsed until opened. */
function WorkspaceList(props: { store: Store; machine: Machine; openThread?: (id: string) => void }) {
  const expanded = signal(false);
  const rows = () => machineWorkspaces(props.store.threads(), props.machine.id, props.store.workspaceSharing());
  return <View testID={`workspace-list:${props.machine.id}`} class="border-b border-hairline px-1 pb-2">
    <View testID={`workspace-list-toggle:${props.machine.id}`} role="button" accessibilityLabel={`${props.machine.name} 的工作区列表`}
      accessibilityState={{ expanded: expanded() }} onPress={() => expanded.update(open => !open)}
      class="min-h-9 flex-row items-center gap-1.5 rounded-lg hover:bg-fill-weak active:bg-fill">
      <Icon name={expanded() ? "chevronDown" : "chevronRight"} size={12} color={token("description")} />
      <Text class="text-xs text-subtitle">{`工作区列表 · ${rows().length}`}</Text>
    </View>
    <If when={expanded()}>
      <View class="gap-0.5 pl-4">
        <If when={rows().length > 0} else={<Text testID={`workspace-list-empty:${props.machine.id}`} class="py-1 text-xs text-description">没有已知的工作区</Text>}>
          <Each of={rows()} key={(row) => row.thread}>{(row) => <WorkspaceListRow store={props.store} row={row()} openThread={props.openThread} />}</Each>
        </If>
        <Text testID={`workspace-list-footer:${props.machine.id}`} class="pt-1 text-xs leading-4 text-helper">{WORKSPACE_LIST_LIMITS}</Text>
      </View>
    </If>
  </View>;
}

function WorkspaceListRow(props: { store: Store; row: MachineWorkspaceRow; openThread?: (id: string) => void }) {
  const s = props.store;
  const summary = () => s.threads().find(thread => thread.id === props.row.thread) ?? null;
  const actions = threadWorkspaceActions(s, summary);
  const chip = () => props.row.chip;
  return <View testID={`workspace-row:${props.row.thread}`} class="min-h-10 gap-0.5 py-1">
    <View class="flex-row items-center gap-2">
      <View class="min-w-0 flex-1 gap-0.5">
        <Text class="truncate text-sm text-title">{chip().branch}</Text>
        <View class="flex-row items-center gap-1.5">
          <View testID={`workspace-row-open:${props.row.thread}`} role="link" accessibilityLabel={`打开 ${props.row.title}`}
            onPress={() => props.openThread?.(props.row.thread)} class="min-w-0 shrink rounded hover:bg-fill-weak">
            <Text class="truncate text-xs text-description underline">{props.row.title}</Text>
          </View>
          <Text class="shrink-0 text-xs text-helper">{[chip().kindLabel, ...chipBadges(chip()), props.row.archived ? "已归档" : ""].filter(Boolean).join(" · ")}</Text>
        </View>
      </View>
      <If when={actions.available() && chip().actions.length > 0}>
        <RowMenu id={`workspace-row:${props.row.thread}`} label={`${chip().branch} 的操作`}
          items={chip().actions.map(action => ({
            id: action, label: ACTION_LABEL[action], danger: action === "discard",
            run: () => { if (actions.busy() === null && !actions.checking()) actions.press(action); },
          }))} />
      </If>
    </View>
    <If when={actions.checking()}><Text class="text-xs text-description">正在确认结果…</Text></If>
    <If when={actions.message()}>{(m) => <Text testID={`workspace-row-message:${props.row.thread}`}
      class={`text-xs ${m().tone === "danger" ? "text-danger" : "text-description"}`}>{m().text}</Text>}</If>
    <WorkspaceConfirmDialogs actions={actions} />
  </View>;
}

function WorkspaceRow(props: { store: Store; machine: Machine; last: boolean; failed: (message: string) => void }) {
  const actions = () => props.store.source.commandActions;
  const chosen = signal<WorkspaceCleanupAfter | null>(null);
  const requested = signal(false);
  const cleanup = () => props.machine.workspaceCleanup;
  const setAfter = async (after: WorkspaceCleanupAfter) => {
    const settings = actions()?.workspaceCleanupSettings;
    if (!settings) return;
    props.failed("");
    chosen.set(after);
    try { await settings.call(actions(), props.machine.id, after); } catch {
      chosen.set(null);
      props.failed("清理设置未能保存，请重试。");
    }
  };
  const cleanCompleted = async () => {
    const act = actions()?.workspaceAction;
    if (!act) return;
    props.failed("");
    try {
      await act.call(actions(), props.machine.id, { action: "clean_completed" });
      requested.set(true);
    } catch { props.failed("清理未能发出，请重试。"); }
  };
  return <SettingRow label={props.machine.name} last={props.last}
    detail={`占用 ${formatBytes(cleanup()?.bytes ?? 0)}${requested() ? " · 已请求清理" : ""}`}>
    <View class="flex-row items-center gap-2">
      <If when={actions()?.workspaceCleanupSettings}>
        <Choice id={`workspace-cleanup:${props.machine.id}`} label={`${props.machine.name} 的工作区清理`}
          value={chosen() ?? cleanup()?.after ?? "2h"} options={delayOptions} onChange={value => void setAfter(value)} />
      </If>
      <If when={actions()?.workspaceAction}>
        <RowMenu id={`workspace-clean:${props.machine.id}`} label={`${props.machine.name} 的操作`}
          item={{ id: "completed", label: "清理已完成的工作区", run: () => void cleanCompleted() }} />
      </If>
    </View>
  </SettingRow>;
}

function RemoveDialog(props: {
  name: string; registration: ProjectRegistration; where: string; online: () => boolean; busy: () => boolean; outcome: () => RemoveProjectOutcome | null;
  confirm: () => void; close: () => void;
}) {
  const failure = () => {
    const outcome = props.outcome();
    return outcome && outcome.kind !== "removed" ? outcome : null;
  };
  const retry = () => { const outcome = failure(); return !!outcome && canRetryRemoval(outcome.kind); };
  const text = () => props.busy() ? "正在移除…" : !props.online() ? "机器离线" : retry() ? "重试移除" : "移除项目";
  return <Modal id="project-remove-dialog" title={`移除项目“${props.name}”？`} close={props.close} height={400} dismissable={!props.busy()}
    footer={request => (
      <View class="mt-1.5 flex-row items-center justify-end gap-2">
        <View class="shrink-0"><Button testID="project-remove-cancel" label={failure() && !retry() ? "关闭" : "取消"} variant="tertiary" onPress={request} disabled={props.busy()} /></View>
        <If when={!failure() || retry()}>
          <DangerButton id="project-remove-confirm" label="移除项目" text={text()} busy={props.busy() || !props.online()}
            onPress={() => { if (!props.busy() && props.online()) props.confirm(); }} />
        </If>
      </View>
    )}>
    <Bullets lines={removeProjectLines(props.where)} />
    <If when={failure()}>{outcome => <Text testID="project-remove-error" class="text-sm text-danger">
      {removeProjectMessages[outcome().kind as Exclude<RemoveProjectOutcome["kind"], "removed">]}</Text>}</If>
  </Modal>;
}

/** The row's "…" menu: 移除项目, or one 从 <机器> 移除 per machine that holds the repository. The confirmation belongs to the
 * page, so a refreshed list (which rebuilds the rows) never closes it. */
function ProjectMenu(props: { row: ProjectRow; entries: RemoveEntry[]; pick: (entry: RemoveEntry) => void }) {
  const menu = signal(false);
  return <Popover open={menu()} onOpenChange={({ open }) => menu.set(open)} placement="bottom" align="end"
    trigger={<View testID={`project-menu:${props.row.key}`} role="button" accessibilityLabel={`${props.row.name} 的更多操作`}
      class="h-8 w-8 shrink-0 items-center justify-center rounded-full hover:bg-fill-weak active:bg-fill"><Glyph name="more" size={18} tint="subtitle" /></View>}
    popupClass="w-[240px] max-w-[300px] rounded-xl border border-hairline bg-popover p-1 shadow-md">
    <Scroll class="max-h-[280px]" contentClass="gap-0.5">
      <Each of={props.entries} key={(entry) => entry.id}>{entry =>
        <View testID={`project-remove:${props.row.key}:${entry().id}`} role="button" accessibilityLabel={entry().label}
          onPress={() => { menu.set(false); props.pick(entry()); }}
          class="min-h-8 justify-center rounded-lg px-2.5 py-1 hover:bg-fill-weak active:bg-fill-weak"><Text class="truncate text-sm text-danger">{entry().label}</Text></View>}</Each>
    </Scroll>
  </Popover>;
}

export function ProjectsPage(props: { store: Store; addProject?: () => void; openThread?: (id: string) => void }) {
  const projects = signal<Project[] | null>(null);
  const failure = signal("");
  const source = props.store.source.projectSource;
  const load = () => { void source?.projects().then(projects.set).catch(() => projects.set([])); };
  effect(() => {
    load();
    return source?.subscribeProjects?.(load);
  });
  const rows = () => projectRows(projects() ?? [], id => props.store.machine(id)?.name);
  const removal = signal<{ name: string; registration: ProjectRegistration; where: string } | null>(null);
  const removing = signal(false);
  const outcome = signal<RemoveProjectOutcome | null>(null);
  /** Only a registration on a machine that advertises `projectRemoval: true` can be removed from here. */
  const removable = (registration: ProjectRegistration) => props.store.machine(registration.machineId)?.projectRemoval === true;
  const reachable = (machineId: string) => { const machine = props.store.machine(machineId); return !!machine?.online && !machine.presenceUnknown; };
  const confirmRemoval = async () => {
    const current = removal();
    const remove = source?.removeProject;
    if (!current || !remove || removing()) return;
    removing.set(true);
    outcome.set(null);
    const result = await removeRegistration((machine, project) => remove.call(source, machine, project), current.registration);
    removing.set(false);
    if (result.kind === "removed") removal.set(null); else outcome.set(result);
    // Whatever happened, the inventory is the truth: read it again.
    load();
  };
  const hosts = () => {
    const commands = props.store.source.commandActions;
    return commands?.workspaceCleanupSettings || commands?.workspaceAction
      ? props.store.machines().filter(machine => machine.worktreeWorkspace && machine.workspaceCleanup) : [];
  };
  return <View testID="settings-projects-page" class="gap-7">
    <Section title="项目" action={<If when={props.addProject}>
      <Button testID="settings-add-project" label="添加项目" variant="primary" leading={<Icon name="plus" size={14} color={token("primary-foreground")} />}
        onPress={props.addProject} />
    </If>}>
      <If when={rows().length > 0} else={<If when={projects() !== null || !source}><Text testID="settings-projects-empty" class="px-1 text-sm text-description">还没有项目</Text></If>}>
        <Each of={rows()}>{(row, index) => <SettingRow label={row().name} detail={row().machines.join(" · ") || undefined} last={index() === rows().length - 1}>
          <If when={source?.removeProject && removeEntries(row(), removable).length > 0} else={<View />}>
            <ProjectMenu row={row()} entries={removeEntries(row(), removable)} pick={entry => { outcome.set(null); removal.set({ name: row().name, registration: entry.registration, where: entry.where }); }} />
          </If>
        </SettingRow>}</Each>
      </If>
    </Section>
    <If when={removal()}>{current => <RemoveDialog name={current().name} registration={current().registration} where={current().where}
      online={() => reachable(current().registration.machineId)} busy={removing} outcome={outcome}
      confirm={() => void confirmRemoval()} close={() => { if (!removing()) removal.set(null); }} />}</If>
    <If when={hosts().length > 0}>
      <Section title="工作区清理">
        <Each of={hosts()}>{(machine) => <>
          <WorkspaceRow store={props.store} machine={machine()} last={false} failed={failure.set} />
          <If when={machine().workspaceAttach && props.store.source.commandActions?.projectWorkspaces}
            else={<WorkspaceList store={props.store} machine={machine()} openThread={props.openThread} />}>
            <AttachedWorkspaceList store={props.store} machine={machine()} projects={() => projects() ?? []} openThread={props.openThread} />
          </If>
        </>}</Each>
        <If when={failure()}><Text testID="settings-workspace-error" class="px-1 pt-2 text-sm text-danger">{failure()}</Text></If>
      </Section>
    </If>
  </View>;
}
