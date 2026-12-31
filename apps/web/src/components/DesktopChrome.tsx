import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Columns2, Eye, EyeOff, Layers } from "lucide-react";
import {
  isReachable,
  preferredMachine,
  buildWorkTasks,
  workTaskInput,
  type ProjectHome,
  type ProjectHomes,
  buildPopoverQuotaView,
  PERMISSION_MODE_META,
  runtimeShort,
  quotaFailures,
  statusReadings,
  usageConsentRequests,
  type AttentionItem,
  type BosunDataSource,
  type Machine,
  type MachineId,
  type RuntimeLabel,
  type StatusAccount,
  type StatusReading,
  type SubtaskItem,
  type ThreadId,
  type ThreadSnapshot,
  type ThreadSummary,
  modelText,
  projectHomesOf,
} from "@bosun/client-core";
import { ReplacementQuestion } from "./ReplacementQuestion.tsx";
import { Icon } from "./Icon.tsx";
import { ThreadMenuButton, ThreadRowShell } from "./ThreadMenu.tsx";
import { MoreThreadsLoading, ThreadListState, useLoadPhase } from "./Loading.tsx";
import { useThreadActions } from "./ThreadActions.tsx";
import { SearchInput } from "./FormControls.tsx";
import { SegmentedControl } from "./Primitives.tsx";
import { RuntimeLogo, RuntimeTile, type TileStatus } from "./RuntimeLogo.tsx";
import {
  QuotaDetail,
  QuotaLine,
  StatusPopup,
  StatusText,
  useQuotaRefresh,
} from "./StatusQuotaPopover.tsx";
import { ThreadLimitMark } from "./UsageLimits.tsx";
import { UsageConsentNote } from "./UsageConsentNote.tsx";
import {
  buildSidebarGroups,
  DEFAULT_GROUP_LIMIT,
  type SidebarGroup,
  GROUP_MODE_LABEL,
  isArchivedSection,
  isSidebarGroupMode,
  isStringArray,
  groupSummaryBadges,
  shortBranchLabel,
  shownArchivedThreads,
  serverConnection,
  sidebarConnectionLabel,
  STATUS_FILTER_LABEL,
  statusDensity,
  statusFilterCounts,
  statusSlots,
  TASK_STATUS_LABEL,
  taskDisplayTitle,
  threadTaskStatus,
  threadTicket,
  type ArchivedSection,
  type SidebarGroupMode,
  type SidebarStatusFilter,
  subtasksOfThreads,
  waitingByProject,
  waitingOf,
} from "./sidebar-model.ts";
import { StatusMachines, StatusTasks, useKeepAwake } from "./StatusLists.tsx";
import { ProjectGroupEntry, projectActivity, ProjectRow } from "./ProjectNav.tsx";
import { useStoredState } from "./useStoredState.ts";
import { shortcutHint } from "../state/shortcuts.ts";
import { ActionButton } from "./kit.tsx";
import { useMachineRoster } from "../state/machine-roster.ts";

declare global {
  interface Window {
    webkit?: {
      messageHandlers?: {
        bosunWindow?: {
          postMessage: (msg: string) => void;
        };
      };
    };
  }
}

export function isMacDesktopBridge(): boolean {
  if (typeof window === "undefined") return false;
  return Boolean(window.__BOSUN_DESKTOP_BRIDGE__ || window.webkit?.messageHandlers?.bosunWindow);
}

export function handleWindowDragMouseDown(e: React.MouseEvent<HTMLElement>): void {
  if (e.button !== 0) return;
  const target = e.target as HTMLElement | null;
  if (target?.closest("button, input, textarea, select, a, [role='button'], [role='menu']")) {
    return;
  }
  window.webkit?.messageHandlers?.bosunWindow?.postMessage("startDrag");
}

export function handleWindowDragDoubleClick(e: React.MouseEvent<HTMLElement>): void {
  const target = e.target as HTMLElement | null;
  if (target?.closest("button, input, textarea, select, a, [role='button'], [role='menu']")) {
    return;
  }
  window.webkit?.messageHandlers?.bosunWindow?.postMessage("zoom");
}

function tileStatusOf(thread: ThreadSummary): TileStatus {
  if (thread.waiting.length > 0) return "waiting";
  if (thread.running) return "running";
  if (thread.unread > 0) return "new";
  return null;
}

export type SidebarGroupBy = SidebarGroupMode;
export type DesktopRoute = "threads" | "new" | "tasks" | "usage" | "settings";

// ---- Left Desktop Sidebar (`apps/client/src/ui/Sidebar.tsx`, 280px) ----

const BADGE_TONE_COLOR: Record<"warning" | "success" | "info" | "muted", string> = {
  warning: "var(--warning-fg)",
  success: "var(--success-fg)",
  info: "var(--info-fg)",
  muted: "var(--description)",
};

const TASK_STATUS_COLOR = {
  waiting: "var(--warning-fg)",
  running: "var(--success-fg)",
  review: "var(--info-fg)",
  todo: "var(--description)",
  idle: "var(--description)",
} as const;

function threadWaitingCountsText(t: ThreadSummary, subs: readonly SubtaskItem[]): string {
  const n = (k: string) => t.waiting.filter(w => w === k).length;
  const approvals = n("approval") + subs.filter(x => x.state === "waiting_approval").length;
  const questions = n("question") + subs.filter(x => x.state === "waiting_input").length;
  const parts = [
    approvals ? `${approvals} 个审批等你处理` : "",
    questions ? `${questions} 个提问等你回答` : "",
    n("plan") ? `${n("plan")} 个计划等你确认` : "",
    n("secret") ? `${n("secret")} 个密钥等你填写` : "",
    subs.filter(x => x.state === "running").length ? `${subs.filter(x => x.state === "running").length} 个子任务运行中` : "",
    subs.filter(x => x.state === "queued").length ? `${subs.filter(x => x.state === "queued").length} 个子任务排队中` : "",
  ].filter(Boolean);
  return parts.join(" · ");
}

function SidebarHoverCard({
  thread,
  machine,
  subtasks,
  anchorRect,
}: {
  thread: ThreadSummary;
  machine: Machine | undefined;
  subtasks: readonly SubtaskItem[];
  anchorRect: { top: number; right: number };
}) {
  const ticket = threadTicket(thread);
  const title = taskDisplayTitle(thread.title, ticket);
  const status = threadTaskStatus(thread, subtasks);
  const counts = threadWaitingCountsText(thread, subtasks);
  const modeLabel = PERMISSION_MODE_META[thread.location.permissionMode]?.label ?? thread.location.permissionMode;
  const top = Math.max(12, Math.min(anchorRect.top, (typeof window !== "undefined" ? window.innerHeight : 900) - 210));
  return (
    <div
      className="bosun-hover-card"
      data-testid="sidebar-hover-card"
      style={{ top, left: anchorRect.right + 8 }}
    >
      <div style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0 }}>
        {ticket && <span className="bosun-ticket-badge mono truncate">{ticket}</span>}
        <span style={{ fontSize: 14, fontWeight: 600, color: "var(--title)", minWidth: 0, flex: 1 }} className="truncate">
          {title}
        </span>
      </div>
      <div className="bosun-hover-card__row">
        <Icon name="folder" size={13} color="var(--subtitle)" className="bosun-hover-icon" />
        <span className="truncate">{thread.location.project || "无项目"}</span>
      </div>
      <div className="bosun-hover-card__row">
        <Icon name="monitor" size={13} color="var(--subtitle)" className="bosun-hover-icon" />
        <span className="truncate">
          {`${machine?.name ?? thread.location.machineName} · ${machine ? (machine.online ? "在线" : "离线") : "在线状态未知"}`}
        </span>
      </div>
      {thread.location.branch && (
        <div className="bosun-hover-card__row">
          <Icon name="branch" size={13} color="var(--subtitle)" className="bosun-hover-icon" />
          <span className="mono truncate" style={{ fontSize: 12 }}>{thread.location.branch}</span>
        </div>
      )}
      <div className="bosun-hover-card__row">
        <RuntimeLogo runtime={thread.location.runtime} size={13} />
        <span className="truncate">
          {`${thread.location.runtime}${` · ${modelText(thread.location.model)}`} · ${modeLabel}`}
        </span>
      </div>
      <div
        style={{
          fontSize: 12,
          color: counts ? "var(--warning-fg)" : status === "review" ? "var(--info-fg)" : "var(--description)",
        }}
      >
        {counts || TASK_STATUS_LABEL[status] || "没有等你处理的事"}
      </div>
    </div>
  );
}

export function DesktopSidebar({
  source,
  homes,
  activeProjectKey,
  onOpenProject,
  onNewProject,
  waitingTasksCount,
  activeRoute,
  activeThreadId,
  activeRightChildId,
  canGoBack,
  canGoForward,
  onGoBack,
  onGoForward,
  onCollapse,
  onNewThread,
  onOpenSearch,
  onSelectThread,
  onOpenSubtask,
  onNavigate,
  onOpenMachineSettings,
  onSignIn,
  signInState,
}: {
  source: BosunDataSource;
  homes: ProjectHomes;
  activeProjectKey: string | null;
  onOpenProject: (key: string) => void;
  onNewProject: () => void;
  waitingTasksCount: number;
  activeRoute: DesktopRoute;
  activeThreadId: ThreadId | null;
  activeRightChildId?: ThreadId | null;
  canGoBack: boolean;
  canGoForward: boolean;
  onGoBack: () => void;
  onGoForward: () => void;
  onCollapse: () => void;
  onNewThread: () => void;
  onOpenSearch: () => void;
  onSelectThread: (threadId: ThreadId, focusItemId?: string) => void;
  onOpenSubtask?: (parentThreadId: ThreadId, subtask: SubtaskItem) => void;
  onNavigate: (route: DesktopRoute) => void;
  onOpenMachineSettings: (machineId?: string) => void;
  /** Provided ONLY in validated Mac native local-only mode (`apps/client/src/ui/Sidebar.tsx:919-931`). */
  onSignIn?: () => void;
  /** How far a sign-in is that has not finished. */
  signInState?: string;
}) {
  const threadActions = useThreadActions();
  const [filterText, setFilterText] = useState("");
  const [statusFilter, setStatusFilter] = useState<SidebarStatusFilter>("all");
  const [groupBy, setGroupBy] = useStoredState<SidebarGroupMode>("bosun.sidebar.groupBy", "project", isSidebarGroupMode);
  const [machineFilter, setMachineFilter] = useState<string | null>(null);
  const [filterPopoverOpen, setFilterPopoverOpen] = useState(false);
  const [archivedSection, setArchivedSection] = useStoredState<ArchivedSection>("bosun.sidebar.archived", { open: false }, isArchivedSection);
  const [hiddenProjects, setHiddenProjects] = useStoredState<string[]>("bosun.sidebar.hiddenProjects.v1", [], isStringArray);
  const [hiddenSectionOpen, setHiddenSectionOpen] = useState(false);
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({});
  const [expandedGroups, setExpandedGroups] = useState<Set<string>>(() => new Set());
  const [openRowMenuId, setOpenRowMenuId] = useState<string | null>(null);
  const [hoverInfo, setHoverInfo] = useState<{ threadId: string; top: number; right: number } | null>(null);
  const hoverTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const filterBtnRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!filterPopoverOpen) return;
    const onDown = (e: MouseEvent) => {
      if (filterBtnRef.current && !filterBtnRef.current.contains(e.target as Node)) {
        setFilterPopoverOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setFilterPopoverOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [filterPopoverOpen]);

  useEffect(() => {
    return () => {
      if (hoverTimerRef.current) clearTimeout(hoverTimerRef.current);
    };
  }, []);

  const scheduleHover = (threadId: string, el: HTMLElement) => {
    if (hoverTimerRef.current) clearTimeout(hoverTimerRef.current);
    hoverTimerRef.current = setTimeout(() => {
      const rect = el.getBoundingClientRect();
      if (rect.width > 0) {
        setHoverInfo({ threadId, top: rect.top, right: rect.right });
      }
    }, 400);
  };

  const cancelHover = () => {
    if (hoverTimerRef.current) {
      clearTimeout(hoverTimerRef.current);
      hoverTimerRef.current = null;
    }
    setHoverInfo(null);
  };

  const macInset = isMacDesktopBridge();
  // An old machine that is hidden is not counted or offered. Its threads stay.
  const { active: listedMachines, all: machines, inactiveOf, replaced } = useMachineRoster(source);
  // Whatever the old enrollment was called, the list of machines says who is who.
  const machineMap = new Map(machines.map(m => [m.id, m]));
  // A filter for a machine that is not listed any more would hide the sessions of the current one.
  if (machineFilter && inactiveOf(machineFilter)) setMachineFilter(null);
  const threads = source.threads();
  const attention = source.attentionItems();
  const subtasks = source.subtasks();
  const connection = serverConnection(source);
  const usage = source.usage({ range: "7d", machineId: null, runtime: null });

  const subtasksByParent = useMemo(() => subtasksOfThreads(subtasks, threads), [subtasks, threads]);

  const onlineMachines = listedMachines.filter(isReachable).length;
  const lowQuotaWarning = usage.limits.some(
    l => !inactiveOf(l.machineId) && (l.limited || (l.kind === "percent" && l.remainingPct !== undefined && l.remainingPct <= 15)),
  );

  const activeThreads = useMemo(() => threads.filter(t => !t.archived && !t.parentThreadId && !homes.ofChat(t.id)), [threads, homes]);
  const archivedThreads = useMemo(
    () => shownArchivedThreads(threads, machines, { query: filterText, machineId: machineFilter }, replaced),
    [threads, machines, filterText, machineFilter],
  );
  const archivedTotal = useMemo(() => threads.filter(t => t.archived && !t.parentThreadId).length, [threads]);
  // An archived thread that opens shows its row, unless the section was closed over it.
  const openedArchived = activeRoute === "threads" && archivedThreads.some(t => t.id === activeThreadId) ? activeThreadId : null;
  const archivedOpen = archivedSection.open || (openedArchived !== null && openedArchived !== archivedSection.closedOver);
  const toggleArchived = () => setArchivedSection(archivedOpen ? { open: false, ...(openedArchived ? { closedOver: openedArchived } : {}) } : { open: true });

  const currentMachineId = (t: ThreadSummary) => replaced.get(t.location.machineId)?.id ?? t.location.machineId;
  const machineScopedThreads = useMemo(
    () => (machineFilter ? activeThreads.filter(t => currentMachineId(t) === machineFilter) : activeThreads),
    [activeThreads, machineFilter],
  );

  const statusCounts = useMemo(
    () => statusFilterCounts(machineScopedThreads, subtasksByParent),
    [machineScopedThreads, subtasksByParent],
  );

  const hasExtraFilters = machineFilter !== null || groupBy !== "project";
  const hasActiveFilter = Boolean(filterText.trim()) || machineFilter !== null || statusFilter !== "all";

  const groups = useMemo(
    () =>
      buildSidebarGroups({
        threads: activeThreads,
        machines,
        replaced,
        subtasksByParent,
        filter: { query: filterText, machineId: machineFilter, status: statusFilter, groupBy },
        expandedGroups,
        selectedId: activeRoute === "threads" ? activeThreadId : null,
        homes,
      }),
    [homes, activeThreads, machines, subtasksByParent, filterText, machineFilter, statusFilter, groupBy, expandedGroups, activeRoute, activeThreadId],
  );

  const hiddenProjectSet = useMemo(() => new Set(hiddenProjects), [hiddenProjects]);
  const hideProject = (key: string) =>
    setHiddenProjects(prev => (prev.includes(key) ? prev : [...prev, key]));
  const unhideProject = (key: string) =>
    setHiddenProjects(prev => prev.filter(item => item !== key));
  const isProjectHiddenInSidebar = (key: string, groupThreads: readonly ThreadSummary[] = []) => {
    if (!hiddenProjectSet.has(key)) return false;
    // Search always finds hidden projects, and an active project or selected thread stays visible.
    if (filterText.trim() || activeProjectKey === key) return false;
    if (activeRoute === "threads" && activeThreadId && groupThreads.some(t => t.id === activeThreadId)) return false;
    return true;
  };
  const visibleGroups = useMemo(
    () => groups.filter(g => !(g.kind === "project" && g.home && isProjectHiddenInSidebar(g.key, g.threads))),
    [groups, hiddenProjectSet, filterText, activeProjectKey, activeRoute, activeThreadId],
  );
  const hiddenProjectGroups = useMemo(
    () => groups.filter(g => g.kind === "project" && g.home && isProjectHiddenInSidebar(g.key, g.threads)),
    [groups, hiddenProjectSet, filterText, activeProjectKey, activeRoute, activeThreadId],
  );

  const selectedMachineName = machineFilter
    ? machineMap.get(machineFilter)?.name ?? machineFilter
    : null;
  const tasks = useMemo(() => buildWorkTasks(workTaskInput(source)), [threads, subtasks, machines, attention]);
  const waiting = waitingOf(source);
  const waitingInProject = waitingByProject(waiting, homes, source.incomingTasks?.());
  const activity = projectActivity(tasks, homes, waitingInProject);
  const projectQuery = filterText.trim().toLowerCase();
  // Machine and state filters are about sessions, so only a typed filter can match a project.
  const shownProjects =
    machineFilter !== null || statusFilter !== "all"
      ? []
      : homes.list.filter(h => h.name.toLowerCase().includes(projectQuery) && !isProjectHiddenInSidebar(h.key));
  const hiddenProjectHomes =
    machineFilter !== null || statusFilter !== "all" || filterText.trim()
      ? []
      : homes.list.filter(h => isProjectHiddenInSidebar(h.key));
  const renderProjectRow = (home: ProjectHome) => (
    <ProjectRow
      key={home.key}
      home={home}
      activity={activity.get(home.key)}
      selected={activeProjectKey === home.key}
      source={source}
      onOpen={() => onOpenProject(home.key)}
    />
  );

  const sectionTitle = groupBy === "machine" ? "机器" : null;
  const showWaitingTop = attention.length > 0 && !hasActiveFilter && groupBy !== "status";

  const toggleGroup = (k: string) =>
    setCollapsedGroups(prev => ({ ...prev, [k]: !prev[k] }));
  const toggleGroupExpanded = (k: string) =>
    setExpandedGroups(prev => {
      const next = new Set(prev);
      if (next.has(k)) next.delete(k);
      else next.add(k);
      return next;
    });

  const reconnecting = useLoadPhase(connection === "connecting" || connection === "reconnecting");
  const connectionLabel = sidebarConnectionLabel(connection, Boolean(onSignIn), reconnecting === "slow");
  const hoveredThread = hoverInfo ? threads.find(t => t.id === hoverInfo.threadId) : undefined;

  const renderGroup = (group: SidebarGroup) => {
          const collapsed = !filterText.trim() && Boolean(collapsedGroups[group.key]);
          const badges = group.kind === "status" ? [] : groupSummaryBadges(
            // The whole project or machine, unless the list shows only a part of it.
            hasActiveFilter || (group.kind === "project" && !group.home) ? group.counts : {
              ...group.counts,
              waiting: group.home ? waitingInProject.get(group.home.key) ?? 0 : waiting.filter(row => row.item.machineId === group.machineId).length,
            });
          const groupExpanded = expandedGroups.has(group.key);
          return (
            <div key={group.key} className="bosun-sidebar-group" data-testid={`thread-group:${group.key}`}>
              <div className="bosun-sidebar-group__head-row">
                <button
                  type="button"
                  aria-expanded={!collapsed}
                  data-testid={`group:${group.key}`}
                  className="bosun-sidebar-group__head"
                  onClick={() => toggleGroup(group.key)}
                >
                  <span className="bosun-sidebar-group__chev">
                    {collapsed ? <Icon name="chevron-right" size={14} /> : <Icon name="chevron-down" size={14} />}
                  </span>
                  <span className="bosun-sidebar-group__meta">
                    <span className="truncate bosun-sidebar-group__title">{group.name}</span>
                    <span className="bosun-sidebar-group__subrow">
                      {group.presence !== "none" && (
                        <span
                          className="status-dot"
                          style={{ background: group.presence === "online" ? "var(--success)" : "var(--fill-strong)" }}
                        />
                      )}
                      <span className="truncate" style={{ flex: 1 }}>{group.secondLine}</span>
                      {badges.length > 0 && (
                        <span className="bosun-sidebar-group__badges tabular" data-testid={`group-counts:${group.key}`}>
                          {badges.map(b => (
                            <span key={b.key} style={{ color: BADGE_TONE_COLOR[b.tone] }}>
                              {b.text}
                            </span>
                          ))}
                        </span>
                      )}
                    </span>
                  </span>
                </button>
                {group.kind === "project" && group.home && (
                  hiddenProjectSet.has(group.key) ? (
                    <button
                      type="button"
                      data-testid={`unhide-project:${group.key}`}
                      className="bosun-sidebar-group__hide"
                      aria-label={`在侧栏恢复显示项目 ${group.name}`}
                      title="在侧栏恢复显示"
                      onClick={e => {
                        e.stopPropagation();
                        unhideProject(group.key);
                      }}
                    >
                      <Eye size={13} strokeWidth={1.8} />
                    </button>
                  ) : (
                    <button
                      type="button"
                      data-testid={`hide-project:${group.key}`}
                      className="bosun-sidebar-group__hide"
                      aria-label={`在侧栏隐藏项目 ${group.name}`}
                      title="在侧栏隐藏（不删除目录或任务）"
                      onClick={e => {
                        e.stopPropagation();
                        hideProject(group.key);
                      }}
                    >
                      <EyeOff size={13} strokeWidth={1.8} />
                    </button>
                  )
                )}
              </div>

              {!collapsed && (
                <>
                  {group.home && (
                    <ProjectGroupEntry
                      home={group.home}
                      activity={activity.get(group.home.key)}
                      selected={activeProjectKey === group.home.key}
                      source={source}
                      onOpen={() => onOpenProject(group.home!.key)}
                    />
                  )}
                  {group.visibleThreads.map(thread => {
                    const selected = activeRoute === "threads" && activeThreadId === thread.id;
                    const ticket = threadTicket(thread);
                    const display = taskDisplayTitle(thread.title, ticket);
                    const threadSubs = subtasksByParent.get(thread.id) ?? [];
                    const childTasks = threadSubs.filter(
                      s =>
                        s.state === "running" ||
                        s.state === "waiting_approval" ||
                        s.state === "waiting_input" ||
                        s.state === "queued",
                    );
                    const taskStatus = threadTaskStatus(thread, threadSubs);
                    const statusWord =
                      group.kind === "status" || taskStatus === "idle"
                        ? null
                        : { text: TASK_STATUS_LABEL[taskStatus], color: TASK_STATUS_COLOR[taskStatus] };
                    const metaParts: string[] = [];
                    if (group.showProjectOnRows) metaParts.push(thread.location.project.trim() || "无项目");
                    if (group.showMachineOnRows) metaParts.push(machineMap.get(thread.location.machineId)?.name ?? thread.location.machineName);
                    const branch = shortBranchLabel(thread.location.branch, ticket);
                    if (branch) metaParts.push(branch);
                    const metaText = metaParts.join(" · ");
                    const detailText = [thread.pinned && "置顶", thread.archived && "已归档"]
                      .filter(Boolean)
                      .join(" · ");
                    const rowMuted = machineMap.get(thread.location.machineId)?.online === false;
                    const rowMenuOpen = openRowMenuId === thread.id;
                    const rowAriaLabel = [
                      thread.title,
                      statusWord?.text,
                      detailText || null,
                      thread.unread > 0 ? `${thread.unread} 未读` : null,
                      metaText || null,
                    ]
                      .filter(Boolean)
                      .join("，");

                    return (
                      <div key={thread.id}>
                        <ThreadRowShell
                          thread={thread}
                          className={`bosun-sidebar-thread-shell${selected ? " bosun-sidebar-thread-shell--active" : ""}${rowMenuOpen ? " bosun-sidebar-thread-shell--menu-open" : ""}`}
                          data-testid={`thread-row-shell:${thread.id}`}
                          onMouseEnter={e => scheduleHover(thread.id, e.currentTarget)}
                          onMouseLeave={cancelHover}
                          onContextMenu={cancelHover}
                        >
                          <div
                            className={`bosun-sidebar-thread${selected ? " bosun-sidebar-thread--active" : ""}`}
                            data-testid={`thread-row:${thread.id}`}
                            role="button"
                            tabIndex={0}
                            aria-label={rowAriaLabel}
                            aria-current={selected ? "page" : undefined}
                            onClick={() => {
                              cancelHover();
                              onSelectThread(thread.id);
                            }}
                            onKeyDown={e => {
                              if (e.key === "Enter" || e.key === " ") {
                                e.preventDefault();
                                cancelHover();
                                onSelectThread(thread.id);
                              }
                            }}
                          >
                            <RuntimeTile
                              runtime={thread.location.runtime}
                              status={taskStatus === "waiting" ? "waiting" : taskStatus === "running" ? "running" : tileStatusOf(thread)}
                              size={18}
                            />
                            <div className="bosun-sidebar-thread__body">
                              <div className="bosun-sidebar-thread__head">
                                {ticket && (
                                  <span
                                    className="bosun-ticket-badge mono truncate"
                                    data-testid={`ticket:${thread.id}`}
                                  >
                                    {ticket}
                                  </span>
                                )}
                                <span
                                  className="bosun-sidebar-thread__title truncate"
                                  data-testid={`thread-title:${thread.id}`}
                                  style={{
                                    fontWeight: selected ? 500 : 400,
                                    color: selected
                                      ? "var(--title)"
                                      : rowMuted
                                        ? "var(--description)"
                                        : "var(--body)",
                                  }}
                                >
                                  {display}
                                </span>
                              </div>
                              {(statusWord || thread.unread > 0 || metaText) && (
                                <div className="bosun-sidebar-thread__sub" data-testid={`thread-sub:${thread.id}`}>
                                  {statusWord && (
                                    <span
                                      className="bosun-sidebar-thread__status"
                                      style={{ color: statusWord.color }}
                                    >
                                      {statusWord.text}
                                    </span>
                                  )}
                                  {statusWord && thread.unread > 0 && (
                                    <span className="bosun-sidebar-thread__sep" aria-hidden="true">
                                      ·
                                    </span>
                                  )}
                                  {thread.unread > 0 && (
                                    <span
                                      className="bosun-sidebar-thread__unread tabular"
                                      data-testid={`thread-unread:${thread.id}`}
                                    >
                                      {thread.unread} 未读
                                    </span>
                                  )}
                                  {metaText && (
                                    <span className="bosun-sidebar-thread__meta truncate">
                                      {statusWord || thread.unread > 0 ? `· ${metaText}` : metaText}
                                    </span>
                                  )}
                                </div>
                              )}
                            </div>
                            <ThreadLimitMark thread={thread} subtasks={threadSubs} />
                            {detailText && (
                              <span
                                className="bosun-sidebar-thread__detail truncate"
                                {...(thread.pinned ? { "data-testid": `thread-pinned:${thread.id}` } : {})}
                              >
                                {detailText}
                              </span>
                            )}
                          </div>
                          <div
                            className="bosun-sidebar-thread__hover-menu"
                            data-testid={`row-actions:${thread.id}`}
                          >
                            {source.setThreadArchived && !thread.archived && (
                              <ActionButton
                                type="button"
                                data-testid={`thread-complete:${thread.id}`}
                                className="bosun-sidebar-quick-btn"
                                aria-label="完成并归档"
                                title="完成并归档"
                                onClick={e => {
                                  e.stopPropagation();
                                  return threadActions?.complete(thread.id);
                                }}
                              >
                                <Icon name="check" size={13} />
                              </ActionButton>
                            )}
                            <ThreadMenuButton
                              thread={thread}
                              triggerVariant="row"
                              controlledOpen={rowMenuOpen}
                              onOpenChange={open => {
                                setOpenRowMenuId(cur => (open ? thread.id : cur === thread.id ? null : cur));
                              }}
                            />
                          </div>
                        </ThreadRowShell>

                        {childTasks.map(sub => {
                          const subStatus: TileStatus =
                            sub.state === "waiting_approval" || sub.state === "waiting_input"
                              ? "waiting"
                              : sub.state === "running"
                                ? "running"
                                : null;
                          const subMachineLabel =
                            sub.machineId && sub.machineId !== thread.location.machineId
                              ? sub.machine
                              : undefined;
                          const subDetail = [subMachineLabel, sub.state === "queued" ? "排队中" : undefined]
                            .filter(Boolean)
                            .join(" · ");
                          const subOpenRight = Boolean(
                            activeRightChildId && sub.childThreadId && sub.childThreadId === activeRightChildId,
                          );
                          return (
                            <button
                              key={sub.id}
                              type="button"
                              data-testid={`subtask-row:${sub.id}`}
                              aria-current={subOpenRight ? "true" : undefined}
                              className={`bosun-sidebar-subtask${subOpenRight ? " bosun-sidebar-subtask--active" : ""}`}
                              onClick={() => {
                                if (onOpenSubtask) onOpenSubtask(thread.id, sub);
                                else onSelectThread(sub.childThreadId ?? thread.id);
                              }}
                            >
                              <RuntimeTile runtime={sub.runtime} status={subStatus} size={16} />
                              <span className="truncate" style={{ flex: 1, fontSize: 13 }}>{sub.title}</span>
                              {subDetail && (
                                <span className="truncate" style={{ fontSize: 11.5, color: "var(--description)", maxWidth: "40%", flexShrink: 0 }}>
                                  {subDetail}
                                </span>
                              )}
                            </button>
                          );
                        })}
                      </div>
                    );
                  })}

                  {/* Per-group folding controls (`Sidebar.tsx:440-465`) */}
                  {group.hiddenCount > 0 && (
                    <button
                      type="button"
                      data-testid={`group-more:${group.key}`}
                      className="bosun-sidebar-fold-btn"
                      onClick={() => toggleGroupExpanded(group.key)}
                    >
                      <Icon name="chevron-right" size={11} />
                      <span>还有 {group.hiddenCount} 个较早任务</span>
                    </button>
                  )}
                  {group.hiddenCount === 0 && groupExpanded && group.threads.length > DEFAULT_GROUP_LIMIT && !filterText.trim() && (
                    <button
                      type="button"
                      data-testid={`group-less:${group.key}`}
                      className="bosun-sidebar-fold-btn"
                      onClick={() => toggleGroupExpanded(group.key)}
                    >
                      <Icon name="chevron-down" size={11} />
                      <span>收起较早任务</span>
                    </button>
                  )}
                </>
              )}
            </div>
          );
  };

  return (
    <aside className="bosun-sidebar" data-testid="desktop-sidebar">
      {/* SidebarHeader (`apps/client/src/ui/WindowChrome.tsx`, h-12, exact -mx-3 -mb-1) */}
      <div
        className="bosun-sidebar-header"
        style={{ paddingLeft: macInset ? 80 : 8 }}
        onMouseDown={handleWindowDragMouseDown}
        onDoubleClick={handleWindowDragDoubleClick}
      >
        <button
          type="button"
          className="bosun-chrome-icon-btn bosun-chrome-icon-btn--active"
          aria-label={`隐藏侧边栏 ${shortcutHint("sidebar")}`}
          aria-pressed
          title={`隐藏侧边栏 (${shortcutHint("sidebar")})`}
          data-testid="sidebar-collapse-btn"
          onClick={onCollapse}
        >
          <Icon name="panel-left" size={16} />
        </button>
        <span className="bosun-sidebar-header__brand">Bosun</span>
        <div style={{ flex: 1, minWidth: 8 }} />
        <button
          type="button"
          className="bosun-chrome-icon-btn"
          aria-label="后退"
          data-testid="nav-back"
          disabled={!canGoBack}
          onClick={onGoBack}
        >
          <Icon name="chevron-left" size={15} />
        </button>
        <button
          type="button"
          className="bosun-chrome-icon-btn"
          aria-label="前进"
          data-testid="nav-forward"
          disabled={!canGoForward}
          onClick={onGoForward}
        >
          <Icon name="chevron-right" size={15} />
        </button>
      </div>

      {/* Primary Action Row (`新线程 ⌘N` + folder + `⌘K`, `Sidebar.tsx:807-841`) */}
      <div className="bosun-sidebar-actions">
        <button
          type="button"
          className="bosun-new-thread-pill"
          data-testid="new-thread-btn"
          aria-label={`新线程 ${shortcutHint("new-thread")}`}
          title={`新线程 (${shortcutHint("new-thread")})`}
          onClick={onNewThread}
        >
          <Icon name="edit" size={14} color="var(--title)" />
          <span className="truncate" style={{ flex: 1, textAlign: "left" }}>新线程</span>
          <span className="mono" style={{ fontSize: 11, color: "var(--description)", flexShrink: 0 }}>{shortcutHint("new-thread")}</span>
        </button>
        <button
          type="button"
          className="bosun-sidebar-square-btn"
          data-testid="new-project-btn"
          aria-label="新建项目"
          title="新建项目"
          onClick={onNewProject}
        >
          <Icon name="folder" size={14} />
        </button>
        <button
          type="button"
          className="bosun-sidebar-k-btn"
          aria-label={`搜索线程、消息和命令 ${shortcutHint("search")}`}
          title={`搜索线程、消息和命令 (${shortcutHint("search")})`}
          data-testid="desktop-search-btn"
          onClick={onOpenSearch}
        >
          <Icon name="search" size={12} />
          <span className="mono" style={{ fontSize: 11, fontWeight: 500 }}>{shortcutHint("search")}</span>
        </button>
      </div>

      {/* Compact Single-Input Filter Bar (`Sidebar.tsx:473-670`, only shown when threads exist or filter active) */}
      {(activeThreads.length > 0 || archivedTotal > 0 || hasActiveFilter) && (
        <div className="bosun-sidebar-filter" data-testid="sidebar-filter-bar">
          <div className="bosun-sidebar-filter__row">
            <SearchInput
              variant="compact"
              className="bosun-sidebar-filter__input-wrap"
              icon={<Icon name="filter" size={13} />}
              testId="thread-search"
              clearTestId="sidebar-filter-clear"
              clearLabel="清空筛选"
              ariaLabel="筛选任务"
              placeholder="筛选 ticket、标题、分支…"
              value={filterText}
              onChange={setFilterText}
            />
            <div ref={filterBtnRef} style={{ position: "relative" }}>
              <button
                type="button"
                data-testid="sidebar-filter-options"
                className={`bosun-sidebar-square-btn bosun-sidebar-filter-opt-btn${filterPopoverOpen || hasExtraFilters ? " bosun-sidebar-square-btn--active" : ""}`}
                aria-label={`机器与分组筛选：${selectedMachineName ?? "全部机器"}，${GROUP_MODE_LABEL[groupBy]}`}
                title="机器与分组筛选"
                aria-expanded={filterPopoverOpen}
                onClick={() => setFilterPopoverOpen(v => !v)}
                style={{ position: "relative" }}
              >
                <Icon name="sliders" size={14} />
                {hasExtraFilters && <span className="bosun-icon-corner-dot" data-testid="sidebar-filter-options-dot" />}
              </button>
              {filterPopoverOpen && (
                <div className="bosun-popover-menu" style={{ top: "calc(100% + 4px)", right: 0, width: 236, padding: 10 }}>
                  <div style={{ fontSize: 11, fontWeight: 600, color: "var(--description)", marginBottom: 6 }}>
                    分组方式
                  </div>
                  <div style={{ marginBottom: 10 }}>
                    <SegmentedControl<SidebarGroupMode>
                      role="radiogroup"
                      size="xs"
                      fullWidth
                      label="分组方式"
                      testId="sidebar-group-mode"
                      value={groupBy}
                      onChange={id => {
                        setGroupBy(id);
                        setFilterPopoverOpen(false);
                      }}
                      items={(["project", "machine", "status"] as const).map(id => ({
                        id,
                        label: GROUP_MODE_LABEL[id],
                        testId: `sidebar-group-mode:${id}`,
                      }))}
                    />
                  </div>
                  <div style={{ height: 1, background: "var(--hairline)", margin: "0 0 8px" }} />
                  <div style={{ fontSize: 11, fontWeight: 600, color: "var(--description)", marginBottom: 4 }}>
                    机器
                  </div>
                  <button
                    type="button"
                    data-testid="sidebar-machine-choice:all"
                    className={`bosun-popover-item${machineFilter === null ? " bosun-popover-item--active" : ""}`}
                    onClick={() => {
                      setMachineFilter(null);
                      setFilterPopoverOpen(false);
                    }}
                  >
                    <span style={{ flex: 1 }}>全部机器</span>
                    <span className="tabular" style={{ fontSize: 11, color: "var(--description)" }}>{activeThreads.length}</span>
                    {machineFilter === null && <Icon name="check" size={12} />}
                  </button>
                  {listedMachines.map(m => {
                    const mCount = activeThreads.filter(t => currentMachineId(t) === m.id).length;
                    return (
                      <button
                        key={m.id}
                        type="button"
                        data-testid={`sidebar-machine-choice:${m.id}`}
                        className={`bosun-popover-item${machineFilter === m.id ? " bosun-popover-item--active" : ""}`}
                        onClick={() => {
                          setMachineFilter(m.id);
                          setFilterPopoverOpen(false);
                        }}
                      >
                        <span
                          className="status-dot"
                          style={{ background: isReachable(m) ? "var(--success)" : "var(--fill-strong)" }}
                        />
                        <span className="truncate" style={{ flex: 1 }}>{m.name}</span>
                        <span className="tabular" style={{ fontSize: 11, color: "var(--description)" }}>{mCount}</span>
                        {machineFilter === m.id && <Icon name="check" size={12} />}
                      </button>
                    );
                  })}
                  {(archivedTotal > 0 || hiddenProjectHomes.length > 0) && (
                    <>
                      <div style={{ height: 1, background: "var(--hairline)", margin: "8px 0" }} />
                      {archivedTotal > 0 && (
                        <button
                          type="button"
                          role="menuitemcheckbox"
                          aria-checked={archivedOpen}
                          data-testid="sidebar-show-archived"
                          className={`bosun-popover-item${archivedOpen ? " bosun-popover-item--active" : ""}`}
                          onClick={() => {
                            toggleArchived();
                            setStatusFilter("all");
                            setFilterPopoverOpen(false);
                          }}
                        >
                          <span style={{ flex: 1 }}>显示已归档</span>
                          <span className="tabular" style={{ fontSize: 11, color: "var(--description)" }}>{archivedTotal}</span>
                          {archivedOpen && <Icon name="check" size={12} />}
                        </button>
                      )}
                      {hiddenProjectHomes.length > 0 && (
                        <button
                          type="button"
                          role="menuitemcheckbox"
                          aria-checked={hiddenSectionOpen}
                          data-testid="sidebar-show-hidden-projects"
                          className={`bosun-popover-item${hiddenSectionOpen ? " bosun-popover-item--active" : ""}`}
                          onClick={() => {
                            setHiddenSectionOpen(open => !open);
                            setFilterPopoverOpen(false);
                          }}
                        >
                          <span style={{ flex: 1 }}>显示已隐藏项目</span>
                          <span className="tabular" style={{ fontSize: 11, color: "var(--description)" }}>{hiddenProjectHomes.length}</span>
                          {hiddenSectionOpen && <Icon name="check" size={12} />}
                        </button>
                      )}
                    </>
                  )}
                </div>
              )}
            </div>
          </div>

          {/* Removable active filter chips (`Sidebar.tsx:608-636`) */}
          {hasExtraFilters && (
            <div className="bosun-sidebar-active-filters" data-testid="sidebar-active-filters">
              {selectedMachineName && (
                <button
                  type="button"
                  className="bosun-filter-chip"
                  data-testid="sidebar-active-machine-chip"
                  onClick={() => setMachineFilter(null)}
                >
                  <Icon name="monitor" size={11} />
                  <span className="truncate">{selectedMachineName}</span>
                  <Icon name="x" size={10} />
                </button>
              )}
              {groupBy !== "project" && (
                <button
                  type="button"
                  className="bosun-filter-chip"
                  data-testid="sidebar-active-group-chip"
                  onClick={() => setGroupBy("project")}
                >
                  <span>{GROUP_MODE_LABEL[groupBy]}</span>
                  <Icon name="x" size={10} />
                </button>
              )}
            </div>
          )}

          {/* 4-segment gliding capsule status rail (`Sidebar.tsx:637-667`: 全部 shrink-0, 待处理 flex-1, 运行中 flex-1, 待做 shrink-0) */}
          <SegmentedControl<SidebarStatusFilter>
            role="radiogroup"
            size="xs"
            fullWidth
            label="按状态筛选"
            testId="sidebar-status-rail"
            className="bosun-sidebar-status-seg"
            value={statusFilter}
            onChange={setStatusFilter}
            items={(["all", "attention", "running", "todo"] as const).map(id => {
              const count = statusCounts[id];
              return {
                id,
                label: STATUS_FILTER_LABEL[id],
                ...(count > 0 ? { count } : {}),
                ariaLabel: `${STATUS_FILTER_LABEL[id]}，${count} 个`,
                testId: `sidebar-status:${id}`,
                grow: id === "attention" || id === "running",
              };
            })}
          />
        </div>
      )}

      {/* Scrollable Sidebar Body */}
      <div className="bosun-sidebar-scroll" onScroll={cancelHover}>
        {/* 等你处理 · N (`Sidebar.tsx:848-873`) */}
        {showWaitingTop && (
          <div className="bosun-sidebar-section" data-testid="attention-section">
            <div
              className="bosun-sidebar-section__head bosun-sidebar-section__head--first"
              data-testid="waiting-header"
              style={{ color: "var(--warning-fg)" }}
            >
              <span>等你处理 · {waiting.length}</span>
            </div>
            {waiting.map(({ key, item, ticket, title, detail }) => (
              <button
                key={key}
                type="button"
                data-testid={`attention-item:${item.itemId}`}
                className="bosun-sidebar-row"
                onClick={() => onSelectThread(item.threadId, item.itemId)}
              >
                <RuntimeTile runtime={item.runtime} status="waiting" size={18} />
                {ticket && <span className="bosun-ticket-badge mono truncate">{ticket}</span>}
                <span className="truncate" style={{ flex: 1, minWidth: 0, fontSize: 14, color: "var(--body)" }}>
                  {title}
                </span>
                <span className="truncate" style={{ fontSize: 12, color: "var(--description)", maxWidth: "40%", flexShrink: 0 }}>
                  {detail}
                </span>
              </button>
            ))}
          </div>
        )}

        {/* Projects are the groups themselves when the list is grouped by project, and a list above it otherwise. */}
        {(groupBy === "project" || shownProjects.length > 0) && (
          <section data-testid="sidebar-projects">
            <div className={`bosun-sidebar-section__head bosun-sidebar-section__head--action${!showWaitingTop ? " bosun-sidebar-section__head--first" : ""}`}>
              <span>项目</span>
              <button
                type="button"
                data-testid="sidebar-projects-new"
                className="bosun-chrome-icon-btn bosun-sidebar-section__add"
                aria-label="新建项目"
                title="新建项目"
                onClick={onNewProject}
              >
                <Icon name="plus" size={13} />
              </button>
            </div>
            {groupBy !== "project" && shownProjects.map(renderProjectRow)}
            {groupBy === "project" && homes.list.length === 0 && !hasActiveFilter && (
              <button type="button" data-testid="sidebar-new-project-row" className="bosun-sidebar-row bosun-sidebar-new-project" onClick={onNewProject}>
                <Icon name="folder" size={14} />
                <span>新建项目</span>
              </button>
            )}
          </section>
        )}

        {/* Section Heading (`项目` / `机器`, `Sidebar.tsx:799, 875`) */}
        {sectionTitle && (
          <div className={`bosun-sidebar-section__head${!showWaitingTop && shownProjects.length === 0 ? " bosun-sidebar-section__head--first" : ""}`}>
            <span>{sectionTitle}</span>
          </div>
        )}

        {threads.length === 0 && <ThreadListState source={source} />}

        {/* Grouped Thread Tree (`Sidebar.tsx:371-469`) */}
        {visibleGroups.map(renderGroup)}
        {threads.length > 0 && <MoreThreadsLoading source={source} />}

        {hasActiveFilter && visibleGroups.length === 0 && (statusFilter !== "all" || archivedThreads.length === 0) && (groupBy === "project" || shownProjects.length === 0) && (
          <div className="bosun-sidebar-empty" data-testid="sidebar-filter-empty">
            <div style={{ fontSize: 12, color: "var(--description)" }}>没有符合当前筛选条件的任务</div>
            <button
              type="button"
              data-testid="sidebar-clear-filters"
              className="btn btn--ghost btn--sm"
              onClick={() => {
                setFilterText("");
                setMachineFilter(null);
                setStatusFilter("all");
              }}
            >
              清除筛选
            </button>
          </div>
        )}

        {/* Hidden projects collapsible section (safe, local UI hide; never removes or unregisters projects) */}
        {!filterText.trim() && statusFilter === "all" && (groupBy === "project" ? hiddenProjectGroups.length > 0 : hiddenProjectHomes.length > 0) && (
          <div className="bosun-sidebar-group" style={{ marginTop: 8 }} data-testid="hidden-projects-section">
            <button
              type="button"
              data-testid="toggle-hidden-projects"
              aria-expanded={hiddenSectionOpen}
              className="bosun-sidebar-archived-head"
              onClick={() => setHiddenSectionOpen(open => !open)}
            >
              <span>已隐藏项目 · {groupBy === "project" ? hiddenProjectGroups.length : hiddenProjectHomes.length}</span>
              {hiddenSectionOpen ? <Icon name="chevron-down" size={12} /> : <Icon name="chevron-right" size={12} />}
            </button>
            {hiddenSectionOpen &&
              (groupBy === "project" ? hiddenProjectGroups.map(g => g.home!) : hiddenProjectHomes).map(home => (
                <div key={home.key} className="bosun-sidebar-hidden-project" data-testid={`hidden-project-row:${home.key}`}>
                  <button
                    type="button"
                    className="bosun-sidebar-hidden-project__open"
                    onClick={() => onOpenProject(home.key)}
                  >
                    <Icon name="folder" size={14} />
                    <span className="truncate">{home.name}</span>
                  </button>
                  <button
                    type="button"
                    data-testid={`unhide-project:${home.key}`}
                    className="bosun-sidebar-hidden-project__restore"
                    aria-label={`在侧栏恢复显示项目 ${home.name}`}
                    title="在侧栏恢复显示"
                    onClick={() => unhideProject(home.key)}
                  >
                    <Eye size={13} strokeWidth={1.8} />
                    <span>显示</span>
                  </button>
                </div>
              ))}
          </div>
        )}

        {/* Archived collapsible section (`Sidebar.tsx:672-708`) */}
        {statusFilter === "all" && archivedThreads.length > 0 && (
          <div className="bosun-sidebar-group" style={{ marginTop: 8 }}>
            <button
              type="button"
              data-testid="toggle-archived-threads"
              aria-expanded={archivedOpen}
              className="bosun-sidebar-archived-head"
              onClick={toggleArchived}
            >
              <span>已归档 · {archivedThreads.length}</span>
              {archivedOpen ? <Icon name="chevron-down" size={12} /> : <Icon name="chevron-right" size={12} />}
            </button>
            {archivedOpen &&
              archivedThreads.map(thread => {
                const selected = activeRoute === "threads" && activeThreadId === thread.id;
                const ticket = threadTicket(thread);
                const display = taskDisplayTitle(thread.title, ticket);
                const rowMenuOpen = openRowMenuId === thread.id;
                return (
                  <ThreadRowShell
                    key={thread.id}
                    thread={thread}
                    className={`bosun-sidebar-thread-shell${selected ? " bosun-sidebar-thread-shell--active" : ""}${rowMenuOpen ? " bosun-sidebar-thread-shell--menu-open" : ""}`}
                  >
                    <div
                      role="button"
                      tabIndex={0}
                      aria-current={selected ? "page" : undefined}
                      data-testid={`thread-row:${thread.id}`}
                      className={`bosun-sidebar-thread bosun-sidebar-thread--depth0${selected ? " bosun-sidebar-thread--active" : ""}`}
                      onClick={() => onSelectThread(thread.id)}
                      onKeyDown={e => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          onSelectThread(thread.id);
                        }
                      }}
                    >
                      <RuntimeTile runtime={thread.location.runtime} status={tileStatusOf(thread)} size={18} />
                      <div className="bosun-sidebar-thread__body">
                        <div className="bosun-sidebar-thread__head">
                          {ticket && <span className="bosun-ticket-badge mono truncate">{ticket}</span>}
                          <span className="truncate" style={{ flex: 1, fontSize: 14, color: selected ? "var(--title)" : "var(--description)" }}>
                            {display}
                          </span>
                        </div>
                      </div>
                      {thread.location.project && (
                        <span className="bosun-sidebar-thread__detail truncate">{thread.location.project}</span>
                      )}
                    </div>
                    <div className="bosun-sidebar-thread__hover-menu">
                      <ThreadMenuButton
                        thread={thread}
                        triggerVariant="row"
                        controlledOpen={rowMenuOpen}
                        onOpenChange={open => {
                          setOpenRowMenuId(cur => (open ? thread.id : cur === thread.id ? null : cur));
                        }}
                      />
                    </div>
                  </ThreadRowShell>
                );
              })}
          </div>
        )}
      </div>

      {/* Native local sign-in row (`apps/client/src/ui/Sidebar.tsx:919-931`, ONLY in validated native local mode) */}
      {onSignIn && (
        <button
          type="button"
          data-testid="sidebar-sign-in"
          aria-label={signInState ?? "登录以同步到其他设备"}
          className="bosun-sidebar-signin-row"
          onClick={onSignIn}
        >
          <Icon name="users" size={13} color="var(--description)" />
          <span className="truncate" style={{ flex: 1, textAlign: "left" }}>{signInState ?? "登录以同步到其他设备"}</span>
          <Icon name="chevron-right" size={12} color="var(--helper)" />
        </button>
      )}

      {/* SidebarFooter (`h-[30px]`, no top border, aligned with right StatusBar, `Sidebar.tsx:710-751`) */}
      <ReplacementQuestion source={source} />
      <div className="bosun-sidebar-footer" data-testid="sidebar-footer">
        <span
          data-testid="sidebar-connection"
          style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 12, color: "var(--description)", minWidth: 0, paddingLeft: 8 }}
        >
          <Icon name="lock" size={12} color="var(--description)" />
          <span className="truncate">{connectionLabel}</span>
        </span>
        <div style={{ display: "inline-flex", alignItems: "center", gap: 2, flexShrink: 0 }}>
          <button
            type="button"
            data-testid="sidebar-machines-btn"
            className="bosun-chrome-icon-btn"
            aria-label={`机器与设备，${onlineMachines} 台在线，共 ${listedMachines.length} 台`}
            title={`机器与设备（${onlineMachines}/${listedMachines.length} 在线）`}
            onClick={() => {
              onOpenMachineSettings(preferredMachine(listedMachines)?.id);
            }}
          >
            <Icon name="monitor" size={14} />
          </button>
          <button
            type="button"
            className={`bosun-chrome-icon-btn${activeRoute === "tasks" ? " bosun-chrome-icon-btn--active" : ""}`}
            aria-label={waitingTasksCount ? `任务，有任务需要处理` : "任务"}
            title={waitingTasksCount ? `任务（有任务需要处理）` : "任务"}
            data-testid="sidebar-tasks-btn"
            onClick={() => onNavigate("tasks")}
            style={{ position: "relative" }}
          >
            <Icon name="list" size={14} />
            {waitingTasksCount > 0 && <span className="bosun-icon-corner-dot" data-testid="tasks-attention" />}
          </button>
          <button
            type="button"
            className={`bosun-chrome-icon-btn${activeRoute === "usage" ? " bosun-chrome-icon-btn--active" : ""}`}
            aria-label="用量"
            title="用量"
            data-testid="sidebar-usage-btn"
            onClick={() => onNavigate("usage")}
            style={{ position: "relative" }}
          >
            <Icon name="usage" size={14} />
            {lowQuotaWarning && <span className="bosun-icon-corner-dot" data-testid="usage-low" />}
          </button>
          <button
            type="button"
            className={`bosun-chrome-icon-btn${activeRoute === "settings" ? " bosun-chrome-icon-btn--active" : ""}`}
            aria-label={`设置 ${shortcutHint("settings")}`}
            title={`设置 (${shortcutHint("settings")})`}
            data-testid="sidebar-settings-btn"
            onClick={() => onNavigate("settings")}
          >
            <Icon name="settings" size={14} />
          </button>
        </div>
      </div>

      {/* Hover card tooltip (400ms delay, never shows message content, `Sidebar.tsx:122-162`) */}
      {hoveredThread && hoverInfo && !openRowMenuId && (
        <SidebarHoverCard
          thread={hoveredThread}
          machine={machineMap.get(hoveredThread.location.machineId)}
          subtasks={subtasksByParent.get(hoveredThread.id) ?? []}
          anchorRect={{ top: hoverInfo.top, right: hoverInfo.right }}
        />
      )}
    </aside>
  );
}

// ---- Desktop ChromeBar (`apps/client/src/ui/WindowChrome.tsx` + `ThreadView.tsx:109-144`, h-12, ICON-ONLY!) ----

export function DesktopTopBar({
  sidebarOpen,
  activeRoute,
  thread,
  homes,
  projectName,
  newThreadPlace,
  projectTabs,
  detailsOpen,
  terminalOpen,
  terminalHistoryOnly = false,
  splitOpen,
  canGoBack,
  canGoForward,
  onExpandSidebar,
  onGoBack,
  onGoForward,
  onOpenSearch,
  onFindInThread,
  onMove,
  onLink,
  onToggleDetails,
  onToggleTerminal,
  onToggleSplit,
  onAddSessionPane,
  onAddDesktop,
  canAddPane = false,
  canAddDesktop = false,
  usageLeft,
  usageActions,
}: {
  sidebarOpen: boolean;
  activeRoute: DesktopRoute;
  thread: ThreadSummary | null;
  /** Names the thread's project as the sidebar does. */
  homes: ProjectHomes;
  /** Set while a project page is open. */
  projectName?: string;
  /** The new-thread page is open: the project it starts in, or `null` without one. */
  newThreadPlace?: string | null;
  /** The sections of that project, shown after its name. */
  projectTabs?: React.ReactNode;
  detailsOpen: boolean;
  terminalOpen: boolean;
  /** The thread has no project: its bottom panel only lists what the agent ran. */
  terminalHistoryOnly?: boolean;
  splitOpen: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  onExpandSidebar: () => void;
  onGoBack: () => void;
  onGoForward: () => void;
  onOpenSearch: () => void;
  onFindInThread: () => void;
  onMove?: () => void;
  onLink?: () => void;
  onToggleDetails: () => void;
  onToggleTerminal: () => void;
  onToggleSplit: () => void;
  onAddSessionPane?: () => void;
  onAddDesktop?: () => void;
  canAddPane?: boolean;
  canAddDesktop?: boolean;
  usageLeft?: React.ReactNode;
  usageActions?: React.ReactNode;
}) {
  const bottomPanel = terminalHistoryOnly ? "底部面板：智能体运行过的命令" : "底部面板：终端";
  const macInset = isMacDesktopBridge();
  const routeTitle =
    activeRoute === "new"
      ? "新线程"
      : activeRoute === "tasks"
        ? "任务"
        : activeRoute === "usage"
          ? "用量"
          : activeRoute === "settings"
            ? "设置"
            : "Bosun";

  return (
    <header
      className="bosun-topbar"
      data-testid="desktop-topbar"
      style={{ paddingLeft: !sidebarOpen && macInset ? 80 : 18 }}
      onMouseDown={handleWindowDragMouseDown}
      onDoubleClick={handleWindowDragDoubleClick}
    >
      <div className="bosun-topbar__left">
        {!sidebarOpen && (
          <div style={{ display: "inline-flex", alignItems: "center", gap: 2, marginRight: 8 }}>
            <button
              type="button"
              className="bosun-chrome-icon-btn"
              aria-label="展开侧边栏"
              onClick={onExpandSidebar}
            >
              <Icon name="panel-left" size={16} />
            </button>
            <button
              type="button"
              className="bosun-chrome-icon-btn"
              aria-label="后退"
              disabled={!canGoBack}
              onClick={onGoBack}
            >
              <Icon name="chevron-left" size={15} />
            </button>
            <button
              type="button"
              className="bosun-chrome-icon-btn"
              aria-label="前进"
              disabled={!canGoForward}
              onClick={onGoForward}
            >
              <Icon name="chevron-right" size={15} />
            </button>
            <button
              type="button"
              className="bosun-chrome-icon-btn"
              aria-label="搜索"
              onClick={onOpenSearch}
            >
              <Icon name="search" size={15} />
            </button>
          </div>
        )}

        {activeRoute === "usage" && usageLeft ? (
          usageLeft
        ) : activeRoute === "threads" && thread ? (
          <div className="bosun-breadcrumb">
            <span className="bosun-breadcrumb__project">
              <Icon name="folder" size={14} color="var(--description)" />
              {!projectName && <span className="truncate">{homes.ofThread(thread.id)?.name ?? (thread.location.project || "无项目")}</span>}
            </span>
            {!projectName && <span style={{ color: "var(--helper)", flexShrink: 0 }}>/</span>}
            <ThreadMenuButton
              key={thread.id}
              thread={thread}
              triggerVariant="title"
              onFindInThread={onFindInThread}
              {...(onMove ? { onMove } : {})}
              {...(onLink ? { onLink } : {})}
            />
          </div>
        ) : newThreadPlace !== undefined ? (
          <div className="bosun-breadcrumb" data-testid="new-thread-crumb">
            {newThreadPlace && (
              <>
                <span className="bosun-breadcrumb__project">
                  <Icon name="folder" size={14} color="var(--description)" />
                  <span className="truncate">{newThreadPlace}</span>
                </span>
                <span style={{ color: "var(--helper)", flexShrink: 0 }}>/</span>
              </>
            )}
            <strong className="bosun-crumb-page">新线程</strong>
          </div>
        ) : activeRoute === "new" ? null : (
          <span data-testid="page-title" style={{ fontSize: 14, fontWeight: 600, color: "var(--title)" }}>{(activeRoute === "threads" && projectName) || routeTitle}</span>
        )}
        {activeRoute === "threads" && projectTabs}
      </div>

      {/* Right controls: UsageBar actions on Usage; ICON-ONLY thread panel toggles on other views */}
      {activeRoute === "usage" && usageActions ? (
        usageActions
      ) : activeRoute !== "usage" ? (
        <div className="bosun-topbar__right" data-testid="desktop-topbar-actions">
          {activeRoute === "threads" && thread && (
            <ThreadMenuButton
              key={thread.id}
              thread={thread}
              triggerVariant="bar"
              onFindInThread={onFindInThread}
              {...(onMove ? { onMove } : {})}
              {...(onLink ? { onLink } : {})}
            />
          )}
          {activeRoute === "threads" && onAddSessionPane && (
            <button
              type="button"
              className="bosun-chrome-icon-btn"
              aria-label="拆分会话窗格"
              title="拆分会话窗格"
              disabled={!canAddPane || !thread}
              data-testid="topbar-split-session-btn"
              onClick={onAddSessionPane}
            >
              <Columns2 size={15} strokeWidth={1.8} />
            </button>
          )}
          {activeRoute === "threads" && onAddDesktop && (
            <button
              type="button"
              className="bosun-chrome-icon-btn"
              aria-label="新建工作桌面"
              title="新建工作桌面"
              disabled={!canAddDesktop}
              data-testid="topbar-new-desktop-btn"
              onClick={onAddDesktop}
            >
              <Layers size={15} strokeWidth={1.8} />
            </button>
          )}
          <button
            type="button"
            className={`bosun-chrome-icon-btn${activeRoute === "threads" && detailsOpen ? " bosun-chrome-icon-btn--active" : ""}`}
            aria-label="线程详情"
            aria-pressed={activeRoute === "threads" && detailsOpen}
            title="线程详情"
            disabled={activeRoute !== "threads" || !thread}
            data-testid="toggle-details"
            onClick={onToggleDetails}
          >
            <Icon name="details" size={16} />
          </button>
          <button
            type="button"
            className={`bosun-chrome-icon-btn${activeRoute === "threads" && terminalOpen ? " bosun-chrome-icon-btn--active" : ""}`}
            aria-label={bottomPanel}
            aria-pressed={activeRoute === "threads" && terminalOpen}
            title={bottomPanel}
            disabled={activeRoute !== "threads" || !thread}
            data-testid="toggle-terminal"
            onClick={onToggleTerminal}
          >
            <Icon name="panel-bottom" size={16} />
          </button>
          <button
            type="button"
            className={`bosun-chrome-icon-btn${activeRoute === "threads" && splitOpen ? " bosun-chrome-icon-btn--active" : ""}`}
            aria-label="右侧面板"
            aria-pressed={activeRoute === "threads" && splitOpen}
            title="右侧面板"
            disabled={activeRoute !== "threads" || !thread}
            data-testid="toggle-split"
            onClick={onToggleSplit}
          >
            <Icon name="panel-right" size={16} />
          </button>
        </div>
      ) : null}
    </header>
  );
}

// ---- Bottom StatusBar (`apps/client/src/ui/StatusBar.tsx` + `data/status.ts`, h-8, right column only) ----

export function DesktopStatusBar({
  source,
  mainWidth,
  onJumpToAttention,
  onOpenUsage,
  onOpenTasks,
  onOpenMachineSettings,
  onOpenConnectMachine,
  onOpenThread,
  activeThreadId = null,
  fallbackAccounts,
  now: nowProvider,
}: {
  source: BosunDataSource;
  mainWidth: number;
  onJumpToAttention: (item: AttentionItem) => void;
  onOpenUsage: () => void;
  onOpenTasks: () => void;
  onOpenMachineSettings: (machineId?: string) => void;
  onOpenConnectMachine?: () => void;
  onOpenThread?: (threadId: ThreadId, itemId?: string) => void;
  /** The session on screen, whose current step the list of running work can name. */
  activeThreadId?: ThreadId | null;
  fallbackAccounts?: readonly StatusAccount[];
  now?: () => number;
}) {
  const [popover, setPopover] = useState<"quota" | "running" | "connection" | null>(null);
  const [navigating, setNavigating] = useState(false);
  const barRef = useRef<HTMLDivElement | null>(null);
  const rightRef = useRef<HTMLDivElement | null>(null);
  const moreRef = useRef<HTMLSpanElement | null>(null);
  const lastLoginsRef = useRef<ReadonlyMap<string, ReadonlySet<string>> | undefined>(undefined);
  const [measuredBarWidth, setMeasuredBarWidth] = useState<number>(0);
  const [measuredRightWidth, setMeasuredRightWidth] = useState<number>(0);
  const [measuredMoreWidth, setMeasuredMoreWidth] = useState<number>(0);
  const [measuredRows, setMeasuredRows] = useState<Map<RuntimeLabel, { label: string; width: number }>>(
    () => new Map(),
  );

  const currentTime = useCallback(() => (nowProvider ? nowProvider() : Date.now()), [nowProvider]);
  const [now, setNow] = useState<number>(() => currentTime());

  useEffect(() => {
    const timer = setInterval(() => setNow(currentTime()), 60_000);
    return () => clearInterval(timer);
  }, [currentTime]);

  useEffect(() => {
    const barEl = barRef.current;
    const rightEl = rightRef.current;
    if (!barEl) return;
    const measure = () => {
      const bw = Math.round(barEl.getBoundingClientRect().width);
      const rw = rightEl ? Math.round(rightEl.getBoundingClientRect().width) : 0;
      const mw = moreRef.current ? Math.round(moreRef.current.getBoundingClientRect().width) : 0;
      if (bw > 0) setMeasuredBarWidth(bw);
      if (rw > 0) setMeasuredRightWidth(rw);
      if (mw > 0) setMeasuredMoreWidth(mw);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(barEl);
    if (rightEl) observer.observe(rightEl);
    return () => observer.disconnect();
  }, []);

  // Reset verified-login memory if the data source changes (sign-out / account switch).
  useEffect(() => {
    lastLoginsRef.current = undefined;
  }, [source]);

  const togglePopover = useCallback((name: "quota" | "running" | "connection", open: boolean) => {
    if (open) setNavigating(false);
    setPopover(cur => (open ? name : cur === name ? null : cur));
  }, []);

  const navigateAway = useCallback(() => {
    setNavigating(true);
    setPopover(null);
  }, []);

  const { active: machines, all: knownMachines } = useMachineRoster(source);
  const threads = source.threads();
  const attention = source.attentionItems();
  const connection = source.connection();
  const server = serverConnection(source);
  const { quotaRefresh, refreshQuota } = useQuotaRefresh(source, machines, connection, currentTime);

  // Tick every second while the quota popover is open and displaying an auto-retry countdown.
  useEffect(() => {
    const t = currentTime();
    setNow(t);
    if (popover !== "quota" || quotaRefresh.nextRetryAt === null || quotaRefresh.nextRetryAt <= t) return;
    const countdown = setInterval(() => {
      const next = currentTime();
      setNow(next);
      if (quotaRefresh.nextRetryAt !== null && next >= quotaRefresh.nextRetryAt) {
        clearInterval(countdown);
      }
    }, 1_000);
    return () => clearInterval(countdown);
  }, [popover, quotaRefresh.nextRetryAt, currentTime]);

  const machineLabel = useCallback(
    (id: MachineId) => knownMachines.find(m => m.id === id)?.name ?? id,
    [knownMachines],
  );

  // Verbatim `origin/main` `statusReadings` + `buildPopoverQuotaView` pipeline.
  const usage = useMemo(() => {
    const readings = statusReadings(machines, fallbackAccounts ?? [], now, lastLoginsRef.current);
    lastLoginsRef.current = readings.logins;
    return readings;
  }, [machines, fallbackAccounts, now]);

  const popoverView = useMemo(() => {
    const recheckMachines = new Map<RuntimeLabel, MachineId[]>();
    for (const row of usage.rows) {
      const ids = usage
        .details(row.runtime)
        .filter(g => g.readings.some(r => r.recheckLogin))
        .map(g => g.machine);
      if (ids.length) recheckMachines.set(row.runtime, ids);
    }
    return buildPopoverQuotaView(machines, connection, now, {
      accounts: usage.accounts,
      recheckMachines,
      machineName: machineLabel,
    });
  }, [usage, machines, connection, now, machineLabel]);

  const consent = source.allowUsage
    ? usageConsentRequests(machines.filter(m => m.online), { machineId: null, runtime: null })
    : [];

  // Groups with numbers say it themselves.
  const failures = quotaFailures(machines, now).filter(failure => !failure.cached);

  const awake = useKeepAwake(source);
  const oldest = attention.reduce<AttentionItem | undefined>((first, item) => (first && first.ts <= item.ts ? first : item), undefined);
  // Counted like in the sidebar: one for each thread that waits or runs, together with its subtasks.
  const waiting = waitingOf(source);
  const homes = useMemo(() => projectHomesOf(source), [source, knownMachines, threads]);
  const subtasksByParent = subtasksOfThreads(source.subtasks(), threads);
  const runningTasks = threads.filter(t => !t.archived && !t.parentThreadId && !homes.ofChat(t.id)
    && threadTaskStatus(t, subtasksByParent.get(t.id) ?? []) === "running");
  // What a machine runs, each thread by itself.
  const runningThreads = threads.filter(t => t.running && !t.archived && t.waiting.length === 0 && t.badge !== "waiting_approval");
  const onlineMachines = machines.filter(m => m.online).length;

  // Exact `apps/client/src/data/status.ts` responsive density & slot calculation so left quota
  // chips and right system controls NEVER collide (including at 960x900 & 900x900 with sidebar open!).
  const effectiveWidth = measuredBarWidth > 0 ? measuredBarWidth : mainWidth;
  const density = statusDensity(effectiveWidth);
  const readingLabel = useCallback(
    (row: StatusReading) =>
      JSON.stringify([
        row.value,
        row.limited,
        row.remaining != null,
        effectiveWidth >= 360,
        effectiveWidth >= 440 && row.period,
      ]),
    [effectiveWidth],
  );
  const onReadingWidth = useCallback(
    (row: StatusReading, width: number) => {
      const label = readingLabel(row);
      setMeasuredRows(prev => {
        const saved = prev.get(row.runtime);
        if (saved?.label === label && saved.width === width) return prev;
        const next = new Map(prev);
        next.set(row.runtime, { label, width });
        return next;
      });
    },
    [readingLabel],
  );
  const showNameAndBar = effectiveWidth >= 360;
  const showPeriod = effectiveWidth >= 440;
  const estimatedReadingWidths = usage.rows.map(row => {
    const saved = measuredRows.get(row.runtime);
    if (saved && saved.label === readingLabel(row) && saved.width > 0) return saved.width;
    const short = runtimeShort(row.runtime);
    const namePx = showNameAndBar ? short.length * 6.8 + (row.remaining != null ? 44 : 6) : 0;
    const valuePx = row.limited && row.remaining == null ? 44 : Math.max(24, row.value.length * 7);
    const periodPx = showPeriod && row.period ? Math.max(20, row.period.length * 6.5 + 6) : 0;
    return Math.ceil(16 + namePx + valuePx + periodPx + 14);
  });
  const estimatedSystemWidth =
    measuredRightWidth > 0
      ? measuredRightWidth
      : density === "numbers"
        ? (server === "connected" ? 168 : 240)
        : (server === "connected" ? 280 : 350);
  const visibleSlots = statusSlots(effectiveWidth, {
    system: estimatedSystemWidth,
    readings: estimatedReadingWidths,
    more: measuredMoreWidth > 0 ? measuredMoreWidth : 36,
  });
  const visibleQuotas = usage.rows.slice(0, visibleSlots);
  const hiddenQuotaCount = Math.max(0, usage.rows.length - visibleQuotas.length);
  const moreTooltip = usage.rows
    .slice(visibleSlots)
    .map(row => `${runtimeShort(row.runtime)} · ${row.value}${row.period ? ` ${row.period}` : ""}`)
    .join("\n");
  const lost = useLoadPhase(server !== "connected" && server !== "needs_recovery");
  // Right after a sign-in the first connection is made anew, which is no trouble to tell of.
  const relayChipText =
    server === "reconnecting" || (server === "connecting" && lost === "slow")
      ? lost === "slow" ? "连不上服务器 · 正在重试" : lost === "loading" ? "正在连接…" : null
      : server === "needs_recovery"
        ? "需要恢复同步"
        : server === "offline" && lost !== "idle"
          ? "连不上服务器"
          : null;

  return (
    <footer
      ref={barRef}
      className="bosun-statusbar"
      data-testid="desktop-statusbar"
      data-density={density}
    >
      {/* Left: Verbatim `origin/main` Quota strip + `StatusPopup` (`StatusBar.tsx:698-722`) */}
      <div className="bosun-statusbar__left">
        {(usage.rows.length > 0 || popover === "quota") && (
          <StatusPopup
            open={popover === "quota"}
            navigating={navigating}
            setOpen={open => togglePopover("quota", open)}
            align="start"
            wide
            trigger={
              <button
                type="button"
                data-testid="status-quota"
                aria-label="查看运行时用量"
                aria-expanded={popover === "quota"}
                className={`bosun-status-btn bosun-status-btn--quota${popover === "quota" ? " bosun-status-btn--active" : ""}`}
                onClick={() => togglePopover("quota", popover !== "quota")}
              >
                {visibleQuotas.map((row, idx) => (
                  <React.Fragment key={row.runtime}>
                    {idx > 0 && <span className="bosun-status-sep" />}
                    <QuotaLine
                      reading={row}
                      width={effectiveWidth}
                      onWidth={onReadingWidth}
                      accounts={usage.accounts}
                      view={popoverView}
                      machines={machines}
                      machineLabel={machineLabel}
                      now={now}
                    />
                  </React.Fragment>
                ))}
                {hiddenQuotaCount > 0 && (
                  <span
                    ref={moreRef}
                    data-testid="status-quota-more"
                    title={moreTooltip}
                    className="bosun-status-more-pill"
                  >
                    <StatusText>{`+${hiddenQuotaCount}`}</StatusText>
                  </span>
                )}
              </button>
            }
          >
            <QuotaDetail
              connection={connection}
              now={now}
              view={popoverView}
              quotaRefresh={quotaRefresh}
              notes={(consent.length > 0 || failures.length > 0) && (
                <div className="bosun-usage-notes">
                  {failures.map(({ text }) => <div key={text} className="bosun-usage-note">{text}</div>)}
                  {consent.map(request => <UsageConsentNote key={request.machineId} source={source} request={request} />)}
                </div>
              )}
              onRefresh={refreshQuota}
              {...(source.refreshRuntimes
                ? { onRecheckMachine: (id: MachineId) => source.refreshRuntimes!(id) }
                : {})}
              onOpenTask={id => {
                navigateAway();
                onOpenThread?.(id);
              }}
              onOpenUsage={() => {
                navigateAway();
                onOpenUsage();
              }}
            />
          </StatusPopup>
        )}
      </div>

      <div style={{ flex: "1 1 0", minWidth: 6 }} />

      {/* Right: Running + Waiting + Connection (`apps/client/src/ui/StatusBar.tsx:721-793`) */}
      <div ref={rightRef} className="bosun-statusbar__right" style={{ position: "relative" }}>
        <StatusPopup
          open={popover === "running"}
          navigating={navigating}
          setOpen={open => togglePopover("running", open)}
          align="end"
          trigger={
            <button
              type="button"
              data-testid="status-running"
              aria-label={`运行中 ${runningTasks.length}，查看运行与等待列表`}
              className={`bosun-status-btn${popover === "running" ? " bosun-status-btn--active" : ""}`}
              aria-expanded={popover === "running"}
              onClick={() => togglePopover("running", popover !== "running")}
            >
              <Icon name="spinner" size={12} color="var(--description)" />
              <span className="tabular">
                {runningTasks.length}{density === "numbers" ? "" : " 运行中"}
              </span>
            </button>
          }
        >
          <StatusTasks
            source={source}
            now={now}
            activeThreadId={activeThreadId}
            waiting={waiting}
            running={runningTasks}
            onOpen={(id, itemId) => {
              navigateAway();
              onOpenThread?.(id, itemId);
            }}
            onOpenTasks={() => {
              navigateAway();
              onOpenTasks();
            }}
          />
        </StatusPopup>

        <button
          type="button"
          data-testid="status-waiting"
          aria-label={`等你处理 ${waiting.length}，跳到最早一项`}
          className="bosun-status-btn"
          style={{ color: waiting.length > 0 ? "var(--warning-fg)" : "var(--helper)", fontWeight: waiting.length > 0 ? 500 : 400 }}
          onClick={() => {
            if (oldest) onJumpToAttention(oldest);
          }}
        >
          <span
            className="status-dot"
            style={{ background: waiting.length > 0 ? "var(--warning)" : "var(--fill-strong)" }}
          />
          <span className="tabular">
            {waiting.length}{density === "numbers" ? "" : " 等你"}
          </span>
        </button>

        <span className="bosun-status-sep" />

        <StatusPopup
          open={popover === "connection"}
          navigating={navigating}
          setOpen={open => togglePopover("connection", open)}
          align="end"
          trigger={
            <button
              type="button"
              data-testid="status-connection"
              className={`bosun-status-btn${popover === "connection" ? " bosun-status-btn--active" : ""}`}
              aria-label={`机器在线 ${onlineMachines}/${machines.length}，${sidebarConnectionLabel(server, false, lost === "slow")}`}
              aria-expanded={popover === "connection"}
              onClick={() => togglePopover("connection", popover !== "connection")}
            >
              <Icon name="monitor" size={13} color={onlineMachines === machines.length ? "var(--description)" : "var(--warning-fg)"} />
              <span
                className="tabular"
                style={{ color: onlineMachines === machines.length ? "var(--subtitle)" : "var(--warning-fg)" }}
              >
                {onlineMachines}/{machines.length}{density === "numbers" ? "" : " 台"}
              </span>
              {relayChipText ? (
                <span className="bosun-status-relay-chip">
                  <Icon name="lock" size={11} />
                  {density !== "numbers" && <span>{relayChipText}</span>}
                </span>
              ) : server === "connected" ? (
                <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                  <Icon name="lock" size={12} color="var(--description)" />
                  <span className="status-dot" style={{ width: 5, height: 5, background: "var(--success)" }} />
                </span>
              ) : (
                <span style={{ display: "inline-flex", alignItems: "center", gap: 4, color: "var(--warning-fg)" }}>
                  <Icon name="lock" size={12} />
                  {density !== "numbers" && <span>正在连接</span>}
                </span>
              )}
            </button>
          }
        >
          <StatusMachines
            source={source}
            now={now}
            machines={machines}
            running={runningThreads}
            awake={awake}
            onOpenMachine={id => {
              navigateAway();
              onOpenMachineSettings(id);
            }}
            {...(onOpenConnectMachine
              ? {
                  onConnect: () => {
                    navigateAway();
                    onOpenConnectMachine();
                  },
                }
              : {})}
          />
        </StatusPopup>
      </div>
    </footer>
  );
}

// ---- CommandPalette (`⌘K`, `apps/client/src/ui/Search.tsx`) ----
export { CommandPalette, type CommandPaletteProps } from "./CommandPalette.tsx";
