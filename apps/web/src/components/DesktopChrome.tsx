import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Activity,
  Archive,
  ArrowLeftRight,
  ArchiveRestore,
  BarChart3,
  Check,
  CheckCheck,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Columns2,
  Copy,
  ExternalLink,
  FileCode2,
  Filter,
  Folder,
  FolderPlus,
  GitBranch,
  Info,
  Laptop,
  Link2,
  Layers,
  ListTodo,
  Lock,
  Maximize2,
  Minimize2,
  Monitor,
  MoreHorizontal,
  PanelBottom,
  PanelLeft,
  PanelRight,
  Pin,
  PinOff,
  Plus,
  Search,
  Server,
  Settings,
  SlidersHorizontal,
  SquarePen,
  Terminal,
  Users,
  X,
} from "lucide-react";
import {
  buildWorkTasks,
  workTaskInput,
  type ProjectHome,
  type ProjectHomes,
  buildPopoverQuotaView,
  formatBytes,
  formatRelativeTime,
  isThreadHandedOver,
  PERMISSION_MODE_META,
  runtimeShort,
  quotaFailures,
  statusReadings,
  threadContext,
  threadUsage,
  usageConsentRequests,
  type ArtifactItem,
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
  type ToolRunItem,
  type UnifiedFileDiff,
} from "@bosun/client-core";
import { DiffView } from "./DiffView.tsx";
import { WorkspaceChangesSection } from "./WorkspaceChanges.tsx";
import { ArtifactKindGlyph, ArtifactPreviewPane } from "./ArtifactPreviewPane.tsx";
import { SearchInput } from "./FormControls.tsx";
import { SegmentedControl, type SegmentedItem } from "./Primitives.tsx";
import { RuntimeLogo, RuntimeTile, type TileStatus } from "./RuntimeLogo.tsx";
import {
  QuotaDetail,
  QuotaLine,
  StatusPopup,
  StatusText,
  useQuotaRefresh,
} from "./StatusQuotaPopover.tsx";
import { UsageConsentNote } from "./UsageConsentNote.tsx";
import {
  buildSidebarGroups,
  DEFAULT_GROUP_LIMIT,
  type SidebarGroup,
  GROUP_MODE_LABEL,
  isSidebarGroupMode,
  groupSummaryBadges,
  shortBranchLabel,
  sidebarConnectionLabel,
  STATUS_FILTER_LABEL,
  statusDensity,
  statusFilterCounts,
  statusSlots,
  TASK_STATUS_LABEL,
  taskDisplayTitle,
  threadTaskStatus,
  threadTicket,
  type SidebarGroupMode,
  type SidebarStatusFilter,
} from "./sidebar-model.ts";
import { ProjectGroupEntry, projectActivity, ProjectRow } from "./ProjectNav.tsx";
import { useStoredState } from "./useStoredState.ts";
import { subtaskStateLabel } from "./OrchestrationMapView.tsx";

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

function formatThreadMarkdown(title: string, snapshot: ThreadSnapshot | undefined): string {
  if (!snapshot) return `# ${title}`;
  const lines: string[] = [`# ${title}`, ""];
  for (const item of snapshot.items) {
    if (item.kind === "user") {
      lines.push("## User", "", item.md, "");
    } else if (item.kind === "assistant") {
      lines.push("## Assistant", "", item.md, "");
    }
  }
  return lines.join("\n").trim();
}

// ---- ThreadMenu Popover (`apps/client/src/ui/ThreadMenu.tsx`) ----

export function ThreadMenuButton({
  thread,
  snapshot,
  triggerVariant,
  controlledOpen,
  onFindInThread,
  onTogglePin,
  onMarkRead,
  onToggleArchive,
  onMove,
  onLink,
  onOpenProjectSettings,
  onOpenChange,
}: {
  thread: ThreadSummary;
  snapshot?: ThreadSnapshot | undefined;
  triggerVariant: "title" | "bar" | "row";
  controlledOpen?: boolean;
  onFindInThread?: () => void;
  onTogglePin?: () => void;
  onMarkRead?: () => void;
  onToggleArchive?: () => void;
  onMove?: () => void;
  onLink?: () => void;
  onOpenProjectSettings?: () => void;
  onOpenChange?: (open: boolean) => void;
}) {
  const [internalOpen, setInternalOpen] = useState(false);
  const open = controlledOpen !== undefined ? controlledOpen : internalOpen;
  const setOpen = (next: boolean | ((prev: boolean) => boolean)) => {
    const resolved = typeof next === "function" ? next(open) : next;
    if (controlledOpen === undefined) setInternalOpen(resolved);
    onOpenChange?.(resolved);
  };
  const [copyOpen, setCopyOpen] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const ref = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) setCopyOpen(false);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const copyValue = (key: string, text: string) => {
    if (!text) return;
    void navigator.clipboard?.writeText(text).catch(() => {});
    setCopiedKey(key);
    setTimeout(() => {
      setCopiedKey(null);
      setOpen(false);
    }, 450);
  };

  const hasGroup1 = Boolean(onMove || onLink || onFindInThread || (onMarkRead && thread.unread > 0) || onTogglePin || (onToggleArchive && !thread.archived));

  return (
    <div ref={ref} style={{ position: "relative", minWidth: 0, display: "inline-flex" }}>
      {triggerVariant === "title" ? (
        <button
          type="button"
          data-testid="chrome-thread-title"
          className="bosun-crumb-title"
          aria-expanded={open}
          aria-haspopup="menu"
          onClick={() => setOpen(v => !v)}
        >
          <span className="truncate">{thread.title}</span>
          <ChevronDown size={14} strokeWidth={1.8} style={{ color: "var(--description)", flexShrink: 0 }} />
        </button>
      ) : (
        <button
          type="button"
          data-testid={triggerVariant === "bar" ? "chrome-thread-menu" : `row-menu:${thread.id}`}
          aria-label={`${thread.title} 的更多操作`}
          aria-expanded={open}
          aria-haspopup="menu"
          className={triggerVariant === "row" ? "bosun-sidebar-quick-btn" : "bosun-chrome-icon-btn"}
          onClick={e => {
            e.stopPropagation();
            setOpen(v => !v);
          }}
        >
          <MoreHorizontal size={triggerVariant === "row" ? 15 : 16} strokeWidth={1.8} />
        </button>
      )}

      {open && (
        <div
          role="menu"
          data-testid="thread-menu-popover"
          className="bosun-popover-menu"
          style={{
            top: "calc(100% + 4px)",
            ...(triggerVariant === "title" ? { left: 0 } : { right: 0 }),
          }}
          onClick={e => e.stopPropagation()}
        >
          {onFindInThread && (
            <button
              type="button"
              role="menuitem"
              className="bosun-popover-item"
              onClick={() => {
                setOpen(false);
                onFindInThread();
              }}
            >
              <Search size={14} strokeWidth={1.8} />
              <span style={{ flex: 1 }}>在会话中查找</span>
              <span className="mono" style={{ fontSize: 11, color: "var(--helper)" }}>⌘F</span>
            </button>
          )}
          {onMarkRead && thread.unread > 0 && (
            <button
              type="button"
              role="menuitem"
              data-testid="thread-mark-read-btn"
              className="bosun-popover-item"
              onClick={() => {
                setOpen(false);
                onMarkRead();
              }}
            >
              <CheckCheck size={14} strokeWidth={1.8} />
              <span>标为已读</span>
            </button>
          )}
          {onTogglePin && (
            <button
              type="button"
              role="menuitem"
              data-testid="thread-pin-btn"
              className="bosun-popover-item"
              onClick={() => {
                setOpen(false);
                onTogglePin();
              }}
            >
              {thread.pinned ? <PinOff size={14} strokeWidth={1.8} /> : <Pin size={14} strokeWidth={1.8} />}
              <span>{thread.pinned ? "取消置顶" : "置顶"}</span>
            </button>
          )}
          {onToggleArchive && !thread.archived && (
            <button
              type="button"
              role="menuitem"
              data-testid="thread-complete-menu-btn"
              className="bosun-popover-item"
              onClick={() => {
                setOpen(false);
                onToggleArchive();
              }}
            >
              <Check size={14} strokeWidth={1.8} />
              <span>搞定</span>
            </button>
          )}

          {onLink && (
            <button
              type="button"
              role="menuitem"
              data-testid="thread-link-btn"
              className="bosun-popover-item"
              onClick={() => {
                setOpen(false);
                onLink();
              }}
            >
              <Link2 size={14} strokeWidth={1.8} />
              <span>关联线程</span>
            </button>
          )}

          {onMove && (
            <button
              type="button"
              role="menuitem"
              data-testid="thread-move-btn"
              className="bosun-popover-item"
              onClick={() => {
                setOpen(false);
                onMove();
              }}
            >
              <ArrowLeftRight size={14} strokeWidth={1.8} />
              <span>换台机器继续</span>
            </button>
          )}

          {hasGroup1 && <div className="bosun-popover-sep" />}

          {/* Copy submenu (`apps/client/src/ui/ThreadMenu.tsx:360-379`) */}
          <button
            type="button"
            role="menuitem"
            aria-expanded={copyOpen}
            data-testid="thread-copy-submenu-btn"
            className="bosun-popover-item"
            onClick={() => setCopyOpen(v => !v)}
          >
            <Copy size={14} strokeWidth={1.8} />
            <span style={{ flex: 1 }}>复制</span>
            {copyOpen ? (
              <ChevronDown size={13} strokeWidth={1.8} style={{ color: "var(--description)" }} />
            ) : (
              <ChevronRight size={13} strokeWidth={1.8} style={{ color: "var(--description)" }} />
            )}
          </button>
          {copyOpen && (
            <div className="bosun-popover-submenu" data-testid="thread-copy-submenu">
              <button
                type="button"
                role="menuitem"
                data-testid="thread-copy-title-btn"
                className="bosun-popover-item"
                onClick={() => copyValue("title", thread.title)}
              >
                <span>{copiedKey === "title" ? "已复制标题" : "复制标题"}</span>
              </button>
              {thread.location.path && (
                <button
                  type="button"
                  role="menuitem"
                  data-testid="thread-copy-path-btn"
                  className="bosun-popover-item"
                  onClick={() => copyValue("path", thread.location.path)}
                >
                  <span>{copiedKey === "path" ? "已复制路径" : "复制工作目录"}</span>
                </button>
              )}
              <button
                type="button"
                role="menuitem"
                data-testid="thread-copy-id-btn"
                className="bosun-popover-item"
                onClick={() => copyValue("id", thread.id)}
              >
                <span>{copiedKey === "id" ? "已复制 ID" : "复制线程 ID"}</span>
              </button>
              {snapshot && (
                <button
                  type="button"
                  role="menuitem"
                  data-testid="thread-copy-md-btn"
                  className="bosun-popover-item"
                  onClick={() => copyValue("md", formatThreadMarkdown(thread.title, snapshot))}
                >
                  <span>{copiedKey === "md" ? "已复制 Markdown" : "复制对话 Markdown"}</span>
                </button>
              )}
            </div>
          )}

          {onOpenProjectSettings && (thread.location.projectId || thread.location.path) && (
            <button
              type="button"
              role="menuitem"
              data-testid="thread-project-settings-btn"
              className="bosun-popover-item"
              onClick={() => {
                setOpen(false);
                onOpenProjectSettings();
              }}
            >
              <Folder size={14} strokeWidth={1.8} />
              <span>项目设置</span>
            </button>
          )}

          {onToggleArchive && (
            <>
              <div className="bosun-popover-sep" />
              <button
                type="button"
                role="menuitem"
                data-testid="thread-archive-btn"
                className="bosun-popover-item"
                onClick={() => {
                  setOpen(false);
                  onToggleArchive();
                }}
              >
                {thread.archived ? <ArchiveRestore size={14} strokeWidth={1.8} /> : <Archive size={14} strokeWidth={1.8} />}
                <span>{thread.archived ? "取消归档" : "归档"}</span>
              </button>
            </>
          )}
        </div>
      )}
    </div>
  );
}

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
        <Folder size={13} strokeWidth={1.8} style={{ color: "var(--subtitle)", flexShrink: 0, marginTop: 2 }} />
        <span className="truncate">{thread.location.project || "无项目"}</span>
      </div>
      <div className="bosun-hover-card__row">
        <Monitor size={13} strokeWidth={1.8} style={{ color: "var(--subtitle)", flexShrink: 0, marginTop: 2 }} />
        <span className="truncate">
          {`${machine?.name ?? thread.location.machineName} · ${machine ? (machine.online ? "在线" : "离线") : "在线状态未知"}`}
        </span>
      </div>
      {thread.location.branch && (
        <div className="bosun-hover-card__row">
          <GitBranch size={13} strokeWidth={1.8} style={{ color: "var(--subtitle)", flexShrink: 0, marginTop: 2 }} />
          <span className="mono truncate" style={{ fontSize: 12 }}>{thread.location.branch}</span>
        </div>
      )}
      <div className="bosun-hover-card__row">
        <RuntimeLogo runtime={thread.location.runtime} size={13} />
        <span className="truncate">
          {`${thread.location.runtime}${thread.location.model ? ` · ${thread.location.model}` : ""} · ${modeLabel}`}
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
  onOpenProjectsSettings,
  onSignIn,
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
  onOpenProjectsSettings?: () => void;
  /** Provided ONLY in validated Mac native local-only mode (`apps/client/src/ui/Sidebar.tsx:919-931`). */
  onSignIn?: () => void;
}) {
  const [filterText, setFilterText] = useState("");
  const [statusFilter, setStatusFilter] = useState<SidebarStatusFilter>("all");
  const [groupBy, setGroupBy] = useStoredState<SidebarGroupMode>("bosun.sidebar.groupBy", "project", isSidebarGroupMode);
  const [machineFilter, setMachineFilter] = useState<string | null>(null);
  const [filterPopoverOpen, setFilterPopoverOpen] = useState(false);
  const [archivedOpen, setArchivedOpen] = useState(false);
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
  const machines = source.machines();
  const machineMap = useMemo(() => new Map(machines.map(m => [m.id, m])), [machines]);
  const threads = source.threads();
  const attention = source.attentionItems();
  const subtasks = source.subtasks();
  const connection = source.connection();
  const usage = source.usage({ range: "7d", machineId: null, runtime: null });

  const subtasksByParent = useMemo(() => {
    const map = new Map<ThreadId, SubtaskItem[]>();
    for (const s of subtasks) {
      const list = map.get(s.parentThreadId) ?? [];
      list.push(s);
      map.set(s.parentThreadId, list);
    }
    return map;
  }, [subtasks]);

  const lowQuotaWarning = usage.limits.some(
    l => l.limited || (l.kind === "percent" && l.remainingPct !== undefined && l.remainingPct <= 15),
  );
  const onlineMachines = machines.filter(m => m.online).length;

  const activeThreads = useMemo(() => threads.filter(t => !t.archived && !t.parentThreadId && !homes.ofChat(t.id)), [threads]);
  const archivedThreads = useMemo(() => threads.filter(t => t.archived && !t.parentThreadId), [threads]);
  const archivedShown = archivedOpen || (activeRoute === "threads" && archivedThreads.some(t => t.id === activeThreadId));

  const machineScopedThreads = useMemo(
    () => (machineFilter ? activeThreads.filter(t => t.location.machineId === machineFilter) : activeThreads),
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
        subtasksByParent,
        filter: { query: filterText, machineId: machineFilter, status: statusFilter, groupBy },
        expandedGroups,
        selectedId: activeRoute === "threads" ? activeThreadId : null,
        homes,
      }),
    [homes, activeThreads, machines, subtasksByParent, filterText, machineFilter, statusFilter, groupBy, expandedGroups, activeRoute, activeThreadId],
  );

  const selectedMachineName = machineFilter
    ? machineMap.get(machineFilter)?.name ?? machineFilter
    : null;
  const tasks = useMemo(() => buildWorkTasks(workTaskInput(source)), [threads, subtasks, machines, attention]);
  const activity = projectActivity(tasks, homes);
  const projectQuery = filterText.trim().toLowerCase();
  // Machine and state filters are about sessions, so only a typed filter can match a project.
  const shownProjects =
    machineFilter !== null || statusFilter !== "all"
      ? []
      : homes.list.filter(h => h.name.toLowerCase().includes(projectQuery));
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

  const connectionLabel = sidebarConnectionLabel(connection, Boolean(onSignIn));
  const hoveredThread = hoverInfo ? threads.find(t => t.id === hoverInfo.threadId) : undefined;

  const renderGroup = (group: SidebarGroup) => {
          const collapsed = !filterText.trim() && Boolean(collapsedGroups[group.key]);
          const badges = group.kind === "status" ? [] : groupSummaryBadges(group.counts);
          const groupExpanded = expandedGroups.has(group.key);
          return (
            <div key={group.key} className="bosun-sidebar-group" data-testid={`thread-group:${group.key}`}>
              <button
                type="button"
                aria-expanded={!collapsed}
                data-testid={`group:${group.key}`}
                className="bosun-sidebar-group__head"
                onClick={() => toggleGroup(group.key)}
              >
                <span className="bosun-sidebar-group__chev">
                  {collapsed ? <ChevronRight size={14} strokeWidth={1.8} /> : <ChevronDown size={14} strokeWidth={1.8} />}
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
                        <div
                          className={`bosun-sidebar-thread-shell${selected ? " bosun-sidebar-thread-shell--active" : ""}${rowMenuOpen ? " bosun-sidebar-thread-shell--menu-open" : ""}`}
                          data-testid={`thread-row-shell:${thread.id}`}
                          onMouseEnter={e => scheduleHover(thread.id, e.currentTarget)}
                          onMouseLeave={cancelHover}
                          onContextMenu={e => {
                            e.preventDefault();
                            cancelHover();
                            setOpenRowMenuId(thread.id);
                          }}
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
                              <button
                                type="button"
                                data-testid={`thread-complete:${thread.id}`}
                                className="bosun-sidebar-quick-btn"
                                aria-label="完成并归档"
                                title="完成并归档"
                                onClick={e => {
                                  e.stopPropagation();
                                  void source.setThreadArchived!(thread.id, true);
                                }}
                              >
                                <Check size={13} strokeWidth={1.8} />
                              </button>
                            )}
                            <ThreadMenuButton
                              thread={thread}
                              snapshot={source.thread(thread.id)}
                              triggerVariant="row"
                              controlledOpen={rowMenuOpen}
                              onOpenChange={open => {
                                setOpenRowMenuId(cur => (open ? thread.id : cur === thread.id ? null : cur));
                              }}
                              {...(source.setThreadPinned
                                ? { onTogglePin: () => void source.setThreadPinned!(thread.id, !thread.pinned) }
                                : {})}
                              {...(source.markThreadRead
                                ? { onMarkRead: () => void source.markThreadRead!(thread.id) }
                                : {})}
                              {...(source.setThreadArchived
                                ? { onToggleArchive: () => void source.setThreadArchived!(thread.id, !thread.archived) }
                                : {})}
                              {...(onOpenProjectsSettings ? { onOpenProjectSettings: onOpenProjectsSettings } : {})}
                            />
                          </div>
                        </div>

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
                      <ChevronRight size={11} strokeWidth={1.8} />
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
                      <ChevronDown size={11} strokeWidth={1.8} />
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
          aria-label="隐藏侧边栏 ⌘B"
          aria-pressed
          title="隐藏侧边栏 (⌘B)"
          data-testid="sidebar-collapse-btn"
          onClick={onCollapse}
        >
          <PanelLeft size={16} strokeWidth={1.8} />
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
          <ChevronLeft size={15} strokeWidth={1.8} />
        </button>
        <button
          type="button"
          className="bosun-chrome-icon-btn"
          aria-label="前进"
          data-testid="nav-forward"
          disabled={!canGoForward}
          onClick={onGoForward}
        >
          <ChevronRight size={15} strokeWidth={1.8} />
        </button>
      </div>

      {/* Primary Action Row (`新线程 ⌘N` + folder + `⌘K`, `Sidebar.tsx:807-841`) */}
      <div className="bosun-sidebar-actions">
        <button
          type="button"
          className="bosun-new-thread-pill"
          data-testid="new-thread-btn"
          aria-label="新线程 ⌘N"
          title="新线程 (⌘N)"
          onClick={onNewThread}
        >
          <SquarePen size={14} strokeWidth={1.8} style={{ color: "var(--title)", flexShrink: 0 }} />
          <span className="truncate" style={{ flex: 1, textAlign: "left" }}>新线程</span>
          <span className="mono" style={{ fontSize: 11, color: "var(--description)", flexShrink: 0 }}>⌘N</span>
        </button>
        <button
          type="button"
          className="bosun-sidebar-square-btn"
          data-testid="new-project-btn"
          aria-label="新建项目"
          title="新建项目"
          onClick={onNewProject}
        >
          <FolderPlus size={14} strokeWidth={1.8} />
        </button>
        <button
          type="button"
          className="bosun-sidebar-k-btn"
          aria-label="搜索线程、消息和命令 ⌘K"
          title="搜索线程、消息和命令 (⌘K)"
          data-testid="desktop-search-btn"
          onClick={onOpenSearch}
        >
          <Search size={12} strokeWidth={1.8} />
          <span className="mono" style={{ fontSize: 11, fontWeight: 500 }}>⌘K</span>
        </button>
      </div>

      {/* Compact Single-Input Filter Bar (`Sidebar.tsx:473-670`, only shown when threads exist or filter active) */}
      {(activeThreads.length > 0 || hasActiveFilter) && (
        <div className="bosun-sidebar-filter" data-testid="sidebar-filter-bar">
          <div className="bosun-sidebar-filter__row">
            <SearchInput
              variant="compact"
              className="bosun-sidebar-filter__input-wrap"
              icon={<Filter size={13} strokeWidth={1.8} />}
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
                <SlidersHorizontal size={14} strokeWidth={1.8} />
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
                    {machineFilter === null && <Check size={12} />}
                  </button>
                  {machines.map(m => {
                    const mCount = activeThreads.filter(t => t.location.machineId === m.id).length;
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
                          style={{ background: m.online ? "var(--success)" : "var(--fill-strong)" }}
                        />
                        <span className="truncate" style={{ flex: 1 }}>{m.name}</span>
                        <span className="tabular" style={{ fontSize: 11, color: "var(--description)" }}>{mCount}</span>
                        {machineFilter === m.id && <Check size={12} />}
                      </button>
                    );
                  })}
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
                  <Monitor size={11} strokeWidth={1.8} />
                  <span className="truncate">{selectedMachineName}</span>
                  <X size={10} strokeWidth={2} />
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
                  <X size={10} strokeWidth={2} />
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
              <span>等你处理 · {attention.length}</span>
            </div>
            {attention.map((item: AttentionItem) => {
              const parentThread = threads.find(t => t.id === item.threadId);
              const ticket = parentThread ? threadTicket(parentThread) : null;
              const display = taskDisplayTitle(item.title, ticket);
              const kindLabel =
                item.kind === "approval"
                  ? "审批"
                  : item.kind === "question"
                    ? "提问"
                    : item.kind === "plan"
                      ? "计划"
                      : item.kind === "task_request"
                        ? `来自 ${source.incomingTasks?.().find(t => t.id === item.id)?.sourceName ?? "其他机器"}`
                        : "密钥";
              const detailLabel =
                parentThread && item.machineId !== parentThread.location.machineId
                  ? `${item.machineName} · ${kindLabel}`
                  : kindLabel;
              return (
                <button
                  key={item.id}
                  type="button"
                  data-testid={`attention-item:${item.itemId}`}
                  className="bosun-sidebar-row"
                  onClick={() => onSelectThread(item.threadId, item.itemId)}
                >
                  <RuntimeTile runtime={item.runtime} status="waiting" size={18} />
                  {ticket && <span className="bosun-ticket-badge mono truncate">{ticket}</span>}
                  <span className="truncate" style={{ flex: 1, minWidth: 0, fontSize: 14, color: "var(--body)" }}>
                    {display}
                  </span>
                  <span className="truncate" style={{ fontSize: 12, color: "var(--description)", maxWidth: "40%", flexShrink: 0 }}>
                    {detailLabel}
                  </span>
                </button>
              );
            })}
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
                <Plus size={13} strokeWidth={1.8} />
              </button>
            </div>
            {groupBy !== "project" && shownProjects.map(renderProjectRow)}
            {groupBy === "project" && homes.list.length === 0 && !hasActiveFilter && (
              <button type="button" data-testid="sidebar-new-project-row" className="bosun-sidebar-row bosun-sidebar-new-project" onClick={onNewProject}>
                <FolderPlus size={14} strokeWidth={1.8} />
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

        {/* Grouped Thread Tree (`Sidebar.tsx:371-469`) */}
        {groups.map(renderGroup)}

        {hasActiveFilter && groups.length === 0 && (groupBy === "project" || shownProjects.length === 0) && (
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

        {/* Archived collapsible section (`Sidebar.tsx:672-708`) */}
        {!hasActiveFilter && archivedThreads.length > 0 && (
          <div className="bosun-sidebar-group" style={{ marginTop: 8 }}>
            <button
              type="button"
              data-testid="toggle-archived-threads"
              aria-expanded={archivedShown}
              className="bosun-sidebar-archived-head"
              onClick={() => setArchivedOpen(v => !v)}
            >
              <span>已归档 · {archivedThreads.length}</span>
              {archivedShown ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
            </button>
            {archivedShown &&
              archivedThreads.map(thread => {
                const selected = activeRoute === "threads" && activeThreadId === thread.id;
                const ticket = threadTicket(thread);
                const display = taskDisplayTitle(thread.title, ticket);
                const rowMenuOpen = openRowMenuId === thread.id;
                return (
                  <div
                    key={thread.id}
                    className={`bosun-sidebar-thread-shell${selected ? " bosun-sidebar-thread-shell--active" : ""}${rowMenuOpen ? " bosun-sidebar-thread-shell--menu-open" : ""}`}
                    onContextMenu={e => {
                      e.preventDefault();
                      setOpenRowMenuId(thread.id);
                    }}
                  >
                    <div
                      role="button"
                      tabIndex={0}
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
                        snapshot={source.thread(thread.id)}
                        triggerVariant="row"
                        controlledOpen={rowMenuOpen}
                        onOpenChange={open => {
                          setOpenRowMenuId(cur => (open ? thread.id : cur === thread.id ? null : cur));
                        }}
                        {...(source.setThreadPinned
                          ? { onTogglePin: () => void source.setThreadPinned!(thread.id, !thread.pinned) }
                          : {})}
                        {...(source.setThreadArchived
                          ? { onToggleArchive: () => void source.setThreadArchived!(thread.id, !thread.archived) }
                          : {})}
                      />
                    </div>
                  </div>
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
          aria-label="登录以同步到其他设备"
          className="bosun-sidebar-signin-row"
          onClick={onSignIn}
        >
          <Users size={13} strokeWidth={1.8} style={{ color: "var(--description)", flexShrink: 0 }} />
          <span className="truncate" style={{ flex: 1, textAlign: "left" }}>登录以同步到其他设备</span>
          <ChevronRight size={12} strokeWidth={1.8} style={{ color: "var(--helper)", flexShrink: 0 }} />
        </button>
      )}

      {/* SidebarFooter (`h-[30px]`, no top border, aligned with right StatusBar, `Sidebar.tsx:710-751`) */}
      <div className="bosun-sidebar-footer" data-testid="sidebar-footer">
        <span
          data-testid="sidebar-connection"
          style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 12, color: "var(--description)", minWidth: 0, paddingLeft: 8 }}
        >
          <Lock size={12} strokeWidth={1.8} style={{ color: "var(--description)", flexShrink: 0 }} />
          <span className="truncate">{connectionLabel}</span>
        </span>
        <div style={{ display: "inline-flex", alignItems: "center", gap: 2, flexShrink: 0 }}>
          <button
            type="button"
            data-testid="sidebar-machines-btn"
            className="bosun-chrome-icon-btn"
            aria-label={`机器与设备，${onlineMachines} 台在线，共 ${machines.length} 台`}
            title={`机器与设备（${onlineMachines}/${machines.length} 在线）`}
            onClick={() => {
              if (machines[0]) onOpenMachineSettings(machines[0].id);
              else onOpenMachineSettings();
            }}
          >
            <Monitor size={14} strokeWidth={1.8} />
          </button>
          <button
            type="button"
            className={`bosun-chrome-icon-btn${activeRoute === "tasks" ? " bosun-chrome-icon-btn--active" : ""}`}
            aria-label={waitingTasksCount ? `任务，${waitingTasksCount} 个等你处理` : "任务"}
            title={waitingTasksCount ? `任务（${waitingTasksCount} 个等你处理）` : "任务"}
            data-testid="sidebar-tasks-btn"
            onClick={() => onNavigate("tasks")}
            style={{ position: "relative" }}
          >
            <ListTodo size={14} strokeWidth={1.8} />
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
            <BarChart3 size={14} strokeWidth={1.8} />
            {lowQuotaWarning && <span className="bosun-icon-corner-dot" data-testid="usage-low" />}
          </button>
          <button
            type="button"
            className={`bosun-chrome-icon-btn${activeRoute === "settings" ? " bosun-chrome-icon-btn--active" : ""}`}
            aria-label="设置 ⌘,"
            title="设置 (⌘,)"
            data-testid="sidebar-settings-btn"
            onClick={() => onNavigate("settings")}
          >
            <Settings size={14} strokeWidth={1.8} />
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
  projectName,
  projectTabs,
  detailsOpen,
  terminalOpen,
  splitOpen,
  canGoBack,
  canGoForward,
  onExpandSidebar,
  onGoBack,
  onGoForward,
  onOpenSearch,
  onFindInThread,
  onTogglePin,
  onMarkRead,
  onToggleArchive,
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
  /** Set while a project page is open. */
  projectName?: string;
  /** The sections of that project, shown after its name. */
  projectTabs?: React.ReactNode;
  detailsOpen: boolean;
  terminalOpen: boolean;
  splitOpen: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  onExpandSidebar: () => void;
  onGoBack: () => void;
  onGoForward: () => void;
  onOpenSearch: () => void;
  onFindInThread: () => void;
  onTogglePin?: () => void;
  onMarkRead?: () => void;
  onToggleArchive?: () => void;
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
              <PanelLeft size={16} strokeWidth={1.8} />
            </button>
            <button
              type="button"
              className="bosun-chrome-icon-btn"
              aria-label="后退"
              disabled={!canGoBack}
              onClick={onGoBack}
            >
              <ChevronLeft size={15} strokeWidth={1.8} />
            </button>
            <button
              type="button"
              className="bosun-chrome-icon-btn"
              aria-label="前进"
              disabled={!canGoForward}
              onClick={onGoForward}
            >
              <ChevronRight size={15} strokeWidth={1.8} />
            </button>
            <button
              type="button"
              className="bosun-chrome-icon-btn"
              aria-label="搜索"
              onClick={onOpenSearch}
            >
              <Search size={15} strokeWidth={1.8} />
            </button>
          </div>
        )}

        {activeRoute === "usage" && usageLeft ? (
          usageLeft
        ) : activeRoute === "threads" && thread ? (
          <div className="bosun-breadcrumb">
            <span className="bosun-breadcrumb__project">
              <Folder size={14} strokeWidth={1.8} style={{ color: "var(--description)", flexShrink: 0 }} />
              {!projectName && <span className="truncate">{thread.location.project}</span>}
            </span>
            {!projectName && <span style={{ color: "var(--helper)", flexShrink: 0 }}>/</span>}
            <ThreadMenuButton
              thread={thread}
              triggerVariant="title"
              onFindInThread={onFindInThread}
              {...(onTogglePin ? { onTogglePin } : {})}
              {...(onMarkRead ? { onMarkRead } : {})}
              {...(onToggleArchive ? { onToggleArchive } : {})}
              {...(onMove ? { onMove } : {})}
              {...(onLink ? { onLink } : {})}
            />
          </div>
        ) : activeRoute === "tasks" || activeRoute === "new" ? null : (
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
              thread={thread}
              triggerVariant="bar"
              onFindInThread={onFindInThread}
              {...(onTogglePin ? { onTogglePin } : {})}
              {...(onMarkRead ? { onMarkRead } : {})}
              {...(onToggleArchive ? { onToggleArchive } : {})}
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
            <Info size={16} strokeWidth={1.8} />
          </button>
          <button
            type="button"
            className={`bosun-chrome-icon-btn${activeRoute === "threads" && terminalOpen ? " bosun-chrome-icon-btn--active" : ""}`}
            aria-label="底部面板"
            aria-pressed={activeRoute === "threads" && terminalOpen}
            title="底部面板"
            disabled={activeRoute !== "threads" || !thread}
            data-testid="toggle-terminal"
            onClick={onToggleTerminal}
          >
            <PanelBottom size={16} strokeWidth={1.8} />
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
            <PanelRight size={16} strokeWidth={1.8} />
          </button>
        </div>
      ) : null}
    </header>
  );
}

// ---- Floating DetailsPopover (`apps/client/src/ui/DetailsPanel.tsx`) ----

export function DetailsPopover({
  snapshot,
  machine,
  subtasks,
  onClose,
  onOpenMachineSettings,
  onOpenSubtask,
}: {
  snapshot: ThreadSnapshot;
  machine: Machine | null;
  subtasks: readonly SubtaskItem[];
  onClose: () => void;
  onOpenMachineSettings: (machineId?: string) => void;
  onOpenSubtask?: (parentThreadId: ThreadId, subtask: SubtaskItem) => void;
}) {
  const { summary } = snapshot;
  const context = threadContext(snapshot, machine);
  const usage = threadUsage(summary, machine);
  const pct = context ? Math.min(100, Math.round((context.used / context.size) * 100)) : 0;
  const filledCells = Math.round((pct / 100) * 40);

  return (
    <div className="bosun-details-popover" data-testid="details-popover">
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 10 }}>
        <span style={{ fontSize: 13, fontWeight: 600, color: "var(--title)" }}>线程详情</span>
        <button type="button" className="bosun-chrome-icon-btn" aria-label="关闭详情" onClick={onClose}>
          <X size={14} strokeWidth={1.8} />
        </button>
      </div>

      <div style={{ display: "flex", flexDirection: "column", gap: 10, fontSize: 12.5 }}>
        <div className="bosun-details-row">
          <span style={{ color: "var(--description)" }}>机器</span>
          <button
            type="button"
            style={{ display: "inline-flex", alignItems: "center", gap: 6, color: "var(--title)", fontWeight: 500 }}
            onClick={() => onOpenMachineSettings(summary.location.machineId)}
          >
            <span className="status-dot" style={{ background: machine?.online ? "var(--success)" : "var(--helper)" }} />
            <span>{summary.location.machineName}</span>
          </button>
        </div>
        <div className="bosun-details-row">
          <span style={{ color: "var(--description)" }}>运行时</span>
          <span style={{ display: "inline-flex", alignItems: "center", gap: 6, color: "var(--title)" }}>
            <RuntimeLogo runtime={summary.location.runtime} size={13} />
            <span>{summary.location.runtime}</span>
          </span>
        </div>
        <div className="bosun-details-row">
          <span style={{ color: "var(--description)" }}>模型</span>
          <span className="mono truncate" style={{ maxWidth: 180, color: "var(--title)" }}>
            {summary.location.model || "默认"}
          </span>
        </div>
        <div className="bosun-details-row">
          <span style={{ color: "var(--description)" }}>工作区</span>
          <span className="mono truncate" style={{ maxWidth: 180, color: "var(--subtitle)" }}>
            {summary.location.branch}
          </span>
        </div>

        {usage && (
          <div data-testid="details-usage" style={{ borderTop: "1px solid var(--hairline)", paddingTop: 10, display: "flex", flexDirection: "column", gap: 6 }}>
            {([["最近一轮", usage.turn], ["整个线程", usage.total]] as const).map(([label, value]) => (
              <div key={label} className="bosun-details-row">
                <span style={{ color: "var(--description)" }}>{label}</span>
                <span className="mono tabular" style={{ color: "var(--title)" }}>{value}</span>
              </div>
            ))}
          </div>
        )}

        {context && <div data-testid="details-context" style={{ borderTop: "1px solid var(--hairline)", paddingTop: 10 }}>
          <div style={{ display: "flex", justifyContent: "space-between", marginBottom: 6 }}>
            <span style={{ color: "var(--description)" }}>上下文窗口</span>
            <span className="mono tabular" style={{ color: "var(--title)" }}>
              {Math.round(context.used / 1000)}k / {Math.round(context.size / 1000)}k ({pct}%)
            </span>
          </div>
          <div className="bosun-context-grid" aria-label={`上下文使用率 ${pct}%`}>
            {Array.from({ length: 40 }, (_, i) => (
              <span
                key={i}
                className={`bosun-context-cell${i < filledCells ? " bosun-context-cell--used" : ""}`}
              />
            ))}
          </div>
        </div>}

        {(snapshot.changedFiles?.length ?? 0) > 0 && (
          <div style={{ borderTop: "1px solid var(--hairline)", paddingTop: 10 }}>
            <div style={{ color: "var(--description)", marginBottom: 4 }}>
              变更文件 ({snapshot.changedFiles!.length})
            </div>
            <div style={{ display: "flex", flexDirection: "column", gap: 3 }}>
              {snapshot.changedFiles!.slice(0, 6).map(f => (
                <span key={f} className="mono truncate" style={{ fontSize: 11.5, color: "var(--subtitle)" }}>
                  {f}
                </span>
              ))}
            </div>
          </div>
        )}

        {subtasks.length > 0 && (
          <div style={{ borderTop: "1px solid var(--hairline)", paddingTop: 10 }}>
            <div style={{ color: "var(--description)", marginBottom: 4 }}>
              关联子任务 ({subtasks.length})
            </div>
            <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
              {subtasks.slice(0, 4).map(sub => (
                <button
                  key={sub.id}
                  type="button"
                  data-testid={`details-subtask:${sub.id}`}
                  className="bosun-details-subtask-btn"
                  onClick={() => {
                    onClose();
                    onOpenSubtask?.(snapshot.summary.id, sub);
                  }}
                >
                  <span className="truncate" style={{ color: "var(--body)", flex: 1, textAlign: "left" }}>{sub.title}</span>
                  <span style={{ fontSize: 11, color: "var(--description)", flexShrink: 0 }}>{subtaskStateLabel(sub.state)}</span>
                </button>
              ))}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

// ---- Bottom TerminalDock (`#282c34` surface, `apps/client/src/ui/TerminalPanel.tsx`) ----

export function TerminalDock({
  snapshot,
  onClose,
}: {
  snapshot: ThreadSnapshot;
  onClose: () => void;
}) {
  const shellEntries = useMemo(() => {
    const out: { id: string; title: string; cmd: string; output?: string; exitCode?: number }[] = [];
    for (const item of snapshot.items) {
      if (item.kind === "tool_run") {
        for (const step of (item as ToolRunItem).steps) {
          if (step.kind === "shell" || step.code) {
            out.push({
              id: step.id,
              title: step.title,
              cmd: step.code ?? step.title,
              ...(step.output ? { output: step.output } : {}),
              ...(step.exitCode !== undefined ? { exitCode: step.exitCode } : {}),
            });
          }
        }
      }
    }
    return out;
  }, [snapshot.items]);

  return (
    <div className="bosun-terminal-dock" data-testid="terminal-dock">
      <div className="bosun-terminal-dock__head">
        <span style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 12, fontWeight: 500 }}>
          <Terminal size={13} strokeWidth={1.8} />
          <span>终端 · {snapshot.summary.location.machineName}</span>
          <span className="mono" style={{ opacity: 0.6 }}>{snapshot.summary.location.project}</span>
        </span>
        <button
          type="button"
          aria-label="关闭终端"
          onClick={onClose}
          style={{ color: "#9da5b4", padding: 4, display: "inline-flex" }}
        >
          <X size={14} strokeWidth={1.8} />
        </button>
      </div>
      <div className="bosun-terminal-dock__body mono">
        {shellEntries.length === 0 ? (
          <div style={{ opacity: 0.6 }}>尚无命令执行输出。</div>
        ) : (
          shellEntries.map(entry => (
            <div key={entry.id} style={{ marginBottom: 10 }}>
              <div style={{ color: "#98c379" }}>$ {entry.cmd}</div>
              {entry.output && (
                <pre style={{ margin: "3px 0 0", whiteSpace: "pre-wrap", color: "#dcdfe4", fontFamily: "inherit" }}>
                  {entry.output}
                </pre>
              )}
              {entry.exitCode !== undefined && entry.exitCode !== 0 && (
                <div style={{ color: "#e06c75", marginTop: 2 }}>exit code {entry.exitCode}</div>
              )}
            </div>
          ))
        )}
      </div>
    </div>
  );
}

// ---- Docked Right SplitPane (`apps/client/src/ui/SplitPane.tsx`) ----

export interface RightSplitChildTab {
  threadId: ThreadId;
  subtaskId: string;
  title: string;
  runtime: RuntimeLabel;
}

export interface RightSplitArtifactTab {
  artifactId: string;
  threadId: ThreadId;
  title: string;
  artifactKind: ArtifactItem["artifactKind"];
}

export function DesktopSplitPane({
  source,
  snapshot,
  subtasks,
  activeTab: controlledTab,
  onActiveTabChange,
  childTabs = [],
  artifactTabs = [],
  theme = "light",
  revealSeq,
  onCloseChildTab,
  onCloseArtifactTab,
  onOpenSubtask,
  onOpenArtifact,
  resolveArtifact,
  artifactLoadState,
  onRetryArtifactLoad,
  renderChildPane,
  onClose,
  onOpenArtifactExternal,
}: {
  /** Without it, only the edits that the thread recorded are listed. */
  source?: BosunDataSource;
  snapshot: ThreadSnapshot;
  subtasks: readonly SubtaskItem[];
  activeTab?: string;
  onActiveTabChange?: (tabId: string) => void;
  childTabs?: readonly RightSplitChildTab[];
  artifactTabs?: readonly RightSplitArtifactTab[];
  theme?: "light" | "dark";
  revealSeq?: number;
  onCloseChildTab?: (childThreadId: ThreadId) => void;
  onCloseArtifactTab?: (artifactId: string) => void;
  onOpenSubtask?: (parentThreadId: ThreadId, subtask: SubtaskItem) => void;
  onOpenArtifact?: (threadId: ThreadId, artifactId: string) => void;
  resolveArtifact?: (tab: RightSplitArtifactTab) => ArtifactItem | undefined;
  artifactLoadState?: (threadId: ThreadId, artifactId: string) => { loading: boolean; error: string | null };
  onRetryArtifactLoad?: (threadId: ThreadId, artifactId: string) => void;
  renderChildPane?: (child: RightSplitChildTab) => React.ReactNode;
  onClose: () => void;
  onOpenArtifactExternal?: (threadId: ThreadId, artifactId: string) => Promise<void> | void;
}) {
  const [uncontrolledTab, setUncontrolledTab] = useState<string>("files");
  const [expanded, setExpanded] = useState(false);

  const activeTab = controlledTab ?? uncontrolledTab;
  const setActiveTab = (next: string) => {
    if (onActiveTabChange) onActiveTabChange(next);
    else setUncontrolledTab(next);
  };

  const diffs = useMemo<UnifiedFileDiff[]>(() => {
    const byPath = new Map<string, UnifiedFileDiff>();
    for (const d of snapshot.fileDiffs ?? []) {
      if (!d.path) continue;
      byPath.delete(d.path);
      byPath.set(d.path, d);
    }
    if (byPath.size === 0) {
      for (const item of snapshot.items) {
        if (item.kind === "tool_run") {
          for (const step of item.steps) {
            if (!step.diff?.path || step.status === "failed" || step.status === "interrupted") continue;
            byPath.delete(step.diff.path);
            byPath.set(step.diff.path, step.diff);
          }
        } else if (item.kind === "approval" && item.state === "pending" && item.diffs) {
          for (const d of item.diffs) {
            if (!d.path) continue;
            byPath.delete(d.path);
            byPath.set(d.path, d);
          }
        }
      }
    }
    return [...byPath.values()];
  }, [snapshot, snapshot.fileDiffs, snapshot.changedFiles, snapshot.items]);

  const extraChangedFiles = useMemo(() => {
    const diffPaths = new Set(diffs.map(d => d.path));
    return (snapshot.changedFiles ?? []).filter(p => p && !diffPaths.has(p));
  }, [diffs, snapshot.changedFiles]);

  const canNote = !isThreadHandedOver(snapshot.summary) && !snapshot.summary.location.machineRemoved;
  const totalChangedCount = diffs.length + extraChangedFiles.length;

  const artifacts = useMemo<ArtifactItem[]>(
    () => snapshot.items.filter((i): i is ArtifactItem => i.kind === "artifact"),
    [snapshot.items],
  );

  const tabItems = useMemo<SegmentedItem<string>[]>(() => {
    const items: SegmentedItem<string>[] = [
      {
        id: "files",
        label: "文件与 Diff",
        leading: <FileCode2 size={12} strokeWidth={1.8} aria-hidden="true" />,
        ...(totalChangedCount > 0 ? { count: totalChangedCount } : {}),
        testId: "split-pane-tab:files",
      },
      {
        id: "subtasks",
        label: "子任务",
        leading: <GitBranch size={12} strokeWidth={1.8} aria-hidden="true" />,
        ...(subtasks.length > 0 ? { count: subtasks.length } : {}),
        testId: "split-pane-tab:subtasks",
      },
    ];
    if (artifacts.length > 0) {
      items.push({
        id: "artifacts",
        label: "产物",
        count: artifacts.length,
        testId: "split-pane-tab:artifacts",
      });
    }
    for (const child of childTabs) {
      const shortTitle = child.title.length > 14 ? `${child.title.slice(0, 14)}…` : child.title;
      items.push({
        id: `child:${child.threadId}`,
        label: shortTitle,
        leading: <RuntimeLogo runtime={child.runtime} size={12} />,
        testId: `split-pane-tab:child:${child.threadId}`,
      });
    }
    for (const art of artifactTabs) {
      const shortTitle = art.title.length > 14 ? `${art.title.slice(0, 14)}…` : art.title;
      items.push({
        id: `artifact:${art.artifactId}`,
        label: shortTitle,
        leading: <ArtifactKindGlyph kind={art.artifactKind} size={12} />,
        testId: `split-pane-tab:artifact:${art.artifactId}`,
      });
    }
    return items;
  }, [totalChangedCount, subtasks.length, artifacts.length, childTabs, artifactTabs]);

  const activeChild = useMemo(() => {
    if (!activeTab.startsWith("child:")) return null;
    const targetId = activeTab.slice(6);
    return childTabs.find(c => c.threadId === targetId) ?? null;
  }, [activeTab, childTabs]);

  const activeArtifactTab = useMemo(() => {
    if (!activeTab.startsWith("artifact:")) return null;
    const targetId = activeTab.slice(9);
    return artifactTabs.find(a => a.artifactId === targetId) ?? null;
  }, [activeTab, artifactTabs]);

  const effectiveTab = useMemo(() => {
    if (activeTab === "artifacts" && artifacts.length === 0) return "files";
    if (activeTab.startsWith("child:") && !activeChild) return "files";
    if (activeTab.startsWith("artifact:") && !activeArtifactTab) return "files";
    return activeTab;
  }, [activeTab, artifacts.length, activeChild, activeArtifactTab]);

  useEffect(() => {
    if (effectiveTab !== activeTab) {
      setActiveTab(effectiveTab);
    }
  }, [effectiveTab, activeTab]);

  const showingChild = Boolean(activeChild && effectiveTab === `child:${activeChild.threadId}`);
  const showingArtifact = Boolean(activeArtifactTab && effectiveTab === `artifact:${activeArtifactTab.artifactId}`);

  const resolvedActiveArtifact = useMemo(() => {
    if (!activeArtifactTab) return undefined;
    if (resolveArtifact) return resolveArtifact(activeArtifactTab);
    if (activeArtifactTab.threadId !== snapshot.summary.id) return undefined;
    return artifacts.find(a => a.id === activeArtifactTab.artifactId);
  }, [activeArtifactTab, resolveArtifact, snapshot.summary.id, artifacts]);

  return (
    <section
      className={`bosun-split-pane${showingChild ? " bosun-split-pane--child" : ""}${showingArtifact ? " bosun-split-pane--artifact" : ""}${expanded ? " bosun-split-pane--wide" : ""}`}
      data-testid="desktop-split-pane"
    >
      <div className="bosun-split-pane__head">
        <SegmentedControl<string>
          role="tablist"
          size="xs"
          scrollable
          {...(revealSeq !== undefined ? { revealKey: revealSeq } : {})}
          label="右侧分栏视图"
          testId="split-pane-tabs"
          value={effectiveTab}
          onChange={setActiveTab}
          items={tabItems}
        />
        <div style={{ display: "inline-flex", gap: 2, flexShrink: 0 }}>
          <button
            type="button"
            className="bosun-chrome-icon-btn"
            aria-label={expanded ? "还原分栏宽度" : "加宽分栏"}
            onClick={() => setExpanded(v => !v)}
          >
            {expanded ? <Minimize2 size={14} strokeWidth={1.8} /> : <Maximize2 size={14} strokeWidth={1.8} />}
          </button>
          <button
            type="button"
            className="bosun-chrome-icon-btn"
            data-testid="split-pane-close-btn"
            aria-label="关闭分栏"
            onClick={onClose}
          >
            <X size={14} strokeWidth={1.8} />
          </button>
        </div>
      </div>

      {showingChild && activeChild ? (
        <div className="bosun-split-pane__child-host" data-testid="subtask-right-pane" data-child-thread={activeChild.threadId}>
          <div className="bosun-split-breadcrumb" data-testid="subtask-right-breadcrumb">
            <div className="bosun-split-breadcrumb__trail">
              <span className="truncate bosun-split-breadcrumb__parent">{snapshot.summary.title}</span>
              <span className="bosun-split-breadcrumb__sep" aria-hidden="true">›</span>
              <RuntimeLogo runtime={activeChild.runtime} size={13} />
              <span className="truncate bosun-split-breadcrumb__child">{activeChild.title}</span>
            </div>
            {onCloseChildTab && (
              <button
                type="button"
                className="bosun-split-breadcrumb__close"
                data-testid="subtask-right-close"
                aria-label="关闭子会话并返回父会话"
                onClick={() => onCloseChildTab(activeChild.threadId)}
              >
                关闭子会话
              </button>
            )}
          </div>
          <div className="bosun-split-pane__child-thread">
            {renderChildPane ? renderChildPane(activeChild) : null}
          </div>
        </div>
      ) : showingArtifact && activeArtifactTab ? (
        <div
          className="bosun-split-pane__artifact-host"
          data-testid="artifact-right-pane"
          data-artifact-thread={activeArtifactTab.threadId}
        >
          <ArtifactPreviewPane
            item={resolvedActiveArtifact}
            fallbackTitle={activeArtifactTab.title}
            theme={theme}
            loading={artifactLoadState?.(activeArtifactTab.threadId, activeArtifactTab.artifactId).loading ?? false}
            loadError={artifactLoadState?.(activeArtifactTab.threadId, activeArtifactTab.artifactId).error ?? null}
            {...(onRetryArtifactLoad
              ? {
                  onRetryLoad: () =>
                    onRetryArtifactLoad(activeArtifactTab.threadId, activeArtifactTab.artifactId),
                }
              : {})}
            onClose={() =>
              onCloseArtifactTab ? onCloseArtifactTab(activeArtifactTab.artifactId) : onClose()
            }
            {...(onOpenArtifactExternal && resolvedActiveArtifact?.state === "active"
              ? {
                  onOpenExternal: () =>
                    onOpenArtifactExternal(activeArtifactTab.threadId, activeArtifactTab.artifactId),
                }
              : {})}
          />
        </div>
      ) : (
        <div className="bosun-split-pane__body">
          {effectiveTab === "files" && (
            totalChangedCount > 0 ? (
              <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
                {diffs.map(d => (
                  <DiffView key={d.path} diff={d} {...(canNote ? { notesFor: snapshot.summary.id } : {})} />
                ))}
                {extraChangedFiles.length > 0 && (
                  <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                    {extraChangedFiles.map(path => (
                      <div
                        key={path}
                        data-testid={`split-changed-file:${path}`}
                        className="mono"
                        style={{ fontSize: 12, padding: "6px 8px", borderRadius: 8, background: "var(--fill-weak)" }}
                      >
                        {path}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            ) : (
              <div style={{ fontSize: 13, color: "var(--description)", padding: 12 }}>
                本线程还没有用编辑工具改过文件。
              </div>
            )
          )}

          {effectiveTab === "files" && source && (
            <WorkspaceChangesSection key={snapshot.summary.id} source={source} thread={snapshot.summary} />
          )}

          {effectiveTab === "subtasks" && (
            subtasks.length === 0 ? (
              <div style={{ fontSize: 13, color: "var(--description)", padding: 12 }}>
                本线程尚无派发子任务。
              </div>
            ) : (
              <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                {subtasks.map(sub => {
                  const isOpenChild = Boolean(sub.childThreadId && childTabs.some(c => c.threadId === sub.childThreadId));
                  return (
                    <button
                      key={sub.id}
                      type="button"
                      data-testid={`split-subtask-open:${sub.id}`}
                      className={`bosun-split-subtask-row${isOpenChild ? " bosun-split-subtask-row--open" : ""}`}
                      onClick={() => onOpenSubtask?.(snapshot.summary.id, sub)}
                    >
                      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, width: "100%" }}>
                        <span style={{ display: "inline-flex", alignItems: "center", gap: 6, minWidth: 0, flex: 1 }}>
                          <RuntimeLogo runtime={sub.runtime} size={13} />
                          <span className="truncate" style={{ fontSize: 13, fontWeight: 500, color: "var(--title)" }}>
                            {sub.title}
                          </span>
                        </span>
                        <span className="badge badge--neutral">{subtaskStateLabel(sub.state)}</span>
                      </div>
                      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, width: "100%", marginTop: 4 }}>
                        <span className="truncate" style={{ fontSize: 12, color: "var(--description)" }}>
                          {sub.machine} · {sub.runtime}
                        </span>
                        <span style={{ fontSize: 11.5, color: sub.childThreadId ? "var(--info-fg)" : "var(--helper)", flexShrink: 0 }}>
                          {isOpenChild ? "已在右侧打开" : sub.childThreadId ? "打开子会话" : "暂未同步"}
                        </span>
                      </div>
                      {sub.summary && (
                        <div style={{ fontSize: 12, color: "var(--subtitle)", marginTop: 4, textAlign: "left" }}>
                          {sub.summary}
                        </div>
                      )}
                    </button>
                  );
                })}
              </div>
            )
          )}

          {effectiveTab === "artifacts" && (
            <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
              {artifacts.map(art => {
                if (art.state === "deleted") {
                  return (
                    <div
                      key={art.id}
                      data-testid={`split-artifact-deleted:${art.id}`}
                      className="bosun-split-artifact-row bosun-split-artifact-row--deleted"
                    >
                      <span className="bosun-split-artifact-row__glyph">
                        <ArtifactKindGlyph kind={art.artifactKind} size={14} />
                      </span>
                      <div className="bosun-split-artifact-row__info">
                        <div className="truncate bosun-split-artifact-row__title">{art.title}</div>
                        <div className="bosun-split-artifact-row__meta">已删除</div>
                      </div>
                    </div>
                  );
                }
                const isOpenArtifact = artifactTabs.some(t => t.artifactId === art.id);
                return (
                  <div
                    key={art.id}
                    className={`bosun-split-artifact-row${isOpenArtifact ? " bosun-split-artifact-row--open" : ""}`}
                  >
                    <button
                      type="button"
                      data-testid={`split-artifact-open:${art.id}`}
                      className="bosun-split-artifact-row__main"
                      onClick={() => onOpenArtifact?.(snapshot.summary.id, art.id)}
                    >
                      <span className="bosun-split-artifact-row__glyph">
                        <ArtifactKindGlyph kind={art.artifactKind} size={14} />
                      </span>
                      <div className="bosun-split-artifact-row__info">
                        <div className="truncate bosun-split-artifact-row__title">{art.title}</div>
                        <div className="tabular bosun-split-artifact-row__meta">
                          v{art.version} · {formatBytes(art.bytes)} · {art.artifactKind.toUpperCase()}
                        </div>
                      </div>
                      <span className="bosun-split-artifact-row__status">
                        {isOpenArtifact ? "已在右侧打开" : "预览"}
                      </span>
                    </button>
                    {onOpenArtifactExternal && (
                      <button
                        type="button"
                        data-testid={`split-artifact-external:${art.id}`}
                        className="bosun-chrome-icon-btn"
                        aria-label={`在系统浏览器打开 ${art.title}`}
                        title="在系统浏览器打开"
                        onClick={() => void onOpenArtifactExternal(snapshot.summary.id, art.id)}
                      >
                        <ExternalLink size={13} strokeWidth={1.8} />
                      </button>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}
    </section>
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
  onOpenThread?: (threadId: ThreadId) => void;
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

  useEffect(() => {
    if (popover !== "running" && popover !== "connection") return;
    const onDown = (e: MouseEvent) => {
      if (barRef.current && !barRef.current.contains(e.target as Node)) setPopover(null);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setPopover(null);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [popover]);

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

  const machines = source.machines();
  const threads = source.threads();
  const attention = source.attentionItems();
  const connection = source.connection();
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
    (id: MachineId) => machines.find(m => m.id === id)?.name ?? id,
    [machines],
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
    ? usageConsentRequests(machines.filter(m => m.online), { range: "30d", machineId: null, runtime: null })
    : [];

  // Groups with numbers say it themselves.
  const failures = quotaFailures(machines, now).filter(failure => !failure.cached);

  const runningThreads = threads.filter(t => t.running && !t.archived);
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
        ? (connection === "connected" ? 168 : 240)
        : (connection === "connected" ? 280 : 350);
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
  const relayChipText =
    connection === "reconnecting"
      ? "中继断开 · 重连中"
      : connection === "needs_recovery"
        ? "需要恢复同步"
        : connection === "offline"
          ? "中继断开"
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
        <button
          type="button"
          data-testid="status-running"
          aria-label={`运行中 ${runningThreads.length}，查看运行与等待列表`}
          className={`bosun-status-btn${popover === "running" ? " bosun-status-btn--active" : ""}`}
          onClick={() => togglePopover("running", popover !== "running")}
        >
          <Activity size={12} strokeWidth={1.8} style={{ color: "var(--description)" }} />
          <span className="tabular">
            {runningThreads.length}{density === "numbers" ? "" : " 运行中"}
          </span>
        </button>

        <button
          type="button"
          data-testid="status-waiting"
          aria-label={`等你处理 ${attention.length}，跳到最早一项`}
          className="bosun-status-btn"
          style={{ color: attention.length > 0 ? "var(--warning-fg)" : "var(--helper)", fontWeight: attention.length > 0 ? 500 : 400 }}
          onClick={() => {
            if (attention[0]) onJumpToAttention(attention[0]);
          }}
        >
          <span
            className="status-dot"
            style={{ background: attention.length > 0 ? "var(--warning)" : "var(--fill-strong)" }}
          />
          <span className="tabular">
            {attention.length}{density === "numbers" ? "" : " 等你"}
          </span>
        </button>

        <span className="bosun-status-sep" />

        <button
          type="button"
          data-testid="status-connection"
          className={`bosun-status-btn${popover === "connection" ? " bosun-status-btn--active" : ""}`}
          onClick={() => togglePopover("connection", popover !== "connection")}
        >
          <Monitor
            size={13}
            strokeWidth={1.8}
            style={{ color: onlineMachines === machines.length ? "var(--description)" : "var(--warning-fg)" }}
          />
          <span
            className="tabular"
            style={{ color: onlineMachines === machines.length ? "var(--subtitle)" : "var(--warning-fg)" }}
          >
            {onlineMachines}/{machines.length}{density === "numbers" ? "" : " 台"}
          </span>
          {relayChipText ? (
            <span className="bosun-status-relay-chip">
              <Lock size={11} strokeWidth={1.8} />
              {density !== "numbers" && <span>{relayChipText}</span>}
            </span>
          ) : connection === "connected" ? (
            <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
              <Lock size={12} strokeWidth={1.8} style={{ color: "var(--description)" }} />
              <span className="status-dot" style={{ width: 5, height: 5, background: "var(--success)" }} />
            </span>
          ) : (
            <span style={{ display: "inline-flex", alignItems: "center", gap: 4, color: "var(--warning-fg)" }}>
              <Lock size={12} strokeWidth={1.8} />
              {density !== "numbers" && <span>正在连接</span>}
            </span>
          )}
        </button>

        {popover === "running" && (
          <div className="bosun-status-popover" style={{ right: 72 }}>
            <div style={{ fontSize: 13, fontWeight: 600, color: "var(--title)", marginBottom: 6 }}>
              运行中 ({runningThreads.length})
            </div>
            {runningThreads.map(t => (
              <div key={t.id} style={{ fontSize: 12.5, padding: "4px 0", color: "var(--body)" }} className="truncate">
                {t.title} · {t.location.machineName}
              </div>
            ))}
            <button
              type="button"
              className="bosun-popover-item"
              style={{ marginTop: 6, justifyContent: "space-between" }}
              onClick={() => {
                navigateAway();
                onOpenTasks();
              }}
            >
              <span>打开任务面板</span>
              <span>→</span>
            </button>
          </div>
        )}

        {popover === "connection" && (
          <div className="bosun-status-popover" style={{ right: 0 }}>
            <div style={{ fontSize: 13, fontWeight: 600, color: "var(--title)", marginBottom: 8 }}>
              已连接机器 ({onlineMachines}/{machines.length})
            </div>
            <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
              {machines.map(m => (
                <button
                  key={m.id}
                  type="button"
                  className="bosun-popover-item"
                  onClick={() => {
                    navigateAway();
                    onOpenMachineSettings(m.id);
                  }}
                >
                  {m.os === "macOS" ? <Laptop size={13} /> : <Server size={13} />}
                  <span className="truncate" style={{ flex: 1 }}>{m.name}</span>
                  <span className="status-dot" style={{ background: m.online ? "var(--success)" : "var(--helper)" }} />
                  <span style={{ fontSize: 11, color: "var(--description)" }}>{m.online ? "在线" : m.lastSeen}</span>
                </button>
              ))}
              {onOpenConnectMachine && (
                <button
                  type="button"
                  data-testid="status-connect-machine-btn"
                  className="bosun-popover-item"
                  style={{ marginTop: machines.length > 0 ? 4 : 0 }}
                  onClick={() => {
                    navigateAway();
                    onOpenConnectMachine();
                  }}
                >
                  <Plus size={13} strokeWidth={1.8} />
                  <span>{machines.length === 0 ? "连接机器" : "连接新机器"}</span>
                </button>
              )}
            </div>
          </div>
        )}
      </div>
    </footer>
  );
}

// ---- CommandPalette (`⌘K`, `apps/client/src/ui/Search.tsx`) ----
export { CommandPalette, type CommandPaletteProps } from "./CommandPalette.tsx";
