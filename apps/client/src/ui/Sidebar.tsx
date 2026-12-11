// Left sidebar. The top (window header row, search with 新项目 and 新线程) and the bottom (footer) follow
// Desktop-Window-Chrome. The list between them is Main.png's (Main.dc.html aside): 等你处理 across machines with
// runtime tiles, then each project on each machine as a collapsible group, over its threads (imported history
// included) and in-flight subtasks. A group header is the project name on its own line and, under it, the machine
// with its presence dot (`sidebarGroup.ts`): the machine is never written after the name, so a name only
// truncates by the sidebar's width. Thread rows carry the runtime tile with its activity dot, as the board draws
// them; there is no 从 T3 导入 section (the user's decision, #352): imported threads sit in their project group.
import { computed, type JSX, Scroll, type Signal, signal, Text, View } from "nsh";
import { asGroup } from "./a11y";
import { Input, Tooltip } from "nsh/base";
import { importedAt, importedTimeLabel, importMarks, importSource, isImported } from "../data/t3";
import type { SubtaskState, SubtaskSummary, ThreadSummary } from "../data/types";
import type { Project } from "../data/projects";
import { LIVE_SUBTASK, type ProjectGroup, type Store, withRegisteredProjects } from "../store";
import { Button, Dot, Icon, IconButton, ink, RuntimeTile, seriesColor, type TileStatus } from "./kit";
import { createLoadPhase, SkeletonRows } from "./loadState";
import { measured } from "./measure";
import { type GroupHeader, groupHeader, groupPresence, machineStatus } from "./sidebarGroup";
import { rowLabel, subtaskRowDetail, type ThreadActivity, threadActivity } from "../data/sidebar-rows";
import { PaletteResults, useCommandPalette } from "./Search";
import { compositionTracker } from "./ime";
import { bindShortcut, shortcutHint } from "./shortcuts";
import type { Appearance } from "../appearance";
import { ThreadLimitIndicator } from "./limits/SidebarIndicator";
import { SidebarHeader } from "./WindowChrome";
import { archivedHeading, threadMenuProgress } from "../data/thread-actions";
import { ThreadMenu } from "./ThreadMenu";
import { SubtaskMenu } from "./SubtaskMenu";
import { useStoreTaskBoard } from "./TaskBoard";
import { taskBoardNeedsYou } from "../data/task-board";
import { withoutCodeSuffix } from "../data/runtime-registry";

function Section(props: { title: string; first?: boolean; tone?: "warning"; testID?: string }) {
  return (
    <Text
      testID={props.testID}
      class={`px-2 pb-1 text-[11px] font-semibold leading-4 tracking-[0.04em] ${props.tone === "warning" ? "text-warning-fg" : "text-description"}`}
      classList={{ "pt-1": !!props.first, "pt-3.5": !props.first }}
    >
      {props.title}
    </Text>
  );
}

/** The dot of a nested subtask: waiting for an approval or an answer, or running. */
function subtaskActivity(state: SubtaskState): ThreadActivity {
  return state === "waiting_approval" || state === "waiting_input" ? "waiting" : state === "running" ? "running" : null;
}

/** An imported row names its source and shows the time it was originally active; the source
 * records no time for some sessions, and then the row shows the source alone. */
function importedDetail(t: ThreadSummary): string | undefined {
  const source = importSource(t);
  if (!source) return undefined;
  const at = importedAt(t);
  return at === null ? importMarks[source] : `${importMarks[source]} · ${importedTimeLabel(at, "short")}`;
}

function threadDetail(t: ThreadSummary): string | undefined {
  if (t.imported !== undefined) return importedDetail(t);
  return [t.pinned && "置顶", t.archived && "已归档", t.badge === "new_result" && t.badgeText].filter(Boolean).join(" · ") || undefined;
}

/** A queued archive edit says so on the row until the relay returns it; an edit that could not be confirmed says 未同步. */
function archiveDetail(s: Store, t: ThreadSummary, fallback: string | undefined): string | undefined {
  const waiting = s.archiveWaitingFor(t.id);
  if (waiting !== undefined) return threadMenuProgress(waiting ? "archive" : "unarchive");
  return s.threadFailure().has(t.id) ? "未同步" : fallback;
}

/** The row's "…" menu, only for a source that can rename, pin, archive or delete: no operation, no control. */
function rowMenu(s: Store, t: ThreadSummary, idPrefix: string) {
  if (!s.canArchive() && !s.canDelete(t.id) && !s.canPin(t.id) && !s.canRename(t.id)) return undefined;
  return (state: { open: Signal<boolean>; onFocusChange: (focused: boolean) => void }) =>
    <ThreadMenu store={s} id={t.id} archived={!!t.archived} name={t.title} variant="row" idPrefix={idPrefix} open={state.open} onFocusChange={state.onFocusChange} />;
}

/** The nested subtask row's "…" menu, only while the subtask has a control (停止, 取消, 重新打开): no command, no control. */
function subtaskRowMenu(s: Store, parent: string, st: SubtaskSummary) {
  if (s.subtaskControls(parent, st).length === 0) return undefined;
  return (state: { open: Signal<boolean>; onFocusChange: (focused: boolean) => void }) =>
    <SubtaskMenu store={s} parent={parent} subtask={st} open={state.open} onFocusChange={state.onFocusChange} />;
}

/** What waits and runs in a thread, by count: never its content. */
export function threadCounts(t: ThreadSummary): string {
  const n = (k: string) => t.waiting.filter((w) => w === k).length;
  const approvals = n("approval") + t.subtasks.filter((x) => x.state === "waiting_approval").length;
  const questions = n("question") + t.subtasks.filter((x) => x.state === "waiting_input").length;
  const parts = [
    approvals && `${approvals} 个审批等你处理`,
    questions && `${questions} 个提问等你回答`,
    n("plan") && `${n("plan")} 个计划等你确认`,
    n("secret") && `${n("secret")} 个密钥等你填写`,
    t.subtasks.filter((x) => x.state === "running").length && `${t.subtasks.filter((x) => x.state === "running").length} 个子任务运行中`,
    t.subtasks.filter((x) => x.state === "queued").length && `${t.subtasks.filter((x) => x.state === "queued").length} 个子任务排队中`,
  ].filter(Boolean);
  return parts.join(" · ");
}

/** The sidebar hover card (Desktop-Navigation): where and how a thread runs, and what waits in it.
 * It never shows message content, so it is safe on a shared screen. */
function HoverCard(props: { thread: ThreadSummary; store: Store }) {
  const m = () => props.store.machine(props.thread.location.machineId);
  const l = () => props.thread.location;
  return (
    <Tooltip ref={measured("hover-card")} delay={400} placement="right" class="w-[288px] gap-2.5 rounded-2xl border border-hairline bg-popover px-3.5 py-3.5 shadow-lg">
      <Text ref={measured("hover-card:title")} class="min-w-0 text-sm font-semibold text-title">{props.thread.title}</Text>
      <View class="min-w-0 flex-row items-start gap-2">
        <View class="shrink-0 pt-0.5"><Icon name="folder" size={14} /></View>
        <Text ref={measured("hover-card:project")} class="min-w-0 flex-1 text-[13px] leading-[18px] text-subtitle">{l().project}</Text>
      </View>
      <View class="min-w-0 flex-row items-start gap-2">
        <View class="shrink-0 pt-0.5"><Icon name="monitor" size={14} /></View>
        <Text ref={measured("hover-card:machine")} class="min-w-0 flex-1 text-[13px] leading-[18px] text-subtitle">{machineStatus(m(), l().machineId)}</Text>
      </View>
      <View class="min-w-0 flex-row items-start gap-2">
        <View class="shrink-0 pt-px"><Icon name="branch" size={14} /></View>
        <Text ref={measured("hover-card:branch")} class="min-w-0 flex-1 font-mono text-xs leading-4 text-subtitle">{l().branch}</Text>
      </View>
      <View class="min-w-0 flex-row items-start gap-2">
        <View class="w-3.5 shrink-0 items-center pt-[5px]">
          <Dot color={seriesColor(l().runtime)} size={8} />
        </View>
        <Text ref={measured("hover-card:model")} class="min-w-0 flex-1 text-[13px] leading-[18px] text-subtitle">{`${l().runtime} · ${l().model} · ${props.store.modeLabelOf(l())}`}</Text>
      </View>
      <Text ref={measured("hover-card:counts")} class={`min-w-0 text-xs ${threadCounts(props.thread) ? "text-warning-fg" : "text-description"}`}>
        {threadCounts(props.thread) || "没有等你处理的事"}
      </Text>
    </Tooltip>
  );
}

/** `.row` (Main.png): 32pt, radius 8, indented by tree depth (8 / 30 / 52pt), a runtime tile with a corner dot for a
 * thread that waits, runs or has a new result, the title, and a short hint on the right. */
function Row(props: {
  depth: 0 | 1 | 2;
  runtime: string;
  status: TileStatus;
  title: string;
  detail?: string;
  /** A mark after the title (the usage-limit indicator). */
  trailing?: JSX.Element;
  /** The row's "…" menu. It stays mounted (so keyboard focus can move from the row onto it and a dialog it opens is never torn
   * down) and is shown while the pointer or focus is on the row, on the selected row, or while the menu is open. */
  menu?: (state: { open: Signal<boolean>; onFocusChange: (focused: boolean) => void }) => JSX.Element;
  selected?: boolean;
  linked?: boolean;
  muted?: boolean;
  label?: string;
  testID?: string;
  onPress: () => void;
  hover?: JSX.Element;
}) {
  const hot = signal(false);
  const focused = signal(false);
  const menuOpen = signal(false);
  const menuFocus = signal(false);
  const active = () => hot() || focused() || menuFocus() || menuOpen() || !!props.selected;
  return (
    <View
      ref={measured(`sidebar-row:${props.testID}`)}
      role="button"
      testID={props.testID}
      tooltip={props.hover}
      onMouseEnter={() => hot.set(true)}
      onMouseLeave={() => hot.set(false)}
      onFocus={() => focused.set(true)}
      onBlur={() => focused.set(false)}
      accessibilityLabel={props.label ?? rowLabel(props.title, props.status, props.detail)}
      accessibilityState={{ selected: !!(props.selected || props.linked) }}
      onPress={props.onPress}
      class="min-h-8 flex-row items-center gap-2 rounded-lg pr-2 active:bg-fill-weak"
      classList={{ "bg-fill": !!props.selected }}
      style={{ paddingLeft: [8, 30, 52][props.depth] }}
    >
      <If when={props.linked}>
        <View testID={`linked:${props.testID}`} class={`absolute bottom-1 left-1 top-1 w-0.5 rounded-full ${seriesColor(props.runtime)}`} />
      </If>
      <View ref={measured(`sidebar-row-tile:${props.testID}`)} class="shrink-0">
        <RuntimeTile runtime={props.runtime} status={props.status} statusTestID={props.testID ? `status:${props.testID}` : undefined} />
      </View>
      <Text
        ref={measured(`desk:sidebar-title:${props.testID}`)}
        class="min-w-0 flex-1 truncate text-sm"
        classList={{
          "font-medium text-title": !!props.selected,
          "text-body": !props.selected && !props.muted,
          "text-description": !props.selected && !!props.muted,
        }}
      >
        {props.title}
      </Text>
      <If when={props.detail}>{(d) => <Text ref={measured(`desk:sidebar-detail:${props.testID}`)} class="min-w-0 max-w-[44%] shrink truncate text-xs text-description">{d()}</Text>}</If>
      {props.trailing}
      <If when={props.menu}>
        <View testID={props.testID ? `row-menu:${props.testID}` : undefined} class="shrink-0 items-center justify-center overflow-hidden"
          style={{ width: active() ? 24 : 0, marginLeft: active() ? 0 : -8, opacity: active() ? 1 : 0 }}>
          {props.menu?.({ open: menuOpen, onFocusChange: menuFocus.set })}
        </View>
      </If>
    </View>
  );
}

function GroupThreadRow(props: { thread: () => ThreadSummary; store: Store; header: GroupHeader }) {
  const s = props.store;
  const t = props.thread;
  return (
    <>
      <Row
        depth={1}
        testID={`thread:${t().id}`}
        runtime={t().location.runtime}
        status={threadActivity(t(), s.waitingRows().has(t().id))}
        title={t().title}
        detail={archiveDetail(s, t(), threadDetail(t()))}
        trailing={<ThreadLimitIndicator thread={t} store={s} />}
        selected={s.view() === "thread" && s.selectedId() === t().id}
        muted={props.header.presence === "offline"}
        onPress={() => void s.select(t().id)}
        hover={<HoverCard thread={t()} store={s} />}
        menu={rowMenu(s, t(), "thread-menu")}
      />
      <Each of={isImported(t()) ? [] : t().subtasks.filter((st) => LIVE_SUBTASK.has(st.state) || s.split.activeThread() === st.childThreadId)} key={(st) => st.id}>
        {(st) => (
          <Row
            depth={2}
            testID={`subtask-row:${st().id}`}
            label={rowLabel(`子任务：${st().title}`, subtaskActivity(st().state), subtaskRowDetail(t().location.machineId, st(), s.machineLabel))}
            runtime={st().runtime}
            status={subtaskActivity(st().state)}
            title={st().title}
            detail={subtaskRowDetail(t().location.machineId, st(), s.machineLabel)}
            menu={subtaskRowMenu(s, t().id, st())}
            muted={(s.machine(st().machine) ? groupPresence(s.machine(st().machine)) : props.header.presence) === "offline"}
            linked={s.split.activeThread() === st().childThreadId}
            onPress={() => void s.openSubtaskTab(t().id, st().id)}
          />
        )}
      </Each>
    </>
  );
}

/** `.grp` (Main.png): a chevron (on every group, also a registered project without a thread yet), the project name
 * (14pt, medium) and under it the machine: a 6pt presence dot and its name, with ` · 离线` when it is offline, in 12pt description. The two lines are separate rows. */
function Group(props: { group: () => ProjectGroup; store: Store; header: GroupHeader }) {
  const s = props.store;
  const open = () => !!s.search().trim() || !s.collapsed().has(props.group().key);
  const key = () => props.group().key;
  return (
    <>
      <View
        ref={measured(`sidebar-group:${key()}`)}
        role="button"
        testID={`group:${key()}`}
        accessibilityLabel={props.header.label}
        accessibilityState={{ expanded: open() }}
        onPress={() => s.toggleGroup(key())}
        class="min-h-10 flex-row items-center gap-1.5 rounded-lg py-1 pl-1 pr-1.5 active:bg-fill-weak"
      >
        <View class="w-5 shrink-0 items-center">
          <View ref={measured(`sidebar-group-chevron:${key()}`)}>
            <Icon name={open() ? "chevronDown" : "chevronRight"} size={14} color={ink.description} />
          </View>
        </View>
        <View class="min-w-0 flex-1">
          <View ref={measured(`sidebar-group-name:${key()}`)} testID={`group-name:${key()}`}>
            <Text class="truncate text-sm font-medium text-title">{props.group().name}</Text>
          </View>
          <View ref={measured(`sidebar-group-machine:${key()}`)} testID={`group-machine:${key()}`} class="min-w-0 flex-row items-center gap-[5px]">
            <Dot testID={`group-presence:${key()}`} color={props.header.presence === "online" ? "bg-success" : "bg-fill-strong"} />
            <Text class="min-w-0 shrink truncate text-xs leading-4 text-description">{props.header.machineLine}</Text>
          </View>
        </View>
      </View>
      <If when={open()}>
        <Each of={props.group().threads} key={(t) => t.id}>
          {(t) => <GroupThreadRow thread={t} store={s} header={props.header} />}
        </Each>
      </If>
    </>
  );
}

function SidebarArchivedSection(props: { store: Store; archivedShown: () => boolean }) {
  const s = props.store;
  return (
    <>
      <View testID="archived-toggle" role="button" accessibilityLabel={archivedHeading(s.archivedThreads().length)}
        accessibilityState={{ expanded: props.archivedShown() }} onPress={() => s.archivedOpen.update((open) => !open)}
        class="mt-2 min-h-8 flex-row items-center gap-1 rounded-lg pl-2 pr-1.5 active:bg-fill-weak">
        <Text class="text-xs font-medium leading-4 text-description">{archivedHeading(s.archivedThreads().length)}</Text>
        <View class="shrink-0"><Icon name={props.archivedShown() ? "chevronDown" : "chevronRight"} size={12} color={ink.description} /></View>
      </View>
      <If when={props.archivedShown()}>
        <Each of={s.archivedThreads()} key={(t) => t.id}>
          {(t) => (
            <Row
              depth={0}
              testID={`archived:${t().id}`}
              runtime={t().location.runtime}
              status={threadActivity(t(), s.waitingRows().has(t().id))}
              title={t().title}
              detail={archiveDetail(s, t(), t().location.project || undefined)}
              selected={s.view() === "thread" && s.selectedId() === t().id}
              muted
              onPress={() => void s.select(t().id)}
              hover={<HoverCard thread={t()} store={s} />}
              menu={rowMenu(s, t(), "archived-menu")}
            />
          )}
        </Each>
      </If>
    </>
  );
}

function SidebarFooter(props: {
  store: Store;
  online: () => number;
  reconnectPhase: ReturnType<typeof createLoadPhase>;
  onSignIn?: () => void;
  onMachines?: () => void;
  onSettings?: () => void;
}) {
  const s = props.store;
  /** Cards that wait for a person's decision (in their thread or the inbox): the 任务 button's dot. It goes out when the last
   * of them is decided or when a waiting request passes its deadline (the board's own timer, not a poll). */
  const tasksBoard = useStoreTaskBoard(s);
  const tasksWaiting = computed(() => taskBoardNeedsYou(tasksBoard()));
  return (
    <View ref={measured("desk:sidebar-footer")} testID="sidebar-footer" class="h-[30px] shrink-0 flex-row items-center gap-1">
      <View testID="connection" class="min-w-0 flex-1 flex-row items-center gap-1.5 pl-2">
        <View class="shrink-0"><Icon name="lock" size={12} /></View>
        <Text class="min-w-0 shrink truncate text-xs text-description">
          {props.onSignIn
            ? "本机加密"
            : props.reconnectPhase() === "slow" && (s.connection() === "connecting" || s.connection() === "reconnecting")
            ? "正在等待中继连接…"
            : ({ connected: "端到端加密", connecting: "正在连接…", reconnecting: "重新连接中…", needs_recovery: "需要恢复同步", offline: "离线 · 恢复后同步" })[s.connection()]}
        </Text>
      </View>
      <View ref={measured("desk:sidebar-footer-btn")} class="shrink-0">
        <IconButton testID="nav-machines" size={28} icon="monitor" label={`机器与设备，${props.online()} 台在线，共 ${s.machines().length} 台`} onPress={props.onMachines ?? s.openMachines} />
      </View>
      <View class="shrink-0">
        <IconButton testID="nav-tasks" size={28} icon="list" label={tasksWaiting() ? `任务，${tasksWaiting()} 个等你处理` : "任务"} onPress={() => s.view.set("tasks")} />
        <If when={tasksWaiting() > 0}><View testID="tasks-attention" class="absolute right-1 top-1 h-1.5 w-1.5 rounded-full bg-warning" /></If>
      </View>
      <View class="shrink-0">
        <IconButton testID="nav-usage" size={28} icon="usage" label={s.lowLimit() ? `用量，${withoutCodeSuffix(s.lowLimit()!.runtime)} ${s.lowLimit()!.window}额度剩余 ${Math.round(s.lowLimit()!.remaining * 100)}%` : "用量"} onPress={() => s.view.set("usage")} />
        <If when={s.lowLimit()}><View testID="usage-low" class="absolute right-1 top-1 h-1.5 w-1.5 rounded-full bg-warning" /></If>
      </View>
      <View class="shrink-0">
        <IconButton testID="settings" size={28} icon="settings" label="设置" onPress={props.onSettings} />
      </View>
    </View>
  );
}

export const SIDEBAR_WIDTH = 280;

export type LocalThreadNavigation = { store: Store; open(id: string): void };

export function Sidebar(props: { store: Store; /** Registered projects: those without a thread yet still get their label. */ registered?: () => Project[]; onNewThread?: () => void; onNewProject: () => void; onSettings?: () => void; onMachines?: () => void; onSignIn?: () => void; settingsOpen?: boolean;
  localThreads?: LocalThreadNavigation; returnToAccount?: () => void; /** ⌘K's 切换外观 commands; without it they are not listed. */ appearance?: Appearance }) {
  const s = props.store;
  const online = () => s.machines().filter((m) => m.online).length;
  const machine = (id: string) => s.machine(id);
  /** The 已归档 section is open when asked for, and while the open thread is in it (it must not hide the thread on screen). */
  const archivedShown = () => s.archivedOpen() || (s.view() === "thread" && s.archivedThreads().some((t) => t.id === s.selectedId()));
  const groups = () => withRegisteredProjects(s.projects(), s.search().trim() ? [] : props.registered?.() ?? []);
  const localRows = () => props.localThreads?.store.threads()
    .filter(thread => !thread.parentThreadId && !thread.relationshipHeader?.codexChild)
    .sort((a, b) => Number(!!a.archived) - Number(!!b.archived) || b.updatedAt - a.updatedAt) ?? [];
  const openSearch = () => {
    s.findOpen.set(false);
    s.searchOpen.set(true);
  };
  const closeSearch = () => {
    s.search.set("");
    s.searchOpen.set(false);
  };
  const palette = useCommandPalette(s, {
    appearance: props.appearance,
    onNewThread: props.onNewThread,
    onSettings: props.onSettings,
    onMachines: props.onMachines,
  }, closeSearch);
  const threadsPhase = createLoadPhase(() => !s.threadsLoaded() && s.threadsLoading() && groups().length === 0);
  const reconnectPhase = createLoadPhase(() => s.connection() === "connecting" || s.connection() === "reconnecting");
  bindShortcut("new-thread", () => { if (!s.chatSettingsOpen()) s.view.set("new"); });
  const composition = compositionTracker();

  return (
    <View ref={measured("desk:sidebar-root")} testID="sidebar" class="w-[280px] gap-3 border-r border-hairline px-3">
      <SidebarHeader store={s} />
      <If when={props.returnToAccount}>
        <Button testID="return-to-account-threads" compact variant="tertiary" label="返回账号线程" onPress={props.returnToAccount} />
      </If>
      <View class="flex-row items-center gap-1">
        <View role="button" testID="search-toggle" accessibilityLabel={`搜索线程、消息和命令 ${shortcutHint("search")}`}
          onPress={() => s.searchOpen() ? closeSearch() : openSearch()}
          class="h-8 min-w-0 flex-1 flex-row items-center gap-2 rounded-full bg-fill-weak px-3">
          <View class="shrink-0"><Icon name="search" size={14} color={ink.helper} /></View>
          <Text class="min-w-0 flex-1 truncate text-sm text-description">搜索线程、消息和命令</Text>
          <Text class="shrink-0 text-xs text-description">{shortcutHint("search")}</Text>
        </View>
        <View class="shrink-0"><IconButton testID="new-project" icon="folder" label="新建项目" onPress={props.onNewProject} /></View>
        <View class="shrink-0"><IconButton testID="new-thread" icon="edit" label={`新线程 ${shortcutHint("new-thread")}`} onPress={() => props.onNewThread ? props.onNewThread() : s.view.set("new")} /></View>
      </View>

      <If when={s.searchOpen()}>
        <View class="h-8 flex-row items-center gap-2 rounded-full border border-border bg-surface pl-3 pr-1">
          <View class="shrink-0"><Icon name="search" size={14} color={ink.helper} /></View>
          <Input
            testID="search"
            accessibilityLabel="搜索线程、消息和命令"
            placeholder="搜索线程、消息和命令"
            autoFocus
            value={s.search()}
            onChange={({ value }) => s.search.set(value)}
            onCompositionChange={({ composing }) => { palette.composing.set(composing); composition(composing); }}
            onBlur={() => { palette.composing.set(false); composition(false); }}
            onSubmit={palette.submit}
            autoCorrect={false}
            class="min-w-0 flex-1 text-[13px] text-body placeholder:text-helper"
          />
          <View role="button" accessibilityLabel="关闭搜索" onPress={closeSearch} class="h-6 w-6 shrink-0 items-center justify-center rounded-full active:bg-fill">
            <Icon name="x" size={12} />
          </View>
        </View>
      </If>

      {/* ⌘K: while the overlay is open its list (threads, commands, messages) takes the tree's place; the tree stays mounted. */}
      <If when={s.searchOpen()}>
        <Scroll {...asGroup} ref={palette.viewportRef} accessibilityLabel="搜索结果" class="flex-1" contentClass="gap-px pb-2">
          <PaletteResults store={s} palette={palette} archivedToggle={
            <Button testID="search-archived" compact variant="tertiary"
              label={s.includeArchived() ? "已包含归档" : "包含归档"}
              onPress={() => s.includeArchived.update((include) => !include)} />
          } />
        </Scroll>
      </If>
      <Scroll {...asGroup} accessibilityLabel="线程" class="flex-1" contentClass="gap-px pb-2"
        classList={{ hidden: s.searchOpen() }}>
        <If when={s.waiting().length > 0 && !s.search()}>
          <Section testID="waiting-header" title={`等你处理 · ${s.waiting().length}`} tone="warning" first />
          <Each of={s.waiting()} key={(a) => a.key}>
            {(a) => (
              <Row
                depth={0}
                testID={`attention:${a().key}`}
                runtime={a().runtime}
                status="waiting"
                title={a().title}
                detail={a().detail}
                linked={s.split.activeThread() === a().childThreadId}
                onPress={() => a().key === a().threadId ? void s.select(a().threadId) : void s.openSubtaskTab(a().threadId, a().key)}
              />
            )}
          </Each>
        </If>

        <Section title="项目" first={s.waiting().length === 0 || !!s.search()} />
        <If when={threadsPhase() !== "idle"}>
          <SkeletonRows
            testID="sidebar-loading"
            rows={3}
            label="正在读取线程…"
            slow={threadsPhase() === "slow"}
            slowText="正在等待同步线程列表，已超过 10 秒…"
            class="px-2"
          />
        </If>
        <If when={s.threadsError() && groups().length === 0}>
          {(err) => (
            <View testID="sidebar-error" class="items-start gap-2 px-2 py-2">
              <Text class="text-xs text-danger">{err()}</Text>
              <Button testID="sidebar-retry" compact variant="secondary" label="重试" onPress={() => void s.load()} />
            </View>
          )}
        </If>
        <Each of={groups()} key={(g) => g.key}>
          {(g) => (
            <Group
              group={g}
              store={s}
              header={groupHeader(g(), machine(g().machineId))}
            />
          )}
        </Each>
        <If when={!s.search().trim() && localRows().length > 0}>
          <Section testID="local-threads-header" title="本机线程" />
          <Each of={localRows()} key={thread => thread.id}>
            {thread => <Row depth={0} testID={`local-thread:${thread().id}`} runtime={thread().location.runtime}
              status={threadActivity(thread(), props.localThreads?.store.waitingRows().has(thread().id) ?? false)}
              title={thread().title} detail={threadDetail(thread())} onPress={() => props.localThreads?.open(thread().id)} />}
          </Each>
        </If>
        <If when={!s.search().trim() && s.archivedThreads().length > 0}>
          <SidebarArchivedSection store={s} archivedShown={archivedShown} />
        </If>
      </Scroll>
      <If when={props.onSignIn}>
        <View
          role="button"
          testID="sidebar-sign-in"
          accessibilityLabel="登录以同步到其他设备"
          onPress={props.onSignIn}
          class="min-h-8 shrink-0 flex-row items-center gap-2 rounded-lg border border-hairline bg-fill-weak px-2.5 py-1.5 hover:bg-fill active:bg-fill-medium"
        >
          <View class="shrink-0"><Icon name="users" size={13} color={ink.description} /></View>
          <Text class="min-w-0 flex-1 truncate text-xs font-medium text-subtitle">登录以同步到其他设备</Text>
          <View class="shrink-0"><Icon name="chevronRight" size={12} color={ink.helper} /></View>
        </View>
      </If>
      {/* The same 30pt bottom row as the status bar, so their text shares one line. */}
      <SidebarFooter store={s} online={online} reconnectPhase={reconnectPhase} onSignIn={props.onSignIn} onMachines={props.onMachines} onSettings={props.onSettings} />
    </View>
  );
}
