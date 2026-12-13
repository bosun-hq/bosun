// The project palette (Desktop-Model-Picker 2, BOS-210): search, a machine filter, 无项目, one row
// per project with a two-letter tile (a repository on several machines is one row that expands to
// them), ⌘1…⌘9, 发现的项目 with 添加, ↑↓ and ↵, and 添加项目 by path on a machine.
import { segmentGlide, segmentLabel } from "./segments";
import { effect, keymap, signal, Scroll, Text, token, View, windowSize } from "nsh";
import { PickerHint } from "./PickerHint";
import { BrowseFolders, FolderBrowser, type FolderMachine } from "./ProjectFolders";
import { asGroup } from "./a11y";
import { Input } from "nsh/base";
import { projectKey, type DiscoveredProject } from "../data/projects";
import { toneIndex } from "../projects/tileTone";
import { addErrorText, discoveredKey, groupMembers, offlineText, projectInitials, type Picker, type PickerEntry, type PickerOption, type PickerRow } from "../projects/picker";
import { Button, Dot, Icon } from "./kit";
import { measured } from "./measure";
import { machineName } from "../data/machine-name";
import { chordOf } from "../data/shortcuts";
import { compositionTracker, imeComposing } from "./ime";
import { shortcutHint } from "./shortcuts";

function Kbd(props: { text: string; strong?: boolean }) {
  return <Text class={`w-6 shrink-0 text-right font-mono text-xs ${props.strong ? "text-description" : "text-helper"}`}>{props.text}</Text>;
}

/** The classes of `TILE_TONES` (src/projects/tileTone.ts), in the same order; a test checks they agree. */
const tones: [string, string][] = [
  ["bg-series-claude/10", "text-syntax-attr dark:text-warning-fg"], ["bg-fill", "text-subtitle"], ["bg-series-dsh/10", "text-series-dsh dark:text-info-fg"],
  ["bg-series-codex/10", "text-info-fg"], ["bg-warning/10", "text-subtitle"], ["bg-success/10", "text-success-fg"],
];
const toneOf = (name: string) => tones[toneIndex(name)]!;

/** A merged repository row shows the project's name; its owner only matters to search. */
const shortName = (name: string) => name.split("/").pop() ?? name;

/** The 32pt tile in front of a row: dashed for 无项目, otherwise the project's initials. */
export function Tile(props: { name?: string }) {
  const tone = () => toneOf(props.name ?? "");
  return (
    <If when={props.name} else={<View class="h-8 w-8 shrink-0 rounded-lg border border-dashed border-border" />}>
      {(name) => <View class={`h-8 w-8 shrink-0 items-center justify-center rounded-lg ${tone()[0]}`}>
        <Text class={`text-xs font-medium ${tone()[1]}`}>{projectInitials(name())}</Text>
      </View>}
    </If>
  );
}

function Option(props: { picker: Picker; option: PickerOption; testID: string; label: string; children: import("nsh").JSX.Element; compact?: boolean; offline?: boolean }) {
  const p = props.picker;
  const at = () => p.options().findIndex((o) => o.key === props.option.key);
  const selected = () => p.current()?.key === props.option.key;
  return (
    <View
      role="button"
      testID={props.testID}
      accessibilityLabel={props.label}
      accessibilityState={{ selected: selected() }}
      onPress={() => {
        p.highlight.set(at());
        p.activate(props.option);
      }}
      onMouseEnter={() => p.highlight.set(at())}
      class={`flex-row items-center rounded-xl px-2.5 ${props.compact ? "h-9 gap-2" : "h-11 gap-3"}`}
      classList={{ "bg-fill-weak": selected(), "opacity-50": !!props.offline }}
    >
      {props.children}
    </View>
  );
}

function EntryLine(props: { entry: PickerEntry }) {
  const e = () => props.entry;
  return <Text class="min-w-0 shrink truncate text-sm text-description">
    {`${machineName(e().machine, e().project.machineId)}${e().online ? "" : " · 离线"}`}
  </Text>;
}

function SingleRow(props: { picker: Picker; row: () => Extract<PickerRow, { kind: "single" }>; option: () => PickerOption; selected: () => boolean; sheet?: boolean }) {
  const p = props.picker;
  const entry = () => props.row().entry;
  return (
    <Option picker={p} option={props.option()} offline={!entry().online} testID={`project:${props.row().key}`} label={`${p.displayName(entry().project)}，${entry().machine?.name ?? ""}${entry().online ? "" : "，离线"}`}>
      <Tile name={entry().project.name} />
      <View class="min-w-0 flex-1 flex-row items-center gap-1.5" tooltip={[entry().project.path, entry().online ? "" : offlineText(entry().machine)].filter(Boolean).join(" · ")}>
        <Text class="min-w-0 max-w-[60%] shrink truncate text-sm font-medium text-title">{p.displayName(entry().project)}</Text>
        <EntryLine entry={entry()} />
      </View>

      <If when={!props.sheet && props.row().shortcut}>{(n) => <View ref={measured(`desk:picker-shortcut:${n()}`)} class="shrink-0"><Kbd text={`⌘${n()}`} strong={props.selected()} /></View>}</If>
    </Option>
  );
}

function GroupMemberOption(props: { picker: Picker; group: () => Extract<PickerRow, { kind: "group" }>; entry: () => PickerEntry }) {
  const p = props.picker;
  const e = props.entry;
  return (
    <Option
      picker={p}
      compact
      option={{ kind: "member", key: `${props.group().key}@${projectKey(e().project)}`, row: props.group(), entry: e() }}
      testID={`member:${projectKey(e().project)}`}
      label={`${p.displayName(e().project)}，${machineName(e().machine, e().project.machineId)}${e().online ? "" : "，离线"}`}
    >
      <View class="shrink-0"><Dot color={e().online ? "bg-success" : "bg-fill-strong"} /></View>
      <Text class={`min-w-0 flex-1 truncate text-sm font-medium ${e().online ? "text-title" : "text-subtitle"}`}>{machineName(e().machine, e().project.machineId)}</Text>
    </Option>
  );
}

function GroupRow(props: { picker: Picker; group: () => Extract<PickerRow, { kind: "group" }>; option: () => PickerOption; selected: () => boolean; sheet?: boolean }) {
  const p = props.picker;
  const group = props.group;
  const open = () => p.expanded().has(group().key);
  const machineCount = () => new Set(group().entries.map(entry => entry.project.machineId)).size;
  return (
    <View testID={`group:${group().key}`}>
      <Option picker={p} option={props.option()} testID={`project:${group().key}`} label={`${shortName(group().name)}，${machineCount()} 台机器`}>
        <Tile name={shortName(group().name)} />
        <View class="min-w-0 flex-1 flex-row items-center gap-1.5">
          <Text class="min-w-0 max-w-[60%] shrink truncate text-sm font-medium text-title">{shortName(group().name)}</Text>
          <Text class="min-w-0 shrink truncate text-sm text-description">{[...new Set(group().entries.map(e => machineName(e.machine, e.project.machineId)))].join(" · ")}</Text>
        </View>
        <View class="shrink-0"><Icon name={open() ? "chevronDown" : "chevronRight"} size={14} color={token("description")} /></View>
        <If when={!props.sheet && group().shortcut}>{(n) => <Kbd text={`⌘${n()}`} strong={props.selected()} />}</If>
      </Option>
      <If when={open()}>
        <View class="ml-[54px] gap-0.5">
          <Each of={groupMembers(group())} key={(e) => projectKey(e.project)}>
            {(e) => <GroupMemberOption picker={p} group={group} entry={e} />}
          </Each>
        </View>
      </If>
    </View>
  );
}

function Row(props: { picker: Picker; row: () => PickerRow; sheet?: boolean }) {
  const p = props.picker;
  const row = props.row;
  const option = (): PickerOption => ({ kind: "row", key: row().key, row: row() });
  const selected = () => p.current()?.key === row().key;
  return (
    <>
      <If when={row().kind === "single" ? row() : null}>
        {(r) => <SingleRow picker={p} row={() => r() as Extract<PickerRow, { kind: "single" }>} option={option} selected={selected} sheet={props.sheet} />}
      </If>
      <If when={row().kind === "group" ? row() : null}>
        {(r) => <GroupRow picker={p} group={() => r() as Extract<PickerRow, { kind: "group" }>} option={option} selected={selected} sheet={props.sheet} />}
      </If>
    </>
  );
}

/** The entire row is a single action, including the title and trailing status. */
export function DiscoveredRow(props: {
  testID: string; found: DiscoveredProject; selected: boolean; disabled: boolean;
  detail?: string; failure?: string | null; status?: "adding" | "added";
  onHover: () => void; onPress: () => void; onControlFocus?: (focused: boolean) => void;
}) {
  const label = () => props.status === "added" ? "已添加" : props.status === "adding" ? "添加中" : "添加";
  const detail = () => props.failure || props.detail;
  const blocked = () => props.disabled || !!props.status;
  return (
    <View role="button" testID={props.testID} disabled={blocked()}
      accessibilityLabel={`${label()} ${props.found.name}${detail() ? "，" + detail() : ""}`}
      accessibilityState={{ selected: props.selected, disabled: blocked(), busy: props.status === "adding" }}
      onMouseEnter={props.onHover} onPress={() => { if (!blocked()) props.onPress(); }}
      onFocus={() => props.onControlFocus?.(true)} onBlur={() => props.onControlFocus?.(false)}
      class="h-11 flex-row items-center gap-3 rounded-xl px-2.5 active:bg-fill focus-visible:ring-2 focus-visible:ring-ring"
      classList={{ "bg-fill-weak": props.selected, "opacity-[.45]": props.disabled && !props.status }}>
      <Tile name={props.found.name} />
      <View class="min-w-0 flex-1 flex-row items-center gap-1.5" tooltip={props.found.path}>
        <Text class="min-w-0 max-w-[60%] shrink truncate text-sm font-medium text-title">{props.found.name}</Text>
        <If when={detail()}>
          {text => <Text testID={props.failure ? "new-project-error" : undefined}
            class={`min-w-0 shrink truncate text-sm ${props.failure ? "text-danger" : "text-description"}`}>{text()}</Text>}
        </If>
      </View>
      <View class="h-7 shrink-0 justify-center rounded-full px-3" classList={{ "bg-fill": props.status !== "added" }}>
        <Text class="text-sm font-medium text-title">{label()}</Text>
      </View>
    </View>
  );
}

/** Register the directory on its own machine and choose it. */
function Found(props: { picker: Picker; found: DiscoveredProject; machine: string }) {
  const p = props.picker;
  const key = () => discoveredKey(props.found);
  const failed = () => p.foundError()?.key === key() ? addErrorText[p.foundError()!.reason] : null;
  const option = (): PickerOption => ({ kind: "discovered", key: key(), found: props.found });
  const at = () => p.options().findIndex((o) => o.key === key());
  const selected = () => p.current()?.key === key();
  return (
    <View testID={`found:${key()}`}>
      <DiscoveredRow testID={`add-found:${key()}`} found={props.found} selected={selected()} disabled={p.addBusy()}
        detail={props.machine} failure={failed()} onHover={() => p.highlight.set(at())}
        onPress={() => { p.highlight.set(at()); p.activate(option()); }} />
    </View>
  );
}

/** The segmented machine filter, shared by the palette and the 新建项目 dialog. */
export function MachineFilter(props: { value: () => string | null; onSelect: (id: string | null) => void; machines: { id: string; name: string }[] }) {
  const glide = segmentGlide();
  const Seg = (s: { id: string | null; label: string }) => {
    const on = () => props.value() === s.id;
    const binding = glide.item(on);
    return (
      <View
        role="radio"
        testID={`machine-filter:${s.id ?? "all"}`}
        accessibilityLabel={s.label}
        accessibilityState={{ checked: on() }}
        onPress={() => props.onSelect(s.id)}
        {...binding} class="h-7 shrink-0 justify-center rounded-[6px] px-2.5 focus-visible:ring-2 focus-visible:ring-ring"
      >
        <Text class={`text-[13px] ${segmentLabel(on())}`}>{s.label}</Text>
      </View>
    );
  };
  return (
    <Scroll horizontal class="h-8 max-w-full shrink-0 self-start" contentClass={glide.railClass} role="radiogroup" accessibilityLabel="机器">
      <View class={glide.thumbClass} style={glide.style()} />
      <Seg id={null} label="全部机器" />
      <Each of={props.machines} key={(m) => m.id}>
        {(m) => <Seg id={m().id} label={m().name} />}
      </Each>
    </Scroll>
  );
}

function AddForm(props: { picker: Picker; machines: { id: string; name: string; online: boolean }[] }) {
  const composition = compositionTracker();
  const glide = segmentGlide();
  const p = props.picker;
  return (
    <View testID="add-project" class="gap-2 p-3">
      <Text class="text-sm font-medium text-title">添加项目</Text>
      <Scroll horizontal role="radiogroup" accessibilityLabel="机器" class="h-8 max-w-full shrink-0 self-start" contentClass={glide.railClass}>
        <View class={glide.thumbClass} style={glide.style()} />
        <Each of={props.machines} key={(m) => m.id}>
          {(m) => {
            const selected = () => p.addMachine() === m().id;
            const binding = glide.item(selected);
            return <View {...binding}
              role="radio"
              testID={`add-machine:${m().id}`}
              accessibilityLabel={m().online ? m().name : `${m().name}，离线`}
              accessibilityState={{ checked: p.addMachine() === m().id }}
              onPress={() => {
                p.addMachine.set(m().id);
                p.addError.set(null);
              }}
              class="h-7 shrink-0 flex-row items-center gap-1.5 rounded-[6px] px-3 focus-visible:ring-2 focus-visible:ring-ring"
            >
              <View class="shrink-0"><Dot color={m().online ? "bg-success" : "bg-fill-strong"} /></View>
              <Text class={`text-xs ${segmentLabel(selected())}`}>{m().name}</Text>
            </View>;
          }}
        </Each>
      </Scroll>
      <View class="h-9 flex-row items-center gap-2 rounded-full border border-border bg-surface pl-3 pr-1">
        <View class="shrink-0"><Icon name="folder" size={14} color={token("helper")} /></View>
        <Input
          testID="add-path"
          accessibilityLabel="目录路径"
          placeholder="/绝对路径 或 ~/目录"
          autoFocus
          autoCorrect={false}
          value={p.addPath()}
          onChange={({ value }) => {
            p.addPath.set(value);
            p.addError.set(null);
          }}
          onCompositionChange={({ composing }) => composition(composing)}
          onBlur={() => composition(false)}
          class="min-w-0 flex-1 font-mono text-sm text-body placeholder:text-helper focus:bg-fill-weak"
        />
      </View>
      <If when={p.addError()}>
        {(e) => (
          <Text testID="add-error" class="text-xs text-danger">
            {addErrorText[e()]}
          </Text>
        )}
      </If>
      <View class="flex-row items-center gap-2">
        <View class="flex-1" />
        <Button testID="add-cancel" label="取消" variant="tertiary" compact onPress={p.cancelAdding} />
        <Button testID="add-submit" label="添加" variant="primary" compact disabled={p.addBusy() || !p.addMachine()} onPress={() => void p.submitAdd()} />
      </View>
    </View>
  );
}

function PickerBrowse(props: { picker: Picker; machines: FolderMachine[]; browse: () => void; sheet?: boolean }) {
  const composition = compositionTracker();
  const p = props.picker;
  const noneOption: PickerOption = { kind: "none", key: "none" };
  const nameOf = (id: string) => machineName(props.machines.find(m => m.id === id), id);
  return (
    <>
      <View class="h-[50px] flex-row items-center gap-3 border-b border-hairline px-4">
        <View class="shrink-0"><Icon name="search" size={16} color={token("helper")} /></View>
        <Input
          testID="project-search"
          accessibilityLabel="搜索项目"
          placeholder="搜索项目、路径或机器"
          autoFocus={!props.sheet}
          autoCorrect={false}
          value={p.query()}
          onChange={({ value }) => p.setQuery(value)}
          onCompositionChange={({ composing }) => composition(composing)}
          onBlur={() => composition(false)}
          class="min-w-0 flex-1 text-base text-body placeholder:text-helper"
        />
      </View>
      {/* One machine has nothing to filter. */}
      <If when={props.machines.length > 1} else={<View class="h-2" />}>
        <View class="px-4 pb-3 pt-3"><MachineFilter value={p.machineFilter} onSelect={p.setMachine} machines={props.machines} /></View>
      </If>

      <Scroll {...asGroup} accessibilityLabel="项目" style={{ maxHeight: Math.max(160, Math.min(420, windowSize().height - 260)) }} contentClass="px-2 pb-2">
        <If when={p.rows().length > 0 || (p.scratchOffered() && !p.query().trim())}>
          <Text class="px-2.5 pb-1 pt-2 text-xs font-medium text-description">项目</Text>
        </If>
        <If when={p.scratchOffered() && !p.query().trim()}>
          <Option picker={p} option={noneOption} testID="project:none" label="无项目">
            <Tile />
            <Text class="flex-1 text-sm font-medium text-title">无项目</Text>
            <If when={!props.sheet}><Text class="font-mono text-xs text-helper">{shortcutHint("scratch")}</Text></If>
          </Option>
        </If>
        <Each of={p.rows()} key={(r) => r.key}>
          {(r) => <Row picker={p} row={r} sheet={props.sheet} />}
        </Each>
        {/* Nothing is said until the inventory is read; a failed read is not "no projects". */}
        <If when={p.rows().length === 0 && p.discovered().length === 0 && !p.query().trim()}>
          <If when={p.loadFailed()} else={<If when={p.loaded()}>
            <Text testID={p.machineFilter() ? "project-none-here" : "project-none-yet"} class="px-2.5 py-3 text-sm text-description">
              {p.machineFilter() ? "这台机器上没有项目" : "还没有项目"}
            </Text>
          </If>}>
            <Text testID="project-load-failed" class="px-2.5 py-3 text-sm text-description">暂时无法读取项目</Text>
          </If>
        </If>
        <If when={p.rows().length === 0 && (!p.canAddDiscovered || p.discovered().length === 0) && !!p.query().trim()}>
          <View testID="project-empty" class="px-2.5 py-3">
            <Button label="清除搜索" variant="tertiary" onPress={() => p.setQuery("")} />
          </View>
        </If>
        <If when={p.canAddDiscovered && p.discovered().length > 0}>
          <Text class="mt-2.5 px-2.5 py-1 text-xs font-medium text-description">发现的项目</Text>
          <Each of={p.discovered()} key={(f) => discoveredKey(f)}>
            {(f) => <Found picker={p} found={f()} machine={nameOf(f().machineId)} />}
          </Each>
        </If>
      </Scroll>

      <View ref={measured("desk:picker-footer")} class="flex-row flex-wrap items-center justify-between gap-2 border-t border-hairline px-4 py-2">
        <If when={!props.sheet}>
          <View class="flex-row flex-wrap items-center gap-3">
            <PickerHint keys="↑↓" label="移动" /><PickerHint keys="Enter" label="选择" /><If when={props.machines.length > 1}><PickerHint keys="Tab" label="切换机器" /></If><PickerHint keys="Esc" label="关闭" />
          </View>
        </If>
        <View class="flex-1" />
        <BrowseFolders picker={p} machines={props.machines} selected={p.machineFilter()} open={props.browse} sheet={props.sheet} disabled={p.addBusy()} />
        <If when={p.canAddProject}>
          <Button testID="add-project-open" label="添加项目" variant="tertiary" compact
            leading={<Icon name="plus" size={14} color={token("title")} />} onPress={p.startAdding} />
        </If>
      </View>
    </>
  );
}

export function ProjectPicker(props: { picker: Picker; machines: FolderMachine[]; sheet?: boolean }) {
  const p = props.picker;
  const browsing = signal(false);
  // While an input method is composing in the search or path field, its keys (↑↓, Return, Tab, Esc) are the input method's.
  const free = (run: () => void) => () => { if (!imeComposing()) run(); };
  if (props.sheet) keymap.bind({ escape: free(() => p.adding() ? p.cancelAdding() : p.hide()) }, { when: "always" });
  if (!props.sheet) effect(() => {
    if (browsing()) return keymap.bind({ escape: free(p.hide) }, { when: "always" });
    return keymap.bind({
      up: free(() => p.move(-1)),
      down: free(() => p.move(1)),
      enter: free(() => (p.adding() ? void p.submitAdd() : p.activate(p.current()))),
      escape: free(() => (p.adding() ? p.cancelAdding() : p.hide())),
      tab: free(() => {
        if (p.adding() || props.machines.length < 2) return;
        const ids: (string | null)[] = [null, ...props.machines.map(m => m.id)];
        p.setMachine(ids[(ids.indexOf(p.machineFilter()) + 1) % ids.length]!);
      }),
      [chordOf("scratch")]: p.chooseScratch,
      ...Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`mod+${i + 1}`, () => p.shortcut(i + 1)])),
    }, { when: "always" });
  });
  return (
    <View ref={measured("desk:picker-root")} {...asGroup} testID="project-picker" accessibilityLabel="选择项目"
      class={`overflow-hidden ${props.sheet ? "bg-surface" : "rounded-2xl border border-hairline bg-popover shadow-lg"}`}>
      {/* Adding replaces the list, so the palette stays within the window. */}
      <If when={browsing()} else={
        <If when={!p.adding()} else={<AddForm picker={p} machines={props.machines} />}>
          <PickerBrowse picker={p} machines={props.machines} sheet={props.sheet} browse={() => browsing.set(true)} />
        </If>
      }>
        <FolderBrowser picker={p} machines={props.machines} selected={p.machineFilter()} sheet={props.sheet}
          back={() => browsing.set(false)} onAdded={project => p.choose({ kind: "project", project })} />
      </If>
    </View>
  );
}
