// 新建项目 (Desktop-Window-Chrome's folder button): the directories the machines found on their own, grouped by
// machine, each with 添加. Adding sends the signed `project_add { candidate }` (§11.5.2); that command never carries a
// path. The project shows up in the sidebar once the machine republishes its inventory. A desktop with a trusted native
// picker and a verified challenge from its own paired bosund also offers 选择文件夹 (§11.5.2 "Local folder registration",
// projects/localFolder.ts): the signed proof goes over the private local socket, never the relay, and the result is merged
// into the project view at once. Capable paired machines also offer folder navigation. Esc is handled by the shell
// (it also owns Settings' Esc), so the dialog binds no escape of its own.
import { batch, cleanup, effect, keymap, Scroll, signal, Text, token, View, windowSize } from "nsh";
import { asGroup } from "./a11y";
import { Dialog, Input } from "nsh/base";
import type { Machine } from "../data/types";
import { candidateGroups, enterTarget, filterCandidates, knownOffline, moveHighlight, newProjectEmpty, newProjectEmptyText, READ_WAIT_MS, type CandidateRow } from "../projects/newProject";
import { chooseFolder, identifyLocalMachine, localFolderTarget, type LocalFolderPort } from "../projects/localFolder";
import { addErrorText, offlineText, type Picker } from "../projects/picker";
import { closePolicy } from "./closePolicy";
import { Button, Icon } from "./kit";
import { BrowseFolders, FolderBrowser } from "./ProjectFolders";
import { MachineFilter, Tile } from "./ProjectPicker";
import { compositionTracker, imeComposing } from "./ime";

function Candidate(props: { picker: Picker; row: CandidateRow; machine: Machine | null; selected: boolean; onHover: () => void; onControlFocus: (focused: boolean) => void }) {
  const p = props.picker;
  const status = () => p.newStatus().get(props.row.key);
  const failure = () => {
    const state = status();
    return state && state !== "adding" && state !== "added" ? addErrorText[state] : null;
  };
  const offline = () => knownOffline(props.machine);
  return (
    <View {...asGroup} testID={`new-project-row:${props.row.key}`} accessibilityLabel={props.row.found.name} onMouseEnter={props.onHover}
      class="h-11 flex-row items-center gap-3 rounded-xl px-2.5" classList={{ "bg-fill-weak": props.selected }}>
      <Tile name={props.row.found.name} />
      <View class="min-w-0 flex-1 flex-row items-center gap-1.5" tooltip={props.row.found.path}>
        <Text class="min-w-0 max-w-[60%] shrink truncate text-sm font-medium text-title">{props.row.found.name}</Text>
        <If when={failure() ?? (props.row.ambiguous ? props.row.found.path : null)}>
          {text => <Text testID={failure() ? "new-project-error" : undefined} class={`min-w-0 shrink truncate text-sm ${failure() ? "text-danger" : "text-description"}`}>{text()}</Text>}
        </If>
      </View>
      {/* One button for every state, so keyboard focus stays on it when the row turns 已添加. */}
      <View class="shrink-0">
        <Button testID={`new-project-add:${props.row.key}`}
          label={status() === "added" ? "已添加" : status() === "adding" ? "添加中" : "添加"}
          variant={status() === "added" ? "tertiary" : "secondary"} compact
          disabled={offline() && status() !== "added"} onPress={() => void p.addNew(props.row.found)}
          onFocus={() => props.onControlFocus(true)} onBlur={() => props.onControlFocus(false)} />
      </View>
    </View>
  );
}

/** `localFolder` is the desktop's trusted folder picker for its own paired bosund; absent on every other client. */
export function NewProjectDialog(props: { picker?: Picker; machines: Machine[]; localFolder?: LocalFolderPort; close: () => void;
  /** Told whether a folder pick is in flight, so the shell's Escape waits for it (closePolicy's `busy`). */
  onBusy?: (busy: boolean) => void }) {
  const p = props.picker;
  // 选择文件夹: drawn only after the local daemon's signed challenge verified, for that machine, and not while the
  // filter names another machine. The probe closes after verification; picking uses a fresh challenge.
  const local = signal<string | undefined>(undefined);
  const choosing = signal(false);
  const browsing = signal(false);
  const folder = signal<{ error: boolean; text: string } | null>(null);
  // A button holds focus: Enter then belongs to it, not to the highlighted candidate.
  const controlFocused = signal(false);
  let alive = true;
  const lifetime = new AbortController();
  let probing = false;
  const probeLocal = () => {
    if (probing || local() || !props.localFolder) return;
    probing = true;
    const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(READ_WAIT_MS)]);
    void identifyLocalMachine(props.localFolder, signal).then(machine => {
      probing = false;
      if (alive) local.set(machine);
    });
  };
  cleanup(() => { alive = false; lifetime.abort(); props.onBusy?.(false); });
  effect(() => props.onBusy?.(choosing()));
  probeLocal();
  const query = signal("");
  const machineId = signal<string | null>(null);
  const highlight = signal(0);
  const waited = signal(false);
  p?.openNew();
  cleanup(() => p?.resetNew());
  // An inventory a machine never publishes must not leave the dialog blank for good.
  const timer = setTimeout(() => waited.set(true), READ_WAIT_MS);
  cleanup(() => clearTimeout(timer));
  // The filtered machine went away: back to all of them.
  effect(() => { if (machineId() && !props.machines.some(machine => machine.id === machineId())) { machineId.set(null); folder.set(null); } });
  const items = () => p ? filterCandidates(p.listed(), props.machines, machineId(), query()) : [];
  const groups = () => candidateGroups(items(), props.machines);
  const flat = () => groups().flatMap(group => group.rows);
  const canBrowse = () => !!p?.folders && props.machines.some(machine => machine.projectFolders);
  const empty = () => newProjectEmpty({ canAdd: !!p?.canAddDiscovered || canBrowse(), loaded: p?.loaded() ?? false, loadFailed: p?.loadFailed() ?? false,
    waited: waited(), machines: props.machines, machineId: machineId(), query: query(), count: items().length });
  const folderTarget = () => localFolderTarget({ port: props.localFolder, local: local(), machines: props.machines, selected: machineId() });
  const chooseFolderNow = async () => {
    const port = props.localFolder, machine = folderTarget();
    if (!port || !machine || choosing()) return;
    batch(() => { choosing.set(true); folder.set(null); });
    const outcome = await chooseFolder(port, machine, p ? [...p.projects()] : []);
    if (!alive) return;
    batch(() => {
      choosing.set(false);
      folder.set(outcome.kind === "cancelled" ? null : { error: outcome.kind === "error", text: outcome.text });
    });
    // An unconfirmed result may still have been registered: read the project view again either way.
    if (outcome.kind !== "cancelled" && (outcome.kind !== "error" || outcome.reason === "unavailable")) void p?.load();
  };
  const current = () => flat()[moveHighlight(highlight(), 0, flat().length)] ?? null;
  const setQuery = (value: string) => { query.set(value); highlight.set(0); };
  // A result line belongs to the machine view it was shown in.
  const setMachine = (id: string | null) => {
    batch(() => { machineId.set(id); highlight.set(0); folder.set(null); });
    probeLocal();
  };
  const composition = compositionTracker();
  effect(() => {
    if (browsing()) return;
    return keymap.bind({
      up: () => highlight.set(moveHighlight(highlight(), -1, flat().length)),
      down: () => highlight.set(moveHighlight(highlight(), 1, flat().length)),
      enter: () => {
        // The Return that ends a composition in the search field belongs to the input method.
        if (imeComposing()) return;
        const target = enterTarget({ choosing: choosing(), controlFocused: controlFocused(), highlighted: current()?.found ?? null, machines: props.machines });
        if (target) void p?.addNew(target);
      },
    }, { when: "always" });
  });
  return (
    <Dialog open accessibilityLabel="新建项目" onOpenChange={({ open }) => { if (!open && closePolicy({ dirty: false, via: "escape", busy: choosing() }) === "close") props.close(); }}
      backdropClass="bg-overlay"
      style={{ width: Math.min(640, windowSize().width - 32), marginLeft: Math.max(16, (windowSize().width - 640) / 2), marginTop: Math.max(24, (windowSize().height - 560) / 2) }}>
      <View testID="new-project-dialog" class="overflow-hidden rounded-2xl border border-hairline bg-popover shadow-lg">
        <If when={!browsing()} else={
          <FolderBrowser picker={p!} machines={props.machines} selected={machineId()} back={() => browsing.set(false)}
            onBusy={busy => choosing.set(busy)} onAdded={project => {
              setMachine(project.machineId);
              folder.set({ error: false, text: `已添加「${project.name}」` });
              browsing.set(false);
            }} />
        }>
        <View class="flex-row flex-wrap items-center justify-between gap-3 px-4 pb-1 pt-4">
          <Text class="min-w-0 flex-1 truncate text-base font-medium text-title">新建项目</Text>
          <If when={p}>
            <BrowseFolders picker={p!} machines={props.machines} selected={machineId()} onControlFocus={focus => controlFocused.set(focus)}
              open={() => browsing.set(true)} disabled={choosing()} />
          </If>
          <If when={folderTarget()}>
            <View class="shrink-0">
              <Button testID="new-project-folder" label={canBrowse() ? "在本机选择" : "选择文件夹"} variant="secondary" compact
                leading={<Icon name="folder" size={14} color={token("title")} />}
                onFocus={() => controlFocused.set(true)} onBlur={() => controlFocused.set(false)}
                disabled={choosing()} onPress={() => void chooseFolderNow()} />
            </View>
          </If>
        </View>
        <If when={folder()}>
          {state => <Text testID={state().error ? "new-project-folder-error" : "new-project-folder-result"}
            class={`px-4 pb-1 text-sm ${state().error ? "text-danger" : "text-description"}`}>{state().text}</Text>}
        </If>
        <If when={p?.canAddDiscovered}>
          <View class="mt-2 h-[44px] flex-row items-center gap-3 border-y border-hairline px-4">
            <View class="shrink-0"><Icon name="search" size={16} color={token("helper")} /></View>
            <Input testID="new-project-search" accessibilityLabel="搜索项目" placeholder="搜索项目、路径或机器" autoFocus autoCorrect={false}
              value={query()} onChange={({ value }) => setQuery(value)} class="min-w-0 flex-1 text-base text-body placeholder:text-helper"
              onCompositionChange={({ composing }) => composition(composing)} onBlur={() => composition(false)} />
          </View>
        </If>
        <If when={props.machines.length > 1 && (p?.canAddDiscovered || canBrowse())}>
          <View class="px-4 pb-1 pt-3"><MachineFilter value={machineId} onSelect={setMachine} machines={props.machines} /></View>
        </If>
        <Scroll {...asGroup} accessibilityLabel="发现的项目" style={{ maxHeight: Math.max(160, Math.min(420, windowSize().height - 260)) }} contentClass="px-2 pb-2 pt-1">
          <Each of={groups()} key={group => group.machineId}>
            {group => <View testID={`new-project-machine:${group().machineId}`}>
              <Text class="px-2.5 py-1 text-xs font-medium text-description">
                {group().machine && !group().machine!.online ? `${group().name} · ${offlineText(group().machine)}` : group().name}
              </Text>
              <Each of={group().rows} key={row => row.key}>
                {row => <Candidate picker={p!} row={row()} machine={group().machine} selected={current()?.key === row().key}
                  onHover={() => highlight.set(flat().findIndex(other => other.key === row().key))} onControlFocus={focused => controlFocused.set(focused)} />}
              </Each>
            </View>}
          </Each>
          <If when={empty()}>
            {reason => <If when={reason() !== "no-match"} else={<View testID="new-project-empty" class="px-2.5 py-3">
              <Button label="清除搜索" variant="tertiary" onPress={() => setQuery("")} />
            </View>}>
              <Text testID={`new-project-${reason()}`} class="px-2.5 py-3 text-sm text-description">{newProjectEmptyText[reason() as keyof typeof newProjectEmptyText]}</Text>
            </If>}
          </If>
        </Scroll>
        </If>
      </View>
    </Dialog>
  );
}
