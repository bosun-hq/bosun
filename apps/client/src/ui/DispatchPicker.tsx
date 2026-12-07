// 派给另一台机器 (`/dispatch` in the composer's local command menu): a three-step menu over the composer (dropdown-menu.md) that
// picks a machine, one of its runtimes and one of its registered projects, then writes a visible instruction into the draft.
// It sends nothing and signs nothing: the parent agent dispatches with `spawn_task` once the person sends the message, under
// the thread's approval card and mode ceiling (protocol §8.4). Candidates and reasons come from data/dispatch-targets.
import { computed, effect, keymap, Overlay, Scroll, signal, Text, untracked, View, type ViewRef, windowSize } from "nsh";
import { firstEnabledIndex, nextEnabledIndex } from "../data/composer-menu";
import type { DispatchChoice, DispatchMachine, DispatchProject, DispatchRuntime } from "../data/dispatch-targets";
import { Icon, type IconName, ink } from "./kit";

type Step = { kind: "machine" } | { kind: "runtime"; machine: DispatchMachine } | { kind: "project"; machine: DispatchMachine; runtime: DispatchRuntime };

/** Why a runtime row cannot be picked: the machine's reason first, then the runtime's own. */
const runtimeReason = (machine: DispatchMachine, runtime: DispatchMachine["runtimes"][number]): string | undefined =>
  machine.disabledReason ?? runtime.disabledReason;

type Row = {
  key: string;
  testID: string;
  label: string;
  icon: IconName;
  /** Why it cannot be picked; the row is greyed and says it. */
  reason?: string;
  /** Plain secondary line for a row that can be picked. */
  detail?: string;
  /** The row leads to a further step. */
  more: boolean;
  pick: () => void;
};

export type DispatchPickerOptions = {
  targets: () => DispatchMachine[];
  /** Writes the pick into the draft (the host decides how). */
  onPick: (choice: DispatchChoice) => void;
  /** True while an input method is composing in the composer: keys belong to it then. */
  composing: () => boolean;
  /** Settings, a dialog or a covering pane: the menu is not drawn and takes no keys. */
  covered?: () => boolean;
};

const machineDetail = (machine: DispatchMachine): string => {
  const runtimes = machine.runtimes.filter((runtime) => !runtime.disabledReason).map((runtime) => runtime.name).join("、");
  const projects = machine.projects.filter((project) => !project.disabledReason).length;
  return [runtimes, `${projects} 个项目`, machine.note].filter(Boolean).join(" · ");
};

export function createDispatchPicker(options: DispatchPickerOptions) {
  const isOpen = signal(false);
  const step = signal<Step>({ kind: "machine" });
  const highlight = signal(0);
  let acceptedThisTick = false;

  const open = () => {
    step.set({ kind: "machine" });
    isOpen.set(true);
  };
  const close = () => isOpen.set(false);
  const back = () => {
    const current = untracked(step);
    if (current.kind === "project") step.set({ kind: "runtime", machine: current.machine });
    else if (current.kind === "runtime") step.set({ kind: "machine" });
  };

  /** The step's machine, refreshed from the live list: a machine that went offline while open greys in place. */
  const liveMachine = (id: string) => options.targets().find((machine) => machine.id === id);

  const rows = computed((): Row[] => {
    const current = step();
    if (current.kind === "machine") {
      return options.targets().map((machine) => ({
        key: machine.id, testID: `dispatch-machine:${machine.id}`, label: machine.name, icon: "server" as const,
        ...(machine.disabledReason ? { reason: machine.disabledReason } : { detail: machineDetail(machine) }),
        more: true,
        pick: () => step.set({ kind: "runtime", machine }),
      }));
    }
    const machine = liveMachine(current.machine.id);
    if (!machine) return [];
    if (current.kind === "runtime") {
      return machine.runtimes.map((runtime) => ({
        key: runtime.id, testID: `dispatch-runtime:${runtime.id}`, label: runtime.name, icon: "terminalPrompt" as const,
        ...(runtimeReason(machine, runtime) !== undefined ? { reason: runtimeReason(machine, runtime)! }
          : runtime.note ? { detail: runtime.note } : {}),
        more: true,
        pick: () => step.set({ kind: "project", machine, runtime }),
      }));
    }
    const runtime = machine.runtimes.find((entry) => entry.id === current.runtime.id);
    return machine.projects.map((project: DispatchProject) => {
      const reason = machine.disabledReason ?? runtime?.disabledReason ?? project.disabledReason;
      return {
        key: project.id, testID: `dispatch-project:${project.id}`, label: project.name, icon: "folder" as const,
        ...(reason && { reason }),
        more: false,
        pick: () => {
          close();
          options.onPick({ machine: { id: machine.id, name: machine.name }, runtime: current.runtime, project });
        },
      };
    });
  });

  const items = computed(() => rows().map((row) => ({ disabled: !!row.reason })));
  const visible = computed(() => isOpen() && !options.covered?.());

  effect(() => {
    const list = items();
    void step();
    untracked(() => highlight.set(firstEnabledIndex(list)));
  });

  const accept = (index?: number, fromKeyboard = false) => {
    const row = untracked(rows)[index ?? untracked(highlight)];
    if (!row || row.reason) return;
    if (fromKeyboard) {
      acceptedThisTick = true;
      queueMicrotask(() => { acceptedThisTick = false; });
    }
    row.pick();
  };

  effect(() => {
    if (!visible() || options.composing()) return;
    const move = (delta: 1 | -1) => {
      const next = nextEnabledIndex(untracked(items), untracked(highlight), delta);
      if (next >= 0) highlight.set(next);
    };
    const unbindNav = keymap.bind({ up: () => move(-1), down: () => move(1) }, { when: "always", repeat: true });
    const unbindAct = keymap.bind({
      enter: () => accept(undefined, true),
      tab: () => accept(undefined, true),
      right: () => { if (untracked(rows)[untracked(highlight)]?.more) accept(undefined, true); },
      left: () => back(),
      escape: () => close(),
    }, { when: "always" });
    return () => { unbindNav(); unbindAct(); };
  });

  /** For the composer's submit and ⌘Enter: true when the key belongs to this menu (do NOT send). */
  const handleSubmitKey = (): boolean => {
    if (acceptedThisTick) return true;
    if (!untracked(visible)) return false;
    if (!untracked(options.composing)) accept(undefined, true);
    return true;
  };

  return { isOpen, visible, step, rows, highlight, open, close, back, accept, handleSubmitKey };
}

export type DispatchPickerController = ReturnType<typeof createDispatchPicker>;

function DispatchRow(props: { picker: DispatchPickerController; row: () => Row; index: () => number }) {
  const p = props.picker;
  const disabled = () => !!props.row().reason;
  const selected = () => p.highlight() === props.index() && !disabled();
  return (
    <View
      role="menuitem"
      testID={props.row().testID}
      accessibilityLabel={[props.row().label, props.row().reason ?? props.row().detail].filter(Boolean).join("，")}
      accessibilityState={{ selected: selected(), disabled: disabled() }}
      disabled={disabled()}
      onMouseEnter={() => { if (!disabled()) p.highlight.set(props.index()); }}
      onPress={() => p.accept(props.index())}
      class="min-h-9 flex-row items-center gap-2 rounded-lg px-2 py-1.5"
      classList={{ "bg-fill-weak": selected(), "active:bg-fill-weak": !disabled() }}
    >
      <View class="w-5 shrink-0 items-center">
        <Icon name={props.row().icon} size={16} color={disabled() ? ink.helper : selected() ? ink.title : ink.subtitle} />
      </View>
      <View class="min-w-0 flex-1 gap-0.5">
        <Text class="min-w-0 truncate text-sm" classList={{ "text-title": !disabled(), "text-helper": disabled() }}>{props.row().label}</Text>
        <If when={props.row().reason ?? props.row().detail}>
          {(line) => (
            <Text testID={disabled() ? `${props.row().testID}:reason` : undefined}
              class="min-w-0 truncate text-xs" classList={{ "text-description": !disabled(), "text-helper": disabled() }}>{line()}</Text>
          )}
        </If>
      </View>
      <If when={props.row().more && !disabled()}>
        <View class="shrink-0"><Icon name="chevronRight" size={14} color={ink.description} /></View>
      </If>
    </View>
  );
}

/** The menu, anchored over the composer card like the `/` and `@` menus. */
export function DispatchPickerPopup(props: { picker: DispatchPickerController; anchorRef?: () => ViewRef | undefined; width?: () => number }) {
  const p = props.picker;
  const width = () => {
    const host = props.width?.() ?? 0;
    return Math.max(240, Math.min(host > 0 ? Math.min(380, host) : 340, windowSize().width - 16));
  };
  const crumb = () => {
    const current = p.step();
    return current.kind === "runtime" ? current.machine.name
      : current.kind === "project" ? `${current.machine.name} · ${current.runtime.name}` : "";
  };
  const empty = () => {
    const current = p.step();
    return current.kind === "machine" ? "这个账号里没有另一台机器。"
      : current.kind === "runtime" ? "这台机器没有报告运行器。" : "这台机器没有已登记的项目。";
  };
  return (
    <If when={p.visible()}>
      <Overlay anchor={props.anchorRef?.() ?? null} placement="top" align="start" offset={6} margin={8}
        onPressOutside={() => p.close()} onCancel={() => p.close()}>
        <View role="menu" testID="dispatch-menu" accessibilityLabel="派给另一台机器"
          class="overflow-hidden rounded-xl border border-hairline bg-popover p-1 shadow-md" style={{ width: width() }}>
          <If when={crumb()} else={<Text class="px-2 pb-0.5 pt-1.5 text-xs font-medium text-description">派给另一台机器</Text>}>
            {(text) => (
              <View class="flex-row items-center gap-1.5 border-b border-hairline px-1 pb-1">
                <View role="button" testID="dispatch-back" accessibilityLabel="返回上一步" onPress={() => p.back()}
                  class="h-6 flex-row items-center gap-1 rounded-md px-1.5 hover:bg-fill-weak active:bg-fill">
                  <Icon name="chevronLeft" size={13} color={ink.subtitle} />
                  <Text class="text-xs text-subtitle">上级</Text>
                </View>
                <Text testID="dispatch-crumb" class="min-w-0 flex-1 truncate text-xs text-description">{text()}</Text>
              </View>
            )}
          </If>
          <If when={p.rows().length > 0} else={<Text testID="dispatch-empty" class="px-2 py-2.5 text-xs text-description">{empty()}</Text>}>
            <Scroll testID="dispatch-list" style={{ maxHeight: 320 }} contentClass="gap-0.5 pt-0.5">
              <Each of={p.rows()} key={(row) => row.key}>
                {(row, index) => <DispatchRow picker={p} row={row} index={index} />}
              </Each>
            </Scroll>
          </If>
          <If when={p.step().kind === "project"}>
            <Text class="px-2 pb-1 pt-1.5 text-xs leading-4 text-description">选定后写进输入框，由你检查后发送。</Text>
          </If>
        </View>
      </Overlay>
    </If>
  );
}
