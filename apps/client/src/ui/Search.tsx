import { batch, computed, effect, type JSX, type ScrollRef, type ViewRef, keymap, platform, Scroll, signal, Text, untracked, View, windowSize } from "nsh";
import { Dialog, Input } from "nsh/base";
import { asGroup } from "./a11y";
import type { SearchHit } from "../data/types";
import type { Store } from "../store";
import { threadDisplayTitle } from "../data/threadTitle";
import { taskDisplayTitle, threadTicket } from "../data/sidebar-tasks";
import { importedAt } from "../data/t3";
import type { Appearance } from "../appearance";
import {
  messageKey, moveSelection, paletteSections, type PaletteCommandId, type PaletteRow, type PaletteState, selectableKeys, settleSelection,
} from "../data/command-palette";
import { Button, Icon, IconButton, ink, RuntimeTile } from "./kit";
import { compositionTracker } from "./ime";
import { goToNextWaiting } from "./waitingWalk";

const RESULT_LIMIT = 50;

export function useMessageSearch(store: Store, query: () => string, scope: () => string | null, includeArchived?: () => boolean) {
  const hits = signal<SearchHit[]>([]);
  const pending = signal(false);
  const error = signal(false);
  const limited = signal(false);
  effect(() => {
    const term = query().trim();
    const thread = scope();
    const archived = includeArchived?.() ?? false;
    hits.set([]);
    limited.set(false);
    error.set(false);
    pending.set(!!term);
    if (!term) return;
    let current = true;
    const timer = setTimeout(() => {
      void store.source.searchMessages(term, thread, RESULT_LIMIT + 1, archived).then((results) => {
        if (!current) return;
        hits.set(results.slice(0, RESULT_LIMIT));
        limited.set(results.length > RESULT_LIMIT);
      }, () => {
        if (current) error.set(true);
      }).finally(() => {
        if (current) pending.set(false);
      });
    }, 100);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  });
  return { hits, limited, pending, error };
}

export function SearchResults(props: {
  store: Store;
  search: ReturnType<typeof useMessageSearch>;
  global?: boolean;
  onPick: (hit: SearchHit) => void;
  /** ⌘K: the key of the row the keyboard selected (data/command-palette `messageKey`), and hover moving it. */
  selected?: () => string | null;
  onHover?: (key: string) => void;
  rowRef?: (key: string, ref: ViewRef | null) => void;
}) {
  const results = props.search;
  return (
    <View class="gap-0.5">
      <If when={results.pending() || results.error() || results.hits().length === 0 || results.limited()}>
        <Text class="px-2 py-1 text-xs text-description">
          {results.pending() ? "正在搜索…" : results.error() ? "无法搜索消息，请重试。" : results.limited() ? "前 50 条消息 · 缩小搜索范围可查看更多" : "没有匹配的消息"}
        </Text>
      </If>
      <Each of={results.hits()} key={(hit) => JSON.stringify([hit.threadId, hit.itemId])}>
        {(hit) => (
          <View
            role="button"
            ref={(ref) => props.rowRef?.(messageKey(hit().threadId, hit().itemId), ref)}
            testID={`match:${hit().threadId}:${hit().itemId}`}
            onPress={() => props.onPick(hit())}
            onMouseEnter={() => props.onHover?.(messageKey(hit().threadId, hit().itemId))}
            accessibilityState={props.selected ? { selected: props.selected() === messageKey(hit().threadId, hit().itemId) } : undefined}
            class={props.global ? "min-w-0 gap-0.5 rounded-xl px-2.5 py-2 hover:bg-fill-weak active:bg-fill" : "min-w-0 gap-0.5 rounded-lg px-2 py-1.5 hover:bg-fill-weak active:bg-fill"}
            classList={{ [props.global ? "bg-fill" : "bg-fill-weak"]: !!props.selected && props.selected() === messageKey(hit().threadId, hit().itemId) }}
          >
            <If when={props.global}>
              <Text class="truncate text-xs text-description">
                {threadDisplayTitle({ title: props.store.threads().find((thread) => thread.id === hit().threadId)?.title, id: hit().threadId })}
              </Text>
            </If>
            <Text class="truncate text-[13px] text-body">{hit().snippet}</Text>
          </View>
        )}
      </Each>
    </View>
  );
}

export function ThreadFind(props: { store: Store }) {
  const s = props.store;
  const query = signal("");
  const search = useMessageSearch(s, query, s.selectedId);
  const composition = compositionTracker();
  const move = (direction: -1 | 1) => {
    const results = search.hits();
    const index = results.findIndex((result) => result.itemId === s.match()?.itemId);
    const next = results[index < 0 ? (direction === 1 ? 0 : results.length - 1) : (index + direction + results.length) % results.length];
    if (next) void s.revealMatch(next);
  };
  return (
    <View class="gap-1.5 border-b border-hairline px-4 py-2">
      <View class="h-8 flex-row items-center gap-2">
        <View class="shrink-0"><Icon name="search" size={14} color={ink.helper} /></View>
        <Input testID="thread-find" accessibilityLabel="在线程中查找" placeholder="在线程中查找"
          class="min-w-0 flex-1 text-sm text-body" autoFocus autoCorrect={false}
          value={query()} onChange={({ value }) => query.set(value)} onSubmit={() => move(1)}
          onCompositionChange={({ composing }) => composition(composing)} onBlur={() => composition(false)} />
        <View class="shrink-0"><IconButton icon="chevronLeft" label="上一条匹配" onPress={() => move(-1)} /></View>
        <View class="shrink-0"><IconButton icon="chevronRight" label="下一条匹配" onPress={() => move(1)} /></View>
        <View class="shrink-0"><IconButton icon="x" label="关闭查找" onPress={() => s.findOpen.set(false)} /></View>
      </View>
      <If when={query().trim()}>
        <Scroll class="max-h-32">
          <SearchResults store={s} search={search} onPick={(hit) => void s.revealMatch(hit)} />
        </Scroll>
      </If>
    </View>
  );
}

/** What ⌘K's commands open that the sidebar's host owns (Settings and the new-thread picker live in the shell). */
export type PaletteHost = {
  appearance?: Appearance;
  onNewThread?: () => void;
  onSettings?: () => void;
  onMachines?: () => void;
};

/** ⌘K: threads by title, commands and message hits in one list (rows from data/command-palette, hits from the message search).
 * ↑ / ↓ move one selection through every row, Enter (`submit`) runs it unless an input method is composing, and every
 * row closes the overlay before it acts. */
export function useCommandPalette(store: Store, host: PaletteHost, close: () => void) {
  const s = store;
  const matches = useMessageSearch(s, s.search, () => null, s.includeArchived);
  const composing = signal(false);
  const mod = platform.os === "macos" || platform.os === "ios" ? "⌘" : "Ctrl";
  const threadOnScreen = () => s.screen() === "thread" && !s.chatSettingsOpen() && !!s.selectedId();
  const state = computed<PaletteState>(() => {
    const current = threadOnScreen() && !s.firstMessage() ? s.summary() : null;
    return {
      query: s.search(),
      includeArchived: s.includeArchived(),
      threads: s.threads().filter((thread) => !thread.relationshipHeader?.codexChild).map((thread) => ({
        id: thread.id,
        title: thread.title,
        runtime: thread.location.runtime,
        ticket: threadTicket(thread),
        branch: thread.workspace?.branch ?? thread.location.branch,
        project: thread.location.project || "无项目",
        machine: s.machineLabel(thread.location.machineId),
        archived: !!thread.archived,
        updatedAt: importedAt(thread) ?? thread.updatedAt,
      })),
      mod,
      sidebarOpen: s.sidebarOpen(),
      threadOpen: threadOnScreen(),
      splitOpen: s.split.layout().open,
      terminalAvailable: platform.os !== "ios" && !!s.terminalEntry() && !s.readOnly(),
      terminalOpen: s.terminalOpen(),
      appearance: host.appearance ? host.appearance.mode() : null,
      waiting: s.waiting().length > 0,
      // The thread's "…" menu offers 归档 only with the port, and runs it only while connected.
      canArchiveCurrent: !!current && !current.archived && s.canArchive() && s.connection() === "connected",
      tasksOpen: s.view() === "tasks",
      taskView: s.taskView(),
    };
  });
  // Nothing is computed while the overlay is closed.
  const sections = computed(() => s.searchOpen() ? paletteSections(state()) : []);
  const keys = computed(() => selectableKeys(sections(), matches.hits().map((hit) => messageKey(hit.threadId, hit.itemId))));
  const selected = signal<string | null>(null);
  const rows = new Map<string, ViewRef>();
  let viewport: ScrollRef | null = null;
  let content: ViewRef | null = null;
  const rowRef = (key: string, ref: ViewRef | null) => {
    if (ref) rows.set(key, ref);
    else rows.delete(key);
  };
  const reveal = async (key: string) => {
    const scroll = viewport;
    const [frame, start, row] = await Promise.all([scroll?.measure(), content?.measure(), rows.get(key)?.measure()]);
    if (!scroll || viewport !== scroll || selected() !== key || !frame || !start || !row) return;
    const top = row.pagePosition.y - frame.pagePosition.y;
    const end = top + row.bounds.size.height;
    const offset = frame.pagePosition.y - start.pagePosition.y;
    if (top < 0) scroll.scrollTo({ y: offset + top, animated: false });
    else if (end > frame.bounds.size.height) scroll.scrollTo({ y: offset + end - frame.bounds.size.height, animated: false });
  };
  // A new query, or opening the overlay again, starts at the first row; results arriving for the same query keep the row.
  let last = { query: untracked(s.search).trim(), open: untracked(s.searchOpen) };
  effect(() => {
    const list = keys();
    const now = { query: s.search().trim(), open: s.searchOpen() };
    untracked(() => {
      selected.set(settleSelection(list, selected(), now.query !== last.query || now.open !== last.open));
      last = now;
    });
  });
  const command = (id: PaletteCommandId) => {
    switch (id) {
      // The same walk as its key: the next waiting item in order, focused, never decided (ui/waitingWalk.ts).
      case "next-waiting": return goToNextWaiting(s);
      case "new-thread": return host.onNewThread ? host.onNewThread() : s.view.set("new");
      case "tasks": return s.view.set("tasks");
      case "task-view": return s.taskView.update((view) => view === "map" ? "list" : "map");
      case "machines": return host.onMachines ? host.onMachines() : s.openMachines();
      case "usage": return s.view.set("usage");
      case "settings": return host.onSettings ? host.onSettings() : s.openSettingsSection("chat");
      case "toggle-sidebar": return s.sidebarOpen.update((open) => !open);
      case "toggle-split": return s.split.toggle();
      case "toggle-terminal": return batch(() => { s.split.restoreMain(); s.toggleTerminal(); });
      case "appearance-light": return host.appearance?.set("light");
      case "appearance-dark": return host.appearance?.set("dark");
      case "appearance-system": return host.appearance?.set("system");
      case "archive-thread": {
        const id = s.selectedId();
        if (id) void s.setArchived(id, true);
        return;
      }
    }
  };
  const runRow = (row: PaletteRow) => {
    close();
    if (row.kind === "thread") void s.select(row.thread.id);
    else command(row.command.id);
  };
  const pickHit = (hit: SearchHit) => {
    close();
    void s.revealMatch(hit);
  };
  const run = (key: string | null) => {
    if (key === null) return;
    const row = sections().flatMap((section) => section.rows).find((entry) => entry.key === key);
    if (row) return runRow(row);
    const hit = matches.hits().find((entry) => messageKey(entry.threadId, entry.itemId) === key);
    if (hit) pickHit(hit);
  };
  // ↑ / ↓ belong to the overlay while it is open; an input method composing keeps them.
  effect(() => {
    if (!s.searchOpen() || composing()) return;
    const move = (delta: 1 | -1) => {
      const key = moveSelection(untracked(keys), untracked(selected), delta);
      selected.set(key);
      if (key !== null) void reveal(key);
    };
    return keymap.bind({ up: () => move(-1), down: () => move(1) }, { when: "always", repeat: true });
  });
  return {
    matches,
    sections,
    rowRef,
    viewportRef: (ref: ScrollRef | null) => { viewport = ref; },
    contentRef: (ref: ViewRef | null) => { content = ref; },
    selected,
    composing,
    runRow,
    pickHit,
    /** The field's Enter: runs the selected row; the Enter that commits a composition never does. */
    submit: () => { if (!untracked(composing)) run(untracked(selected)); },
  };
}

export type CommandPalette = ReturnType<typeof useCommandPalette>;

function PaletteHeader(props: { title: string; first: boolean }) {
  return <Text class="px-2.5 pb-1 text-[11px] font-semibold leading-4 tracking-[0.04em] text-description"
    classList={{ "pt-1": props.first, "pt-3": !props.first }}>{props.title}</Text>;
}

function PaletteRowView(props: { palette: CommandPalette; row: PaletteRow }) {
  const p = props.palette;
  const selected = () => p.selected() === props.row.key;
  const runtime = () => props.row.kind === "thread" ? props.row.thread.runtime : undefined;
  const ticket = () => props.row.kind === "thread" ? props.row.thread.ticket ?? null : null;
  const label = () => props.row.kind === "thread" ? taskDisplayTitle(props.row.thread.title, ticket()) : props.row.command.label;
  const detail = () => props.row.kind === "thread"
    ? [props.row.thread.project, props.row.thread.machine, props.row.thread.archived && "已归档"].filter(Boolean).join(" · ")
    : undefined;
  const shortcut = () => props.row.kind === "command" ? props.row.command.shortcut : undefined;
  return (
    <View
      role="button"
      testID={`palette:${props.row.key}`}
      accessibilityLabel={[ticket(), label(), detail(), shortcut()].filter(Boolean).join("，")}
      ref={(ref) => p.rowRef(props.row.key, ref)}
      accessibilityState={{ selected: selected() }}
      onMouseEnter={() => p.selected.set(props.row.key)}
      onPress={() => p.runRow(props.row)}
      class="min-h-9 min-w-0 flex-row items-center gap-2.5 rounded-xl px-2.5 py-2 hover:bg-fill-weak active:bg-fill"
      classList={{ "bg-fill": selected() }}
    >
      <If when={runtime()}>
        {(rt) => (
          <View class="shrink-0">
            <RuntimeTile runtime={rt()} size={18} />
          </View>
        )}
      </If>
      <View class="min-w-0 flex-1 flex-row items-center gap-2">
        <If when={ticket()}>
          {(key) => (
            <View class="max-w-[96px] shrink-0 rounded bg-fill-weak px-1.5 py-px">
              <Text class="truncate font-mono text-[11px] font-medium text-subtitle">{key()}</Text>
            </View>
          )}
        </If>
        <Text class="min-w-0 flex-1 truncate text-[13px]" classList={{ "font-medium text-title": selected(), "text-body": !selected() }}>
          {label()}
        </Text>
      </View>
      <If when={detail()}>
        {(line) => <Text class="max-w-[42%] shrink truncate text-xs text-description">{line()}</Text>}
      </If>
      <If when={shortcut()}>
        {(keys) => (
          <View class="shrink-0 rounded border border-hairline bg-fill-weak px-1.5 py-0.5">
            <Text class="font-mono text-[11px] text-description">{keys()}</Text>
          </View>
        )}
      </If>
    </View>
  );
}

/** The overlay's list: 最近线程 or 线程, 命令, then 匹配消息 with its 包含归档 toggle while there is a query. */
export function PaletteResults(props: { store: Store; palette: CommandPalette; archivedToggle: JSX.Element }) {
  const s = props.store;
  const p = props.palette;
  return (
    <View ref={p.contentRef} testID="palette" class="gap-px">
      <Each of={p.sections()} key={(section) => section.id}>
        {(section, index) => (
          <View class="gap-px">
            <PaletteHeader title={section().title} first={index() === 0} />
            <Each of={section().rows} key={(row) => row.key}>{(row) => <PaletteRowView palette={p} row={row()} />}</Each>
          </View>
        )}
      </Each>
      <If when={s.search().trim()}>
        <View class="flex-row items-center justify-between pr-1">
          <PaletteHeader title="匹配消息" first={p.sections().length === 0} />
          {props.archivedToggle}
        </View>
        <SearchResults store={s} search={p.matches} global rowRef={p.rowRef} selected={p.selected} onHover={(key) => p.selected.set(key)} onPick={p.pickHit} />
      </If>
    </View>
  );
}

/** Centered ⌘K command palette dialog: searches threads, runs window commands, and finds messages without disturbing the sidebar.
 * Escape is owned by Desktop.tsx's shortcut registry layer so IME composition and layered Esc dismissal stay ordered. */
export function CommandPaletteDialog(props: { store: Store; host: PaletteHost }) {
  const s = props.store;
  const close = () => {
    s.search.set("");
    s.searchOpen.set(false);
  };
  const palette = useCommandPalette(s, props.host, close);
  const composition = compositionTracker();
  const width = () => Math.min(580, windowSize().width - 32);
  const marginLeft = () => Math.max(16, (windowSize().width - width()) / 2);
  const marginTop = () => Math.max(24, Math.min(96, (windowSize().height - 520) / 2));
  const maxListHeight = () => Math.max(180, Math.min(400, windowSize().height - marginTop() - 120));
  return (
    <Dialog
      open
      testID="command-palette-dialog"
      accessibilityLabel="搜索线程、消息和命令"
      closeOnEscape={false}
      backdropClass="bg-overlay"
      onOpenChange={({ open }) => { if (!open) close(); }}
      style={{ width: width(), marginLeft: marginLeft(), marginTop: marginTop() }}
    >
      <View class="overflow-hidden rounded-2xl border border-hairline bg-popover shadow-lg">
        <View class="h-12 flex-row items-center gap-3 border-b border-hairline px-4">
          <View class="shrink-0"><Icon name="search" size={16} color={ink.helper} /></View>
          <Input
            testID="search"
            accessibilityLabel="搜索线程、消息和命令"
            placeholder="搜索线程、消息和命令…"
            autoFocus
            autoCorrect={false}
            value={s.search()}
            onChange={({ value }) => s.search.set(value)}
            onCompositionChange={({ composing }) => { palette.composing.set(composing); composition(composing); }}
            onBlur={() => { palette.composing.set(false); composition(false); }}
            onSubmit={palette.submit}
            class="min-w-0 flex-1 text-[15px] text-body placeholder:text-helper"
          />
          <If when={s.search()}>
            <View
              role="button"
              testID="search-clear"
              accessibilityLabel="清空搜索"
              onPress={() => s.search.set("")}
              class="h-6 w-6 shrink-0 items-center justify-center rounded-full hover:bg-fill-weak active:bg-fill"
            >
              <Icon name="x" size={12} color={ink.description} />
            </View>
          </If>
          <View
            role="button"
            testID="search-close"
            accessibilityLabel="关闭搜索"
            onPress={close}
            class="h-6 shrink-0 items-center justify-center rounded-md border border-hairline bg-fill-weak px-1.5 hover:bg-fill active:bg-fill-medium"
          >
            <Text class="font-mono text-[11px] text-description">Esc</Text>
          </View>
        </View>
        <Scroll
          {...asGroup}
          ref={palette.viewportRef}
          accessibilityLabel="搜索结果"
          style={{ maxHeight: maxListHeight() }}
          contentClass="gap-px p-2"
        >
          <PaletteResults
            store={s}
            palette={palette}
            archivedToggle={
              <Button
                testID="search-archived"
                compact
                variant="tertiary"
                label={s.includeArchived() ? "已包含归档" : "包含归档"}
                onPress={() => s.includeArchived.update((include) => !include)}
              />
            }
          />
        </Scroll>
        <View class="flex-row items-center justify-between border-t border-hairline bg-fill-weak px-4 py-2">
          <View class="flex-row items-center gap-3">
            <Text class="text-[11px] text-description">↑↓ 选择</Text>
            <Text class="text-[11px] text-description">↵ 打开 / 执行</Text>
            <Text class="text-[11px] text-description">Esc 关闭</Text>
          </View>
          <Text class="text-[11px] text-helper">输入关键词可同时搜索历史消息</Text>
        </View>
      </View>
    </Dialog>
  );
}
