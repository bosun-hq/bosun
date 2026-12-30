import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { shortcutHint } from "../state/shortcuts.ts";
import { otherTaskView } from "./OrchestrationMapView.tsx";
import {
  Archive,
  ArrowUpRight,
  BarChart3,
  Bell,
  ChevronDown,
  FileCode2,
  FileText,
  Folder,
  Image as ImageIcon,
  ListTodo,
  MessageSquare,
  Monitor,
  Moon,
  PanelBottom,
  PanelLeft,
  PanelRight,
  Search,
  Settings,
  SlidersHorizontal,
  SquarePen,
  Sun,
  SunMoon,
  Terminal,
  Workflow,
  X,
} from "lucide-react";
import {
  formatBytes,
  formatRelativeTime,
  makeSafeExcerpt,
  matchesAll,
  queryWords,
  stripMarkdown,
  type ArtifactItem,
  type BosunDataSource,
  type ThemePreference,
  type ThreadId,
  type ThreadSummary,
} from "@bosun/client-core";
import { ChoiceSelect, SearchInput } from "./FormControls.tsx";
import { BottomSheet, EmptyState, SegmentedControl, StatusDot } from "./Primitives.tsx";
import { RuntimeLogo, RuntimeTile, type TileStatus } from "./RuntimeLogo.tsx";
import { taskDisplayTitle, threadTicket } from "./sidebar-model.ts";
import type { DesktopRoute } from "./DesktopChrome.tsx";
import { useMachineRoster } from "../state/machine-roster.ts";

export type PaletteCommandId =
  | "next-waiting"
  | "new-thread"
  | "tasks"
  | "task-view"
  | "machines"
  | "usage"
  | "settings"
  | "toggle-sidebar"
  | "toggle-split"
  | "toggle-terminal"
  | "appearance-light"
  | "appearance-dark"
  | "appearance-system"
  | "archive-thread";

export type PaletteCategory = "all" | "sessions" | "messages" | "artifacts" | "projects";
export type PaletteStateFilter = "all" | "waiting" | "running" | "idle";

interface PaletteCommand {
  id: PaletteCommandId;
  label: string;
  description: string;
  keywords: readonly string[];
  shortcut?: string;
}

interface PaletteSession {
  id: ThreadId;
  parentThreadId?: ThreadId;
  title: string;
  runtime: string;
  ticket: string | null;
  branch: string;
  path?: string;
  projectKey: string;
  project: string;
  machineId: string;
  machine: string;
  archived: boolean;
  running: boolean;
  waitingCount: number;
  updatedAt: number;
  status: TileStatus;
}

interface PaletteMessageHit {
  threadId: ThreadId;
  itemId: string;
  threadTitle: string;
  machineId: string;
  machine: string;
  projectKey: string;
  project: string;
  branch: string;
  archived: boolean;
  senderLabel: string;
  snippet: string;
  ts: number;
}

interface PaletteArtifactHit {
  threadId: ThreadId;
  itemId: string;
  threadTitle: string;
  machineId: string;
  machine: string;
  projectKey: string;
  project: string;
  archived: boolean;
  artifact: ArtifactItem;
}

interface PaletteProjectHit {
  projectKey: string;
  name: string;
  machineId: string;
  machineName: string;
  machineOnline: boolean;
  path?: string;
  branch?: string;
  sessionCount: number;
  latestUpdatedAt: number;
}

type PaletteEntry =
  | { kind: "session"; key: string; session: PaletteSession }
  | { kind: "message"; key: string; hit: PaletteMessageHit }
  | { kind: "artifact"; key: string; hit: PaletteArtifactHit }
  | { kind: "project"; key: string; project: PaletteProjectHit }
  | { kind: "command"; key: string; command: PaletteCommand };

interface PaletteSection {
  id: "recent" | "threads" | "messages" | "artifacts" | "projects" | "commands";
  title: string;
  entries: PaletteEntry[];
}

const RECENT_LIMIT = 8;
const SESSION_LIMIT = 20;
const MESSAGE_LIMIT = 50;
const ARTIFACT_LIMIT = 20;
const PROJECT_LIMIT = 24;

function tileStatusOf(thread: ThreadSummary): TileStatus {
  if (thread.waiting.length > 0) return "waiting";
  if (thread.running) return "running";
  if (thread.unread > 0) return "new";
  return null;
}

function sessionStateBucket(thread: Pick<ThreadSummary, "running" | "waiting">): "waiting" | "running" | "idle" {
  if (thread.waiting.length > 0) return "waiting";
  if (thread.running) return "running";
  return "idle";
}

/**
 * Always scope project identity by `machineId` so identical project names or IDs on two different
 * machines (e.g. `prj_bosun` on `MacBook Pro` vs `build-arm-02`) NEVER collide, mix, or disappear.
 */
function projectKeyOf(machineId: string, projectId: string | undefined, projectName: string): string {
  const pid = projectId?.trim();
  if (pid) return `${machineId}::id:${pid}`;
  const clean = projectName.trim().toLowerCase();
  return `${machineId}::name:${clean || "none"}`;
}

function sessionRank(session: PaletteSession, wholeQuery: string): number {
  const ticket = (session.ticket ?? "").toLowerCase();
  const title = session.title.toLowerCase();
  if ((ticket && (ticket === wholeQuery || ticket.startsWith(wholeQuery))) || title.startsWith(wholeQuery)) {
    return 0;
  }
  if ((ticket && ticket.includes(wholeQuery)) || title.includes(wholeQuery)) {
    return 1;
  }
  return 2;
}

function byRecent(a: { updatedAt: number; id: string }, b: { updatedAt: number; id: string }): number {
  return b.updatedAt - a.updatedAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

function messageKey(threadId: string, itemId: string): string {
  return `match:${threadId}:${itemId}`;
}

function settleSelection(keys: readonly string[], current: string | null, reset: boolean): string | null {
  if (keys.length === 0) return null;
  if (!reset && current !== null && keys.includes(current)) return current;
  return keys[0]!;
}

function moveSelection(keys: readonly string[], current: string | null, delta: 1 | -1): string | null {
  if (keys.length === 0) return null;
  const idx = current === null ? -1 : keys.indexOf(current);
  if (idx < 0) return delta === 1 ? keys[0]! : keys[keys.length - 1]!;
  return keys[(idx + delta + keys.length) % keys.length]!;
}

function CommandIcon({ id, size = 15 }: { id: PaletteCommandId; size?: number }) {
  switch (id) {
    case "next-waiting":
      return <Bell size={size} strokeWidth={1.8} />;
    case "new-thread":
      return <SquarePen size={size} strokeWidth={1.8} />;
    case "tasks":
      return <ListTodo size={size} strokeWidth={1.8} />;
    case "task-view":
      return <Workflow size={size} strokeWidth={1.8} />;
    case "machines":
      return <Monitor size={size} strokeWidth={1.8} />;
    case "usage":
      return <BarChart3 size={size} strokeWidth={1.8} />;
    case "settings":
      return <Settings size={size} strokeWidth={1.8} />;
    case "toggle-sidebar":
      return <PanelLeft size={size} strokeWidth={1.8} />;
    case "toggle-split":
      return <PanelRight size={size} strokeWidth={1.8} />;
    case "toggle-terminal":
      return <PanelBottom size={size} strokeWidth={1.8} />;
    case "appearance-light":
      return <Sun size={size} strokeWidth={1.8} />;
    case "appearance-dark":
      return <Moon size={size} strokeWidth={1.8} />;
    case "appearance-system":
      return <SunMoon size={size} strokeWidth={1.8} />;
    case "archive-thread":
      return <Archive size={size} strokeWidth={1.8} />;
  }
}

function ArtifactIcon({ kind, size = 15 }: { kind: ArtifactItem["artifactKind"]; size?: number }) {
  if (kind === "image") return <ImageIcon size={size} strokeWidth={1.8} />;
  if (kind === "markdown") return <FileText size={size} strokeWidth={1.8} />;
  return <FileCode2 size={size} strokeWidth={1.8} />;
}

function stateBadgeInfo(session: Pick<PaletteSession, "archived" | "waitingCount" | "running">): {
  label: string;
  tone: "warning" | "success" | "neutral";
} {
  if (session.archived) return { label: "已归档", tone: "neutral" };
  if (session.waitingCount > 0) return { label: session.waitingCount > 1 ? `等你处理 · ${session.waitingCount} 项请求` : "等你处理", tone: "warning" };
  if (session.running) return { label: "运行中", tone: "success" };
  return { label: "空闲", tone: "neutral" };
}

function mobileStateBadgeInfo(session: Pick<PaletteSession, "archived" | "waitingCount" | "running">): {
  label: string;
  tone: "warning" | "success" | "neutral";
} | null {
  if (session.archived) return { label: "已归档", tone: "neutral" };
  if (session.waitingCount > 0) {
    return {
      label: session.waitingCount > 1 ? `${session.waitingCount} 项请求` : "等你处理",
      tone: "warning",
    };
  }
  if (session.running) return { label: "运行中", tone: "success" };
  return null;
}

export interface CommandPaletteProps {
  open: boolean;
  source: BosunDataSource;
  theme: ThemePreference;
  sidebarOpen: boolean;
  threadOpen: boolean;
  splitOpen: boolean;
  terminalOpen: boolean;
  /** The thread has no project: its bottom panel only lists what the agent ran. */
  terminalHistoryOnly?: boolean;
  canArchiveCurrent: boolean;
  isMobile?: boolean;
  onClose: () => void;
  onSelectThread: (threadId: ThreadId, itemId?: string) => void;
  onSelectArtifact?: (threadId: ThreadId, artifactId: string) => void;
  onNewThread: () => void;
  onNextAttention?: () => void;
  onOpenMachines?: () => void;
  onArchiveCurrent?: () => void;
  onToggleSidebar?: () => void;
  onToggleTerminal?: () => void;
  onToggleSplit?: () => void;
  onSetTheme: (mode: ThemePreference) => void;
  onNavigate: (route: DesktopRoute) => void;
}

/**
 * Bosun Single-Column Command & Search Surface (`⌘K`):
 * - Calm single-column layout (`<= 748px` max), stable top anchor, height fitted to results
 *   and bounded on short viewports.
 * - Single top search row with compact icon filter popover (project, machine, state, archived, reset);
 *   active filter chips appear only when a filter is set.
 * - Compact category strip (`全部` / `会话` / `消息` / `产物` / `项目`), `>` command prefix.
 * - Selected row expands smoothly IN-PLACE with status, time, path/branch, clean plain-text context,
 *   and clear open action—never marking read or executing until explicit activation.
 * - Strictly machine-scoped project keys, authorized loaded data only, zero secrets, zero deleted
 *   artifacts, and zero raw HTML rendering.
 */
export function CommandPalette({
  open,
  source,
  theme,
  sidebarOpen,
  threadOpen,
  splitOpen,
  terminalOpen,
  terminalHistoryOnly = false,
  canArchiveCurrent,
  isMobile = false,
  onClose,
  onSelectThread,
  onSelectArtifact,
  onNewThread,
  onNextAttention,
  onOpenMachines,
  onArchiveCurrent,
  onToggleSidebar,
  onToggleTerminal,
  onToggleSplit,
  onSetTheme,
  onNavigate,
}: CommandPaletteProps) {
  const [query, setQuery] = useState("");
  const [category, setCategory] = useState<PaletteCategory>("all");
  const [projectFilter, setProjectFilter] = useState<string>("all");
  const [machineFilter, setMachineFilter] = useState<string>("all");
  const [stateFilter, setStateFilter] = useState<PaletteStateFilter>("all");
  const [includeArchived, setIncludeArchived] = useState(false);
  const [filterOpen, setFilterOpen] = useState(false);
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  /** The person typed, picked a kind, or went to a row. */
  const [moved, setMoved] = useState(false);
  const [mobileDetailKey, setMobileDetailKey] = useState<string | null>(null);
  const [visualViewportBox, setVisualViewportBox] = useState<{ top: number; height: number } | null>(null);

  const dialogRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const filterBtnRef = useRef<HTMLButtonElement | null>(null);
  const filterPopoverRef = useRef<HTMLDivElement | null>(null);
  const priorFocusRef = useRef<HTMLElement | null>(null);
  const rowRefs = useRef(new Map<string, HTMLDivElement>());
  const lastHoverCoordRef = useRef<{ x: number; y: number } | null>(null);
  const composingRef = useRef(false);
  const prevOpenRef = useRef(false);
  const prevAccountRef = useRef<string | undefined>(source.accountId);
  const lastSelectionResetSigRef = useRef("");
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  // Reset ONLY on `open: false -> true` or account change so live ticks NEVER clear typed query/focus
  useEffect(() => {
    const wasOpen = prevOpenRef.current;
    const accountChanged = prevAccountRef.current !== source.accountId;
    prevOpenRef.current = open;
    prevAccountRef.current = source.accountId;

    if ((open && !wasOpen) || accountChanged) {
      if (open && !wasOpen) {
        const active = document.activeElement;
        priorFocusRef.current = active instanceof HTMLElement && active !== document.body ? active : null;
      }
      setQuery("");
      setCategory("all");
      setProjectFilter("all");
      setMachineFilter("all");
      setStateFilter("all");
      setIncludeArchived(false);
      setFilterOpen(false);
      setSelectedKey(null);
      setMoved(false);
      setMobileDetailKey(null);
      lastHoverCoordRef.current = null;
      composingRef.current = false;
      if (open) {
        requestAnimationFrame(() => {
          inputRef.current?.focus();
        });
      }
    }
  }, [open, source.accountId]);

  const closePalette = useCallback((restorePriorFocus: boolean) => {
    composingRef.current = false;
    setFilterOpen(false);
    const prior = priorFocusRef.current;
    priorFocusRef.current = null;
    onCloseRef.current();
    if (restorePriorFocus && prior && prior.isConnected) {
      requestAnimationFrame(() => {
        if (prior.isConnected) prior.focus();
      });
    }
  }, []);

  const threads = source.threads();
  const attention = source.attentionItems();
  const machines = source.machines();
  const { active: listedMachines } = useMachineRoster(source);
  const machineMap = useMemo(() => new Map(machines.map(m => [m.id, m])), [machines]);

  const trimmedQuery = query.trim();
  const isCommandPrefix = trimmedQuery.startsWith(">");
  const effectiveQuery = isCommandPrefix ? trimmedQuery.slice(1).trim() : trimmedQuery;
  const words = useMemo(() => queryWords(effectiveQuery), [effectiveQuery]);
  const wholeQuery = words.join(" ");

  // Track real mobile soft-keyboard viewport so the edge-to-edge mobile search view never clips under the keyboard
  useEffect(() => {
    if (!open || !isMobile || typeof window === "undefined") {
      setVisualViewportBox(null);
      return;
    }
    const vv = window.visualViewport;
    if (!vv) {
      setVisualViewportBox(null);
      return;
    }
    const sync = () => {
      setVisualViewportBox({
        top: Math.max(0, Math.round(vv.offsetTop)),
        height: Math.max(220, Math.round(vv.height)),
      });
    };
    sync();
    vv.addEventListener("resize", sync);
    vv.addEventListener("scroll", sync);
    return () => {
      vv.removeEventListener("resize", sync);
      vv.removeEventListener("scroll", sync);
    };
  }, [open, isMobile]);

  // Close filter popover automatically when entering `>` command mode
  useEffect(() => {
    if (isCommandPrefix && filterOpen) {
      setFilterOpen(false);
    }
  }, [isCommandPrefix, filterOpen]);

  // Close filter popover on outside click (ignoring portaled ChoiceSelect menus!)
  useEffect(() => {
    if (!open || !filterOpen) return;
    const onMouseDown = (e: MouseEvent) => {
      const target = e.target as Element | null;
      if (!target) return;
      if (filterPopoverRef.current?.contains(target) || filterBtnRef.current?.contains(target)) return;
      if (target.closest?.(".bosun-choice__popover--portal")) return;
      setFilterOpen(false);
    };
    document.addEventListener("mousedown", onMouseDown, true);
    return () => document.removeEventListener("mousedown", onMouseDown, true);
  }, [open, filterOpen]);

  // Machine-scoped projects: projects with identical name or ID on different machines NEVER mix or disappear!
  const allProjects = useMemo<PaletteProjectHit[]>(() => {
    const map = new Map<string, PaletteProjectHit>();
    for (const m of listedMachines) {
      for (const p of m.projects) {
        const pKey = projectKeyOf(m.id, p.id, p.name);
        if (!map.has(pKey)) {
          map.set(pKey, {
            projectKey: pKey,
            name: p.name,
            machineId: m.id,
            machineName: m.name,
            machineOnline: m.online,
            ...(p.path ? { path: p.path } : {}),
            ...(p.branch ? { branch: p.branch } : {}),
            sessionCount: 0,
            latestUpdatedAt: m.lastSeenAt ?? 0,
          });
        }
      }
    }
    for (const t of threads) {
      const pName = t.location.project?.trim();
      if (!pName) continue;
      const pKey = projectKeyOf(t.location.machineId, t.location.projectId, pName);
      const existing = map.get(pKey);
      const isVisibleSession = includeArchived || !t.archived;
      if (existing) {
        if (isVisibleSession) existing.sessionCount += 1;
        if (t.updatedAt > existing.latestUpdatedAt) existing.latestUpdatedAt = t.updatedAt;
      } else {
        const m = machineMap.get(t.location.machineId);
        map.set(pKey, {
          projectKey: pKey,
          name: pName,
          machineId: t.location.machineId,
          machineName: m?.name ?? t.location.machineName,
          machineOnline: m?.online ?? false,
          ...(t.location.path ? { path: t.location.path } : {}),
          ...(t.location.branch ? { branch: t.location.branch } : {}),
          sessionCount: isVisibleSession ? 1 : 0,
          latestUpdatedAt: t.updatedAt,
        });
      }
    }
    return [...map.values()].sort(
      (a, b) =>
        b.sessionCount - a.sessionCount ||
        b.latestUpdatedAt - a.latestUpdatedAt ||
        a.name.localeCompare(b.name) ||
        a.machineName.localeCompare(b.machineName),
    );
  }, [listedMachines, threads, machineMap, includeArchived]);

  const projectNameCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const p of allProjects) {
      const k = p.name.toLowerCase();
      counts.set(k, (counts.get(k) ?? 0) + 1);
    }
    return counts;
  }, [allProjects]);

  const projectMap = useMemo(() => new Map(allProjects.map(p => [p.projectKey, p])), [allProjects]);

  const projectDisplayLabel = useCallback(
    (p: PaletteProjectHit): string => {
      const duplicated = (projectNameCounts.get(p.name.toLowerCase()) ?? 0) > 1;
      return duplicated ? `${p.name} · ${p.machineName}` : p.name;
    },
    [projectNameCounts],
  );

  // Changing machine filter clears a project filter from a different machine so filters stay coherent
  const handleMachineFilterChange = useCallback(
    (nextMachine: string) => {
      setMachineFilter(nextMachine);
      if (nextMachine !== "all" && projectFilter !== "all") {
        const chosen = projectMap.get(projectFilter);
        if (chosen && chosen.machineId !== nextMachine) {
          setProjectFilter("all");
        }
      }
    },
    [projectFilter, projectMap],
  );

  const handleProjectFilterChange = useCallback(
    (nextProject: string) => {
      setProjectFilter(nextProject);
      if (nextProject !== "all" && machineFilter !== "all") {
        const chosen = projectMap.get(nextProject);
        if (chosen && chosen.machineId !== machineFilter) {
          setMachineFilter(chosen.machineId);
        }
      }
    },
    [machineFilter, projectMap],
  );

  const allSessions = useMemo<PaletteSession[]>(
    () =>
      threads.map(t => {
        const projectName = t.location.project || "无项目";
        return {
          id: t.id,
          ...(t.parentThreadId ? { parentThreadId: t.parentThreadId } : {}),
          title: t.title,
          runtime: t.location.runtime,
          ticket: threadTicket(t),
          branch: t.location.branch,
          ...(t.location.path ? { path: t.location.path } : {}),
          projectKey: projectKeyOf(t.location.machineId, t.location.projectId, projectName),
          project: projectName,
          machineId: t.location.machineId,
          machine: machineMap.get(t.location.machineId)?.name ?? t.location.machineName,
          archived: Boolean(t.archived),
          running: t.running,
          waitingCount: t.waiting.length,
          updatedAt: t.updatedAt,
          status: tileStatusOf(t),
        };
      }),
    [threads, machineMap],
  );

  const threadMatchesScope = useCallback(
    (t: ThreadSummary): boolean => {
      if (!includeArchived && t.archived) return false;
      if (machineFilter !== "all" && t.location.machineId !== machineFilter) return false;
      const pKey = projectKeyOf(t.location.machineId, t.location.projectId, t.location.project || "无项目");
      if (projectFilter !== "all" && pKey !== projectFilter) return false;
      if (stateFilter !== "all" && sessionStateBucket(t) !== stateFilter) return false;
      return true;
    },
    [includeArchived, machineFilter, projectFilter, stateFilter],
  );

  const filteredSessions = useMemo<PaletteSession[]>(() => {
    if (!open || isCommandPrefix) return [];
    const scoped = allSessions.filter(s => {
      if (!includeArchived && s.archived) return false;
      if (machineFilter !== "all" && s.machineId !== machineFilter) return false;
      if (projectFilter !== "all" && s.projectKey !== projectFilter) return false;
      const bucket: PaletteStateFilter = s.waitingCount > 0 ? "waiting" : s.running ? "running" : "idle";
      if (stateFilter !== "all" && bucket !== stateFilter) return false;
      return true;
    });
    if (words.length === 0) {
      const limit = category === "sessions" ? SESSION_LIMIT : RECENT_LIMIT;
      return scoped.filter(s => !s.parentThreadId).sort(byRecent).slice(0, limit);
    }
    return scoped
      .filter(s => matchesAll(words, [s.ticket ?? "", s.title, s.branch, s.path ?? "", s.project, s.machine, s.runtime]))
      .map(session => ({ session, rank: sessionRank(session, wholeQuery) }))
      .sort((a, b) => a.rank - b.rank || byRecent(a.session, b.session))
      .slice(0, SESSION_LIMIT)
      .map(x => x.session);
  }, [open, isCommandPrefix, allSessions, includeArchived, machineFilter, projectFilter, stateFilter, words, wholeQuery, category]);

  // Search authorized loaded messages ONLY: strictly excludes `secret` items & deleted artifacts, strips markdown
  const messageSearch = useMemo<{ hits: PaletteMessageHit[]; limited: boolean }>(() => {
    if (!open || isCommandPrefix) return { hits: [], limited: false };
    const shouldCollect = words.length > 0 || category === "messages";
    if (!shouldCollect) return { hits: [], limited: false };
    const primaryWord = words[0];
    const hits: PaletteMessageHit[] = [];

    for (const thread of threads) {
      if (!threadMatchesScope(thread)) continue;
      const snap = source.thread(thread.id);
      if (!snap) continue;
      const projectName = thread.location.project || "无项目";
      const pKey = projectKeyOf(thread.location.machineId, thread.location.projectId, projectName);
      const machineName = machineMap.get(thread.location.machineId)?.name ?? thread.location.machineName;
      const items = words.length === 0 ? [...snap.items].reverse() : snap.items;

      for (const item of items) {
        if (item.kind === "secret" || item.kind === "artifact") continue;
        // The commands an agent ran share one card, so a single one cannot be shown.
        if (item.kind === "tool_run" && item.quiet) continue;

        let senderLabel = "系统";
        let haystack = "";
        if (item.kind === "user") {
          senderLabel = item.subtaskResult ? "子任务" : "你";
          haystack = item.md;
        } else if (item.kind === "assistant") {
          senderLabel = "智能体";
          haystack = item.md;
        } else if (item.kind === "notice") {
          senderLabel = "提示";
          haystack = [item.title, item.body].filter(Boolean).join(" · ");
        } else if (item.kind === "approval") {
          senderLabel = "审批";
          haystack = [item.command, item.reason].filter(Boolean).join(" · ");
        } else if (item.kind === "plan_review") {
          senderLabel = "计划";
          haystack = [item.title, ...item.steps].join(" · ");
        } else if (item.kind === "step_list") {
          senderLabel = "任务清单";
          haystack = [item.md, ...item.steps.map(step => step.text)].filter(Boolean).join(" · ");
        } else if (item.kind === "question") {
          senderLabel = "提问";
          haystack = item.questions.map(q => `${q.header} ${q.prompt}`).join(" · ");
        } else if (item.kind === "tool_run") {
          senderLabel = "工具";
          haystack = [item.summary, ...item.steps.map(s => `${s.title} ${s.code ?? ""}`)].join(" · ");
        } else if (item.kind === "subtask") {
          senderLabel = "子任务";
          haystack = [item.title, item.summary].filter(Boolean).join(" · ");
        } else if (item.kind === "reasoning") {
          senderLabel = "思考";
          haystack = [item.summary, item.text].filter(Boolean).join(" · ");
        }
        const plain = stripMarkdown(haystack);
        if (!plain) continue;
        if (words.length > 0 && !matchesAll(words, [plain, thread.title])) continue;

        hits.push({
          threadId: thread.id,
          itemId: item.id,
          threadTitle: thread.title,
          machineId: thread.location.machineId,
          machine: machineName,
          projectKey: pKey,
          project: projectName,
          branch: thread.location.branch,
          archived: Boolean(thread.archived),
          senderLabel,
          snippet: makeSafeExcerpt(plain, primaryWord),
          ts: item.ts,
        });
        if (hits.length > MESSAGE_LIMIT) {
          hits.sort((a, b) => b.ts - a.ts);
          return { hits: hits.slice(0, MESSAGE_LIMIT), limited: true };
        }
      }
    }
    hits.sort((a, b) => b.ts - a.ts);
    return { hits, limited: false };
  }, [open, isCommandPrefix, words, category, threads, threadMatchesScope, source, machineMap]);

  // Active loaded Artifacts ONLY: strictly excludes archived-when-off AND always excludes deleted artifacts!
  const filteredArtifacts = useMemo<PaletteArtifactHit[]>(() => {
    if (!open || isCommandPrefix) return [];
    const out: PaletteArtifactHit[] = [];
    for (const thread of threads) {
      if (!threadMatchesScope(thread)) continue;
      const snap = source.thread(thread.id);
      if (!snap) continue;
      const projectName = thread.location.project || "无项目";
      const pKey = projectKeyOf(thread.location.machineId, thread.location.projectId, projectName);
      const machineName = machineMap.get(thread.location.machineId)?.name ?? thread.location.machineName;
      for (const item of snap.items) {
        if (item.kind !== "artifact" || item.state === "deleted") continue;
        if (
          words.length > 0 &&
          !matchesAll(words, [item.title, item.artifactKind, item.mime, item.previewText ?? "", thread.title, projectName, machineName])
        ) {
          continue;
        }
        out.push({
          threadId: thread.id,
          itemId: item.id,
          threadTitle: thread.title,
          machineId: thread.location.machineId,
          machine: machineName,
          projectKey: pKey,
          project: projectName,
          archived: Boolean(thread.archived),
          artifact: item,
        });
        if (out.length >= ARTIFACT_LIMIT) return out;
      }
    }
    return out.sort((a, b) => b.artifact.ts - a.artifact.ts);
  }, [open, isCommandPrefix, threads, threadMatchesScope, source, machineMap, words]);

  const filteredProjects = useMemo<PaletteProjectHit[]>(() => {
    if (!open || isCommandPrefix) return [];
    return allProjects
      .filter(p => {
        if (machineFilter !== "all" && p.machineId !== machineFilter) return false;
        if (projectFilter !== "all" && p.projectKey !== projectFilter) return false;
        if (words.length === 0) return true;
        return matchesAll(words, [p.name, p.machineName, p.path ?? "", p.branch ?? ""]);
      })
      .slice(0, PROJECT_LIMIT);
  }, [open, isCommandPrefix, allProjects, machineFilter, projectFilter, words]);

  const taskView = open && !isMobile ? otherTaskView() : null;
  const availableCommands = useMemo<PaletteCommand[]>(
    () => [
      ...(attention.length > 0 && onNextAttention
        ? [
            {
              id: "next-waiting" as const,
              label: "下一个等你处理的事项",
              description: "跳转到最早一条待审批、提问或计划确认项",
              keywords: ["next", "waiting", "attention", "inbox", "等你处理", "待处理"],
              ...(isMobile ? {} : { shortcut: shortcutHint("next-waiting") }),
            },
          ]
        : []),
      {
        id: "new-thread",
        label: "新建线程",
        description: "打开新线程草稿并保留未发送内容",
        keywords: ["new", "thread", "create", "新线程", "会话"],
        ...(isMobile ? {} : { shortcut: shortcutHint("new-thread") }),
      },
      {
        id: "tasks",
        label: "打开任务",
        description: "查看跨机器子任务列表与编排图",
        keywords: ["task", "tasks", "board", "任务"],
      },
      ...(taskView
        ? [
            {
              id: "task-view" as const,
              label: taskView.dataset.testid === "task-view-map" ? "任务：切换到编排图" : "任务：切换到列表",
              description: "在列表和编排图之间切换",
              keywords: ["task", "map", "graph", "orchestration", "list", "任务", "编排图", "列表"],
              shortcut: shortcutHint("task-view"),
            },
          ]
        : []),
      {
        id: "machines",
        label: "机器与设备",
        description: "查看已配对机器、在线状态、项目与运行时",
        keywords: ["machine", "machines", "device", "devices", "机器", "设备"],
      },
      {
        id: "usage",
        label: "用量",
        description: "查看费用、Token 用量与配额窗口",
        keywords: ["usage", "limit", "limits", "quota", "额度"],
      },
      {
        id: "settings",
        label: "设置",
        description: "管理账号、通知、外观与快捷键",
        keywords: ["settings", "preferences", "prefs", "options"],
        ...(isMobile ? {} : { shortcut: shortcutHint("settings") }),
      },
      ...(!isMobile && onToggleSidebar
        ? [
            {
              id: "toggle-sidebar" as const,
              label: sidebarOpen ? "隐藏侧边栏" : "显示侧边栏",
              description: "收起或展开左侧会话导航栏",
              keywords: ["sidebar", "toggle", "侧栏", "侧边栏"],
              shortcut: shortcutHint("sidebar"),
            },
          ]
        : []),
      ...(!isMobile && threadOpen && onToggleSplit
        ? [
            {
              id: "toggle-split" as const,
              label: splitOpen ? "隐藏右侧面板" : "显示右侧面板",
              description: "切换当前会话的文件变更、子任务与产物分栏",
              keywords: ["split", "panel", "right", "toggle", "右栏", "文件"],
              shortcut: shortcutHint("split"),
            },
          ]
        : []),
      ...(!isMobile && threadOpen && onToggleTerminal
        ? [
            {
              id: "toggle-terminal" as const,
              ...(terminalHistoryOnly
                ? {
                    label: terminalOpen ? "关闭命令记录" : "查看命令记录",
                    description: "无项目会话不能打开交互终端，只能查看智能体运行过的命令",
                  }
                : {
                    label: terminalOpen ? "关闭终端" : "打开终端",
                    description: "展开或收起当前会话底部的命令输出面板",
                  }),
              keywords: ["terminal", "console", "shell", "toggle", "终端"],
              shortcut: shortcutHint("terminal"),
            },
          ]
        : []),
      ...(theme !== "light"
        ? [
            {
              id: "appearance-light" as const,
              label: "切换外观：浅色",
              description: "将界面切换为浅色模式",
              keywords: ["appearance", "theme", "light", "外观", "主题"],
            },
          ]
        : []),
      ...(theme !== "dark"
        ? [
            {
              id: "appearance-dark" as const,
              label: "切换外观：深色",
              description: "将界面切换为深色模式",
              keywords: ["appearance", "theme", "dark", "外观", "主题"],
            },
          ]
        : []),
      ...(theme !== "system"
        ? [
            {
              id: "appearance-system" as const,
              label: "切换外观：跟随系统",
              description: "自动跟随系统的浅色或深色外观",
              keywords: ["appearance", "theme", "system", "auto", "外观", "主题"],
            },
          ]
        : []),
      ...(threadOpen && canArchiveCurrent && onArchiveCurrent
        ? [
            {
              id: "archive-thread" as const,
              label: "归档当前线程",
              description: "将当前会话移出活跃列表，可随时恢复",
              keywords: ["archive", "归档"],
            },
          ]
        : []),
    ],
    [
      attention.length,
      onNextAttention,
      isMobile,
      taskView,
      onToggleSidebar,
      sidebarOpen,
      threadOpen,
      onToggleSplit,
      splitOpen,
      onToggleTerminal,
      terminalOpen,
      terminalHistoryOnly,
      theme,
      canArchiveCurrent,
      onArchiveCurrent,
    ],
  );

  const matchedCommands = useMemo<PaletteCommand[]>(() => {
    if (!open) return [];
    if (!isCommandPrefix && category !== "all") return [];
    return words.length === 0
      ? availableCommands
      : availableCommands.filter(cmd => matchesAll(words, [cmd.label, cmd.description, ...cmd.keywords]));
  }, [open, isCommandPrefix, category, words, availableCommands]);

  const sections = useMemo<PaletteSection[]>(() => {
    if (!open) return [];
    if (isCommandPrefix) {
      return matchedCommands.length > 0
        ? [
            {
              id: "commands",
              title: "命令",
              entries: matchedCommands.map(command => ({
                kind: "command",
                key: `command:${command.id}`,
                command,
              })),
            },
          ]
        : [];
    }

    const list: PaletteSection[] = [];
    const wantSessions = category === "all" || category === "sessions";
    const wantMessages = (category === "all" && words.length > 0) || category === "messages";
    const wantArtifacts = (category === "all" && (words.length > 0 || filteredArtifacts.length > 0)) || category === "artifacts";
    const wantProjects = (category === "all" && words.length > 0) || category === "projects";
    const wantCommands = category === "all";

    if (wantSessions && filteredSessions.length > 0) {
      list.push({
        id: words.length === 0 && category === "all" ? "recent" : "threads",
        title: words.length === 0 && category === "all" ? "最近线程" : "线程",
        entries: filteredSessions.map(session => ({
          kind: "session",
          key: `thread:${session.id}`,
          session,
        })),
      });
    }
    if (isMobile) {
      if (wantMessages && messageSearch.hits.length > 0) {
        list.push({
          id: "messages",
          title: "匹配消息",
          entries: messageSearch.hits.map(hit => ({
            kind: "message",
            key: messageKey(hit.threadId, hit.itemId),
            hit,
          })),
        });
      }
      if (wantArtifacts && filteredArtifacts.length > 0) {
        list.push({
          id: "artifacts",
          title: "产物",
          entries: filteredArtifacts.map(hit => ({
            kind: "artifact",
            key: `artifact:${hit.threadId}:${hit.itemId}`,
            hit,
          })),
        });
      }
      if (wantProjects && filteredProjects.length > 0) {
        list.push({
          id: "projects",
          title: "项目",
          entries: filteredProjects.map(project => ({
            kind: "project",
            key: `project:${project.projectKey}`,
            project,
          })),
        });
      }
      if (wantCommands && matchedCommands.length > 0) {
        list.push({
          id: "commands",
          title: "命令",
          entries: matchedCommands.map(command => ({
            kind: "command",
            key: `command:${command.id}`,
            command,
          })),
        });
      }
      return list;
    }
    if (wantCommands && matchedCommands.length > 0) {
      list.push({
        id: "commands",
        title: "命令",
        entries: matchedCommands.map(command => ({
          kind: "command",
          key: `command:${command.id}`,
          command,
        })),
      });
    }
    if (wantArtifacts && filteredArtifacts.length > 0) {
      list.push({
        id: "artifacts",
        title: "产物",
        entries: filteredArtifacts.map(hit => ({
          kind: "artifact",
          key: `artifact:${hit.threadId}:${hit.itemId}`,
          hit,
        })),
      });
    }
    if (wantProjects && filteredProjects.length > 0) {
      list.push({
        id: "projects",
        title: "项目",
        entries: filteredProjects.map(project => ({
          kind: "project",
          key: `project:${project.projectKey}`,
          project,
        })),
      });
    }
    if (wantMessages && messageSearch.hits.length > 0) {
      list.push({
        id: "messages",
        title: "匹配消息",
        entries: messageSearch.hits.map(hit => ({
          kind: "message",
          key: messageKey(hit.threadId, hit.itemId),
          hit,
        })),
      });
    }
    return list;
  }, [
    open,
    isCommandPrefix,
    category,
    words.length,
    filteredSessions,
    matchedCommands,
    filteredArtifacts,
    filteredProjects,
    messageSearch.hits,
    isMobile,
  ]);

  const flatEntries = useMemo(() => sections.flatMap(sec => sec.entries), [sections]);
  const allKeys = useMemo(() => flatEntries.map(e => e.key), [flatEntries]);
  const selectedEntry = useMemo(
    () => flatEntries.find(e => e.key === selectedKey) ?? flatEntries[0] ?? null,
    [flatEntries, selectedKey],
  );

  // Settle selection cleanly: reset when query/category/filters change, preserve active row across background ticks
  useEffect(() => {
    if (!open) return;
    const sig = `${trimmedQuery}|${category}|${projectFilter}|${machineFilter}|${stateFilter}|${includeArchived}`;
    const changed = sig !== lastSelectionResetSigRef.current;
    lastSelectionResetSigRef.current = sig;
    setSelectedKey(prev => settleSelection(allKeys, prev, changed));
    if (changed) setMobileDetailKey(null);
  }, [open, trimmedQuery, category, projectFilter, machineFilter, stateFilter, includeArchived, allKeys]);

  const runCommand = useCallback(
    (id: PaletteCommandId) => {
      switch (id) {
        case "next-waiting":
          onNextAttention?.();
          return;
        case "new-thread":
          onNewThread();
          return;
        case "tasks":
          onNavigate("tasks");
          return;
        case "task-view":
          otherTaskView()?.click();
          return;
        case "machines":
          if (onOpenMachines) onOpenMachines();
          else onNavigate("settings");
          return;
        case "usage":
          onNavigate("usage");
          return;
        case "settings":
          onNavigate("settings");
          return;
        case "toggle-sidebar":
          onToggleSidebar?.();
          return;
        case "toggle-split":
          onToggleSplit?.();
          return;
        case "toggle-terminal":
          onToggleTerminal?.();
          return;
        case "appearance-light":
          onSetTheme("light");
          return;
        case "appearance-dark":
          onSetTheme("dark");
          return;
        case "appearance-system":
          onSetTheme("system");
          return;
        case "archive-thread":
          onArchiveCurrent?.();
          return;
      }
    },
    [
      onNextAttention,
      onNewThread,
      onNavigate,
      onOpenMachines,
      onToggleSidebar,
      onToggleSplit,
      onToggleTerminal,
      onSetTheme,
      onArchiveCurrent,
    ],
  );

  const activateEntry = useCallback(
    (entry: PaletteEntry | null) => {
      if (!entry) return;
      if (entry.kind === "project") {
        // Scope search directly to this exact machine+project's sessions
        setProjectFilter(entry.project.projectKey);
        setMachineFilter(entry.project.machineId);
        setCategory("sessions");
        setQuery("");
        setFilterOpen(false);
        requestAnimationFrame(() => inputRef.current?.focus());
        return;
      }
      // Close without restoring prior focus so we never steal focus from newly opened target
      closePalette(false);
      if (entry.kind === "session") {
        onSelectThread(entry.session.id);
      } else if (entry.kind === "message") {
        onSelectThread(entry.hit.threadId, entry.hit.itemId);
      } else if (entry.kind === "artifact") {
        if (onSelectArtifact) onSelectArtifact(entry.hit.threadId, entry.hit.itemId);
        else onSelectThread(entry.hit.threadId, entry.hit.itemId);
      } else {
        runCommand(entry.command.id);
      }
    },
    [closePalette, onSelectThread, onSelectArtifact, runCommand],
  );

  const scrollKeyIntoView = (key: string | null) => {
    if (!key) return;
    rowRefs.current.get(key)?.scrollIntoView?.({ block: "nearest" });
  };

  // Nested Escape unwinding + Tab focus trap:
  // 1. Open ChoiceSelect dropdown catches Escape in capture phase first.
  // 2. If Filter Popover is open, Escape closes Filter Popover & returns focus to filter button.
  // 3. Otherwise Escape closes CommandPalette & restores prior focus (never BODY), unless IME composing.
  useEffect(() => {
    if (!open) return;
    const onWinEscape = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      if (e.key === "Escape") {
        if (composingRef.current || e.isComposing || e.keyCode === 229) return;
        e.preventDefault();
        e.stopPropagation();
        if (filterOpen) {
          setFilterOpen(false);
          requestAnimationFrame(() => filterBtnRef.current?.focus());
          return;
        }
        closePalette(true);
      }
    };
    const onWinTab = (e: KeyboardEvent) => {
      if (e.key !== "Tab") return;
      const dialog = dialogRef.current;
      if (!dialog) return;
      const focusables = Array.from(
        dialog.querySelectorAll<HTMLElement>(
          'input:not([disabled]), button:not([disabled]), [tabindex]:not([tabindex="-1"]):not([disabled])',
        ),
      ).filter(el => el.tabIndex >= 0);
      if (focusables.length === 0) return;
      const first = focusables[0]!;
      const last = focusables[focusables.length - 1]!;
      const active = document.activeElement as HTMLElement | null;
      e.preventDefault();
      if (!active || !dialog.contains(active)) {
        (e.shiftKey ? last : first).focus();
        return;
      }
      const idx = focusables.indexOf(active);
      const nextIdx = e.shiftKey
        ? (idx <= 0 ? focusables.length - 1 : idx - 1)
        : (idx + 1) % focusables.length;
      focusables[nextIdx]!.focus();
    };
    window.addEventListener("keydown", onWinEscape, false);
    window.addEventListener("keydown", onWinTab, true);
    return () => {
      window.removeEventListener("keydown", onWinEscape, false);
      window.removeEventListener("keydown", onWinTab, true);
    };
  }, [open, filterOpen, closePalette]);

  const handleInputKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (composingRef.current || e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      const next = moveSelection(allKeys, selectedKey, 1);
      setMoved(true);
      setSelectedKey(next);
      scrollKeyIntoView(next);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      const next = moveSelection(allKeys, selectedKey, -1);
      setMoved(true);
      setSelectedKey(next);
      scrollKeyIntoView(next);
    } else if (e.key === "Enter") {
      e.preventDefault();
      activateEntry(selectedEntry);
    }
  };

  // Prevent layout-shift pointer oscillation: ignore synthetic mouseenter at the exact same non-zero pointer coord
  const handleRowHover = (key: string, e: React.MouseEvent) => {
    const x = e.clientX;
    const y = e.clientY;
    const last = lastHoverCoordRef.current;
    if (last && (x !== 0 || y !== 0) && last.x === x && last.y === y) {
      return;
    }
    lastHoverCoordRef.current = { x, y };
    setMoved(true);
    if (selectedKey !== key) {
      setSelectedKey(key);
    }
  };

  const tabCounts = useMemo(() => {
    const sessionsCount = allSessions.filter(s => {
      if (!includeArchived && s.archived) return false;
      if (machineFilter !== "all" && s.machineId !== machineFilter) return false;
      if (projectFilter !== "all" && s.projectKey !== projectFilter) return false;
      const bucket: PaletteStateFilter = s.waitingCount > 0 ? "waiting" : s.running ? "running" : "idle";
      if (stateFilter !== "all" && bucket !== stateFilter) return false;
      if (words.length === 0) return true;
      return matchesAll(words, [s.ticket ?? "", s.title, s.branch, s.path ?? "", s.project, s.machine, s.runtime]);
    }).length;
    return {
      sessions: sessionsCount,
      artifacts: filteredArtifacts.length,
      projects: filteredProjects.length,
    };
  }, [allSessions, includeArchived, machineFilter, projectFilter, stateFilter, words, filteredArtifacts.length, filteredProjects.length]);

  const projectOptions = useMemo(() => {
    const list = machineFilter === "all" ? allProjects : allProjects.filter(p => p.machineId === machineFilter);
    return [
      { value: "all", label: "全部项目" },
      ...list.map(p => ({ value: p.projectKey, label: projectDisplayLabel(p) })),
    ];
  }, [allProjects, machineFilter, projectDisplayLabel]);

  const machineOptions = useMemo(
    () => [
      { value: "all", label: "全部机器" },
      ...listedMachines.map(m => ({ value: m.id, label: m.name })),
    ],
    [listedMachines],
  );

  const stateOptions: readonly { value: PaletteStateFilter; label: string }[] = [
    { value: "all", label: "全部状态" },
    { value: "waiting", label: "等你处理" },
    { value: "running", label: "运行中" },
    { value: "idle", label: "空闲" },
  ];

  const stateLabelMap: Record<PaletteStateFilter, string> = {
    all: "全部状态",
    waiting: "等你处理",
    running: "运行中",
    idle: "空闲",
  };

  const activeFilterCount =
    (projectFilter !== "all" ? 1 : 0) +
    (machineFilter !== "all" ? 1 : 0) +
    (stateFilter !== "all" ? 1 : 0) +
    (includeArchived ? 1 : 0);

  const resetAllFilters = useCallback(() => {
    setProjectFilter("all");
    setMachineFilter("all");
    setStateFilter("all");
    setIncludeArchived(false);
  }, []);

  // Build concise, markdown-stripped in-place preview for ONLY the currently selected row (zero side effects!)
  const renderInlinePreview = (entry: PaletteEntry) => {
    // As the palette opens, a preview would push the commands out of sight.
    if (!moved && words.length === 0 && category === "all") return null;
    if (entry.kind === "session" || entry.kind === "message") {
      const threadId = entry.kind === "session" ? entry.session.id : entry.hit.threadId;
      const snap = source.thread(threadId);
      const summary = snap?.summary;
      const sessionMeta =
        entry.kind === "session"
          ? entry.session
          : allSessions.find(s => s.id === threadId) ?? null;

      // Safe recent user/assistant turns ONLY (strictly plain text, NEVER `secret` items)
      const recentTurns = (snap?.items ?? [])
        .filter((it): it is Extract<typeof it, { kind: "user" | "assistant" }> => it.kind === "user" || it.kind === "assistant")
        .slice(-2)
        .map(it => ({
          id: it.id,
          sender: it.kind !== "user" ? "智能体" : it.subtaskResult ? "子任务" : "你",
          text: makeSafeExcerpt(it.md, undefined, 136),
        }));

      const pathOrBranch = [sessionMeta?.branch || summary?.location.branch, sessionMeta?.path || summary?.location.path]
        .filter(Boolean)
        .join(" · ");

      return (
        <div className="bosun-palette__inline-preview" data-testid="palette-inline-preview">
          <div className="bosun-palette__inline-meta">
            <span>{sessionMeta?.machine ?? summary?.location.machineName ?? "—"}</span>
            <span>·</span>
            <span>{sessionMeta?.project ?? summary?.location.project ?? "无项目"}</span>
            {pathOrBranch && (
              <>
                <span>·</span>
                <span className="mono truncate" style={{ minWidth: 0 }}>{pathOrBranch}</span>
              </>
            )}
          </div>

          {entry.kind === "message" && (
            <div className="bosun-palette__inline-excerpt" data-testid="palette-preview-excerpt">
              <span className="bosun-palette__inline-sender">{entry.hit.senderLabel}</span>
              <span className="bosun-palette__inline-text">{entry.hit.snippet}</span>
            </div>
          )}

          {recentTurns.length > 0 && (
            <div className="bosun-palette__inline-turns">
              {recentTurns.map(turn => (
                <div key={turn.id} className="bosun-palette__inline-turn">
                  <span className="bosun-palette__inline-sender">{turn.sender}</span>
                  <span className="bosun-palette__inline-text">{turn.text}</span>
                </div>
              ))}
            </div>
          )}

          <div className="bosun-palette__inline-foot">
            <span className="bosun-palette__inline-hint">↵ {entry.kind === "message" ? "定位到消息" : "打开会话"}</span>
            <button
              type="button"
              data-testid="palette-preview-open"
              className="bosun-palette__open-btn"
              onClick={e => {
                e.stopPropagation();
                activateEntry(entry);
              }}
            >
              <span>{entry.kind === "message" ? "跳转到消息" : "打开会话"}</span>
              <ArrowUpRight size={13} strokeWidth={2} />
            </button>
          </div>
        </div>
      );
    }

    if (entry.kind === "artifact") {
      const { artifact, threadTitle, machine, project } = entry.hit;
      return (
        <div className="bosun-palette__inline-preview" data-testid="palette-inline-preview">
          <div className="bosun-palette__inline-meta">
            <span>{machine}</span>
            <span>·</span>
            <span>{project}</span>
            <span>·</span>
            <span className="mono">v{artifact.version} · {formatBytes(artifact.bytes)} · {artifact.mime}</span>
          </div>
          <div className="bosun-palette__inline-excerpt" data-testid="palette-preview-excerpt">
            <span className="bosun-palette__inline-sender">{threadTitle}</span>
            <span className="bosun-palette__inline-text">
              {artifact.previewText
                ? makeSafeExcerpt(artifact.previewText, undefined, 168)
                : "打开所属会话查看该产物（此处仅展示纯文本摘要）。"}
            </span>
          </div>
          <div className="bosun-palette__inline-foot">
            <span className="bosun-palette__inline-hint">↵ 预览产物</span>
            <button
              type="button"
              data-testid="palette-preview-open"
              className="bosun-palette__open-btn"
              onClick={e => {
                e.stopPropagation();
                activateEntry(entry);
              }}
            >
              <span>预览产物</span>
              <ArrowUpRight size={13} strokeWidth={2} />
            </button>
          </div>
        </div>
      );
    }

    if (entry.kind === "project") {
      const { project } = entry;
      const projectSessions = allSessions
        .filter(s => (includeArchived || !s.archived) && s.projectKey === project.projectKey)
        .sort(byRecent)
        .slice(0, 2);
      return (
        <div className="bosun-palette__inline-preview" data-testid="palette-inline-preview">
          <div className="bosun-palette__inline-meta">
            <span>{project.machineName}</span>
            {project.branch && (
              <>
                <span>·</span>
                <span className="mono">{project.branch}</span>
              </>
            )}
            {project.path && (
              <>
                <span>·</span>
                <span className="mono truncate" style={{ minWidth: 0 }}>{project.path}</span>
              </>
            )}
          </div>
          {projectSessions.length > 0 && (
            <div className="bosun-palette__inline-turns">
              {projectSessions.map(s => (
                <div key={s.id} className="bosun-palette__inline-turn">
                  <span className="bosun-palette__inline-sender">{s.runtime}</span>
                  <span className="truncate bosun-palette__inline-text">{s.title}</span>
                </div>
              ))}
            </div>
          )}
          <div className="bosun-palette__inline-foot">
            <span className="bosun-palette__inline-hint">↵ 仅查看该项目会话</span>
            <button
              type="button"
              data-testid="palette-preview-open"
              className="bosun-palette__open-btn"
              onClick={e => {
                e.stopPropagation();
                activateEntry(entry);
              }}
            >
              <span>筛选该项目会话</span>
              <ArrowUpRight size={13} strokeWidth={2} />
            </button>
          </div>
        </div>
      );
    }

    const { command } = entry;
    return (
      <div className="bosun-palette__inline-preview" data-testid="palette-inline-preview">
        <div className="bosun-palette__inline-text" style={{ color: "var(--description)" }}>
          {command.description}
        </div>
        <div className="bosun-palette__inline-foot">
          <span className="bosun-palette__inline-hint">按 Enter 或点击执行，悬停仅预览</span>
          <button
            type="button"
            data-testid="palette-preview-open"
            className="bosun-palette__open-btn"
            onClick={e => {
              e.stopPropagation();
              activateEntry(entry);
            }}
          >
            <span>执行命令</span>
            <ArrowUpRight size={13} strokeWidth={2} />
          </button>
        </div>
      </div>
    );
  };

  if (!open) return null;

  const hasQuery = Boolean(trimmedQuery);
  const categoryTabs: readonly { id: PaletteCategory; label: string; count?: number }[] = [
    { id: "all", label: "全部" },
    { id: "sessions", label: "会话", count: tabCounts.sessions },
    { id: "messages", label: "消息" },
    { id: "artifacts", label: "产物", count: tabCounts.artifacts },
    { id: "projects", label: "项目", count: tabCounts.projects },
  ];

  const selectedProjectObj = projectFilter !== "all" ? projectMap.get(projectFilter) ?? null : null;
  const selectedMachineObj = machineFilter !== "all" ? machineMap.get(machineFilter) ?? null : null;

  // ---- PHONE / MOBILE EDGE-TO-EDGE SEARCH VIEW (`isMobile === true`) ----
  // Desktop (`!isMobile`) remains completely unchanged below!
  if (isMobile) {
    const mobileProjectsList =
      machineFilter === "all" ? allProjects : allProjects.filter(p => p.machineId === machineFilter);

    const renderMobileDetail = (entry: PaletteEntry) => {
      if (entry.kind === "session" || entry.kind === "message") {
        const threadId = entry.kind === "session" ? entry.session.id : entry.hit.threadId;
        const snap = source.thread(threadId);
        const summary = snap?.summary;
        const sessionMeta =
          entry.kind === "session"
            ? entry.session
            : allSessions.find(s => s.id === threadId) ?? null;
        const recentTurns = (snap?.items ?? [])
          .filter((it): it is Extract<typeof it, { kind: "user" | "assistant" }> => it.kind === "user" || it.kind === "assistant")
          .slice(-2)
          .map(it => ({
            id: it.id,
            sender: it.kind !== "user" ? "智能体" : it.subtaskResult ? "子任务" : "你",
            text: makeSafeExcerpt(it.md, undefined, 120),
          }));
        const branch = sessionMeta?.branch || summary?.location.branch;
        const fullMeta = [
          sessionMeta?.project || summary?.location.project,
          sessionMeta?.machine || summary?.location.machineName,
          branch ? `分支 ${branch}` : "",
        ]
          .filter(Boolean)
          .join(" · ");

        return (
          <div className="bosun-msearch__detail" data-testid="palette-mobile-preview">
            {fullMeta && (
              <div className="bosun-msearch__detail-branch truncate">{fullMeta}</div>
            )}
            {recentTurns.length === 0 ? (
              <div className="bosun-msearch__detail-empty">暂无已加载的文本预览，轻点上方条目打开会话。</div>
            ) : (
              recentTurns.map(turn => (
                <div key={turn.id} className="bosun-msearch__detail-turn">
                  <span className="bosun-msearch__detail-sender">{turn.sender}</span>
                  <span className="bosun-msearch__detail-text">{turn.text}</span>
                </div>
              ))
            )}
          </div>
        );
      }
      if (entry.kind === "artifact") {
        const { artifact } = entry.hit;
        return (
          <div className="bosun-msearch__detail" data-testid="palette-mobile-preview">
            <div className="bosun-msearch__detail-branch mono truncate">
              v{artifact.version} · {formatBytes(artifact.bytes)} · {artifact.mime}
            </div>
            <div className="bosun-msearch__detail-text">
              {artifact.previewText
                ? makeSafeExcerpt(artifact.previewText, undefined, 140)
                : "轻点上方条目打开所属会话查看产物。"}
            </div>
          </div>
        );
      }
      if (entry.kind === "project") {
        const { project } = entry;
        return (
          <div className="bosun-msearch__detail" data-testid="palette-mobile-preview">
            {project.branch && <div className="bosun-msearch__detail-branch mono truncate">分支 {project.branch}</div>}
            {project.path && <div className="bosun-msearch__detail-branch mono truncate">{project.path}</div>}
          </div>
        );
      }
      return null;
    };

    return (
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label="搜索会话、消息、产物、项目和命令"
        data-testid="command-palette"
        className="bosun-msearch"
        style={
          visualViewportBox
            ? { top: visualViewportBox.top, height: visualViewportBox.height }
            : undefined
        }
      >
        {/* Top Mobile Header: Shared SearchInput + Filter Icon + Cancel (all 40px, 8px gaps, 16px side gutter) */}
        <header className="bosun-msearch__header">
          <SearchInput
            ref={inputRef}
            variant="mobile"
            role="combobox"
            ariaAutocomplete="list"
            ariaExpanded={true}
            className="bosun-msearch__field"
            testId="command-palette-input"
            clearTestId="search-clear"
            clearLabel="清空搜索"
            ariaLabel="搜索会话、消息、产物、项目和命令"
            placeholder="搜索或 > 命令"
            icon={
              isCommandPrefix ? (
                <Terminal size={18} strokeWidth={1.8} style={{ color: "var(--title)" }} />
              ) : (
                <Search size={18} strokeWidth={1.8} />
              )
            }
            value={query}
            onChange={setQuery}
            onKeyDown={handleInputKeyDown}
            onCompositionStart={() => {
              composingRef.current = true;
            }}
            onCompositionEnd={() => {
              composingRef.current = false;
            }}
            onBlur={() => {
              composingRef.current = false;
            }}
          />

          {!isCommandPrefix && (
            <button
              ref={filterBtnRef}
              type="button"
              data-testid="palette-filter-toggle"
              aria-label={activeFilterCount > 0 ? `筛选条件，已启用 ${activeFilterCount} 项` : "筛选条件"}
              aria-expanded={filterOpen}
              aria-haspopup="dialog"
              className={`bosun-msearch__filter-btn${filterOpen || activeFilterCount > 0 ? " bosun-msearch__filter-btn--active" : ""}`}
              onClick={() => setFilterOpen(v => !v)}
            >
              <SlidersHorizontal size={18} strokeWidth={1.8} aria-hidden="true" />
              {activeFilterCount > 0 && (
                <span className="bosun-msearch__filter-count tabular" data-testid="palette-filter-count">
                  {activeFilterCount}
                </span>
              )}
            </button>
          )}

          <button
            type="button"
            data-testid="search-close"
            className="bosun-msearch__cancel"
            onClick={() => closePalette(true)}
          >
            取消
          </button>
        </header>

        {/* Unified Bosun Capsule Segmented Control (exact approved baseline: 36px capsule rail, 44px touch targets) */}
        {!isCommandPrefix && (
          <div className="bosun-msearch__rail-wrap">
            <SegmentedControl<PaletteCategory>
              role="tablist"
              size="sm"
              equal
              touch
              hideCountsWhenTight
              label="搜索分类"
              testId="palette-tabs"
              value={category}
              onChange={setCategory}
              items={categoryTabs.map(tab => ({
                id: tab.id,
                label: tab.label,
                testId: `palette-tab:${tab.id}`,
                ...(tab.count !== undefined && tab.count > 0 ? { count: tab.count } : {}),
              }))}
            />
          </div>
        )}

        {/* Active Filter Chips — shown ONLY when at least one filter is active */}
        {!isCommandPrefix && activeFilterCount > 0 && (
          <div className="bosun-msearch__chips" data-testid="palette-active-chips">
            {selectedProjectObj && (
              <span className="bosun-msearch__chip" data-testid="palette-chip:project">
                <span className="truncate">{projectDisplayLabel(selectedProjectObj)}</span>
                <button
                  type="button"
                  aria-label="清除项目筛选"
                  data-testid="palette-chip-remove:project"
                  className="bosun-msearch__chip-x"
                  onClick={() => setProjectFilter("all")}
                >
                  <X size={12} strokeWidth={1.8} aria-hidden="true" />
                </button>
              </span>
            )}
            {selectedMachineObj && (
              <span className="bosun-msearch__chip" data-testid="palette-chip:machine">
                <span className="truncate">{selectedMachineObj.name}</span>
                <button
                  type="button"
                  aria-label="清除机器筛选"
                  data-testid="palette-chip-remove:machine"
                  className="bosun-msearch__chip-x"
                  onClick={() => handleMachineFilterChange("all")}
                >
                  <X size={12} strokeWidth={1.8} aria-hidden="true" />
                </button>
              </span>
            )}
            {stateFilter !== "all" && (
              <span className="bosun-msearch__chip" data-testid="palette-chip:state">
                <span>{stateLabelMap[stateFilter]}</span>
                <button
                  type="button"
                  aria-label="清除状态筛选"
                  data-testid="palette-chip-remove:state"
                  className="bosun-msearch__chip-x"
                  onClick={() => setStateFilter("all")}
                >
                  <X size={12} strokeWidth={1.8} aria-hidden="true" />
                </button>
              </span>
            )}
            {includeArchived && (
              <span className="bosun-msearch__chip" data-testid="palette-chip:archived">
                <span>含归档</span>
                <button
                  type="button"
                  aria-label="关闭包含归档"
                  data-testid="palette-chip-remove:archived"
                  className="bosun-msearch__chip-x"
                  onClick={() => setIncludeArchived(false)}
                >
                  <X size={12} strokeWidth={1.8} aria-hidden="true" />
                </button>
              </span>
            )}
            <button
              type="button"
              data-testid="palette-chips-reset"
              className="bosun-msearch__chip-reset"
              onClick={resetAllFilters}
            >
              清空
            </button>
          </div>
        )}

        {/* Flat, Full-Width Mobile Results Stream (zero card squeeze; unobstructed title on Line 1, source + dot status + time on Line 2) */}
        <div className="bosun-msearch__body" role="listbox" aria-label="搜索结果" data-testid="palette">
          {sections.map((section, sectionIdx) => (
            <section
              key={section.id}
              className="bosun-msearch__section"
              data-testid={`palette-section:${section.id}`}
            >
              <div className={`bosun-msearch__group${sectionIdx === 0 ? " bosun-msearch__group--first" : ""}`}>
                <span>{section.title}</span>
                <span className="bosun-msearch__group-count tabular">{section.entries.length}</span>
              </div>
              <div className="bosun-msearch__list">
                {section.entries.map(entry => {
                  const detailOpen = mobileDetailKey === entry.key;
                  const hasDetail = entry.kind !== "command";

                  let iconNode: React.ReactNode;
                  let primaryText = "";
                  let sourcePrimary = "";
                  let sourceSecondary = "";
                  let statusInfo: { text: string; tone: "warning" | "success" | "neutral"; pulse?: boolean } | null = null;
                  let timeText = "";

                  if (entry.kind === "session") {
                    iconNode = <RuntimeLogo runtime={entry.session.runtime} size={16} />;
                    primaryText = taskDisplayTitle(entry.session.title, entry.session.ticket);
                    sourcePrimary = entry.session.project || "";
                    sourceSecondary = entry.session.machine || "";
                    const mStatus = mobileStateBadgeInfo(entry.session);
                    if (mStatus) {
                      statusInfo = {
                        text: mStatus.label,
                        tone: mStatus.tone,
                        pulse: mStatus.tone === "success" && entry.session.running,
                      };
                    }
                    timeText = formatRelativeTime(entry.session.updatedAt);
                  } else if (entry.kind === "message") {
                    iconNode = <MessageSquare size={16} strokeWidth={1.8} />;
                    primaryText = entry.hit.snippet;
                    sourcePrimary = entry.hit.senderLabel;
                    sourceSecondary = entry.hit.threadTitle;
                    timeText = formatRelativeTime(entry.hit.ts);
                  } else if (entry.kind === "artifact") {
                    iconNode = <ArtifactIcon kind={entry.hit.artifact.artifactKind} size={16} />;
                    primaryText = entry.hit.artifact.title;
                    sourcePrimary = entry.hit.artifact.artifactKind;
                    sourceSecondary = entry.hit.threadTitle;
                    timeText = formatRelativeTime(entry.hit.artifact.ts);
                  } else if (entry.kind === "project") {
                    iconNode = <Folder size={16} strokeWidth={1.8} />;
                    primaryText = entry.project.name;
                    sourcePrimary = entry.project.machineName;
                    statusInfo = {
                      text: entry.project.machineOnline ? "在线" : "离线",
                      tone: entry.project.machineOnline ? "success" : "neutral",
                    };
                    timeText = `${entry.project.sessionCount} 会话`;
                  } else {
                    iconNode = <CommandIcon id={entry.command.id} size={16} />;
                    primaryText = entry.command.label;
                    sourcePrimary = entry.command.description;
                  }

                  // Measure visual CJK-equivalent width so 1–2 line titles stay `display: block`
                  // with real `text-wrap: balance` (eliminating 1–2 char orphans), while very long
                  // strings (> 2 lines at 320px) clamp cleanly to 2 lines with ellipsis.
                  let visualUnits = 0;
                  for (const ch of primaryText) {
                    visualUnits += ch.charCodeAt(0) > 0x2e7f ? 1 : 0.56;
                  }
                  const clampLongTitle = visualUnits > 32;
                  const hasFooter = Boolean(statusInfo || timeText);
                  const rowTestId = entry.kind === "message" ? entry.key : `palette:${entry.key}`;

                  return (
                    <div key={entry.key} className="bosun-msearch__row">
                      <div className="bosun-msearch__row-top">
                        <button
                          type="button"
                          role="option"
                          aria-selected={false}
                          data-testid={rowTestId}
                          className="bosun-msearch__row-btn"
                          onClick={() => activateEntry(entry)}
                        >
                          <span className="bosun-msearch__row-icon" aria-hidden="true">
                            {iconNode}
                          </span>
                          <span className="bosun-msearch__row-content">
                            <span
                              className={`bosun-msearch__row-title${clampLongTitle ? " bosun-msearch__row-title--clamp" : ""}`}
                            >
                              {primaryText}
                            </span>
                            {(sourcePrimary || sourceSecondary) && (
                              <span
                                data-testid={`palette-mobile-source:${entry.key}`}
                                className={`bosun-msearch__row-source${!hasFooter ? " bosun-msearch__row-source--wrap" : ""}`}
                              >
                                {sourcePrimary && (
                                  <span className="bosun-msearch__source-primary">{sourcePrimary}</span>
                                )}
                                {sourcePrimary && sourceSecondary && (
                                  <span className="bosun-msearch__meta-sep" aria-hidden="true">·</span>
                                )}
                                {sourceSecondary && (
                                  <span className="bosun-msearch__source-secondary">{sourceSecondary}</span>
                                )}
                              </span>
                            )}
                            {hasFooter && (
                              <span
                                className={`bosun-msearch__row-foot${hasDetail ? " bosun-msearch__row-foot--with-detail" : ""}`}
                              >
                                {statusInfo && (
                                  <span
                                    data-testid={`palette-mobile-status:${entry.key}`}
                                    className="bosun-msearch__status"
                                  >
                                    <StatusDot tone={statusInfo.tone} pulse={Boolean(statusInfo.pulse)} />
                                    <span className="tabular">{statusInfo.text}</span>
                                  </span>
                                )}
                                {statusInfo && timeText && (
                                  <span className="bosun-msearch__meta-sep" aria-hidden="true">·</span>
                                )}
                                {timeText && (
                                  <span
                                    data-testid={`palette-mobile-time:${entry.key}`}
                                    className="bosun-msearch__sub-time tabular"
                                  >
                                    {timeText}
                                  </span>
                                )}
                              </span>
                            )}
                          </span>
                        </button>

                        {hasDetail && (
                          <button
                            type="button"
                            data-testid={`palette-mobile-detail:${entry.key}`}
                            aria-label={detailOpen ? "收起详情" : "预览详情"}
                            aria-expanded={detailOpen}
                            className={`bosun-msearch__detail-btn${detailOpen ? " bosun-msearch__detail-btn--open" : ""}`}
                            onClick={e => {
                              e.stopPropagation();
                              setMobileDetailKey(cur => (cur === entry.key ? null : entry.key));
                            }}
                          >
                            <ChevronDown size={15} strokeWidth={1.8} aria-hidden="true" />
                          </button>
                        )}
                      </div>

                      {detailOpen && renderMobileDetail(entry)}
                    </div>
                  );
                })}
              </div>
            </section>
          ))}

          {flatEntries.length > 0 && !isCommandPrefix && hasQuery && (category === "all" || category === "messages") && messageSearch.hits.length === 0 && (
            <div className="bosun-msearch__empty-msg" data-testid="palette-no-messages">
              没有匹配的消息
            </div>
          )}

          {flatEntries.length === 0 && (
            <EmptyState
              compact
              testId="palette-empty"
              icon={<Search size={24} strokeWidth={1.8} />}
              title={isCommandPrefix ? "没有匹配的命令" : "没有匹配的结果"}
              message={
                activeFilterCount > 0
                  ? "可清除筛选条件或开启包含归档后重试。"
                  : "尝试更换关键词，或输入 > 查看可用命令。"
              }
              {...(activeFilterCount > 0
                ? {
                    actionLabel: "清除筛选",
                    actionTestId: "palette-empty-reset",
                    onAction: resetAllFilters,
                  }
                : query
                  ? {
                      actionLabel: "清空搜索",
                      actionTestId: "palette-empty-clear",
                      onAction: () => {
                        setQuery("");
                        inputRef.current?.focus();
                      },
                    }
                  : {})}
            />
          )}

          <div className="bosun-msearch__scope-note">仅搜索当前账号已加载数据</div>
        </div>

        {/* Shared Bosun BottomSheet for Mobile Filters (drawer.md: no decorative grabber, shared filter chips & switch) */}
        <BottomSheet
          open={!isCommandPrefix && filterOpen}
          title="筛选条件"
          onClose={() => setFilterOpen(false)}
          closeOnEscape={false}
          backdropClassName="sheet-backdrop--elevated"
          backdropTestId="palette-filter-backdrop"
          panelTestId="palette-filter-popover"
          panelRef={filterPopoverRef}
          footer={
            <div className="bosun-msearch__sheet-foot">
              {activeFilterCount > 0 && (
                <button
                  type="button"
                  data-testid="palette-reset-filters"
                  className="btn btn--secondary btn--sm"
                  onClick={resetAllFilters}
                >
                  重置
                </button>
              )}
              <button
                type="button"
                data-testid="palette-filter-done"
                className="btn btn--primary btn--sm"
                onClick={() => setFilterOpen(false)}
              >
                完成
              </button>
            </div>
          }
        >
          <div className="bosun-msearch__sheet-group">
            <div className="bosun-msearch__sheet-label">状态</div>
            <div className="bosun-msearch__pill-grid" data-testid="palette-filter-state">
              {stateOptions.map(opt => (
                <button
                  key={opt.value}
                  type="button"
                  data-testid={`palette-filter-state:${opt.value}`}
                  aria-pressed={stateFilter === opt.value}
                  className="bosun-filter-chip"
                  onClick={() => setStateFilter(opt.value)}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>

          {listedMachines.length > 0 && (
            <div className="bosun-msearch__sheet-group">
              <div className="bosun-msearch__sheet-label">机器</div>
              <div className="bosun-msearch__pill-grid" data-testid="palette-filter-machine">
                <button
                  type="button"
                  data-testid="palette-filter-machine:all"
                  aria-pressed={machineFilter === "all"}
                  className="bosun-filter-chip"
                  onClick={() => handleMachineFilterChange("all")}
                >
                  全部机器
                </button>
                {listedMachines.map(m => (
                  <button
                    key={m.id}
                    type="button"
                    data-testid={`palette-filter-machine:${m.id}`}
                    aria-pressed={machineFilter === m.id}
                    className="bosun-filter-chip"
                    onClick={() => handleMachineFilterChange(m.id)}
                  >
                    {m.name}
                  </button>
                ))}
              </div>
            </div>
          )}

          {mobileProjectsList.length > 0 && (
            <div className="bosun-msearch__sheet-group">
              <div className="bosun-msearch__sheet-label">项目</div>
              <div className="bosun-msearch__pill-grid" data-testid="palette-filter-project">
                <button
                  type="button"
                  data-testid="palette-filter-project:all"
                  aria-pressed={projectFilter === "all"}
                  className="bosun-filter-chip"
                  onClick={() => handleProjectFilterChange("all")}
                >
                  全部项目
                </button>
                {mobileProjectsList.map(p => (
                  <button
                    key={p.projectKey}
                    type="button"
                    data-testid={`palette-filter-project:${p.projectKey}`}
                    aria-pressed={projectFilter === p.projectKey}
                    className="bosun-filter-chip"
                    onClick={() => handleProjectFilterChange(p.projectKey)}
                  >
                    {projectDisplayLabel(p)}
                  </button>
                ))}
              </div>
            </div>
          )}

          <div className="bosun-msearch__sheet-row">
            <div style={{ minWidth: 0 }}>
              <div className="bosun-msearch__sheet-row-title" id="msearch-archived-label">
                包含已归档内容
              </div>
              <div className="bosun-msearch__sheet-row-sub" id="msearch-archived-desc">
                默认隐藏已归档会话、消息与产物
              </div>
            </div>
            <button
              type="button"
              role="switch"
              data-testid="search-archived"
              aria-checked={includeArchived}
              aria-pressed={includeArchived}
              aria-labelledby="msearch-archived-label"
              aria-describedby="msearch-archived-desc"
              className={`bosun-switch${includeArchived ? " bosun-switch--on" : ""}`}
              onClick={() => setIncludeArchived(v => !v)}
            >
              <span className="bosun-switch__thumb" />
            </button>
          </div>
        </BottomSheet>
      </div>
    );
  }

  return (
    <div
      className="bosun-dialog-backdrop bosun-dialog-backdrop--palette"
      data-testid="command-palette-backdrop"
      onClick={() => closePalette(true)}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label="搜索会话、消息、产物、项目和命令"
        data-testid="command-palette"
        className="bosun-palette"
        onClick={e => e.stopPropagation()}
      >
        {/* Single Top Search Row reusing shared SearchInput (preserves desktop appearance, filter trigger & Esc shortcut) */}
        <SearchInput
          ref={inputRef}
          variant="palette"
          role="combobox"
          ariaAutocomplete="list"
          ariaExpanded={true}
          className="bosun-palette__input-row"
          testId="command-palette-input"
          clearTestId="search-clear"
          clearLabel="清空搜索"
          ariaLabel="搜索会话、消息、产物、项目和命令"
          placeholder="搜索会话、消息、产物、项目，或输入 > 执行命令…"
          icon={
            isCommandPrefix ? (
              <Terminal size={16} strokeWidth={1.8} style={{ color: "var(--warning-fg)" }} />
            ) : (
              <Search size={16} strokeWidth={1.8} />
            )
          }
          value={query}
          onChange={setQuery}
          onKeyDown={handleInputKeyDown}
          onCompositionStart={() => {
            composingRef.current = true;
          }}
          onCompositionEnd={() => {
            composingRef.current = false;
          }}
          onBlur={() => {
            composingRef.current = false;
          }}
          trailing={
            <>
              {!isCommandPrefix && (
                <button
                  ref={filterBtnRef}
                  type="button"
                  data-testid="palette-filter-toggle"
                  aria-label="筛选条件"
                  aria-expanded={filterOpen}
                  aria-haspopup="dialog"
                  className={`bosun-palette__filter-btn${filterOpen || activeFilterCount > 0 ? " bosun-palette__filter-btn--active" : ""}`}
                  onClick={() => setFilterOpen(v => !v)}
                >
                  <SlidersHorizontal size={14} strokeWidth={1.8} />
                  {activeFilterCount > 0 && (
                    <span className="bosun-palette__filter-badge tabular" data-testid="palette-filter-count">
                      {activeFilterCount}
                    </span>
                  )}
                </button>
              )}
              <button
                type="button"
                data-testid="search-close"
                aria-label="关闭搜索"
                className="bosun-palette__esc-btn mono"
                onClick={() => closePalette(true)}
              >
                Esc
              </button>
            </>
          }
        />

        {/* Icon-triggered Filter Popover (replaces always-visible filter strip) */}
        {!isCommandPrefix && filterOpen && (
          <div
            ref={filterPopoverRef}
            role="region"
            aria-label="搜索筛选条件"
            data-testid="palette-filter-popover"
            className="bosun-palette__filter-popover"
          >
            <div className="bosun-palette__filter-field">
              <span className="bosun-palette__filter-label">项目</span>
              <ChoiceSelect
                testId="palette-filter-project"
                ariaLabel="按项目筛选"
                align="end"
                fullWidth
                value={projectFilter}
                options={projectOptions}
                onChange={handleProjectFilterChange}
              />
            </div>
            <div className="bosun-palette__filter-field">
              <span className="bosun-palette__filter-label">机器</span>
              <ChoiceSelect
                testId="palette-filter-machine"
                ariaLabel="按机器筛选"
                align="end"
                fullWidth
                value={machineFilter}
                options={machineOptions}
                onChange={handleMachineFilterChange}
              />
            </div>
            <div className="bosun-palette__filter-field">
              <span className="bosun-palette__filter-label">状态</span>
              <ChoiceSelect<PaletteStateFilter>
                testId="palette-filter-state"
                ariaLabel="按状态筛选"
                align="end"
                fullWidth
                value={stateFilter}
                options={stateOptions}
                onChange={setStateFilter}
              />
            </div>
            <div className="bosun-palette__filter-foot">
              <button
                type="button"
                data-testid="search-archived"
                aria-pressed={includeArchived}
                className={`bosun-palette__archived-btn${includeArchived ? " bosun-palette__archived-btn--on" : ""}`}
                onClick={() => setIncludeArchived(v => !v)}
              >
                {includeArchived ? "已包含归档" : "包含归档"}
              </button>
              {activeFilterCount > 0 && (
                <button
                  type="button"
                  data-testid="palette-reset-filters"
                  className="bosun-palette__reset-btn"
                  onClick={resetAllFilters}
                >
                  重置
                </button>
              )}
            </div>
          </div>
        )}

        {/* Compact Category Navigation (hidden only in `>` command mode) */}
        {!isCommandPrefix && (
          <div className="bosun-palette__nav-bar">
            <SegmentedControl<PaletteCategory>
              role="tablist"
              size="sm"
              scrollable
              label="搜索分类"
              testId="palette-tabs"
              value={category}
              onChange={next => {
                setCategory(next);
                inputRef.current?.focus();
              }}
              items={categoryTabs.map(tab => ({
                id: tab.id,
                label: tab.label,
                testId: `palette-tab:${tab.id}`,
                ...(tab.count !== undefined && tab.count > 0 ? { count: tab.count } : {}),
              }))}
            />
          </div>
        )}

        {/* Active Filter Chips — rendered ONLY when at least one filter is active */}
        {!isCommandPrefix && activeFilterCount > 0 && (
          <div className="bosun-palette__active-chips" data-testid="palette-active-chips">
            {selectedProjectObj && (
              <span className="bosun-palette__chip" data-testid="palette-chip:project">
                <span>项目：{projectDisplayLabel(selectedProjectObj)}</span>
                <button
                  type="button"
                  aria-label="清除项目筛选"
                  data-testid="palette-chip-remove:project"
                  className="bosun-palette__chip-x"
                  onClick={() => setProjectFilter("all")}
                >
                  <X size={11} strokeWidth={2} />
                </button>
              </span>
            )}
            {selectedMachineObj && (
              <span className="bosun-palette__chip" data-testid="palette-chip:machine">
                <span>机器：{selectedMachineObj.name}</span>
                <button
                  type="button"
                  aria-label="清除机器筛选"
                  data-testid="palette-chip-remove:machine"
                  className="bosun-palette__chip-x"
                  onClick={() => handleMachineFilterChange("all")}
                >
                  <X size={11} strokeWidth={2} />
                </button>
              </span>
            )}
            {stateFilter !== "all" && (
              <span className="bosun-palette__chip" data-testid="palette-chip:state">
                <span>状态：{stateLabelMap[stateFilter]}</span>
                <button
                  type="button"
                  aria-label="清除状态筛选"
                  data-testid="palette-chip-remove:state"
                  className="bosun-palette__chip-x"
                  onClick={() => setStateFilter("all")}
                >
                  <X size={11} strokeWidth={2} />
                </button>
              </span>
            )}
            {includeArchived && (
              <span className="bosun-palette__chip" data-testid="palette-chip:archived">
                <span>包含归档</span>
                <button
                  type="button"
                  aria-label="关闭包含归档"
                  data-testid="palette-chip-remove:archived"
                  className="bosun-palette__chip-x"
                  onClick={() => setIncludeArchived(false)}
                >
                  <X size={11} strokeWidth={2} />
                </button>
              </span>
            )}
            <button
              type="button"
              data-testid="palette-chips-reset"
              className="bosun-palette__reset-btn"
              onClick={resetAllFilters}
            >
              清空筛选
            </button>
          </div>
        )}

        {/* Single-Column Results Stream with In-Place Expanded Preview on Selected Row */}
        <div className="bosun-palette__body" role="listbox" aria-label="搜索结果" data-testid="palette">
          {sections.map((section, sectionIdx) => (
            <div key={section.id} className="bosun-palette__section" data-testid={`palette-section:${section.id}`}>
              <div className={`bosun-palette__group${sectionIdx === 0 ? " bosun-palette__group--first" : ""}`}>
                {section.title}
              </div>
              {section.entries.map(entry => {
                const isSelected = selectedEntry?.key === entry.key;

                if (entry.kind === "session") {
                  const title = taskDisplayTitle(entry.session.title, entry.session.ticket);
                  const badge = stateBadgeInfo(entry.session);
                  const detail = [entry.session.project, entry.session.machine].filter(Boolean).join(" · ");
                  return (
                    <div
                      key={entry.key}
                      ref={el => {
                        if (el) rowRefs.current.set(entry.key, el);
                        else rowRefs.current.delete(entry.key);
                      }}
                      role="option"
                      aria-selected={isSelected}
                      data-testid={`palette:${entry.key}`}
                      className={`bosun-palette__row${isSelected ? " bosun-palette__row--selected" : ""}${isSelected && badge.tone === "warning" ? " bosun-palette__row--warm" : ""}`}
                      onMouseEnter={e => handleRowHover(entry.key, e)}
                      onClick={() => activateEntry(entry)}
                    >
                      <div className="bosun-palette__row-head">
                        <span style={{ flexShrink: 0, display: "inline-flex" }}>
                          <RuntimeTile runtime={entry.session.runtime} status={entry.session.status} size={18} />
                        </span>
                        <span className="bosun-palette__item-main">
                          {entry.session.ticket && (
                            <span className="bosun-palette__ticket mono truncate">{entry.session.ticket}</span>
                          )}
                          <span className={`truncate bosun-palette__label${isSelected ? " bosun-palette__label--active" : ""}`}>
                            {title}
                          </span>
                        </span>
                        <span className="bosun-palette__meta-right">
                          {isSelected ? (
                            <span className={`badge badge--${badge.tone}`}>{badge.label}</span>
                          ) : (
                            detail && <span className="bosun-palette__detail truncate">{detail}</span>
                          )}
                          <span className="bosun-palette__when tabular">{formatRelativeTime(entry.session.updatedAt)}</span>
                        </span>
                      </div>
                      {isSelected && renderInlinePreview(entry)}
                    </div>
                  );
                }

                if (entry.kind === "message") {
                  return (
                    <div
                      key={entry.key}
                      ref={el => {
                        if (el) rowRefs.current.set(entry.key, el);
                        else rowRefs.current.delete(entry.key);
                      }}
                      role="option"
                      aria-selected={isSelected}
                      data-testid={entry.key}
                      className={`bosun-palette__row${isSelected ? " bosun-palette__row--selected" : ""}`}
                      onMouseEnter={e => handleRowHover(entry.key, e)}
                      onClick={() => activateEntry(entry)}
                    >
                      <div className="bosun-palette__row-head">
                        <span className="bosun-palette__cmd-icon" aria-hidden="true">
                          <MessageSquare size={14} strokeWidth={1.8} />
                        </span>
                        <span className="bosun-palette__item-main">
                          <span className={`truncate bosun-palette__label${isSelected ? " bosun-palette__label--active" : ""}`}>
                            {entry.hit.threadTitle}
                          </span>
                          <span className="bosun-palette__hit-sender">{entry.hit.senderLabel}</span>
                        </span>
                        <span className="bosun-palette__meta-right">
                          <span className="bosun-palette__when tabular">{formatRelativeTime(entry.hit.ts)}</span>
                        </span>
                      </div>
                      {!isSelected && (
                        <div className="truncate bosun-palette__hit-snippet-compact">{entry.hit.snippet}</div>
                      )}
                      {isSelected && renderInlinePreview(entry)}
                    </div>
                  );
                }

                if (entry.kind === "artifact") {
                  return (
                    <div
                      key={entry.key}
                      ref={el => {
                        if (el) rowRefs.current.set(entry.key, el);
                        else rowRefs.current.delete(entry.key);
                      }}
                      role="option"
                      aria-selected={isSelected}
                      data-testid={`palette:${entry.key}`}
                      className={`bosun-palette__row${isSelected ? " bosun-palette__row--selected" : ""}`}
                      onMouseEnter={e => handleRowHover(entry.key, e)}
                      onClick={() => activateEntry(entry)}
                    >
                      <div className="bosun-palette__row-head">
                        <span className="bosun-palette__cmd-icon" aria-hidden="true">
                          <ArtifactIcon kind={entry.hit.artifact.artifactKind} />
                        </span>
                        <span className="bosun-palette__item-main">
                          <span className={`truncate bosun-palette__label${isSelected ? " bosun-palette__label--active" : ""}`}>
                            {entry.hit.artifact.title}
                          </span>
                        </span>
                        <span className="bosun-palette__meta-right">
                          {isSelected ? (
                            <span className="badge badge--info">产物 · {entry.hit.artifact.artifactKind}</span>
                          ) : (
                            <span className="bosun-palette__detail truncate">{entry.hit.threadTitle}</span>
                          )}
                          <span className="bosun-palette__when tabular">{formatRelativeTime(entry.hit.artifact.ts)}</span>
                        </span>
                      </div>
                      {isSelected && renderInlinePreview(entry)}
                    </div>
                  );
                }

                if (entry.kind === "project") {
                  return (
                    <div
                      key={entry.key}
                      ref={el => {
                        if (el) rowRefs.current.set(entry.key, el);
                        else rowRefs.current.delete(entry.key);
                      }}
                      role="option"
                      aria-selected={isSelected}
                      data-testid={`palette:${entry.key}`}
                      className={`bosun-palette__row${isSelected ? " bosun-palette__row--selected" : ""}`}
                      onMouseEnter={e => handleRowHover(entry.key, e)}
                      onClick={() => activateEntry(entry)}
                    >
                      <div className="bosun-palette__row-head">
                        <span className="bosun-palette__cmd-icon" aria-hidden="true">
                          <Folder size={15} strokeWidth={1.8} />
                        </span>
                        <span className="bosun-palette__item-main">
                          <span className={`truncate bosun-palette__label${isSelected ? " bosun-palette__label--active" : ""}`}>
                            {entry.project.name}
                          </span>
                          <span className="bosun-palette__hit-sender">{entry.project.machineName}</span>
                        </span>
                        <span className="bosun-palette__meta-right">
                          {isSelected ? (
                            <span className={`badge badge--${entry.project.machineOnline ? "success" : "neutral"}`}>
                              {entry.project.machineOnline ? "在线" : "离线"}
                            </span>
                          ) : null}
                          <span className="bosun-palette__when tabular">{entry.project.sessionCount} 会话</span>
                        </span>
                      </div>
                      {isSelected && renderInlinePreview(entry)}
                    </div>
                  );
                }

                return (
                  <div
                    key={entry.key}
                    ref={el => {
                      if (el) rowRefs.current.set(entry.key, el);
                      else rowRefs.current.delete(entry.key);
                    }}
                    role="option"
                    aria-selected={isSelected}
                    data-testid={`palette:${entry.key}`}
                    className={`bosun-palette__row${isSelected ? " bosun-palette__row--selected" : ""}`}
                    onMouseEnter={e => handleRowHover(entry.key, e)}
                    onClick={() => activateEntry(entry)}
                  >
                    <div className="bosun-palette__row-head">
                      <span className="bosun-palette__cmd-icon" aria-hidden="true">
                        <CommandIcon id={entry.command.id} />
                      </span>
                      <span className={`truncate bosun-palette__label${isSelected ? " bosun-palette__label--active" : ""}`} style={{ flex: 1 }}>
                        {entry.command.label}
                      </span>
                      {entry.command.shortcut && (
                        <span className="bosun-palette__shortcut mono">{entry.command.shortcut}</span>
                      )}
                    </div>
                    {isSelected && renderInlinePreview(entry)}
                  </div>
                );
              })}
            </div>
          ))}

          {!isCommandPrefix && hasQuery && (category === "all" || category === "messages") && messageSearch.hits.length === 0 && (
            <div className="bosun-palette__empty-msg" data-testid="palette-no-messages">
              没有匹配的消息
            </div>
          )}

          {flatEntries.length === 0 && (
            <div className="bosun-palette__empty-state" data-testid="palette-empty">
              <div style={{ fontSize: 13.5, fontWeight: 500, color: "var(--subtitle)" }}>
                {isCommandPrefix ? "没有匹配的命令" : "没有匹配的结果"}
              </div>
              <div style={{ fontSize: 12, color: "var(--helper)" }}>
                {activeFilterCount > 0
                  ? "可清除筛选条件或在筛选器中开启「包含归档」。"
                  : "仅搜索当前账号已加载的会话、消息、产物与项目。"}
              </div>
            </div>
          )}
        </div>

        {/* Calm Footer */}
        <div className="bosun-palette__footer">
          <div className="bosun-palette__footer-keys">
            <span>↑↓ 展开预览</span>
            <span>↵ 打开 / 执行</span>
            <span>&gt; 命令</span>
            <span>Esc 返回</span>
          </div>
          <span className="bosun-palette__footer-hint">仅搜索当前账号已加载数据</span>
        </div>
      </div>
    </div>
  );
}
