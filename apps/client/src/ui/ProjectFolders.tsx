import { batch, cleanup, computed, effect, keyboardFrame, keymap, platform, safeArea, Scroll, type ScrollRef, signal, Text, token, View, windowSize } from "nsh";
import { Input } from "nsh/base";
import type { FolderNavigation, ProjectFolders } from "@bosun/protocol";
import type { Project } from "../data/projects";
import type { Machine } from "../data/types";
import { moveHighlight } from "../projects/newProject";
import { discoveredKey, type Picker } from "../projects/picker";
import { asGroup } from "./a11y";
import { compositionTracker, imeComposing } from "./ime";
import { PickerHint } from "./PickerHint";
import { Button, Icon } from "./kit";

export type FolderMachine = Pick<Machine, "id" | "name" | "online" | "projectFolders">;

export function BrowseFolders(props: {
  picker: Picker; machines: FolderMachine[]; selected: string | null; open: () => void;
  sheet?: boolean; disabled?: boolean; onControlFocus?: (focused: boolean) => void;
}) {
  const available = () => props.machines.filter(m => !props.selected || props.selected === m.id);
  return <If when={props.picker.folders && available().some(m => m.projectFolders)}>
    <Button testID="browse-folders" label="浏览文件夹" variant="secondary" compact={!props.sheet} touch={props.sheet}
      leading={<Icon name="folder" size={16} color={token("title")} />}
      disabled={props.disabled || !available().some(m => m.online && m.projectFolders)} onPress={props.open}
      onFocus={() => props.onControlFocus?.(true)} onBlur={() => props.onControlFocus?.(false)} />
  </If>;
}

type Level = { name: string; pages: ProjectFolders[] };
type Row = { label: string; key: string; machine?: FolderMachine; navigation?: FolderNavigation; candidate?: boolean };
const rowHeight = 44;

/** The palette, new-project dialog and phone sheet share one drill-down. Never
 * derive a target from the local host or a display path, even on a retry. */
export function FolderBrowser(props: {
  picker: Picker; machines: FolderMachine[]; selected: string | null; sheet?: boolean;
  back: () => void; onAdded: (project: Project) => void; onBusy?: (busy: boolean) => void;
}) {
  const port = props.picker.folders!;
  const initial = props.selected ?? (props.machines.length === 1 ? props.machines[0]!.id : null);
  const target = signal<string | null>(initial);
  const machine = () => props.machines.find(m => m.id === target());
  const online = () => machine()?.online && machine()?.projectFolders;
  const stack = signal<Level[]>([]);
  const level = () => stack().at(-1);
  const page = () => level()?.pages.at(-1);
  const path = () => "~/" + stack().slice(1).map(item => item.name).join("/");
  const registeredOrBusy = (machineId: string, path: string) => {
    const state = props.picker.newStatus().get(discoveredKey({ machineId, path }));
    return state === "adding" || state === "added";
  };
  const pathLabel = () => {
    const text = Array.from(path());
    return text.length > (props.sheet ? 24 : 52) ? "…/" + level()!.name : path();
  };
  const query = signal("");
  const highlight = signal(0);
  const loading = signal(false);
  const loadingMore = signal(false);
  const adding = signal(false);
  const error = signal("");
  const focused = signal(false);
  const composition = compositionTracker();
  const maxHeight = () => Math.max(88, Math.min(396, props.sheet
    ? windowSize().height * 0.82 - 198 - keyboardFrame().height - safeArea().bottom
    : windowSize().height - 242));
  let scroll: ScrollRef | undefined;
  let request = 0;
  let retry: (() => void) | undefined;
  let alive = true;
  cleanup(() => { alive = false; request++; props.onBusy?.(false); });

  const rows = computed(() => {
    const filter = query().trim().toLowerCase();
    const matches = (name: string) => name.toLowerCase().includes(filter);
    const result: Row[] = [];
    if (!target()) {
      for (const m of props.machines) if (matches(m.name)) result.push({ machine: m, label: m.name, key: m.id });
    } else {
      const id = target()!;
      const prefix = path() + (stack().length > 1 ? "/" : "");
      for (const group of level()?.pages ?? []) group.names.forEach((name, child) => {
        if (!matches(name)) return;
        // A discovery match only changes the affordance. Registration still requires opening this exact child
        // and receiving a fresh, addable directory handle from the selected machine.
        const candidate = props.picker.hasCandidate(id, prefix + name) && !registeredOrBusy(id, prefix + name);
        result.push({ key: group.folder + child, label: name, navigation: { folder: group.folder, child }, candidate });
      });
      if (page()?.more) result.push({ key: "more", label: "加载更多文件夹", navigation: { folder: page()!.folder, next: true } });
    }
    return result;
  });
  const reset = () => {
    query.set(""); highlight.set(0); error.set("");
    scroll?.scrollTo({ y: 0, animated: false });
  };
  const restart = () => { stack.set([]); void read(); };
  const fail = (reason: unknown, action: () => void) => {
    const code = (reason as { code?: string } | null)?.code;
    const expired = code === "unknown_candidate" || code === "expired";
    retry = expired ? restart : action;
    error.set(expired ? "目录已变化或会话已过期，请从主目录重新浏览" :
      code === "not_readable" ? "无法访问这个文件夹，请检查目标机器的目录权限" :
      code === "busy" ? "文件夹检查正忙，请稍后重试" : "暂时无法访问这台机器，请重试");
  };
  const read = async (navigation?: FolderNavigation, name = "", addAfterOpen = false) => {
    const id = target();
    if (!id || !online() || adding()) return;
    const current = ++request;
    batch(() => {
      loading.set(true);
      loadingMore.set(!!navigation && "next" in navigation);
      error.set("");
    });
    try {
      const next = await port.list(id, navigation);
      if (!alive || current !== request || id !== target() || !online()) return;
      batch(() => {
        const previous = level();
        if (navigation && "next" in navigation && previous) {
          stack.set([...stack().slice(0, -1), { ...previous, pages: [...previous.pages, next] }]);
        } else {
          stack.set([...stack(), { name, pages: [next] }]);
          reset();
        }
      });
      if (addAfterOpen && next.canAdd) {
        loading.set(false);
        await add();
      }
    } catch (reason) {
      if (current === request) fail(reason, () => void read(navigation, name, addAfterOpen));
    } finally {
      if (current === request) loading.set(false);
    }
  };
  const back = () => {
    if (adding()) return;
    request++;
    batch(() => {
      const pending = loading() || !!error();
      loading.set(false);
      reset();
      if (pending && level()) return;
      if (stack().length > 1) stack.set(stack().slice(0, -1));
      else if (target() && !initial) { stack.set([]); target.set(null); }
      else props.back();
    });
  };
  const open = (row?: Row, browseOnly = false) => {
    if (!row || loading() || adding() || error()) return;
    if (row.machine) {
      if (!row.machine.online || !row.machine.projectFolders) return;
      batch(() => { target.set(row.machine!.id); reset(); });
    }
    void read(row.navigation, row.label, !browseOnly && row.candidate === true);
  };
  const canAdd = () => !!page()?.canAdd && stack().length > 1 && !!online() && !loading() && !adding() && !error()
    && !registeredOrBusy(target()!, path());
  const retryAdd = () => { error.set(""); void add(); };
  const add = async () => {
    if (!canAdd()) return;
    const id = target()!;
    const folder = page()!.folder;
    const name = level()!.name;
    adding.set(true);
    props.onBusy?.(true);
    try {
      const project = await port.add(id, folder, name);
      if (!alive || project.machineId !== id || id !== target() || !online()) return;
      props.picker.rememberFolder(project, path());
      props.onAdded(project);
    } catch (reason) {
      if (alive) fail(reason, retryAdd);
    } finally {
      if (alive) { adding.set(false); props.onBusy?.(false); }
    }
  };
  const move = (by: number) => {
    if (imeComposing() || loading() || error()) return;
    const index = moveHighlight(highlight(), by, rows().length);
    highlight.set(index);
    scroll?.scrollTo({ y: Math.max(0, index * rowHeight - Math.floor(maxHeight() / 2)), animated: false });
  };
  cleanup(keymap.bind({
    up: () => move(-1), down: () => move(1),
    enter: () => { if (!imeComposing() && !focused()) open(rows()[highlight()], true); },
    "mod+enter": () => { if (!imeComposing()) void add(); },
  }, { when: "always" }));
  effect(() => {
    if (query()) return;
    return keymap.bind({ backspace: () => { if (!imeComposing()) back(); } }, { when: "always" });
  });
  if (initial) void read();
  const offline = () => !!target() && !online();
  const waiting = () => loading() && !loadingMore();

  return <View testID="folder-browser" class="min-h-0" style={{ paddingBottom: props.sheet ? Math.max(12, safeArea().bottom) : 0 }}>
    <View class="min-h-[52px] flex-row items-center gap-2 pl-2 pr-4">
      <View testID="folders-back" accessibilityLabel="返回" role="button" tooltip="返回" disabled={adding()} onPress={back}
        onFocus={() => focused.set(true)} onBlur={() => focused.set(false)}
        class="h-11 w-11 shrink-0 items-center justify-center rounded-xl hover:bg-fill-weak active:bg-fill focus-visible:ring-2 focus-visible:ring-ring">
        <Icon name="chevronLeft" size={18} color={token("title")} />
      </View>
      <If when={target()} else={<Text class="text-base font-medium text-title">选择机器</Text>}>
        <View role="button" testID="folders-add" disabled={!canAdd()}
          accessibilityLabel={`添加当前文件夹，${machine()?.name ?? "机器已移除"}，${path()}`}
          accessibilityState={{ disabled: !canAdd(), busy: adding() }}
          onPress={() => void add()} onFocus={() => focused.set(true)} onBlur={() => focused.set(false)}
          class="h-11 min-w-0 flex-1 flex-row items-center gap-2 rounded-lg focus-visible:ring-2 focus-visible:ring-ring"
          classList={{ "hover:bg-fill-weak active:bg-fill": canAdd() }}>
          <View class="min-w-0 flex-1 gap-0.5">
            <Text class="truncate text-xs text-description">{machine()?.name ?? "机器已移除"}</Text>
            <Text testID="folders-path" class="truncate text-sm font-medium text-title" tooltip={path()}>
              {pathLabel()}
            </Text>
          </View>
          <View class={`shrink-0 flex-row items-center justify-center gap-1.5 rounded-full bg-primary ${props.sheet ? "h-11 min-w-[64px] px-3" : "h-8 px-3.5"}`}
            classList={{ "opacity-[.45]": !canAdd() && !adding() }}>
            <Text class="text-sm font-medium text-primary-foreground">{adding() ? "添加中" : "添加"}</Text>
            <If when={!props.sheet}>
              <Text class="text-xs text-primary-foreground opacity-70">{platform.os === "macos" ? "⌘ Enter" : "Ctrl Enter"}</Text>
            </If>
          </View>
        </View>
      </If>
    </View>
    <View class="h-11 shrink-0 flex-row items-center gap-3 border-y border-hairline px-4">
      <Icon name="search" size={16} color={token("helper")} />
      <Input testID="folders-search" accessibilityLabel={target() ? "搜索当前文件夹" : "搜索机器"}
        placeholder={target() ? "搜索当前文件夹" : "搜索机器"} autoFocus={!props.sheet} autoCorrect={false}
        value={query()} onChange={({ value }) => { query.set(value); highlight.set(0); scroll?.scrollTo({ y: 0, animated: false }); }}
        onCompositionChange={({ composing }) => composition(composing)} onBlur={() => composition(false)}
        class="min-w-0 flex-1 text-base text-body placeholder:text-helper" />
    </View>
    <If when={offline()}>
      <Text class="px-5 py-6 text-sm text-description">机器已离线或不可用，请返回选择机器</Text>
    </If>
    <If when={!offline() && !!error()}>
      <View class="items-center gap-3 px-4 py-5">
        <Text testID="folders-error" class="text-sm text-danger">{error()}</Text>
        <Button testID="folders-retry" label="重试" compact={!props.sheet} touch={props.sheet} minWidth={64} onPress={() => retry?.()} />
      </View>
    </If>
    <If when={!offline() && waiting()}>
      <Text class="px-5 py-6 text-sm text-description">正在读取文件夹…</Text>
    </If>
    <If when={!offline() && !error() && !waiting()}>
      <Scroll {...asGroup} ref={ref => { scroll = ref ?? undefined; }} testID="folders-list" accessibilityLabel={target() ? "文件夹" : "机器"}
        keyboardShouldPersistTaps="handled" style={{ maxHeight: maxHeight() }} contentClass="px-2 py-2">
        <Each of={rows()} key={row => row.key}>
          {(item, index) => {
            const disabled = () => !!item().machine && (!item().machine!.projectFolders || !item().machine!.online);
            const selected = () => highlight() === index();
            return <View class="flex-row items-center rounded-xl" style={{ height: rowHeight }}
              classList={{ "bg-fill-weak": selected(), "opacity-50": disabled() }} onMouseEnter={() => highlight.set(index())}>
              <View testID={item().machine ? "folders-machine:" + item().key : "folders-row:" + item().label}
                role="button" accessibilityLabel={item().candidate ? "添加 " + item().label : item().label} disabled={disabled() || adding()}
                accessibilityState={{ selected: selected(), disabled: disabled() || adding() }}
                onPress={() => open(item())}
                onFocus={() => highlight.set(index())}
                class="h-11 min-w-0 flex-1 flex-row items-center gap-3 rounded-xl px-2.5 active:bg-fill focus-visible:ring-2 focus-visible:ring-ring">
                <Icon name={item().machine ? "monitor" : item().key === "more" ? "chevronDown" : "folder"} size={16} color={token("description")} />
                <Text class={`min-w-0 flex-1 truncate text-title ${props.sheet ? "text-base" : "text-sm"}`} tooltip={item().label}>
                  {loading() && item().key === "more" ? "正在加载…" : item().label}
                </Text>
                <If when={disabled()}>
                  <Text class="text-xs text-description">{item().machine?.online ? "需更新 Bosun" : "离线"}</Text>
                </If>
                <If when={item().candidate}><Text class="shrink-0 text-sm font-medium text-title">添加</Text></If>
                <If when={!item().candidate && !disabled()}><Icon name="chevronRight" size={14} color={token("helper")} /></If>
              </View>
              <If when={item().candidate}>
                <View role="button" testID={`folders-open:${item().label}`} accessibilityLabel={`进入 ${item().label}`}
                  tooltip="进入文件夹" disabled={adding()} onPress={() => open(item(), true)}
                  onFocus={() => focused.set(true)} onBlur={() => focused.set(false)}
                  class="h-11 w-11 shrink-0 items-center justify-center rounded-xl hover:bg-fill active:bg-fill-strong focus-visible:ring-2 focus-visible:ring-ring">
                  <Icon name="chevronRight" size={14} color={token("description")} />
                </View>
              </If>
            </View>;
          }}
        </Each>
        <If when={!rows().length}>
          <View class="items-center gap-3 px-3 py-6">
            <Text testID="folders-empty" class="text-sm text-description">{query().trim() ? "没有匹配项" :
              canAdd() ? "没有子文件夹，可以添加当前文件夹" : "没有可浏览的文件夹"}</Text>
            <If when={query().trim()}><Button label="清除搜索" compact={!props.sheet} touch={props.sheet} variant="tertiary" onPress={reset} /></If>
          </View>
        </If>
      </Scroll>
    </If>
    <If when={!props.sheet}>
      <View class="flex-row flex-wrap items-center gap-3 border-t border-hairline px-4 py-2">
        <PickerHint keys="↑↓" label="移动" /><PickerHint keys="Enter" label="进入" />
        <PickerHint keys="Backspace" label="返回" /><PickerHint keys="Esc" label="关闭" />
      </View>
    </If>
  </View>;
}
