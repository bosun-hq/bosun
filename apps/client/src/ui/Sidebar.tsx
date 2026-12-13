// Left sidebar: window header, primary action row (新线程 + 新建项目 + ⌘K dialog trigger), compact single-input filter bar
// (in-place query, sliders popover for machine filter & grouping mode, removable active filter chips, and segmented status tabs),
// 等你处理, grouped two-line task rows with monospace ticket badges and quick ✓ complete, per-group folding, and 已归档.
import { computed, type JSX, Scroll, type Signal, signal, Text, View } from "nsh";
import { asGroup } from "./a11y";
import { Input, Popover, Tooltip } from "nsh/base";
import { importedAt, importedTimeLabel, importMarks, importSource, isImported } from "../data/t3";
import type { SubtaskState, SubtaskSummary, ThreadSummary } from "../data/types";
import type { Project } from "../data/projects";
import { LIVE_SUBTASK, type Store } from "../store";
import { Button, Dot, Icon, IconButton, ink, RuntimeTile, seriesColor, type TileStatus } from "./kit";
import { RuntimeLogo } from "./RuntimeLogo";
import { createLoadPhase, SkeletonRows } from "./loadState";
import { measured } from "./measure";
import { type GroupHeader, groupHeader, groupPresence, machineStatus } from "./sidebarGroup";
import { rowLabel, subtaskRowDetail, type ThreadActivity, threadActivity } from "../data/sidebar-rows";
import {
  buildSidebarGroups, DEFAULT_GROUP_LIMIT, GROUP_MODE_LABEL, groupSummaryBadges, machineFilterChoices, multiMachineLine,
  shortBranchLabel, type SidebarGroup, type SidebarGroupMode, type SidebarStatusFilter, STATUS_FILTER_LABEL,
  statusFilterCounts, TASK_STATUS_LABEL, taskDisplayTitle, type TaskStatus, threadTicket,
} from "../data/sidebar-tasks";
import { compositionTracker } from "./ime";
import { popupMotion } from "./motion";
import { segmentGlide, segmentRail, segmentShadow } from "./segments";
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
import { topLevelThreads } from "../data/thread-tree";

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
  if (!s.canArchive() && !s.canDelete(t.id) && !s.canPin(t.id) && !s.canRename(t.id) && !s.canWorkStatus(t.id)) return undefined;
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

const BADGE_TONE_CLASS = {
  warning: "text-warning-fg",
  success: "text-success-fg",
  info: "text-info-fg",
  muted: "text-description",
} as const;

const TASK_STATUS_TONE: Readonly<Record<TaskStatus, string>> = {
  waiting: "text-warning-fg",
  running: "text-success-fg",
  review: "text-info-fg",
  todo: "text-description",
  idle: "text-description",
};

/** The sidebar hover card (Desktop-Navigation): where and how a thread runs, its ticket, and what waits in it.
 * It never shows message content, so it is safe on a shared screen. */
function HoverCard(props: { thread: ThreadSummary; store: Store }) {
  const m = () => props.store.machine(props.thread.location.machineId);
  const l = () => props.thread.location;
  const ticket = () => threadTicket(props.thread);
  const status = () => props.store.taskStatusOf(props.thread);
  return (
    <Tooltip ref={measured("hover-card")} delay={400} placement="right" class="w-[288px] gap-2.5 rounded-2xl border border-hairline bg-popover px-3.5 py-3.5 shadow-lg">
      <View class="min-w-0 flex-row items-center gap-1.5">
        <If when={ticket()}>
          {(key) => (
            <View class="max-w-[100px] shrink-0 rounded bg-fill px-1.5 py-0.5">
              <Text class="truncate font-mono text-[11px] font-medium text-subtitle">{key()}</Text>
            </View>
          )}
        </If>
        <Text ref={measured("hover-card:title")} class="min-w-0 flex-1 text-sm font-semibold text-title">{taskDisplayTitle(props.thread.title, ticket())}</Text>
      </View>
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
        <View class="w-3.5 shrink-0 items-center pt-0.5">
          <RuntimeLogo runtime={l().runtime} size={14} />
        </View>
        <Text ref={measured("hover-card:model")} class="min-w-0 flex-1 text-[13px] leading-[18px] text-subtitle">{`${l().runtime} · ${l().model} · ${props.store.modeLabelOf(l())}`}</Text>
      </View>
      <Text ref={measured("hover-card:counts")} class={`min-w-0 text-xs ${threadCounts(props.thread) ? "text-warning-fg" : status() === "review" ? "text-info-fg" : "text-description"}`}>
        {threadCounts(props.thread) || (TASK_STATUS_LABEL[status()] || "没有等你处理的事")}
      </Text>
    </Tooltip>
  );
}

/** Sidebar row: indented by tree depth (8 / 30 / 52pt), runtime tile with corner dot, optional monospace ticket badge,
 * title, optional compact second line (status / project / machine / branch), right-side hint, quick ✓ complete and "…" menu. */
function Row(props: {
  depth: 0 | 1 | 2;
  runtime: string;
  status: TileStatus;
  ticket?: string | null;
  title: string;
  /** Optional workflow status shown on the second line (e.g. 待验收 / 运行中 / 待做). */
  statusWord?: { text: string; tone: string } | null;
  /** Compact context parts on the second line (project, machine, short branch). */
  metaParts?: readonly string[];
  detail?: string;
  /** A mark after the title (the usage-limit indicator). */
  trailing?: JSX.Element;
  /** Optional one-click complete button shown on hover/selection. */
  onComplete?: () => void;
  completeTestID?: string;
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
  const hasSecondLine = () => !!props.statusWord || !!(props.metaParts && props.metaParts.length > 0);
  const metaText = () => (props.metaParts ?? []).join(" · ");
  const hasActions = () => !!(props.onComplete || props.menu);
  const actionWidth = () => (props.onComplete ? 24 : 0) + (props.menu ? 24 : 0);
  const actionsShown = () => hasActions() && active();
  return (
    <View
      onMouseEnter={() => hot.set(true)}
      onMouseLeave={() => hot.set(false)}
      class="relative min-h-8 flex-row items-stretch rounded-lg"
    >
      <If when={props.linked}>
        <View testID={`linked:${props.testID}`} class={`absolute bottom-1 left-1 top-1 z-10 w-0.5 rounded-full ${seriesColor(props.runtime)}`} />
      </If>
      <View
        ref={measured(`sidebar-row:${props.testID}`)}
        role="button"
        testID={props.testID}
        tooltip={props.hover}
        onFocus={() => focused.set(true)}
        onBlur={() => focused.set(false)}
        accessibilityLabel={props.label ?? rowLabel(props.title, props.status, props.detail)}
        accessibilityState={{ selected: !!(props.selected || props.linked) }}
        onPress={props.onPress}
        class="min-h-8 min-w-0 flex-1 flex-row items-center gap-2 active:bg-fill-weak"
        classList={{
          "bg-fill": !!props.selected,
          "rounded-lg pr-2": !actionsShown(),
          "rounded-l-lg pr-1": actionsShown(),
          "py-1.5": hasSecondLine(),
        }}
        style={{ paddingLeft: [8, 30, 52][props.depth] }}
      >
        <View ref={measured(`sidebar-row-tile:${props.testID}`)} class="shrink-0">
          <RuntimeTile runtime={props.runtime} status={props.status} statusTestID={props.testID ? `status:${props.testID}` : undefined} />
        </View>
        <View class="min-w-0 flex-1 gap-0.5">
          <View class="min-w-0 flex-row items-center gap-1.5">
            <If when={props.ticket}>
              {(key) => (
                <View testID={props.testID ? `ticket:${props.testID}` : undefined} class="max-w-[92px] shrink-0 rounded bg-fill px-1 py-px">
                  <Text class="truncate font-mono text-[11px] font-medium leading-4 text-subtitle">{key()}</Text>
                </View>
              )}
            </If>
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
          </View>
          <If when={hasSecondLine()}>
            <View class="min-w-0 flex-row items-center gap-1">
              <If when={props.statusWord}>
                {(sw) => <Text class={`shrink-0 text-[11px] leading-4 ${sw().tone}`}>{sw().text}</Text>}
              </If>
              <If when={props.statusWord && metaText()}>
                <Text class="shrink-0 text-[11px] leading-4 text-description">·</Text>
              </If>
              <If when={metaText()}>
                {(text) => <Text class="min-w-0 flex-1 truncate text-[11px] leading-4 text-description">{text()}</Text>}
              </If>
            </View>
          </If>
        </View>
        <If when={props.detail}>{(d) => <Text ref={measured(`desk:sidebar-detail:${props.testID}`)} class="min-w-0 max-w-[44%] shrink truncate text-xs text-description">{d()}</Text>}</If>
        {props.trailing}
      </View>
      <If when={hasActions()}>
        <View
          testID={props.testID ? `row-menu:${props.testID}` : undefined}
          class="shrink-0 flex-row items-center justify-center overflow-hidden rounded-r-lg"
          classList={{ "bg-fill": !!props.selected && actionsShown(), "pr-1.5": actionsShown() }}
          style={{ width: actionsShown() ? actionWidth() + 6 : 0, opacity: actionsShown() ? 1 : 0 }}
        >
          <If when={props.onComplete}>
            <View
              testID={props.completeTestID}
              role="button"
              accessibilityLabel="完成并归档"
              tooltip="完成并归档"
              focusable
              onFocus={() => menuFocus.set(true)}
              onBlur={() => menuFocus.set(false)}
              onPress={() => props.onComplete?.()}
              class="h-6 w-6 shrink-0 items-center justify-center rounded-md hover:bg-fill-weak active:bg-fill"
            >
              <Icon name="check" size={13} color={ink.subtitle} />
            </View>
          </If>
          {props.menu?.({ open: menuOpen, onFocusChange: menuFocus.set })}
        </View>
      </If>
    </View>
  );
}

function GroupThreadRow(props: { thread: () => ThreadSummary; store: Store; group: () => SidebarGroup }) {
  const s = props.store;
  const t = props.thread;
  const g = props.group;
  const ticket = () => threadTicket(t());
  const displayTitle = () => taskDisplayTitle(t().title, ticket());
  const status = () => s.taskStatusOf(t());
  const activity = () => threadActivity(t(), s.waitingRows().has(t().id));
  const detail = () => archiveDetail(s, t(), threadDetail(t()));
  const statusWord = () => {
    const st = status();
    if (st === "idle") return null;
    // In status grouping, the section header already states the status.
    if (g().kind === "status") return null;
    // Avoid duplicating a waiting row's badge when the row only has plain single-line context and no extra meta.
    return { text: TASK_STATUS_LABEL[st], tone: TASK_STATUS_TONE[st] };
  };
  const metaParts = () => {
    const parts: string[] = [];
    if (g().showProjectOnRows) parts.push(t().location.project || "无项目");
    if (g().showMachineOnRows) parts.push(s.machineLabel(t().location.machineId));
    const branch = shortBranchLabel(t(), ticket());
    if (branch) parts.push(branch);
    return parts;
  };
  const rowMuted = () => groupPresence(s.machine(t().location.machineId)) === "offline";
  const canQuickComplete = () => !t().archived && s.canArchive() && s.connection() === "connected";
  return (
    <>
      <Row
        depth={1}
        testID={`thread:${t().id}`}
        runtime={t().location.runtime}
        status={activity()}
        ticket={ticket()}
        title={displayTitle()}
        label={rowLabel(t().title, activity(), detail())}
        statusWord={statusWord()}
        metaParts={metaParts()}
        detail={detail()}
        trailing={<ThreadLimitIndicator thread={t} store={s} />}
        selected={s.view() === "thread" && s.selectedId() === t().id}
        muted={rowMuted()}
        onPress={() => void s.select(t().id)}
        hover={<HoverCard thread={t()} store={s} />}
        onComplete={canQuickComplete() ? () => void s.completeThread(t().id) : undefined}
        completeTestID={`thread-complete:${t().id}`}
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
            muted={(s.machine(st().machine) ? groupPresence(s.machine(st().machine)) : groupPresence(s.machine(t().location.machineId))) === "offline"}
            linked={s.split.activeThread() === st().childThreadId}
            onPress={() => void s.openSubtaskTab(t().id, st().id)}
          />
        )}
      </Each>
    </>
  );
}

/** Collapsible sidebar group header for project (single- or multi-machine), machine, or status mode.
 * Keeps the group name on its own full-width line and puts presence + compact status badges on line 2. */
function Group(props: { group: () => SidebarGroup; store: Store }) {
  const s = props.store;
  const g = props.group;
  const key = () => g().key;
  const open = () => !!s.sidebarFilter().query.trim() || !s.collapsed().has(key());
  const singleHeader = (): GroupHeader | null =>
    g().machineId ? groupHeader({ name: g().name, machineId: g().machineId! }, s.machine(g().machineId!)) : null;
  const multi = () => g().kind === "project" && !g().machineId ? multiMachineLine(g().machineIds, s.machine) : null;
  const presenceColor = () => {
    const sh = singleHeader();
    if (sh) return sh.presence === "online" ? "bg-success" : "bg-fill-strong";
    const m = multi();
    if (m) return m.anyOnline ? "bg-success" : "bg-fill-strong";
    return null;
  };
  const secondLine = () => {
    const sh = singleHeader();
    if (g().kind === "project") return sh ? sh.machineLine : (multi()?.text ?? "");
    if (g().kind === "machine") {
      const status = sh?.presence === "online" ? "在线" : sh?.presence === "offline" ? "离线" : "在线状态未知";
      return `${status} · ${g().threads.length} 个任务`;
    }
    return `${g().threads.length} 个任务`;
  };
  const badges = () => g().kind === "status" ? [] : groupSummaryBadges(g().counts);
  const a11yLabel = () => {
    const sh = singleHeader();
    if (g().kind === "project" && sh) return sh.label;
    return [g().name, secondLine(), badges().map(b => b.text).join(" ")].filter(Boolean).join("，");
  };
  return (
    <>
      <View
        ref={measured(`sidebar-group:${key()}`)}
        role="button"
        testID={`group:${key()}`}
        accessibilityLabel={a11yLabel()}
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
            <Text class="truncate text-sm font-medium text-title">{g().name}</Text>
          </View>
          <View ref={measured(`sidebar-group-machine:${key()}`)} testID={`group-machine:${key()}`} class="min-w-0 flex-row items-center gap-[5px]">
            <If when={presenceColor()}>
              {(color) => <Dot testID={`group-presence:${key()}`} color={color()} />}
            </If>
            <Text class="min-w-0 flex-1 truncate text-xs leading-4 text-description">{secondLine()}</Text>
            <If when={badges().length > 0}>
              <View testID={`group-counts:${key()}`} class="shrink-0 flex-row items-center gap-1.5">
                <Each of={badges()} key={(b) => b.key}>
                  {(b) => <Text class={`text-[11px] font-medium leading-4 ${BADGE_TONE_CLASS[b().tone]}`} style={{ fontVariant: ["tabular-nums"] }}>{b().text}</Text>}
                </Each>
              </View>
            </If>
          </View>
        </View>
      </View>
      <If when={open()}>
        <Each of={g().visibleThreads} key={(t) => t.id}>
          {(t) => <GroupThreadRow thread={t} store={s} group={g} />}
        </Each>
        <If when={g().hiddenCount > 0}>
          <View
            role="button"
            testID={`group-more:${key()}`}
            accessibilityLabel={`展开其余 ${g().hiddenCount} 个较早任务`}
            onPress={() => s.toggleGroupExpanded(key())}
            class="min-h-7 flex-row items-center gap-1.5 rounded-lg pr-2 hover:bg-fill-weak active:bg-fill"
            style={{ paddingLeft: 30 }}
          >
            <Icon name="chevronRight" size={11} color={ink.description} />
            <Text class="text-xs text-description">{`还有 ${g().hiddenCount} 个较早任务`}</Text>
          </View>
        </If>
        <If when={g().hiddenCount === 0 && s.expandedGroups().has(key()) && g().threads.length > DEFAULT_GROUP_LIMIT && !s.sidebarFilter().query.trim()}>
          <View
            role="button"
            testID={`group-less:${key()}`}
            accessibilityLabel="收起较早任务"
            onPress={() => s.toggleGroupExpanded(key())}
            class="min-h-7 flex-row items-center gap-1.5 rounded-lg pr-2 hover:bg-fill-weak active:bg-fill"
            style={{ paddingLeft: 30 }}
          >
            <Icon name="chevronDown" size={11} color={ink.description} />
            <Text class="text-xs text-description">收起较早任务</Text>
          </View>
        </If>
      </If>
    </>
  );
}

/** Persistent compact filter bar (Option C): single in-place filter input, sliders popover for machine & grouping,
 * removable active filter chips when non-default, and a unified segmented status rail. */
function SidebarFilterBar(props: { store: Store; threads: () => ThreadSummary[] }) {
  const s = props.store;
  const optionsOpen = signal(false);
  const filterComposition = compositionTracker();
  const statusGlide = segmentGlide();
  const optionsMotion = computed(() => popupMotion("bottom", "end"));
  const filter = () => s.sidebarFilter();
  const machineChoices = computed(() => machineFilterChoices(s.machines(), props.threads(), s.machineLabel));
  const selectedMachineLabel = () => {
    const id = filter().machineId;
    return id ? s.machineLabel(id) : "全部机器";
  };
  const hasExtraFilters = () => filter().machineId !== null || filter().groupBy !== "project";
  const machineScoped = computed(() => {
    const id = filter().machineId;
    return id ? props.threads().filter((t) => t.location.machineId === id) : props.threads();
  });
  const counts = computed(() => statusFilterCounts(machineScoped(), s.taskStatusOf));
  const modes: SidebarGroupMode[] = ["project", "machine", "status"];
  const statuses: SidebarStatusFilter[] = ["all", "attention", "running", "todo"];
  return (
    <View testID="sidebar-filter-bar" class="shrink-0 gap-1.5">
      <View class="flex-row items-center gap-1.5">
        <View class="h-8 min-w-0 flex-1 flex-row items-center gap-1.5 rounded-lg border border-hairline bg-surface pl-2.5 pr-1">
          <View class="shrink-0"><Icon name="filter" size={13} color={ink.helper} /></View>
          <Input
            testID="sidebar-filter-input"
            accessibilityLabel="筛选任务"
            placeholder="筛选 ticket、标题、分支…"
            autoCorrect={false}
            value={filter().query}
            onChange={({ value }) => s.setSidebarQuery(value)}
            onCompositionChange={({ composing }) => filterComposition(composing)}
            onBlur={() => filterComposition(false)}
            class="min-w-0 flex-1 text-xs text-body placeholder:text-helper"
          />
          <If when={filter().query}>
            <View
              role="button"
              testID="sidebar-filter-clear"
              accessibilityLabel="清空筛选"
              onPress={() => s.setSidebarQuery("")}
              class="h-5 w-5 shrink-0 items-center justify-center rounded hover:bg-fill-weak active:bg-fill"
            >
              <Icon name="x" size={11} color={ink.description} />
            </View>
          </If>
        </View>
        <Popover
          open={optionsOpen()}
          onOpenChange={({ open }) => optionsOpen.set(open)}
          placement="bottom"
          align="end"
          popupStyle={optionsMotion().style}
          popupStartingStyle={optionsMotion().start}
          popupEndingStyle={optionsMotion().end}
          trigger={
            <View
              role="button"
              testID="sidebar-filter-options"
              accessibilityLabel={`机器与分组筛选：${selectedMachineLabel()}，${GROUP_MODE_LABEL[filter().groupBy]}`}
              tooltip="机器与分组筛选"
              accessibilityState={{ expanded: optionsOpen() }}
              class="relative h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-hairline hover:bg-fill active:bg-fill-medium"
              classList={{ "bg-fill": optionsOpen() || hasExtraFilters(), "bg-fill-weak": !optionsOpen() && !hasExtraFilters() }}
            >
              <Icon name="sliders" size={14} color={optionsOpen() || hasExtraFilters() ? ink.title : ink.subtitle} />
              <If when={hasExtraFilters()}>
                <View testID="sidebar-filter-options-dot" class="absolute right-1.5 top-1.5 h-1.5 w-1.5 rounded-full bg-warning" />
              </If>
            </View>
          }
          popupClass="w-[236px] gap-2.5 rounded-xl border border-hairline bg-popover p-2.5 shadow-md"
        >
          <View class="gap-1.5">
            <Text class="px-0.5 text-[11px] font-semibold text-description">分组方式</Text>
            <View role="radiogroup" accessibilityLabel="分组方式" class={segmentRail}>
              <Each of={modes} key={(m) => m}>
                {(mode) => {
                  const selected = () => filter().groupBy === mode();
                  return (
                    <View
                      role="radio"
                      testID={`sidebar-group-mode:${mode()}`}
                      accessibilityLabel={GROUP_MODE_LABEL[mode()]}
                      accessibilityState={{ checked: selected(), selected: selected() }}
                      onPress={() => { s.setSidebarGroupBy(mode()); optionsOpen.set(false); }}
                      class="h-6 min-w-0 flex-1 items-center justify-center rounded-[6px] px-1.5"
                      classList={{ "bg-surface-strong": selected() }}
                      style={segmentShadow(selected())}
                    >
                      <Text class="truncate text-xs" classList={{ "font-medium text-title": selected(), "text-description": !selected() }}>
                        {GROUP_MODE_LABEL[mode()]}
                      </Text>
                    </View>
                  );
                }}
              </Each>
            </View>
          </View>
          <View class="h-px bg-hairline" />
          <View class="gap-1">
            <Text class="px-0.5 text-[11px] font-semibold text-description">机器</Text>
            <View class="gap-0.5">
              <Each of={machineChoices()} key={(c) => c.id ?? "__all__"}>
                {(choice) => {
                  const selected = () => filter().machineId === choice().id;
                  return (
                    <View
                      role="button"
                      testID={`sidebar-machine-choice:${choice().id ?? "all"}`}
                      accessibilityLabel={`${choice().label}，${choice().count} 个任务`}
                      accessibilityState={{ selected: selected() }}
                      onPress={() => { s.setSidebarMachine(choice().id); optionsOpen.set(false); }}
                      class="h-8 flex-row items-center gap-2 rounded-lg px-2 hover:bg-fill-weak active:bg-fill"
                      classList={{ "bg-fill-weak": selected() }}
                    >
                      <If when={choice().id !== null}>
                        <Dot color={choice().online && !choice().presenceUnknown ? "bg-success" : "bg-fill-strong"} />
                      </If>
                      <Text class="min-w-0 flex-1 truncate text-xs" classList={{ "font-medium text-title": selected(), "text-body": !selected() }}>
                        {choice().label}
                      </Text>
                      <Text class="shrink-0 text-[11px] text-description" style={{ fontVariant: ["tabular-nums"] }}>{String(choice().count)}</Text>
                      <If when={selected()}>
                        <View class="shrink-0"><Icon name="check" size={12} color={ink.title} /></View>
                      </If>
                    </View>
                  );
                }}
              </Each>
            </View>
          </View>
        </Popover>
      </View>
      <If when={hasExtraFilters()}>
        <View testID="sidebar-active-filters" class="flex-row flex-wrap items-center gap-1">
          <If when={filter().machineId}>
            <View
              role="button"
              testID="sidebar-active-machine-chip"
              accessibilityLabel={`清除机器筛选：${selectedMachineLabel()}`}
              onPress={() => s.setSidebarMachine(null)}
              class="h-6 max-w-full flex-row items-center gap-1 rounded-md bg-fill px-2 hover:bg-fill-medium active:bg-fill-strong"
            >
              <View class="shrink-0"><Icon name="monitor" size={11} color={ink.subtitle} /></View>
              <Text class="min-w-0 shrink truncate text-[11px] font-medium text-title">{selectedMachineLabel()}</Text>
              <View class="shrink-0"><Icon name="x" size={10} color={ink.description} /></View>
            </View>
          </If>
          <If when={filter().groupBy !== "project"}>
            <View
              role="button"
              testID="sidebar-active-group-chip"
              accessibilityLabel={`重置分组方式：${GROUP_MODE_LABEL[filter().groupBy]}`}
              onPress={() => s.setSidebarGroupBy("project")}
              class="h-6 shrink-0 flex-row items-center gap-1 rounded-md bg-fill px-2 hover:bg-fill-medium active:bg-fill-strong"
            >
              <Text class="text-[11px] font-medium text-title">{GROUP_MODE_LABEL[filter().groupBy]}</Text>
              <View class="shrink-0"><Icon name="x" size={10} color={ink.description} /></View>
            </View>
          </If>
        </View>
      </If>
      <View role="radiogroup" accessibilityLabel="按状态筛选" class={`relative h-7 ${segmentRail}`}>
        <View class={statusGlide.thumbClass} style={statusGlide.style()} />
        <Each of={statuses} key={(st) => st}>
          {(st) => {
            const active = () => filter().status === st();
            const count = () => counts()[st()];
            const binding = statusGlide.item(active);
            return (
              <View
                {...binding}
                role="radio"
                testID={`sidebar-status:${st()}`}
                accessibilityLabel={`${STATUS_FILTER_LABEL[st()]}，${count()} 个`}
                accessibilityState={{ checked: active(), selected: active() }}
                onPress={() => s.setSidebarStatus(st())}
                class="h-6 min-w-0 flex-row items-center justify-center gap-0.5 rounded-[6px] px-1.5"
                classList={{ "flex-1": st() === "attention" || st() === "running", "shrink-0": st() === "all" || st() === "todo" }}
              >
                <Text class="truncate text-[11px]" classList={{ "font-medium text-title": active(), "text-description hover:text-body": !active() }}>
                  {STATUS_FILTER_LABEL[st()]}
                </Text>
                <If when={count() > 0}>
                  <Text class="shrink-0 text-[10px]" classList={{ "font-medium text-title": active(), "text-description": !active() }} style={{ fontVariant: ["tabular-nums"] }}>
                    {String(count())}
                  </Text>
                </If>
              </View>
            );
          }}
        </Each>
      </View>
    </View>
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
          {(t) => {
            const ticket = () => threadTicket(t());
            return (
              <Row
                depth={0}
                testID={`archived:${t().id}`}
                runtime={t().location.runtime}
                status={threadActivity(t(), s.waitingRows().has(t().id))}
                ticket={ticket()}
                title={taskDisplayTitle(t().title, ticket())}
                label={rowLabel(t().title, threadActivity(t(), s.waitingRows().has(t().id)), archiveDetail(s, t(), t().location.project || undefined))}
                detail={archiveDetail(s, t(), t().location.project || undefined)}
                selected={s.view() === "thread" && s.selectedId() === t().id}
                muted
                onPress={() => void s.select(t().id)}
                hover={<HoverCard thread={t()} store={s} />}
                menu={rowMenu(s, t(), "archived-menu")}
              />
            );
          }}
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
  /** The 已归档 section is open when asked for, and while the open thread is in it (it must not hide the thread on screen). */
  const archivedShown = () => s.archivedOpen() || (s.view() === "thread" && s.archivedThreads().some((t) => t.id === s.selectedId()));
  const filter = () => s.sidebarFilter();
  const effectiveQuery = () => filter().query.trim() || (!s.searchOpen() ? s.search().trim() : "");
  const effectiveFilter = computed(() => ({ ...filter(), query: effectiveQuery() }));
  const rawThreads = computed(() =>
    s.threads().filter((t) => ((effectiveQuery() && s.includeArchived()) || !t.archived) && !t.relationshipHeader?.codexChild),
  );
  const activeThreads = computed(() =>
    topLevelThreads(s.threads().filter((t) => !t.archived && !t.relationshipHeader?.codexChild)),
  );
  const hasActiveFilter = () => !!effectiveQuery() || filter().machineId !== null || filter().status !== "all";
  const groups = computed(() => buildSidebarGroups({
    threads: rawThreads(),
    registered: props.registered?.() ?? [],
    machines: s.machines(),
    machineLabel: s.machineLabel,
    statusOf: s.taskStatusOf,
    filter: effectiveFilter(),
    expandedGroups: s.expandedGroups(),
    selectedId: s.view() === "thread" ? s.selectedId() : null,
  }));
  const localRows = () => props.localThreads?.store.threads()
    .filter(thread => !thread.parentThreadId && !thread.relationshipHeader?.codexChild)
    .sort((a, b) => Number(!!a.archived) - Number(!!b.archived) || b.updatedAt - a.updatedAt) ?? [];
  const openSearch = () => {
    s.findOpen.set(false);
    s.searchOpen.set(true);
  };
  const clearFilters = () => {
    s.setSidebarQuery("");
    s.setSidebarMachine(null);
    s.setSidebarStatus("all");
  };
  const threadsPhase = createLoadPhase(() => !s.threadsLoaded() && s.threadsLoading() && groups().length === 0);
  const reconnectPhase = createLoadPhase(() => s.connection() === "connecting" || s.connection() === "reconnecting");
  bindShortcut("new-thread", () => { if (!s.chatSettingsOpen()) s.view.set("new"); });
  const showWaitingTop = () => s.waiting().length > 0 && !hasActiveFilter() && filter().groupBy !== "status";
  const sectionTitle = () => filter().groupBy === "machine" ? "机器" : filter().groupBy === "status" ? null : "项目";

  return (
    <View ref={measured("desk:sidebar-root")} testID="sidebar" class="w-[280px] gap-2 border-r border-hairline px-3">
      <SidebarHeader store={s} />
      <If when={props.returnToAccount}>
        <Button testID="return-to-account-threads" compact variant="tertiary" label="返回账号线程" onPress={props.returnToAccount} />
      </If>
      <View class="flex-row items-center gap-1.5">
        <View
          role="button"
          testID="new-thread"
          accessibilityLabel={`新线程 ${shortcutHint("new-thread")}`}
          tooltip={`新线程 ${shortcutHint("new-thread")}`}
          onPress={() => props.onNewThread ? props.onNewThread() : s.view.set("new")}
          class="h-8 min-w-0 flex-1 flex-row items-center gap-1.5 rounded-lg bg-fill px-2.5 hover:bg-fill-medium active:bg-fill-strong"
        >
          <View class="shrink-0"><Icon name="edit" size={14} color={ink.title} /></View>
          <Text class="min-w-0 flex-1 truncate text-[13px] font-medium text-title">新线程</Text>
          <Text class="shrink-0 font-mono text-[11px] text-description">{shortcutHint("new-thread")}</Text>
        </View>
        <View
          role="button"
          testID="new-project"
          accessibilityLabel="新建项目"
          tooltip="新建项目"
          onPress={props.onNewProject}
          class="h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-fill-weak hover:bg-fill active:bg-fill-medium"
        >
          <Icon name="folder" size={14} color={ink.subtitle} />
        </View>
        <View
          role="button"
          testID="search-toggle"
          accessibilityLabel={`搜索线程、消息和命令 ${shortcutHint("search")}`}
          tooltip={`搜索线程、消息和命令 ${shortcutHint("search")}`}
          onPress={openSearch}
          class="h-8 shrink-0 flex-row items-center gap-1 rounded-lg border border-hairline bg-surface px-2 hover:bg-fill-weak active:bg-fill"
        >
          <View class="shrink-0"><Icon name="search" size={12} color={ink.description} /></View>
          <Text class="shrink-0 font-mono text-[11px] font-medium text-description">{shortcutHint("search")}</Text>
        </View>
      </View>

      <If when={activeThreads().length > 0 || hasActiveFilter()}>
        <SidebarFilterBar store={s} threads={activeThreads} />
      </If>

      <Scroll {...asGroup} accessibilityLabel="线程" class="flex-1" contentClass="gap-px pb-2">
        <If when={showWaitingTop()}>
          <Section testID="waiting-header" title={`等你处理 · ${s.waiting().length}`} tone="warning" first />
          <Each of={s.waiting()} key={(a) => a.key}>
            {(a) => {
              const parentThread = () => s.threads().find((t) => t.id === a().threadId);
              const ticket = () => {
                const pt = parentThread();
                return a().key === a().threadId && pt ? threadTicket(pt) : null;
              };
              return (
                <Row
                  depth={0}
                  testID={`attention:${a().key}`}
                  runtime={a().runtime}
                  status="waiting"
                  ticket={ticket()}
                  title={taskDisplayTitle(a().title, ticket())}
                  label={rowLabel(a().title, "waiting", a().detail)}
                  detail={a().detail}
                  linked={s.split.activeThread() === a().childThreadId}
                  onPress={() => a().key === a().threadId ? void s.select(a().threadId) : void s.openSubtaskTab(a().threadId, a().key)}
                />
              );
            }}
          </Each>
        </If>

        <If when={sectionTitle()}>
          {(title) => <Section title={title()} first={!showWaitingTop()} />}
        </If>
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
          {(g) => <Group group={g} store={s} />}
        </Each>
        <If when={hasActiveFilter() && groups().length === 0}>
          <View testID="sidebar-filter-empty" class="items-center gap-2 px-3 py-6">
            <Text class="text-center text-xs text-description">没有符合当前筛选条件的任务</Text>
            <Button testID="sidebar-clear-filters" compact variant="tertiary" label="清除筛选" onPress={clearFilters} />
          </View>
        </If>
        <If when={!hasActiveFilter() && localRows().length > 0}>
          <Section testID="local-threads-header" title="本机线程" />
          <Each of={localRows()} key={thread => thread.id}>
            {thread => <Row depth={0} testID={`local-thread:${thread().id}`} runtime={thread().location.runtime}
              status={threadActivity(thread(), props.localThreads?.store.waitingRows().has(thread().id) ?? false)}
              ticket={threadTicket(thread())}
              title={taskDisplayTitle(thread().title, threadTicket(thread()))}
              detail={threadDetail(thread())} onPress={() => props.localThreads?.open(thread().id)} />}
          </Each>
        </If>
        <If when={!hasActiveFilter() && s.archivedThreads().length > 0}>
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
