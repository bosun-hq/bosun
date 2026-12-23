import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  Activity,
  Archive,
  ArchiveRestore,
  BarChart3,
  Check,
  CheckCheck,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Copy,
  FileCode2,
  Filter,
  Folder,
  GitBranch,
  Info,
  Laptop,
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
  RefreshCw,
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
  formatBytes,
  formatClock,
  formatRelativeTime,
  PERMISSION_MODE_META,
  runtimeCatalogs,
  type AttentionItem,
  type BosunDataSource,
  type Machine,
  type SubtaskItem,
  type ThemePreference,
  type ThreadId,
  type ThreadSnapshot,
  type ThreadSummary,
  type ToolRunItem,
  type UnifiedFileDiff,
} from "@bosun/client-core";
import { DiffView } from "./DiffView.tsx";
import { RuntimeLogo, RuntimeTile, type TileStatus } from "./RuntimeLogo.tsx";
import {
  buildSidebarGroups,
  DEFAULT_GROUP_LIMIT,
  GROUP_MODE_LABEL,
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

function seriesVarForRuntime(runtime: string): string {
  const lower = runtime.toLowerCase();
  if (lower.includes("claude")) return "var(--series-claude)";
  if (lower.includes("codex")) return "var(--series-codex)";
  if (lower.includes("antigravity") || lower === "agy") return "var(--series-agy)";
  if (lower.includes("gemini")) return "var(--series-gemini)";
  return "var(--subtitle)";
}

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

  const hasGroup1 = Boolean(onFindInThread || (onMarkRead && thread.unread > 0) || onTogglePin || (onToggleArchive && !thread.archived));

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
  activeRoute,
  activeThreadId,
  canGoBack,
  canGoForward,
  onGoBack,
  onGoForward,
  onCollapse,
  onNewThread,
  onOpenSearch,
  onSelectThread,
  onNavigate,
  onOpenMachineSettings,
  onOpenProjectsSettings,
  onSignIn,
}: {
  source: BosunDataSource;
  activeRoute: DesktopRoute;
  activeThreadId: ThreadId | null;
  canGoBack: boolean;
  canGoForward: boolean;
  onGoBack: () => void;
  onGoForward: () => void;
  onCollapse: () => void;
  onNewThread: () => void;
  onOpenSearch: () => void;
  onSelectThread: (threadId: ThreadId, focusItemId?: string) => void;
  onNavigate: (route: DesktopRoute) => void;
  onOpenMachineSettings: (machineId: string) => void;
  onOpenProjectsSettings?: () => void;
  /** Provided ONLY in validated Mac native local-only mode (`apps/client/src/ui/Sidebar.tsx:919-931`). */
  onSignIn?: () => void;
}) {
  const [filterText, setFilterText] = useState("");
  const [statusFilter, setStatusFilter] = useState<SidebarStatusFilter>("all");
  const [groupBy, setGroupBy] = useState<SidebarGroupMode>("project");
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
  const waitingSubtasks = subtasks.filter(
    s => s.state === "waiting_approval" || s.state === "waiting_input" || s.state === "failed",
  ).length;
  const onlineMachines = machines.filter(m => m.online).length;

  const activeThreads = useMemo(() => threads.filter(t => !t.archived), [threads]);
  const archivedThreads = useMemo(() => threads.filter(t => t.archived), [threads]);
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
      }),
    [activeThreads, machines, subtasksByParent, filterText, machineFilter, statusFilter, groupBy, expandedGroups, activeRoute, activeThreadId],
  );

  const selectedMachineName = machineFilter
    ? machineMap.get(machineFilter)?.name ?? machineFilter
    : null;
  const sectionTitle = groupBy === "machine" ? "机器" : groupBy === "status" ? null : "项目";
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
          onClick={() => {
            if (onOpenProjectsSettings) onOpenProjectsSettings();
            else if (machines[0]) onOpenMachineSettings(machines[0].id);
            else onNavigate("settings");
          }}
        >
          <Folder size={14} strokeWidth={1.8} />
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
            <div className="bosun-sidebar-filter__input-wrap">
              <Filter size={13} strokeWidth={1.8} style={{ color: "var(--helper)", flexShrink: 0 }} />
              <input
                type="text"
                className="bosun-sidebar-filter__input"
                data-testid="thread-search"
                aria-label="筛选任务"
                placeholder="筛选 ticket、标题、分支…"
                value={filterText}
                onChange={e => setFilterText(e.target.value)}
              />
              {filterText && (
                <button
                  type="button"
                  className="bosun-sidebar-filter__clear"
                  data-testid="sidebar-filter-clear"
                  aria-label="清空筛选"
                  onClick={() => setFilterText("")}
                >
                  <X size={11} strokeWidth={2} />
                </button>
              )}
            </div>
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
                  <div className="bosun-effort-rail" role="radiogroup" aria-label="分组方式" style={{ width: "100%", marginBottom: 10 }}>
                    {(["project", "machine", "status"] as const).map(id => (
                      <button
                        key={id}
                        type="button"
                        role="radio"
                        aria-checked={groupBy === id}
                        data-testid={`sidebar-group-mode:${id}`}
                        className={`bosun-effort-btn${groupBy === id ? " bosun-effort-btn--active" : ""}`}
                        style={{ flex: 1 }}
                        onClick={() => {
                          setGroupBy(id);
                          setFilterPopoverOpen(false);
                        }}
                      >
                        {GROUP_MODE_LABEL[id]}
                      </button>
                    ))}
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

          {/* 4-segment status rail (`Sidebar.tsx:637-667`: 全部 shrink-0, 待处理 flex-1, 运行中 flex-1, 待做 shrink-0) */}
          <div className="bosun-sidebar-status-rail" role="radiogroup" aria-label="按状态筛选">
            {(["all", "attention", "running", "todo"] as const).map(id => {
              const count = statusCounts[id];
              const active = statusFilter === id;
              const grow = id === "attention" || id === "running";
              return (
                <button
                  key={id}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  aria-label={`${STATUS_FILTER_LABEL[id]}，${count} 个`}
                  data-testid={`sidebar-status:${id}`}
                  className={`bosun-sidebar-status-tab${active ? " bosun-sidebar-status-tab--active" : ""}${grow ? " bosun-sidebar-status-tab--grow" : ""}`}
                  onClick={() => setStatusFilter(id)}
                >
                  <span className="truncate">{STATUS_FILTER_LABEL[id]}</span>
                  {count > 0 && <span className="tabular bosun-sidebar-status-tab__count">{count}</span>}
                </button>
              );
            })}
          </div>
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

        {/* Section Heading (`项目` / `机器`, `Sidebar.tsx:799, 875`) */}
        {sectionTitle && (
          <div className={`bosun-sidebar-section__head${!showWaitingTop ? " bosun-sidebar-section__head--first" : ""}`}>
            <span>{sectionTitle}</span>
          </div>
        )}

        {/* Grouped Thread Tree (`Sidebar.tsx:371-469`) */}
        {groups.map(group => {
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
                          return (
                            <button
                              key={sub.id}
                              type="button"
                              data-testid={`subtask-row:${sub.id}`}
                              className="bosun-sidebar-subtask"
                              onClick={() => onSelectThread(sub.childThreadId ?? thread.id)}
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
        })}

        {hasActiveFilter && groups.length === 0 && (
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
              else onNavigate("settings");
            }}
          >
            <Monitor size={14} strokeWidth={1.8} />
          </button>
          <button
            type="button"
            className={`bosun-chrome-icon-btn${activeRoute === "tasks" ? " bosun-chrome-icon-btn--active" : ""}`}
            aria-label={waitingSubtasks ? `任务，${waitingSubtasks} 个等你处理` : "任务"}
            title={waitingSubtasks ? `任务（${waitingSubtasks} 个等你处理）` : "任务"}
            data-testid="sidebar-tasks-btn"
            onClick={() => onNavigate("tasks")}
            style={{ position: "relative" }}
          >
            <ListTodo size={14} strokeWidth={1.8} />
            {waitingSubtasks > 0 && <span className="bosun-icon-corner-dot" data-testid="tasks-attention" />}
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
  onToggleDetails,
  onToggleTerminal,
  onToggleSplit,
  usageLeft,
  usageActions,
}: {
  sidebarOpen: boolean;
  activeRoute: DesktopRoute;
  thread: ThreadSummary | null;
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
  onToggleDetails: () => void;
  onToggleTerminal: () => void;
  onToggleSplit: () => void;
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
              <span className="truncate">{thread.location.project}</span>
            </span>
            <span style={{ color: "var(--helper)", flexShrink: 0 }}>/</span>
            <ThreadMenuButton
              thread={thread}
              triggerVariant="title"
              onFindInThread={onFindInThread}
              {...(onTogglePin ? { onTogglePin } : {})}
              {...(onMarkRead ? { onMarkRead } : {})}
              {...(onToggleArchive ? { onToggleArchive } : {})}
            />
          </div>
        ) : (
          <span data-testid="page-title" style={{ fontSize: 14, fontWeight: 600, color: "var(--title)" }}>{routeTitle}</span>
        )}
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
            />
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
}: {
  snapshot: ThreadSnapshot;
  machine: Machine | null;
  subtasks: readonly SubtaskItem[];
  onClose: () => void;
  onOpenMachineSettings: (machineId: string) => void;
}) {
  const { summary } = snapshot;
  const used = snapshot.contextUsedTokens ?? 0;
  const limit = snapshot.contextLimitTokens ?? 200_000;
  const pct = limit > 0 ? Math.min(100, Math.round((used / limit) * 100)) : 0;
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

        <div style={{ borderTop: "1px solid var(--hairline)", paddingTop: 10 }}>
          <div style={{ display: "flex", justifyContent: "space-between", marginBottom: 6 }}>
            <span style={{ color: "var(--description)" }}>上下文窗口</span>
            <span className="mono tabular" style={{ color: "var(--title)" }}>
              {Math.round(used / 1000)}k / {Math.round(limit / 1000)}k ({pct}%)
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
        </div>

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
                <div key={sub.id} style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
                  <span className="truncate" style={{ color: "var(--body)" }}>{sub.title}</span>
                  <span style={{ fontSize: 11, color: "var(--description)", flexShrink: 0 }}>{sub.state}</span>
                </div>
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

export function DesktopSplitPane({
  snapshot,
  subtasks,
  onClose,
  onOpenArtifactExternal,
}: {
  snapshot: ThreadSnapshot;
  subtasks: readonly SubtaskItem[];
  onClose: () => void;
  onOpenArtifactExternal?: (artifactId: string) => void;
}) {
  const [activeTab, setActiveTab] = useState<"files" | "subtasks" | "artifacts">("files");
  const [expanded, setExpanded] = useState(false);

  const diffs = useMemo<UnifiedFileDiff[]>(() => {
    const out: UnifiedFileDiff[] = [...(snapshot.fileDiffs ?? [])];
    const seen = new Set(out.map(d => d.path));
    for (const item of snapshot.items) {
      if (item.kind === "approval" && item.diffs) {
        for (const d of item.diffs) {
          if (!seen.has(d.path)) {
            seen.add(d.path);
            out.push(d);
          }
        }
      } else if (item.kind === "tool_run") {
        for (const step of item.steps) {
          if (step.diff && !seen.has(step.diff.path)) {
            seen.add(step.diff.path);
            out.push(step.diff);
          }
        }
      }
    }
    return out;
  }, [snapshot]);

  const artifacts = useMemo(
    () => snapshot.items.filter(i => i.kind === "artifact"),
    [snapshot.items],
  );

  return (
    <section
      className={`bosun-split-pane${expanded ? " bosun-split-pane--wide" : ""}`}
      data-testid="desktop-split-pane"
    >
      <div className="bosun-split-pane__head">
        <div className="bosun-split-pane__tabs" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "files"}
            className={`bosun-split-tab${activeTab === "files" ? " bosun-split-tab--active" : ""}`}
            onClick={() => setActiveTab("files")}
          >
            <FileCode2 size={13} strokeWidth={1.8} />
            <span>文件与 Diff</span>
            {diffs.length > 0 && <span className="tabular" style={{ opacity: 0.7 }}>{diffs.length}</span>}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "subtasks"}
            className={`bosun-split-tab${activeTab === "subtasks" ? " bosun-split-tab--active" : ""}`}
            onClick={() => setActiveTab("subtasks")}
          >
            <GitBranch size={13} strokeWidth={1.8} />
            <span>子任务</span>
            {subtasks.length > 0 && <span className="tabular" style={{ opacity: 0.7 }}>{subtasks.length}</span>}
          </button>
          {artifacts.length > 0 && (
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "artifacts"}
              className={`bosun-split-tab${activeTab === "artifacts" ? " bosun-split-tab--active" : ""}`}
              onClick={() => setActiveTab("artifacts")}
            >
              <span>产物</span>
              <span className="tabular" style={{ opacity: 0.7 }}>{artifacts.length}</span>
            </button>
          )}
        </div>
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
            aria-label="关闭分栏"
            onClick={onClose}
          >
            <X size={14} strokeWidth={1.8} />
          </button>
        </div>
      </div>

      <div className="bosun-split-pane__body">
        {activeTab === "files" && (
          diffs.length > 0 ? (
            <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
              {diffs.map(d => (
                <DiffView key={d.path} diff={d} />
              ))}
            </div>
          ) : (snapshot.changedFiles?.length ?? 0) > 0 ? (
            <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
              {snapshot.changedFiles!.map(path => (
                <div key={path} className="mono" style={{ fontSize: 12, padding: "6px 8px", borderRadius: 8, background: "var(--fill-weak)" }}>
                  {path}
                </div>
              ))}
            </div>
          ) : (
            <div style={{ fontSize: 13, color: "var(--description)", padding: 12 }}>
              本线程尚无文件改动。
            </div>
          )
        )}

        {activeTab === "subtasks" && (
          subtasks.length === 0 ? (
            <div style={{ fontSize: 13, color: "var(--description)", padding: 12 }}>
              本线程尚无派发子任务。
            </div>
          ) : (
            <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
              {subtasks.map(sub => (
                <div
                  key={sub.id}
                  style={{
                    padding: "10px 12px",
                    borderRadius: 12,
                    border: "1px solid var(--hairline)",
                    background: "var(--bg)",
                  }}
                >
                  <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                    <span style={{ fontSize: 13, fontWeight: 500, color: "var(--title)" }}>{sub.title}</span>
                    <span className="badge badge--neutral">{sub.state}</span>
                  </div>
                  <div style={{ fontSize: 12, color: "var(--description)", marginTop: 4 }}>
                    {sub.machine} · {sub.runtime}
                  </div>
                  {sub.summary && (
                    <div style={{ fontSize: 12, color: "var(--subtitle)", marginTop: 4 }}>{sub.summary}</div>
                  )}
                </div>
              ))}
            </div>
          )
        )}

        {activeTab === "artifacts" && (
          <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
            {artifacts.map(art => (
              <div
                key={art.id}
                style={{
                  padding: "10px 12px",
                  borderRadius: 12,
                  border: "1px solid var(--hairline)",
                  background: "var(--bg)",
                }}
              >
                <div style={{ fontSize: 13, fontWeight: 500, color: "var(--title)" }}>{art.title}</div>
                <div className="tabular" style={{ fontSize: 11.5, color: "var(--description)", marginTop: 2 }}>
                  {art.mime} · {formatBytes(art.bytes)}
                </div>
                {onOpenArtifactExternal && (
                  <button
                    type="button"
                    className="btn btn--secondary btn--sm"
                    style={{ marginTop: 8 }}
                    onClick={() => onOpenArtifactExternal(art.id)}
                  >
                    在系统浏览器预览
                  </button>
                )}
              </div>
            ))}
          </div>
        )}
      </div>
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
}: {
  source: BosunDataSource;
  mainWidth: number;
  onJumpToAttention: (item: AttentionItem) => void;
  onOpenUsage: () => void;
  onOpenTasks: () => void;
  onOpenMachineSettings: (machineId: string) => void;
}) {
  const [popover, setPopover] = useState<"quota" | "running" | "connection" | null>(null);
  const barRef = useRef<HTMLDivElement | null>(null);
  const rightRef = useRef<HTMLDivElement | null>(null);
  const [measuredBarWidth, setMeasuredBarWidth] = useState<number>(0);
  const [measuredRightWidth, setMeasuredRightWidth] = useState<number>(0);

  useEffect(() => {
    const barEl = barRef.current;
    const rightEl = rightRef.current;
    if (!barEl) return;
    const measure = () => {
      const bw = Math.round(barEl.getBoundingClientRect().width);
      const rw = rightEl ? Math.round(rightEl.getBoundingClientRect().width) : 0;
      if (bw > 0) setMeasuredBarWidth(bw);
      if (rw > 0) setMeasuredRightWidth(rw);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(barEl);
    if (rightEl) observer.observe(rightEl);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (!popover) return;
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

  const machines = source.machines();
  const threads = source.threads();
  const attention = source.attentionItems();
  const connection = source.connection();

  // Deduplicated live runtime quota bars across visible runtimes
  const quotaChips = useMemo(() => {
    const seen = new Map<string, { runtime: string; shortLabel: string; remainingPct: number; limited: boolean }>();
    for (const m of machines) {
      for (const cat of runtimeCatalogs(m)) {
        if (cat.remainingPct == null) continue;
        const prev = seen.get(cat.runtimeId);
        if (!prev || cat.remainingPct < prev.remainingPct) {
          seen.set(cat.runtimeId, {
            runtime: cat.runtime,
            shortLabel: cat.shortLabel,
            remainingPct: cat.remainingPct,
            limited: Boolean(cat.limited),
          });
        }
      }
    }
    return [...seen.values()];
  }, [machines]);

  const runningThreads = threads.filter(t => t.running && !t.archived);
  const onlineMachines = machines.filter(m => m.online).length;

  // Exact `apps/client/src/data/status.ts` responsive density & slot calculation so left quota
  // chips and right system controls NEVER collide (including at 960x900 & 900x900 with sidebar open!).
  const effectiveWidth = measuredBarWidth > 0 ? measuredBarWidth : mainWidth;
  const density = statusDensity(effectiveWidth);
  const showNameAndBar = effectiveWidth >= 360;
  const showPeriod = effectiveWidth >= 440;
  const estimatedReadingWidths = quotaChips.map(q => {
    const namePx = showNameAndBar ? q.shortLabel.length * 6.8 + 44 : 0;
    const pctPx = 28;
    const periodPx = showPeriod ? 20 : 0;
    return Math.ceil(16 + namePx + pctPx + periodPx + 14);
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
    more: 36,
  });
  const visibleQuotas = quotaChips.slice(0, visibleSlots);
  const hiddenQuotaCount = Math.max(0, quotaChips.length - visibleQuotas.length);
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
      {/* Left: Quota strip (`apps/client/src/ui/StatusBar.tsx:695-719`) */}
      <div className="bosun-statusbar__left" style={{ position: "relative" }}>
        {quotaChips.length > 0 && (
          <button
            type="button"
            data-testid="status-quota"
            aria-label="查看运行时用量"
            className={`bosun-status-btn bosun-status-btn--quota${popover === "quota" ? " bosun-status-btn--active" : ""}`}
            onClick={() => setPopover(prev => (prev === "quota" ? null : "quota"))}
          >
            {visibleQuotas.map((q, idx) => (
              <React.Fragment key={q.runtime}>
                {idx > 0 && <span className="bosun-status-sep" />}
                <span
                  data-testid={`status-quota-item:${q.runtime}`}
                  style={{ display: "inline-flex", alignItems: "center", gap: 6, flexShrink: 0 }}
                >
                  <RuntimeLogo runtime={q.runtime} size={13} />
                  {showNameAndBar && <span>{q.shortLabel}</span>}
                  {showNameAndBar && (
                    <span className="bosun-quota-mini-bar">
                      <span
                        style={{
                          width: `${Math.max(0, Math.min(100, q.remainingPct))}%`,
                          background: q.limited
                            ? "var(--danger)"
                            : q.remainingPct <= 15
                              ? "var(--warning)"
                              : seriesVarForRuntime(q.runtime),
                        }}
                      />
                    </span>
                  )}
                  <span
                    className="tabular"
                    style={{
                      color: q.limited
                        ? "var(--danger)"
                        : q.remainingPct <= 15
                          ? "var(--warning-fg)"
                          : "var(--subtitle)",
                      fontWeight: q.limited || q.remainingPct <= 15 ? 500 : 400,
                    }}
                  >
                    {q.remainingPct}%
                  </span>
                  {showPeriod && <span style={{ color: "var(--helper)" }}>5h</span>}
                </span>
              </React.Fragment>
            ))}
            {hiddenQuotaCount > 0 && (
              <span
                data-testid="status-quota-more"
                className="bosun-status-more-pill tabular"
              >
                +{hiddenQuotaCount}
              </span>
            )}
          </button>
        )}

        {popover === "quota" && (
          <div className="bosun-status-popover" style={{ left: 0 }} data-testid="status-quota-popover">
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 8 }}>
              <span style={{ fontSize: 13, fontWeight: 600, color: "var(--title)" }}>运行时用量</span>
              <button
                type="button"
                className="bosun-chrome-icon-btn"
                aria-label="刷新用量"
                onClick={() => void source.refreshUsage()}
              >
                <RefreshCw size={13} strokeWidth={1.8} />
              </button>
            </div>
            {quotaChips.length === 0 ? (
              <div style={{ fontSize: 12.5, color: "var(--description)", marginBottom: 8 }}>
                暂无实时配额数据。
              </div>
            ) : (
              <div style={{ display: "flex", flexDirection: "column", gap: 8, marginBottom: 10 }}>
                {quotaChips.map(q => (
                  <div key={q.runtime} style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                    <span style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 12.5, color: "var(--title)" }}>
                      <RuntimeLogo runtime={q.runtime} size={13} />
                      <span>{q.runtime}</span>
                    </span>
                    <span className="tabular" style={{ fontSize: 12, color: q.remainingPct <= 15 ? "var(--warning-fg)" : "var(--description)" }}>
                      剩余 {q.remainingPct}%
                    </span>
                  </div>
                ))}
              </div>
            )}
            <button
              type="button"
              className="bosun-popover-item"
              style={{ justifyContent: "space-between", padding: "6px 8px" }}
              onClick={() => {
                setPopover(null);
                onOpenUsage();
              }}
            >
              <span>打开用量页</span>
              <span>→</span>
            </button>
          </div>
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
          onClick={() => setPopover(prev => (prev === "running" ? null : "running"))}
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
          onClick={() => setPopover(prev => (prev === "connection" ? null : "connection"))}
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
                setPopover(null);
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
                    setPopover(null);
                    onOpenMachineSettings(m.id);
                  }}
                >
                  {m.os === "macOS" ? <Laptop size={13} /> : <Server size={13} />}
                  <span className="truncate" style={{ flex: 1 }}>{m.name}</span>
                  <span className="status-dot" style={{ background: m.online ? "var(--success)" : "var(--helper)" }} />
                  <span style={{ fontSize: 11, color: "var(--description)" }}>{m.online ? "在线" : m.lastSeen}</span>
                </button>
              ))}
            </div>
          </div>
        )}
      </div>
    </footer>
  );
}

// ---- CommandPalette (`⌘K`, `apps/client/src/ui/Search.tsx`) ----

export function CommandPalette({
  open,
  source,
  theme,
  onClose,
  onSelectThread,
  onNewThread,
  onToggleSidebar,
  onToggleDetails,
  onToggleTerminal,
  onToggleSplit,
  onSetTheme,
  onNavigate,
}: {
  open: boolean;
  source: BosunDataSource;
  theme: ThemePreference;
  onClose: () => void;
  onSelectThread: (threadId: ThreadId) => void;
  onNewThread: () => void;
  onToggleSidebar: () => void;
  onToggleDetails: () => void;
  onToggleTerminal: () => void;
  onToggleSplit: () => void;
  onSetTheme: (mode: ThemePreference) => void;
  onNavigate: (route: DesktopRoute) => void;
}) {
  const [query, setQuery] = useState("");
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!open) return;
    setQuery("");
    requestAnimationFrame(() => inputRef.current?.focus());
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  const threads = source.threads();
  const q = query.trim().toLowerCase();

  const matchingThreads = useMemo(
    () =>
      threads
        .filter(
          t =>
            !q ||
            t.title.toLowerCase().includes(q) ||
            t.location.project.toLowerCase().includes(q) ||
            t.location.machineName.toLowerCase().includes(q) ||
            (t.lastPreview ?? "").toLowerCase().includes(q),
        )
        .slice(0, 8),
    [threads, q],
  );

  const actions = useMemo(() => {
    const all = [
      { id: "new", label: "新建线程", hint: "⌘N", run: onNewThread },
      { id: "sidebar", label: "切换侧边栏", hint: "", run: onToggleSidebar },
      { id: "details", label: "切换线程详情", hint: "", run: onToggleDetails },
      { id: "terminal", label: "切换终端面板", hint: "", run: onToggleTerminal },
      { id: "split", label: "切换右侧文件分栏", hint: "", run: onToggleSplit },
      { id: "tasks", label: "打开任务", hint: "", run: () => onNavigate("tasks") },
      { id: "usage", label: "打开用量", hint: "", run: () => onNavigate("usage") },
      { id: "settings", label: "打开设置", hint: "⌘,", run: () => onNavigate("settings") },
      { id: "theme-dark", label: `外观：深色${theme === "dark" ? "（当前）" : ""}`, hint: "", run: () => onSetTheme("dark") },
      { id: "theme-light", label: `外观：浅色${theme === "light" ? "（当前）" : ""}`, hint: "", run: () => onSetTheme("light") },
      { id: "theme-system", label: `外观：跟随系统${theme === "system" ? "（当前）" : ""}`, hint: "", run: () => onSetTheme("system") },
    ];
    return q ? all.filter(a => a.label.toLowerCase().includes(q) || a.id.includes(q)) : all;
  }, [q, theme, onNewThread, onToggleSidebar, onToggleDetails, onToggleTerminal, onToggleSplit, onNavigate, onSetTheme]);

  if (!open) return null;

  return (
    <div className="bosun-dialog-backdrop" onClick={onClose}>
      <div
        role="dialog"
        aria-modal="true"
        aria-label="搜索与命令"
        data-testid="command-palette"
        className="bosun-palette"
        onClick={e => e.stopPropagation()}
      >
        <div className="bosun-palette__input-row">
          <Search size={16} strokeWidth={1.8} style={{ color: "var(--helper)", flexShrink: 0 }} />
          <input
            ref={inputRef}
            type="text"
            className="bosun-palette__input"
            data-testid="command-palette-input"
            placeholder="搜索线程、项目或输入命令…"
            value={query}
            onChange={e => setQuery(e.target.value)}
          />
          <span className="mono" style={{ fontSize: 11, color: "var(--helper)" }}>ESC</span>
        </div>

        <div className="bosun-palette__body">
          {matchingThreads.length > 0 && (
            <div style={{ marginBottom: 8 }}>
              <div className="bosun-palette__group">线程</div>
              {matchingThreads.map(t => (
                <button
                  key={t.id}
                  type="button"
                  className="bosun-palette__item"
                  onClick={() => {
                    onSelectThread(t.id);
                    onClose();
                  }}
                >
                  <RuntimeTile runtime={t.location.runtime} status={tileStatusOf(t)} size={16} />
                  <span className="truncate" style={{ flex: 1, color: "var(--title)" }}>{t.title}</span>
                  <span style={{ fontSize: 11.5, color: "var(--description)", flexShrink: 0 }}>
                    {t.location.project} · {formatRelativeTime(t.updatedAt)}
                  </span>
                </button>
              ))}
            </div>
          )}

          {actions.length > 0 && (
            <div>
              <div className="bosun-palette__group">命令</div>
              {actions.map(act => (
                <button
                  key={act.id}
                  type="button"
                  data-testid={`palette-cmd:${act.id}`}
                  className="bosun-palette__item"
                  onClick={() => {
                    act.run();
                    onClose();
                  }}
                >
                  <span style={{ flex: 1, color: "var(--title)" }}>{act.label}</span>
                  {act.hint && (
                    <span className="mono" style={{ fontSize: 11, color: "var(--helper)" }}>{act.hint}</span>
                  )}
                </button>
              ))}
            </div>
          )}

          {matchingThreads.length === 0 && actions.length === 0 && (
            <div style={{ padding: "18px 12px", textAlign: "center", fontSize: 13, color: "var(--description)" }}>
              没有匹配的线程或命令（{formatClock(Date.now())}）
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
