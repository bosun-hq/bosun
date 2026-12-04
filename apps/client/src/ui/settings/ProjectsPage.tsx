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

export { projectRows, type ProjectRow } from "../../data/project-removal";

const delayLabels: Record<WorkspaceCleanupAfter, string> = {
  off: "不自动清理", "1h": "1 小时后清理", "2h": "2 小时后清理", "6h": "6 小时后清理", "24h": "24 小时后清理",
};
const delayOptions = WORKSPACE_CLEANUP_DELAYS.map(value => ({ value, label: delayLabels[value] }));

export function formatBytes(bytes: number): string {
  if (bytes < 1024 * 1024) return `${Math.max(0, Math.round(bytes / 1024))} KB`;
  if (bytes < 1024 ** 3) return `${Math.round(bytes / 1024 ** 2)} MB`;
  return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
}

function RowMenu(props: { id: string; label: string; item: { id: string; label: string; run: () => void } }) {
  const open = signal(false);
  return <Popover open={open()} onOpenChange={state => open.set(state.open)} placement="bottom" align="end"
    trigger={<View testID={`${props.id}-menu`} role="button" accessibilityLabel={props.label}
      class="h-8 w-8 shrink-0 items-center justify-center rounded-full hover:bg-fill-weak active:bg-fill"><Glyph name="more" size={18} tint="subtitle" /></View>}
    popupClass="w-[220px] gap-1 rounded-2xl border border-hairline bg-popover p-1 shadow-lg">
    <View testID={`${props.id}-${props.item.id}`} role="button" accessibilityLabel={props.item.label}
      onPress={() => { open.set(false); props.item.run(); }}
      class="h-8 justify-center rounded-lg px-3 active:bg-fill-weak"><Text class="text-sm text-title">{props.item.label}</Text></View>
  </Popover>;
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
  return <Modal id="project-remove-dialog" title={`移除项目“${props.name}”？`} close={props.close} height={400} dismissable={!props.busy()}>
    <Bullets lines={removeProjectLines(props.where)} />
    <If when={failure()}>{outcome => <Text testID="project-remove-error" class="text-sm text-danger">
      {removeProjectMessages[outcome().kind as Exclude<RemoveProjectOutcome["kind"], "removed">]}</Text>}</If>
    <View class="mt-1.5 flex-row items-center justify-end gap-2">
      <View class="shrink-0"><Button testID="project-remove-cancel" label={failure() && !retry() ? "关闭" : "取消"} variant="tertiary" onPress={props.close} disabled={props.busy()} /></View>
      <If when={!failure() || retry()}>
        <DangerButton id="project-remove-confirm" label="移除项目" text={text()} busy={props.busy() || !props.online()}
          onPress={() => { if (!props.busy() && props.online()) props.confirm(); }} />
      </If>
    </View>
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

export function ProjectsPage(props: { store: Store; addProject?: () => void }) {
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
        <Each of={hosts()}>{(machine, index) => <WorkspaceRow store={props.store} machine={machine()} last={index() === hosts().length - 1} failed={failure.set} />}</Each>
        <If when={failure()}><Text testID="settings-workspace-error" class="px-1 pt-2 text-sm text-danger">{failure()}</Text></If>
      </Section>
    </If>
  </View>;
}
