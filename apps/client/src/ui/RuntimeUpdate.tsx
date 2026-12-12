// Runtime CLI update hints on the runtime rows (protocol §5.16): the row's line and command, the per-machine switch with
// its one-time suggestion, and the sheet that says where a terminal opens. The command is copied; nothing is ever typed.
import { Clipboard, effect, platform, signal, Storage, Text, untracked, View } from "nsh";
import type { RuntimeSummary } from "@bosun/identity";
import { threadReadOnly } from "../data/child-approvals";
import {
  confirmDestination, followRuntimeUpdate, type RuntimeUpdateRow, showsSuggestion, SUGGESTION_DISMISSED, suggestionKey,
  suggestionText, updateChecksState,
} from "../data/runtime-updates";
import { type TerminalCandidate, terminalCandidates, type TerminalContext } from "../data/terminal";
import type { Machine } from "../data/types";
import type { Store } from "../store";
import { Button } from "./kit";
import { openExternalLink } from "./web-url";

/** A runtime vendor's install or update documentation, from the client's own update table. */
export function openRuntimeDocs(url: string): void {
  openExternalLink(url);
}
import { Modal } from "./settings/AccountPage";
import { Choice, SettingRow, Toggle } from "./settings/parts";

const timer = (run: () => void, ms: number) => {
  const handle = setTimeout(run, ms);
  return () => clearTimeout(handle);
};

/** The row as it reads now; it expires on this device's clock without a new inventory. */
export function runtimeUpdateRowSignal(runtime: () => RuntimeSummary | undefined) {
  const row = signal<RuntimeUpdateRow | undefined>(undefined);
  effect(() => {
    const current = runtime();
    return untracked(() => followRuntimeUpdate(current, Date.now, timer, row.set));
  });
  return row;
}

function terminalContext(store: Store): TerminalContext {
  return {
    threads: store.threads(), projects: store.registeredProjects(), connection: store.connection(),
    writable: thread => !threadReadOnly(store.source, thread), recent: store.recentThreads(),
  };
}

const machineNow = (machine: string, store: Store) => store.machines().find(entry => entry.id === machine);

function TerminalSheet(props: {
  machine: Machine; store: Store; command: string; destinations: TerminalCandidate[]; close: () => void; leave: () => void;
}) {
  const chosen = signal(props.destinations[0]!.projectId);
  const changed = signal(false);
  const copy = () => void Clipboard.writeText(props.command).catch(() => {});
  const confirm = () => {
    const offered = props.destinations.find(entry => entry.projectId === chosen());
    const destination = offered &&
      confirmDestination(offered, machineNow(props.machine.id, props.store), terminalContext(props.store));
    if (!destination) {
      changed.set(true);
      return;
    }
    const { store, leave, close } = props;
    copy();
    close();
    leave();
    store.openSignInTerminal(destination.thread);
  };
  return <Modal id="settings-runtime-terminal" title="打开终端" close={props.close} height={340}>
    <Text testID="settings-runtime-terminal-machine" class="text-sm text-body">{`机器：${props.machine.name}`}</Text>
    <View class="flex-row items-center gap-2">
      <Text class="shrink-0 text-sm text-body">项目</Text>
      <Choice id="settings-runtime-terminal-project" label="终端所在的项目" value={chosen()}
        options={props.destinations.map(entry => ({ value: entry.projectId, label: entry.project }))}
        onChange={value => { chosen.set(value); changed.set(false); }} />
    </View>
    <Text class="text-xs leading-4 text-description">终端使用这台机器的 shell，它找到的 npm 或 brew 可能和 Bosun 的不同。请先运行检查命令。</Text>
    <Text class="text-xs leading-4 text-description">命令会复制到剪贴板，由你自己粘贴和运行。</Text>
    <If when={changed()}><Text testID="settings-runtime-terminal-changed" class="text-sm text-danger">目标已变化。命令仍可复制。</Text></If>
    <View class="flex-row justify-end gap-2">
      <Button testID="settings-runtime-terminal-cancel" label="取消" variant="tertiary" compact onPress={props.close} />
      <Button testID="settings-runtime-terminal-copy" label="复制命令" variant="secondary" compact onPress={copy} />
      <Button testID="settings-runtime-terminal-open" label="打开" variant="primary" compact disabled={changed()} onPress={confirm} />
    </View>
  </Modal>;
}

/** What one runtime row says under its name. `leave` closes the page when a terminal opens; without it only Copy is offered. */
export function RuntimeUpdateLines(props: {
  id: RuntimeSummary["id"]; machine: Machine; store?: Store | undefined; leave?: (() => void) | undefined; touch?: boolean;
}) {
  const row = runtimeUpdateRowSignal(() => (props.machine.installedRuntimes ?? props.machine.runtimes)?.find(runtime => runtime.id === props.id));
  const copied = signal(false);
  const sheet = signal<{ command: string; destinations: TerminalCandidate[] } | null>(null);
  let seenRow = `${props.machine.id}\0${props.id}\0${row()?.command?.text ?? ""}`;
  effect(() => {
    const command = row()?.command?.text ?? "";
    const key = `${props.machine.id}\0${props.id}\0${command}`;
    if (key !== seenRow) {
      seenRow = key;
      untracked(() => {
        copied.set(false);
        sheet.set(null);
      });
    } else if (!command) {
      untracked(() => sheet.set(null));
    }
  });
  const text = () => props.touch ? "text-[13px] leading-[18px]" : "text-xs leading-4";
  // The thread terminal exists on the desktop only.
  const destinations = () => {
    const store = props.store;
    if (!platform.desktop || !props.leave || !store || store.source.readOnly || !store.source.terminalTransport) return [];
    const machine = machineNow(props.machine.id, store);
    return machine ? terminalCandidates(machine, terminalContext(store)) : [];
  };
  const copy = (command: string) => void Clipboard.writeText(command).then(() => copied.set(true), () => {});
  return <If when={row()}>
    <View testID={`runtime-update:${props.machine.id}:${props.id}`} class="gap-1 pt-0.5">
      <Text testID={`runtime-update-status:${props.machine.id}:${props.id}`} class={`${text()} text-description`}>{row()?.status}</Text>
      <If when={row()?.reason}><Text testID={`runtime-update-reason:${props.machine.id}:${props.id}`} class={`${text()} text-description`}>{row()?.reason}</Text></If>
      <If when={row()?.note}><Text class={`${text()} text-description`}>{row()?.note}</Text></If>
      <If when={row()?.command}>
        <View class="items-start gap-1">
          <View selectable class="max-w-full rounded-lg bg-fill-weak px-2.5 py-1.5">
            <Text testID={`runtime-update-command:${props.machine.id}:${props.id}`} class="font-mono text-xs text-title">{row()?.command?.text}</Text>
          </View>
          <View selectable class="max-w-full">
            <Text testID={`runtime-update-check:${props.machine.id}:${props.id}`} class={`${text()} text-description`}>{row()?.command?.check}</Text>
          </View>
          <If when={row()?.command?.checkNote}><Text class={`${text()} text-description`}>{row()?.command?.checkNote}</Text></If>
          <View class="flex-row flex-wrap gap-2">
            <Button testID={`runtime-update-copy:${props.machine.id}:${props.id}`} label={copied() ? "已复制" : "复制"}
              variant="secondary" compact onPress={() => copy(row()!.command!.text)} />
            <If when={destinations().length > 0}>
              <Button testID={`runtime-update-terminal:${props.machine.id}:${props.id}`} label="打开终端…" variant="tertiary" compact
                onPress={() => sheet.set({ command: row()!.command!.text, destinations: destinations() })} />
            </If>
          </View>
        </View>
      </If>
      <If when={row()?.docs}>
        <View class="flex-row">
          <Button testID={`runtime-update-docs:${props.machine.id}:${props.id}`} label="查看厂商说明" variant="tertiary" compact
            onPress={() => { openExternalLink(row()!.docs!); }} />
        </View>
      </If>
      <If when={sheet()}>{current =>
        <TerminalSheet machine={props.machine} store={props.store!} command={current().command} destinations={current().destinations}
          close={() => sheet.set(null)} leave={() => props.leave?.()} />}</If>
    </View>
  </If>;
}

/** The saved setting. A newer inventory is the confirmation, as for the other machine preferences. */
export function updateChecksControl(machine: () => Machine, store: Store) {
  const inFlight = signal<string | null>(null);
  const failed = signal(false);
  const saved = signal<boolean | undefined>(undefined);
  let seenMachine = machine().id;
  let seenRevision = machine().runtimeUpdateChecks?.revision;
  effect(() => {
    const id = machine().id;
    const revision = machine().runtimeUpdateChecks?.revision;
    if (id !== seenMachine) {
      seenMachine = id;
      seenRevision = revision;
      untracked(() => { saved.set(undefined); failed.set(false); });
    } else if (seenRevision !== revision) {
      seenRevision = revision;
      untracked(() => saved.set(undefined));
    }
  });
  const set = () => store.source.commandActions?.setRuntimeUpdateChecks;
  const state = () => updateChecksState(machine());
  const value = () => saved() ?? machine().runtimeUpdateChecks?.enabled ?? false;
  const available = () => !!set() && (state() === "on" || state() === "off");
  const disabled = () => inFlight() === machine().id || !machine().online || machine().presenceUnknown === true;
  const change = async (enabled: boolean): Promise<boolean> => {
    const send = set();
    const checks = machine().runtimeUpdateChecks;
    if (!send || !checks || !available() || disabled() || enabled === value()) return false;
    const id = machine().id;
    failed.set(false);
    inFlight.set(id);
    try {
      await send(id, enabled, checks.revision);
      if (id === machine().id) saved.set(enabled);
      return true;
    } catch {
      if (id === machine().id) failed.set(true);
      return false;
    } finally {
      inFlight.update(current => current === id ? null : current);
    }
  };
  return { state, value, available, disabled, failed, change };
}

/** Whether to show the one-time line for this machine, remembered on this device only. */
export function updateSuggestion(machine: () => Machine) {
  const stored = signal<{ machine: string; value: string | null } | undefined>(undefined);
  effect(() => {
    const id = machine().id;
    let active = true;
    void Storage.getItem(suggestionKey(id)).then(value => {
      if (active) stored.set({ machine: id, value: value ?? null });
    }, () => {});
    return () => { active = false; };
  });
  const shown = () => stored()?.machine === machine().id && showsSuggestion(machine(), stored()!.value);
  const dismiss = () => {
    const id = machine().id;
    stored.set({ machine: id, value: SUGGESTION_DISMISSED });
    void Storage.setItem(suggestionKey(id), SUGGESTION_DISMISSED).catch(() => {});
  };
  return { shown, dismiss };
}

export function RuntimeUpdateSuggestion(props: { machine: Machine; store: Store }) {
  return <If when={updateChecksState(props.machine) !== "unsupported"}><Suggestion machine={props.machine} store={props.store} /></If>;
}

function Suggestion(props: { machine: Machine; store: Store }) {
  const control = updateChecksControl(() => props.machine, props.store);
  const suggestion = updateSuggestion(() => props.machine);
  return <If when={control.available() && !control.value() && suggestion.shown()}>
    <View testID={`runtime-update-suggestion:${props.machine.id}`} class="gap-2 px-1 py-3">
      <Text class="text-xs leading-4 text-description">{suggestionText(props.machine.name)}</Text>
      <View class="flex-row gap-2">
        <Button testID={`runtime-update-suggestion-on:${props.machine.id}`} label="开启" variant="secondary" compact
          disabled={control.disabled()} onPress={() => void control.change(true).then(ok => { if (ok) suggestion.dismiss(); })} />
        <Button testID={`runtime-update-suggestion-dismiss:${props.machine.id}`} label="以后再说" variant="tertiary" compact
          onPress={suggestion.dismiss} />
      </View>
      <If when={control.failed()}><Text class="text-sm text-danger">未能保存，请重试。</Text></If>
    </View>
  </If>;
}

/** The machine page's permanent switch, or why there is none. */
export function RuntimeUpdateSettingRow(props: { machine: Machine; store: Store }) {
  return <If when={updateChecksState(props.machine) !== "unsupported"}><SettingControl machine={props.machine} store={props.store} /></If>;
}

function SettingControl(props: { machine: Machine; store: Store }) {
  const control = updateChecksControl(() => props.machine, props.store);
  return <>
    <If when={control.state() === "operator_off"}>
      <Text testID="settings-runtime-updates-operator-off" class="px-1 pt-2 text-xs leading-4 text-description">运行时更新检查：已由这台机器的管理员关闭。</Text>
    </If>
    <If when={control.available()}>
      <SettingRow label="检查运行时更新" detail="向公共 npm 源和 Homebrew 查询这台机器上 CLI 的新版本。" last>
        <Toggle id="settings-runtime-updates" label="检查运行时更新" value={control.value()} disabled={control.disabled()}
          onChange={value => void control.change(value)} />
      </SettingRow>
      <If when={control.failed()}><Text testID="settings-runtime-updates-failed" class="px-1 pt-2 text-sm text-danger">未能保存，请重试。</Text></If>
    </If>
  </>;
}
