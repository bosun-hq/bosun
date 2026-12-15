// Settings → 机器: the board's 接单权限, 自动接受来自, 终端 and 移除这台机器, and the rename and removal dialogs (#554, protocol §5.13).
// Every value is read from the machine's verified inventory and changes only when its next inventory says so. A machine that did
// not advertise a setting keeps a disabled dash. The rules are in src/data/machine-settings.ts, the state in ./machine-editor.ts.
import { effect, signal, Text, untracked, View } from "nsh";
import type { MachineTaskPolicyPatch } from "@bosun/protocol";
import {
  canRetryRemoval, canSaveName, capPatch, decisionOptions, decisionPatch, modeOptions, normalizeMachineName, peerDecision, peerDetail,
  peerPatch, projectChoices, projectsPatch, removedText, removeFailure, removeFailureMessages, removeLines, shownMode, stricterLocalCap,
  terminalGrant, terminalLabels, terminalMode, type Decision, type EditKey, type ProjectChoice, type RemoveFailure,
} from "../../data/machine-settings";
import { UNNAMED_MACHINE } from "../../data/machine-name";
import { MODE_LABEL, type PermissionMode } from "../../data/permissions";
import {
  POLICY_PROFILE_LABEL, POLICY_PROFILE_NOTE, policyProfileConfirmation, policyProfileControl, profilesPatch,
} from "../../data/native-profiles";
import type { Project } from "../../data/projects";
import type { Machine } from "../../data/types";
import { renameDirty } from "../../enrollment/dirty";
import type { MachineRemovalResult } from "../../enrollment/device-removal";
import type { Store } from "../../store";
import { Actions, SecretField } from "../enrollment/parts";
import { Button } from "../kit";
import { Bullets, DangerButton, Modal } from "./AccountPage";
import type { MachineEditor } from "./machine-editor";
import { Choice, Section, SettingRow, Toggle } from "./parts";
import { imeComposing } from "../ime";
import { SUBTASK_PROFILE_MEANING } from "../../data/native-profiles";
import { SUBTASK_PROFILE_RUNTIME } from "../../data/runtime-registry";

/** The line next to one control: waiting for the machine, the machine's silence, or the refusal in plain words. */
export function EditNote(props: { editor: MachineEditor; edit: EditKey }) {
  const failed = () => props.editor.failed()?.key === props.edit;
  return <If when={props.editor.note(props.edit)}>{text =>
    <Text testID={`settings-machine-note:${props.edit}`} class="text-xs leading-4"
      classList={{ "text-danger": failed(), "text-description": !failed() }}>{text()}</Text>}</If>;
}


/** The machine the dialog was opened for: it signs for this one only, and closes if the page moves to another. */
export type RenameTarget = { id: string; name: string };

export function RenameDialog(props: { editor: MachineEditor; target: RenameTarget; close: () => void }) {
  const value = signal(props.target.name);
  const sending = () => props.editor.sending() === "rename";
  effect(() => { if (props.editor.machineId() !== props.target.id) untracked(props.close); });
  const save = async () => {
    const name = normalizeMachineName(value());
    const send = props.editor.actions()?.renameMachine;
    if (name === undefined || name === props.target.name || !send || props.editor.busy() || !props.editor.controls().rename.enabled) return;
    if (await props.editor.run("rename", (id, revision) => send(id, name, revision), { machine: props.target.id })) props.close();
  };
  return <Modal id="settings-rename-dialog" title="重命名" close={props.close} height={240} dismissable={!sending()}
    dirty={() => renameDirty(value(), props.target.name)} discardTitle="放弃修改?"
    footer={request => (
      <Actions>
        <View class="flex-1" />
        <Button testID="settings-rename-cancel" label="取消" variant="tertiary" onPress={request} disabled={sending()} />
        <Button testID="settings-rename-save" label={sending() ? "正在保存…" : "保存"} variant="primary"
          disabled={sending() || !canSaveName(value(), props.target.name) || !props.editor.controls().rename.enabled}
          onPress={() => void save()} />
      </Actions>
    )}>
    <SecretField id="settings-rename-input" label="名称" autoFocus value={value()} set={value.set} submit={() => void save()}
      disabled={sending()} masked={false}
      placeholder={props.target.name === "" ? UNNAMED_MACHINE : undefined} />
    <EditNote editor={props.editor} edit="rename" />
  </Modal>;
}

/** The machine the person confirmed. Kept apart from the page's current machine: once the revoke is verified the row is gone. */
export type RemovalTarget = { id: string; name: string };

export function RemoveDialog(props: {
  target: RemovalTarget; last: boolean; enabled: () => boolean; remove: () => Promise<MachineRemovalResult>; close: () => void;
  /** More to say before removing this machine. */
  note?: () => string | undefined;
}) {
  const busy = signal(false);
  const failure = signal<RemoveFailure | null>(null);
  const done = signal<"pending" | "complete" | null>(null);
  const retry = () => { const miss = failure(); return !!miss && canRetryRemoval(miss.kind); };
  const confirm = async () => {
    if (busy() || !props.enabled() || done()) return;
    busy.set(true);
    failure.set(null);
    try {
      const result = await props.remove();
      if (result.kind === "revoked") done.set(result.rotation);
      else failure.set({ kind: "pending" });
    } catch (error) { failure.set(removeFailure(error)); }
    finally { busy.set(false); }
  };
  const action = () => busy() ? "正在移除…" : !props.enabled() ? "未连接" : retry() ? "重试移除" : `移除 ${props.target.name}`;
  return <Modal id="settings-machine-remove-dialog" title={done() ? "已移除" : `移除 ${props.target.name}？`} close={props.close}
    height={done() ? 200 : props.last ? 600 : 540} dismissable={!busy()}
    footer={request => (
      <If when={done()} else={
        <View class="mt-1.5 flex-row items-center justify-end gap-2">
          <View class="shrink-0">
            <Button testID="settings-machine-remove-cancel" label={failure() && !retry() ? "关闭" : "取消"} variant="tertiary"
              onPress={request} disabled={busy()} />
          </View>
          <If when={!failure() || retry()}>
            <DangerButton id="settings-machine-remove-confirm" label={`移除 ${props.target.name}`} text={action()}
              busy={busy() || !props.enabled()} onPress={() => void confirm()} />
          </If>
        </View>
      }>
        <View class="mt-1.5 flex-row justify-end">
          <Button testID="settings-machine-remove-done" label="完成" variant="primary" onPress={request} />
        </View>
      </If>
    )}>
    <If when={done()} else={<>
      <Bullets lines={removeLines(props.target.name, props.last)} />
      <If when={props.note?.()}>{text => <Text testID="settings-machine-remove-note" class="text-sm text-warning-fg">{text()}</Text>}</If>
      <If when={failure()}>{miss =>
        <Text testID="settings-machine-remove-error" class="text-sm text-danger">{removeFailureMessages[miss().kind]}</Text>}</If>
    </>}>{rotation => <>
      <Text testID="settings-machine-removed" class="text-sm leading-[22px] text-subtitle">{removedText(props.target.name, rotation())}</Text>
    </>}</If>
  </Modal>;
}

export function IntakeSections(props: { machine: Machine; store: Store; editor: MachineEditor; onRemove?: (target: RemovalTarget) => void }) {
  const { editor } = props;
  const others = () => props.store.machines().filter(machine => machine.id !== props.machine.id);
  // This machine's registered projects, by name: the narrowing choices of 允许的工作目录, and the count when the machine reports none.
  const projects = signal<Project[] | null>(null);
  const source = props.store.source.projectSource;
  const registered = (): ProjectChoice[] | null => projects()?.filter(project => project.machineId === props.machine.id)
    .map(({ id, name }) => ({ id, name })) ?? null;
  const load = () => { void source?.projects().then(projects.set).catch(() => projects.set(null)); };
  effect(() => {
    load();
    return source?.subscribeProjects?.(load);
  });
  const none = "—";
  const controls = () => editor.controls();
  const policy = () => controls().policy;
  const locked = () => !controls().policyEnabled || editor.busy();
  const trustedSameAccount = () => policy()?.default.decision === "accept";
  const policyEdit = (key: EditKey, patch: MachineTaskPolicyPatch | undefined) => {
    const send = editor.actions()?.setMachineTaskPolicy;
    if (patch && send) void editor.run(key, (id, revision) => send(id, patch, revision));
  };
  const count = () => props.machine.machineSettings?.registeredProjects ?? registered()?.length ?? null;
  const choices = () => { const rule = policy(); return rule && projectChoices(rule.default.projects, registered()); };
  const localCap = () => { const rule = policy(); return rule && stricterLocalCap(rule); };
  const terminal = () => controls().terminal;
  return <>
    <Section title="接单权限">
      <SettingRow
        label="信任同账号机器（一键自动接单）"
        note={
          <Text
            testID="settings-intake-trust-status"
            class="text-[12.5px] leading-[18px]"
            classList={{ "text-success-fg": trustedSameAccount(), "text-description": !trustedSameAccount() }}
          >
            {policy()
              ? (trustedSameAccount() ? "已开启：同账号机器派发自动接单" : "未开启：新任务需手动确认")
              : "等待读取机器接单策略。"}
          </Text>
        }
      >
        <Toggle
          id="settings-intake-trust-account"
          label="信任同账号机器（一键自动接单）"
          value={trustedSameAccount()}
          disabled={locked()}
          onChange={on => policyEdit("decision", decisionPatch(on ? "accept" : "ask"))}
        />
      </SettingRow>
      <SettingRow label="接受其他机器派来的任务" detail="第一次批准某台机器后，可以设为以后自动接受。" note={<EditNote editor={editor} edit="decision" />}>
        <Choice id="settings-intake-policy" label="接受其他机器派来的任务" value={(policy()?.default.decision ?? "") as Decision} empty={none}
          disabled={locked()} options={policy() ? decisionOptions : []} onOpen={() => editor.opened("decision")} onChange={value => policyEdit("decision", decisionPatch(value))} />
      </SettingRow>
      <SettingRow label="子任务最高运行模式" detail="实际模式取调用方当前模式和这个上限中更严的一个。" note={<>
        <If when={localCap()}>{mode =>
          <Text testID="settings-intake-local-cap" class="text-xs leading-4 text-description">{`这台机器本机的上限是${MODE_LABEL[mode()]}，实际不会超过它。`}</Text>}</If>
        <EditNote editor={editor} edit="mode" />
      </>}>
        <Choice id="settings-intake-mode" label="子任务最高运行模式" value={(policy() ? shownMode(policy()!) : "") as PermissionMode} empty={none}
          disabled={locked()} options={policy() ? modeOptions : []} onOpen={() => editor.opened("mode")} onChange={value => policyEdit("mode", capPatch(value))} />
      </SettingRow>
      <SettingRow last label="允许的工作目录" note={<>
        <View class="flex-row flex-wrap items-center">
          <Text class="text-xs leading-4 text-description">{`${count() === null ? "" : `已登记 ${count()} 个项目。`}也可以在机器上运行`}</Text>
          <Text class="ml-1 font-mono text-xs leading-4 text-description">bosun project add</Text>
          <Text class="text-xs leading-4 text-description">。</Text>
        </View>
        <EditNote editor={editor} edit="projects" />
      </>}>
        <Choice id="settings-intake-projects" label="允许的工作目录" value={choices()?.value ?? ""} empty={none}
          disabled={locked() || (choices()?.options.length ?? 0) < 2} options={choices()?.options ?? []}
          onOpen={() => editor.opened("projects")} onChange={value => policyEdit("projects", projectsPatch(value, registered()))} />
      </SettingRow>
    </Section>
    <Section title="自动接受来自">
      <Each of={others()}>{(machine, index) => {
        const decision = () => { const rule = policy(); return rule && peerDecision(rule, machine().id); };
        return <SettingRow label={machine().name} detail={decision() ? peerDetail(decision()!) : undefined}
          note={<EditNote editor={editor} edit={`peer:${machine().id}`} />} last={index() === others().length - 1}>
          <If when={decision()} else={<Text testID={`settings-intake-auto:${machine().id}`} accessibilityLabel={`自动接受来自 ${machine().name}，未读取`}
            class="pr-3 text-sm text-description">{none}</Text>}>
            <Toggle id={`settings-intake-auto:${machine().id}`} label={`自动接受来自 ${machine().name}`} value={decision() === "accept"}
              disabled={locked()} onChange={on => policyEdit(`peer:${machine().id}`, peerPatch(machine().id, on))} />
          </If>
        </SettingRow>;
      }}</Each>
      <View class="px-1 pt-3"><Text class="text-xs leading-4 text-description">审批只认你客户端设备的签名，父 Agent 和服务端都不能代你批准。</Text></View>
    </Section>
    <ProfilePolicySection machine={props.machine} editor={editor} others={others} />
    <If when={terminal()}>{snapshot =>
      <Section title="终端">
        <SettingRow last label="允许从客户端打开终端" detail={terminalGrant} note={<>
          <If when={snapshot().localOverride}>{override =>
            <Text testID="settings-terminal-override" class="text-xs leading-4 text-description">{`这台机器本机已设为${terminalLabels[override()]}，优先于这里的设置。`}</Text>}</If>
          <EditNote editor={editor} edit="terminal" />
        </>}>
          <Toggle id="settings-terminal-policy" label="允许从客户端打开终端" value={snapshot().mode === "account"}
            disabled={!controls().terminalEnabled || editor.busy()}
            onChange={on => {
              const send = editor.actions()?.setTerminalPolicy;
              if (send) void editor.run("terminal", (id, revision) => send(id, terminalMode(on), revision));
            }} />
        </SettingRow>
      </Section>}</If>
    <View class="border-t border-hairline">
      <If when={!props.machine.online && !props.machine.presenceUnknown && !props.store.inactiveMachines().some(entry => entry.machine.id === props.machine.id)}>
        <SettingRow label="停用此离线设备" detail="从在线统计与额度视图中隐藏此旧设备，保留历史对话与用量，随时可恢复。">
          <Button testID="settings-machine-retire" label="停用并隐藏" variant="secondary" compact onPress={() => props.store.retireMachine(props.machine.id)} />
        </SettingRow>
      </If>
      <SettingRow label="移除这台机器" detail="签发撤销记录并轮换所有线程密钥。已发出的旧内容不会重新加密。" last>
        <Button testID="settings-machine-remove" label="移除…" compact disabled={!controls().removeEnabled || !props.onRemove} onPress={() => props.onRemove?.({ id: props.machine.id, name: props.machine.name })} />
      </SettingRow>
    </View>
  </>;
}

/** The rule a DSH switch edits, named for the person: the default rule, or the one for tasks from one machine. */
type ProfileRule = { source: "default" | string; label: string; who: string; machine: string };

/**
 * DSH 执行配置 per rule (§8.6 `profiles`): an explicit opt-in, off by default. Turning it on shows what the profile means on this
 * machine first and signs only after 允许; turning it off signs at once. Drawn from the machine's verified inventory only, and
 * offered only to a machine that advertises profile subtasks; "all runtimes" never implies it.
 */
function ProfilePolicySection(props: { machine: Machine; editor: MachineEditor; others: () => Machine[] }) {
  const { editor } = props;
  const confirming = signal<(ProfileRule & { revision: number }) | null>(null);
  const revision = () => props.machine.machineSettings?.taskPolicy?.revision;
  // The confirmation belongs to the rule and revision that were visible when it opened.
  effect(() => {
    const open = confirming();
    if (open && (open.machine !== editor.machineId() || open.revision !== revision())) untracked(() => confirming.set(null));
  });
  const rules = (): ProfileRule[] => [
    { source: "default", label: "默认规则", who: "其他机器", machine: props.machine.id },
    ...props.others().map(other => ({ source: other.id, label: `来自 ${other.name} 的任务`, who: other.name, machine: props.machine.id })),
  ];
  const control = (rule: ProfileRule) =>
    policyProfileControl(props.machine, rule.source, editor.controls().policyEnabled && !editor.busy());
  const send = (rule: ProfileRule, on: boolean) => {
    const patch = profilesPatch(props.machine, rule.source, on);
    const sign = editor.actions()?.setMachineTaskPolicy;
    if (!patch || !sign || props.machine.id !== rule.machine || !control(rule)?.enabled) return;
    void editor.run(`profiles:${rule.source}`, (id, revision) => sign(id, patch, revision), { machine: rule.machine });
  };
  return <If when={control(rules()[0]!)}>
    <Section title={SUBTASK_PROFILE_RUNTIME.profile.name}>
      <Each of={rules()} key={(rule) => rule.source}>{(rule, index) =>
        <SettingRow label={rule().source === "default" ? POLICY_PROFILE_LABEL : `${POLICY_PROFILE_LABEL} · ${rule().label}`}
          detail={control(rule())?.reason} note={<EditNote editor={editor} edit={`profiles:${rule().source}`} />}
          last={index() === rules().length - 1}>
          <Toggle id={`settings-intake-profile:${rule().source}`} label={`${POLICY_PROFILE_LABEL}，${rule().label}`}
            value={control(rule())?.on ?? false} disabled={!control(rule())?.enabled}
            onChange={on => {
              const currentRevision = revision();
              if (!on) send(rule(), false);
              else if (currentRevision !== undefined) confirming.set({ ...rule(), revision: currentRevision });
            }} />
        </SettingRow>}</Each>
      <View class="px-1 pt-3"><Text testID="settings-intake-profile-note" class="text-xs leading-4 text-description">{POLICY_PROFILE_NOTE}</Text></View>
    </Section>
    <If when={confirming()}>{rule => {
      const view = policyProfileConfirmation(props.machine.name, rule().who);
      const confirm = () => {
        // The Return or click that ends an input method's composition is not a decision.
        if (imeComposing()) return;
        const target = rule();
        confirming.set(null);
        // Checked again now: the same machine, the switch still offered and still off.
        const now = control(target);
        if (target.revision === revision() && now?.enabled && !now.on) send(target, true);
      };
      return <Modal id="settings-intake-profile-dialog" title={view.title} close={() => confirming.set(null)} height={560} constrainHeight
        footer={request => (
          <View class="mt-1.5 flex-row justify-end gap-2">
            <Button testID="settings-intake-profile-cancel" label={view.cancel} variant="tertiary" onPress={request} />
            <Button testID="settings-intake-profile-confirm" label={view.confirm} variant="primary" onPress={confirm} />
          </View>
        )}>
        <Bullets lines={view.lines} />
        <View class="gap-1.5">
          <Text class="text-xs font-medium leading-4 text-subtitle">{SUBTASK_PROFILE_MEANING}</Text>
          <Bullets lines={view.statement} />
        </View>
      </Modal>;
    }}</If>
  </If>;
}
