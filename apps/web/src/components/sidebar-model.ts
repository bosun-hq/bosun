import {
  buildProjectIndex,
  stageAsks,
  type AttentionItem,
  type BosunDataSource,
  type ConnectionState,
  type IncomingTask,
  type LogicalProject,
  type Machine,
  type MachineId,
  type ProjectHome,
  type ProjectHomes,
  type SubtaskItem,
  type ThreadId,
  type ThreadSummary,
} from "@bosun/client-core";

export type TaskStatus = "waiting" | "running" | "review" | "todo" | "idle";
export type SidebarGroupMode = "project" | "machine" | "status";
export type SidebarStatusFilter = "all" | "attention" | "running" | "todo";

export interface SidebarFilterState {
  query: string;
  machineId: MachineId | null;
  status: SidebarStatusFilter;
  groupBy: SidebarGroupMode;
}

export const DEFAULT_GROUP_LIMIT = 5;

export const TASK_STATUS_LABEL: Readonly<Record<TaskStatus, string>> = {
  waiting: "等你处理",
  running: "运行中",
  review: "待验收",
  todo: "待做",
  idle: "",
};

export function isSidebarGroupMode(value: unknown): value is SidebarGroupMode {
  return value === "project" || value === "machine" || value === "status";
}

export function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(item => typeof item === "string");
}

/**
 * What the sidebar remembers of a hidden project. A project's key changes when another checkout of its repository
 * appears or goes away, and the same key can later mean another directory, so the directories count. A key with the
 * address of a repository always means that repository, also when another machine gets a checkout of it. The key also
 * stands in while no machine lists any directory.
 */
export const hiddenProjectIds = (home: Pick<ProjectHome, "key" | "members">): string[] =>
  [home.key, ...home.members.map(m => `${m.machineId}:${m.projectId}`)];

export const isHiddenProject = (home: Pick<ProjectHome, "key" | "members">, hidden: ReadonlySet<string>): boolean => {
  const [key, ...directories] = hiddenProjectIds(home);
  if (hidden.has(key!) && (directories.length === 0 || key!.startsWith("remote:"))) return true;
  return directories.length > 0 && directories.every(id => hidden.has(id));
};

/** Whether the archived threads show in the sidebar, and which one was open when the person closed them. */
export interface ArchivedSection {
  open: boolean;
  closedOver?: ThreadId;
}

export function isArchivedSection(value: unknown): value is ArchivedSection {
  const section = value as ArchivedSection | null;
  return typeof section === "object" && typeof section?.open === "boolean"
    && (section.closedOver === undefined || typeof section.closedOver === "string");
}

export const GROUP_MODE_LABEL: Readonly<Record<SidebarGroupMode, string>> = {
  project: "按项目",
  machine: "按机器",
  status: "按状态",
};

export const STATUS_FILTER_LABEL: Readonly<Record<SidebarStatusFilter, string>> = {
  all: "全部",
  attention: "待跟进",
  running: "运行中",
  todo: "待做",
};

export const STATUS_SECTION_ORDER: readonly TaskStatus[] = ["waiting", "review", "running", "todo", "idle"];

export const STATUS_SECTION_TITLE: Readonly<Record<TaskStatus, string>> = {
  waiting: "等你处理",
  review: "待验收",
  running: "运行中",
  todo: "待做",
  idle: "其他",
};

// Exact non-ticket prefix guard ported from `apps/client/src/data/sidebar-tasks.ts`.
const NON_TICKET_PREFIXES = new Set([
  "UTF", "SHA", "MD", "HTTP", "HTTPS", "TLS", "SSL", "AES", "RSA", "ECDSA",
  "BIP", "ISO", "RFC", "ES", "GPT", "MAC", "ARM", "X", "V", "CPU", "GPU",
  "RAM", "SDK", "API", "SQL", "CSS", "HTML", "JSON", "YAML", "UUID", "JWT",
  "DNS", "TCP", "UDP", "SSH", "PTY", "CLI", "GUI", "UI", "UX", "PR", "MR",
  "CI", "CD", "OS", "IO", "IP", "IPV", "RC", "PRJ", "THR", "DEV", "ACC",
  "ITM", "TSK", "S",
  "NODE", "PHASE", "STEP", "PART", "RETRY", "FIX", "FEAT", "TEST", "IOS",
  "MACOS", "LINUX", "CLAUDE", "CODEX", "REACT", "BUN", "RUST", "GO", "PY",
  "PYTHON", "SWIFT", "ANDROID", "WEB", "APP", "ED", "EC", "VER", "REL",
  "WEEK", "DAY", "STAGE", "TIER", "LEVEL", "ITEM", "TASK", "RUN", "JOB",
  "TRY", "ITER", "PASS", "BUILD", "DRAFT", "TEMP", "WIP",
]);

const URL_ISSUE_RE = /\/(?:issue|browse)\/([A-Za-z]{2,10}-\d{1,6})(?:\/|$|[?#\s])/i;
const URL_GH_ISSUE_RE = /github\.com\/[^/\s]+\/[^/\s]+\/(?:issues|pull)\/(\d{1,6})(?:\/|$|[?#\s])/i;
const UPPER_KEY_RE = /(?:^|[^A-Za-z0-9])([A-Z]{2,10}-\d{1,6})(?=$|[^A-Za-z0-9])/g;
const BRANCH_KEY_RE = /(?:^|[/_\-.])([A-Za-z]{2,10}-\d{1,6})(?=$|[/_\-.])/g;
const HASH_KEY_RE = /(?:^|[\s([/（【，。：:；;])(#\d{1,5})(?=$|[\s)\],.:;!?）】，。：；、])/;
const GENERATED_BRANCH_RE = /^bosun\/(?:thr_|ws_|[a-z0-9]{16,})/i;

function isPlausibleTicket(key: string): boolean {
  const dash = key.indexOf("-");
  if (dash <= 0) return false;
  const prefix = key.slice(0, dash).toUpperCase();
  return !NON_TICKET_PREFIXES.has(prefix);
}

export function extractTicketFromText(text: string | null | undefined, allowHash = false): string | null {
  if (!text) return null;
  const urlMatch = URL_ISSUE_RE.exec(text);
  if (urlMatch?.[1] && isPlausibleTicket(urlMatch[1])) return urlMatch[1].toUpperCase();
  UPPER_KEY_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = UPPER_KEY_RE.exec(text)) !== null) {
    if (match[1] && isPlausibleTicket(match[1])) return match[1];
  }
  if (allowHash) {
    const ghMatch = URL_GH_ISSUE_RE.exec(text);
    if (ghMatch?.[1]) return `#${ghMatch[1]}`;
    const hash = HASH_KEY_RE.exec(text);
    if (hash?.[1]) return hash[1];
  }
  return null;
}

export function extractTicketFromBranch(branch: string | null | undefined): string | null {
  if (!branch) return null;
  const trimmed = branch.trim();
  if (!trimmed || trimmed === "main" || trimmed === "master" || trimmed === "HEAD" || GENERATED_BRANCH_RE.test(trimmed)) {
    return null;
  }
  BRANCH_KEY_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = BRANCH_KEY_RE.exec(trimmed)) !== null) {
    const candidate = match[1]!.toUpperCase();
    if (isPlausibleTicket(candidate)) return candidate;
  }
  return null;
}

export function threadTicket(thread: Pick<ThreadSummary, "title" | "location" | "ticketKey">): string | null {
  if (thread.ticketKey !== undefined) return thread.ticketKey;
  return extractTicketFromText(thread.title, true) ?? extractTicketFromBranch(thread.location.branch);
}

export function taskDisplayTitle(title: string, ticket: string | null): string {
  const trimmed = title.trim();
  if (!ticket || !trimmed) return trimmed || title;
  const escaped = ticket.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const stripped = trimmed
    .replace(new RegExp(`^(?:\\[${escaped}\\]|\\(${escaped}\\)|${escaped})(?:\\s*[:：\\-–—/|·]\\s*|\\s+)`, "i"), "")
    .trim();
  return stripped || trimmed;
}

export function shortBranchLabel(branch: string | null | undefined, ticket: string | null): string | undefined {
  const raw = (branch ?? "").trim();
  if (!raw || raw === "main" || raw === "master" || raw === "HEAD" || GENERATED_BRANCH_RE.test(raw)) return undefined;
  if (ticket && raw.toUpperCase() === ticket.toUpperCase()) return undefined;
  return raw;
}

/** The subtasks of each thread. */
export function subtasksOfThreads(subtasks: readonly SubtaskItem[], threads: readonly ThreadSummary[]): Map<ThreadId, SubtaskItem[]> {
  const map = new Map<ThreadId, SubtaskItem[]>();
  // A subtask's own thread can wait, for its plan for one, before the parent's record says so.
  const waits = new Set(threads.filter(t => t.waiting.length > 0).map(t => t.id));
  for (const s of subtasks) {
    const list = map.get(s.parentThreadId) ?? [];
    list.push(s.state === "running" && s.childThreadId && waits.has(s.childThreadId) ? { ...s, state: "waiting_approval" } : s);
    map.set(s.parentThreadId, list);
  }
  return map;
}

export function threadTaskStatus(
  thread: ThreadSummary,
  threadSubtasks: readonly SubtaskItem[] = [],
): TaskStatus {
  const has = (...states: SubtaskItem["state"][]) => threadSubtasks.some(s => states.includes(s.state));
  // A failed subtask asks for nothing: its result went to this thread. The task list keeps it.
  const subWaiting = has("waiting_approval", "waiting_input") || threadSubtasks.some(s => stageAsks(s));
  if (thread.waiting.length > 0 || thread.badge === "waiting_approval" || subWaiting) return "waiting";
  const subRunning = has("queued", "running", "paused");
  if (thread.running || thread.badge === "running" || subRunning) return "running";
  if (thread.imported) return "idle";
  // A reply that came after the mark is something new to look at.
  const newResult = thread.badge === "new_result";
  const mark = newResult && thread.updatedAt > (thread.workStatus?.at ?? 0) ? undefined : thread.workStatus?.value;
  if (mark) return mark === "review" || mark === "todo" ? mark : "idle";
  if (newResult) return "review";
  if (thread.messageCount === 0) return "todo";
  return "idle";
}

/** Put aside with 存为待做. It stays out of the list until it goes on, or the user asks for what is to be done. */
export const isPutAside = (t: ThreadSummary, status: TaskStatus): boolean => status === "todo" && t.workStatus?.value === "todo" && !t.pinned;

export function matchesStatusFilter(status: TaskStatus, filter: SidebarStatusFilter): boolean {
  switch (filter) {
    case "all":
      return true;
    case "attention":
      return status === "waiting" || status === "review";
    case "running":
      return status === "running";
    case "todo":
      return status === "todo";
  }
}

export function statusFilterCounts(
  threads: readonly ThreadSummary[],
  subtasksByParent: ReadonlyMap<ThreadId, readonly SubtaskItem[]>,
): Record<SidebarStatusFilter, number> {
  const counts: Record<SidebarStatusFilter, number> = { all: threads.length, attention: 0, running: 0, todo: 0 };
  for (const t of threads) {
    const st = threadTaskStatus(t, subtasksByParent.get(t.id) ?? []);
    // 全部 is the list, which leaves these out.
    if (isPutAside(t, st)) counts.all -= 1;
    if (st === "waiting" || st === "review") counts.attention += 1;
    else if (st === "running") counts.running += 1;
    else if (st === "todo") counts.todo += 1;
  }
  return counts;
}

export interface GroupCounts {
  waiting: number;
  running: number;
  review: number;
  todo: number;
  total: number;
}

export interface GroupSummaryBadge {
  key: string;
  text: string;
  tone: "warning" | "success" | "info" | "muted";
}

export function groupSummaryBadges(counts: GroupCounts): GroupSummaryBadge[] {
  const badges: GroupSummaryBadge[] = [];
  if (counts.waiting > 0) badges.push({ key: "waiting", text: `${counts.waiting}等`, tone: "warning" });
  if (counts.running > 0) badges.push({ key: "running", text: `${counts.running}跑`, tone: "success" });
  if (counts.review > 0) badges.push({ key: "review", text: `${counts.review}验`, tone: "info" });
  if (counts.todo > 0) badges.push({ key: "todo", text: `${counts.todo}待`, tone: "muted" });
  return badges;
}

export interface SidebarGroup {
  key: string;
  kind: SidebarGroupMode;
  name: string;
  /** The project this group stands for. Absent for sessions without a project. */
  home?: ProjectHome;
  machineId?: MachineId;
  machineIds: MachineId[];
  presence: "online" | "offline" | "none";
  secondLine: string;
  threads: ThreadSummary[];
  visibleThreads: ThreadSummary[];
  hiddenCount: number;
  counts: GroupCounts;
  showMachineOnRows: boolean;
  showProjectOnRows: boolean;
}

/** What was put aside to do later stands after the threads that go on. */
function sortGroupThreads(threads: readonly ThreadSummary[], statusOf: (t: ThreadSummary) => TaskStatus): ThreadSummary[] {
  const later = (t: ThreadSummary) => Number(!t.pinned && statusOf(t) === "todo");
  return [...threads].sort((a, b) => Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)) || later(a) - later(b) || b.updatedAt - a.updatedAt);
}

function foldGroupThreads(
  threads: ThreadSummary[],
  statusOf: (t: ThreadSummary) => TaskStatus,
  opts: { expanded: boolean; selectedId: ThreadId | null; limit: number },
): { visibleThreads: ThreadSummary[]; hiddenCount: number } {
  if (opts.expanded || threads.length <= opts.limit) {
    return { visibleThreads: threads, hiddenCount: 0 };
  }
  const priority = new Set<ThreadId>();
  for (const t of threads) {
    if (t.id === opts.selectedId || t.pinned || statusOf(t) !== "idle") {
      priority.add(t.id);
    }
  }
  let extra = Math.max(0, opts.limit - priority.size);
  const visibleThreads: ThreadSummary[] = [];
  for (const t of threads) {
    if (priority.has(t.id)) {
      visibleThreads.push(t);
    } else if (extra > 0) {
      visibleThreads.push(t);
      extra -= 1;
    }
  }
  return { visibleThreads, hiddenCount: threads.length - visibleThreads.length };
}

function countGroup(threads: readonly ThreadSummary[], statusOf: (t: ThreadSummary) => TaskStatus): GroupCounts {
  const counts: GroupCounts = { waiting: 0, running: 0, review: 0, todo: 0, total: threads.length };
  for (const t of threads) {
    const st = statusOf(t);
    if (st === "waiting") counts.waiting += 1;
    else if (st === "running") counts.running += 1;
    else if (st === "review") counts.review += 1;
    else if (st === "todo") counts.todo += 1;
  }
  return counts;
}

/** Whether a thread fits what the person typed. */
function matchesWords(t: ThreadSummary, query: string, machineName: string | undefined, status = ""): boolean {
  const fields = [
    threadTicket(t) ?? "", t.title, t.location.project || "无项目", machineName ?? t.location.machineName,
    t.location.branch, t.location.runtime, status,
  ].map(s => s.toLowerCase());
  return query.trim().toLowerCase().split(/\s+/).every(w => fields.some(f => f.includes(w)));
}

/** Archived threads have no state to filter by, so only the machine and the typed words count. */
export function shownArchivedThreads(threads: readonly ThreadSummary[], machines: readonly Machine[], filter: Pick<SidebarFilterState, "query" | "machineId">, replaced?: ReadonlyMap<MachineId, Machine>): ThreadSummary[] {
  return threads.filter(t => t.archived && !t.parentThreadId &&
    (!filter.machineId || t.location.machineId === filter.machineId || replaced?.get(t.location.machineId)?.id === filter.machineId) &&
    matchesWords(t, filter.query, machines.find(m => m.id === t.location.machineId)?.name));
}

export function buildSidebarGroups(input: {
  threads: readonly ThreadSummary[];
  machines: readonly Machine[];
  /** The current machine of each old enrollment. Its threads are history of that machine. */
  replaced?: ReadonlyMap<MachineId, Machine>;
  subtasksByParent: ReadonlyMap<ThreadId, readonly SubtaskItem[]>;
  filter: SidebarFilterState;
  expandedGroups: ReadonlySet<string>;
  selectedId: ThreadId | null;
  groupLimit?: number;
  /** Lets a project group open its page, and keeps work under the project whose main chat started it. */
  homes?: ProjectHomes;
}): SidebarGroup[] {
  const { filter, machines, subtasksByParent, expandedGroups, selectedId, replaced = new Map<MachineId, Machine>() } = input;
  const limit = input.groupLimit ?? DEFAULT_GROUP_LIMIT;
  const machineMap = new Map(machines.map(m => [m.id, m]));
  const statusOf = (t: ThreadSummary) => threadTaskStatus(t, subtasksByParent.get(t.id) ?? []);
  const q = filter.query.trim().toLowerCase();
  const hasQuery = Boolean(q);
  const hasFilter = hasQuery || filter.machineId !== null || filter.status !== "all";

  const filtered = input.threads.filter(t => {
    if (filter.machineId && t.location.machineId !== filter.machineId && replaced.get(t.location.machineId)?.id !== filter.machineId) return false;
    const st = statusOf(t);
    if (!matchesStatusFilter(st, filter.status)) return false;
    if (filter.status === "all" && filter.groupBy !== "status" && !hasQuery && t.id !== selectedId && isPutAside(t, st)) return false;
    return matchesWords(t, q, machineMap.get(t.location.machineId)?.name, TASK_STATUS_LABEL[st]);
  });

  if (filter.groupBy === "status") {
    const buckets = new Map<TaskStatus, ThreadSummary[]>();
    for (const t of sortGroupThreads(filtered, statusOf)) {
      const st = statusOf(t);
      const list = buckets.get(st) ?? [];
      list.push(t);
      buckets.set(st, list);
    }
    const groups: SidebarGroup[] = [];
    for (const st of STATUS_SECTION_ORDER) {
      const list = buckets.get(st);
      if (!list?.length) continue;
      const key = `status:${st}`;
      const folded = foldGroupThreads(list, statusOf, { expanded: hasQuery || expandedGroups.has(key), selectedId, limit });
      groups.push({
        key,
        kind: "status",
        name: STATUS_SECTION_TITLE[st],
        machineIds: [...new Set(list.map(t => t.location.machineId))],
        presence: "none",
        secondLine: `${list.length} 个任务`,
        threads: list,
        ...folded,
        counts: countGroup(list, statusOf),
        showMachineOnRows: true,
        showProjectOnRows: true,
      });
    }
    return groups;
  }

  const historyKey = (now: Machine) => `history:${now.id}`;
  const historyLine = (now: Machine, count: number) => `${now.rawName ?? now.name} 重装前 · ${count} 个会话`;

  if (filter.groupBy === "machine") {
    const byMachine = new Map<MachineId, ThreadSummary[]>();
    for (const t of filtered) {
      const now = replaced.get(t.location.machineId);
      const id = now ? historyKey(now) : t.location.machineId;
      const list = byMachine.get(id) ?? [];
      list.push(t);
      byMachine.set(id, list);
    }
    const keys = [...byMachine.keys()].sort((a, b) => {
      const historyDiff = Number(a.startsWith("history:")) - Number(b.startsWith("history:"));
      if (historyDiff !== 0) return historyDiff;
      const ma = machineMap.get(a);
      const mb = machineMap.get(b);
      const onlineDiff = Number(Boolean(mb?.online)) - Number(Boolean(ma?.online));
      if (onlineDiff !== 0) return onlineDiff;
      const ta = Math.max(...(byMachine.get(a)?.map(x => x.updatedAt) ?? [0]));
      const tb = Math.max(...(byMachine.get(b)?.map(x => x.updatedAt) ?? [0]));
      return tb - ta || (ma?.name ?? a).localeCompare(mb?.name ?? b);
    });
    return keys.map(machineId => {
      const list = sortGroupThreads(byMachine.get(machineId)!, statusOf);
      const now = replaced.get(list[0]!.location.machineId);
      const key = now ? machineId : `machine:${machineId}`;
      const m = machineMap.get(machineId);
      const folded = foldGroupThreads(list, statusOf, { expanded: hasQuery || expandedGroups.has(key), selectedId, limit });
      if (now) {
        return {
          key, kind: "machine", name: "历史会话", machineIds: [...new Set(list.map(t => t.location.machineId))], presence: "none",
          secondLine: historyLine(now, list.length), threads: list, ...folded, counts: countGroup(list, statusOf), showMachineOnRows: false, showProjectOnRows: true,
        };
      }
      return {
        key,
        kind: "machine",
        name: m?.name ?? list[0]?.location.machineName ?? machineId,
        machineId,
        machineIds: [machineId],
        presence: m ? (m.online ? "online" : "offline") : "none",
        secondLine: `${m?.online ? "在线" : "离线"} · ${list.length} 个任务`,
        threads: list,
        ...folded,
        counts: countGroup(list, statusOf),
        showMachineOnRows: false,
        showProjectOnRows: true,
      };
    });
  }

  // Default `"project"` mode: one group per project, whichever machines its directories are on.
  type ProjectBucket = {
    home?: ProjectHome;
    key: string;
    name: string;
    threads: ThreadSummary[];
    machineIds: Set<MachineId>;
    fallbackMachineName: string;
    /** Threads outside of a project, from before this machine was set up again. */
    history?: Machine;
  };
  const projects = buildProjectIndex(machines, new Map([...replaced].map(([old, now]) => [old, now.id])));
  const buckets = new Map<string, ProjectBucket>();
  const ensureBucket = (project: Pick<LogicalProject, "key" | "name">, machineId?: MachineId, machineName = ""): ProjectBucket => {
    const home = input.homes?.byKey.get(project.key);
    let bucket = buckets.get(project.key);
    if (!bucket) {
      bucket = {
        ...(home ? { home } : {}),
        key: project.key,
        name: home?.name ?? project.name,
        threads: [],
        machineIds: new Set(),
        fallbackMachineName: machineName,
      };
      buckets.set(project.key, bucket);
    }
    if (machineId) bucket.machineIds.add(machineId);
    return bucket;
  };
  const ensureHome = (home: ProjectHome) => {
    const bucket = ensureBucket(home);
    for (const { machineId } of home.members) bucket.machineIds.add(machineId);
    if (home.members.length === 0 && home.chat) {
      bucket.machineIds.add(home.chat.location.machineId);
      bucket.fallbackMachineName ||= home.chat.location.machineName;
    }
  };

  for (const t of filtered) {
    const project = input.homes?.ofThread(t.id) ?? projects.resolve(t.location);
    const now = replaced.get(t.location.machineId);
    if (now && project.key.startsWith("scratch:")) {
      const bucket = ensureBucket({ key: historyKey(now), name: "历史会话" }, t.location.machineId, t.location.machineName);
      bucket.history = now;
      bucket.threads.push(t);
      continue;
    }
    ensureBucket(project, t.location.machineId, t.location.machineName).threads.push(t);
  }

  // Projects without a matching session: all of them in the plain list, and the ones a typed filter names.
  if (!hasFilter) {
    for (const project of projects.registered) {
      for (const { machineId } of project.members) {
        if (replaced.has(machineId)) continue;
        ensureBucket(project, machineId, machineMap.get(machineId)?.name ?? machineId);
      }
    }
  }
  if (input.homes && filter.machineId === null && filter.status === "all") {
    for (const home of input.homes.list) {
      if (q.split(/\s+/).every(w => home.name.toLowerCase().includes(w))) ensureHome(home);
    }
  }

  const ordered = [...buckets.values()].sort((a, b) => {
    const pinnedDiff = Number(Boolean(b.home?.pinned)) - Number(Boolean(a.home?.pinned));
    if (pinnedDiff !== 0) return pinnedDiff;
    const aHas = a.threads.length > 0 ? 1 : 0;
    const bHas = b.threads.length > 0 ? 1 : 0;
    if (aHas !== bHas) return bHas - aHas;
    const historyDiff = Number(Boolean(a.history)) - Number(Boolean(b.history));
    if (historyDiff !== 0) return historyDiff;
    const aMax = a.threads.reduce((m, t) => Math.max(m, t.updatedAt), 0);
    const bMax = b.threads.reduce((m, t) => Math.max(m, t.updatedAt), 0);
    if (aMax !== bMax) return bMax - aMax;
    return a.name.localeCompare(b.name);
  });

  return ordered.map(bucket => {
    const list = sortGroupThreads(bucket.threads, statusOf);
    const all = [...bucket.machineIds];
    const current = all.filter(id => !replaced.has(id));
    // An old enrollment is not another machine of the project.
    const machineIds = current.length > 0 ? current : all;
    const singleMachineId = machineIds.length === 1 ? machineIds[0] : undefined;
    const folded = foldGroupThreads(list, statusOf, {
      expanded: hasQuery || expandedGroups.has(bucket.key),
      selectedId,
      limit,
    });
    let presence: "online" | "offline" | "none" = "none";
    let secondLine = "";
    if (current.length === 0 && all.length > 0) {
      const now = replaced.get(all[0]!)!;
      secondLine = historyLine(now, list.length);
    } else if (singleMachineId) {
      const m = machineMap.get(singleMachineId);
      const mName = m?.name ?? bucket.fallbackMachineName;
      presence = m && !m.presenceUnknown ? (m.online ? "online" : "offline") : "none";
      secondLine = presence === "offline" ? `${mName} · 离线` : mName;
    } else if (machineIds.length > 1) {
      const onlineCount = machineIds.filter(id => machineMap.get(id)?.online).length;
      presence = onlineCount > 0 ? "online" : "offline";
      secondLine =
        onlineCount === machineIds.length
          ? `${machineIds.length} 台机器`
          : onlineCount === 0
            ? `${machineIds.length} 台机器 · 离线`
            : `${machineIds.length} 台机器 · ${onlineCount} 在线`;
    }
    const extraRepoCheckout =
      bucket.key.startsWith("remote:") && bucket.key.includes("#") && list.length === 0 && !bucket.home?.chat && !bucket.history;
    if (extraRepoCheckout) {
      secondLine = secondLine ? `${secondLine} · 同仓库工作目录` : "同仓库工作目录";
    }
    return {
      key: bucket.key,
      kind: "project",
      name: bucket.name,
      ...(bucket.home ? { home: bucket.home } : {}),
      ...(singleMachineId && !bucket.history ? { machineId: singleMachineId } : {}),
      machineIds,
      presence,
      secondLine,
      threads: list,
      ...folded,
      counts: countGroup(list, statusOf),
      showMachineOnRows: !bucket.history && all.length > 1,
      showProjectOnRows: false,
    };
  });
}

/** The connection to the server. The desktop app stays connected to its own computer without one. */
export function serverConnection(source: BosunDataSource): ConnectionState {
  const connection = source.connection();
  return connection === "connected" && source.serverAway?.() ? "reconnecting" : connection;
}

/** Exact `apps/client/src/ui/Sidebar.tsx:728-733` connection wording. */
export function sidebarConnectionLabel(connection: ConnectionState, isNativeLocal: boolean, slow = false): string {
  if (isNativeLocal) return "本机加密";
  if (slow && (connection === "connecting" || connection === "reconnecting")) return "连不上服务器，正在重试…";
  switch (connection) {
    case "connected":
      return "端到端加密";
    case "connecting":
      return "正在连接…";
    case "reconnecting":
      return "重新连接中…";
    case "needs_recovery":
      return "需要恢复同步";
    case "offline":
      return "连不上服务器";
  }
}

export { statusDensity, statusSlots, type StatusDensity } from "@bosun/client-core";

const WAITING_WORDS: Readonly<Record<Exclude<AttentionItem["kind"], "task_request">, string>> = {
  approval: "批准",
  question: "回答",
  plan: "确认计划",
  secret: "填写密钥",
  stage: "确认阶段",
};
const URGENCY: readonly AttentionItem["kind"][] = ["approval", "question", "plan", "secret", "stage"];

/** What the user is waited for with, as one or two words. */
export const waitingWord = (item: AttentionItem, sourceName?: string): string =>
  item.kind === "task_request" ? `来自 ${sourceName ?? "其他机器"}` : WAITING_WORDS[item.kind];

export interface WaitingRow {
  key: string;
  /** The request that a click goes to. */
  item: AttentionItem;
  title: string;
  ticket: string | null;
  detail: string;
}

/** What 等你处理 counts, everywhere: the rows of what waits for the user now. */
export const waitingOf = (source: BosunDataSource): WaitingRow[] =>
  waitingRows(source.attentionItems(), source.threads(), id => source.incomingTasks?.().find(t => t.id === id)?.sourceName);

/** The same rows, counted for each project. */
export function waitingByProject(rows: readonly WaitingRow[], homes: ProjectHomes, incoming: readonly IncomingTask[] = []): Map<string, number> {
  const counts = new Map<string, number>();
  for (const { item } of rows) {
    const task = item.kind === "task_request" ? incoming.find(t => t.requestId === item.itemId) : undefined;
    const home = task ? homes.ofLocation(task.location) : homes.ofThread(item.threadId);
    if (home) counts.set(home.key, (counts.get(home.key) ?? 0) + 1);
  }
  return counts;
}

/** 等你处理: one row for each session that waits, with what it waits for first and how often. */
export function waitingRows(
  items: readonly AttentionItem[],
  threads: readonly ThreadSummary[],
  sourceNameOf: (id: string) => string | undefined,
): WaitingRow[] {
  const byId = new Map(threads.map(t => [t.id, t]));
  const groups = new Map<string, AttentionItem[]>();
  for (const item of items) {
    // A task from another machine has no session here yet, and a subtask on another machine is its own row.
    const own = item.kind !== "task_request" && byId.get(item.threadId)?.location.machineId === item.machineId;
    const key = own ? item.threadId : item.id;
    groups.set(key, [...(groups.get(key) ?? []), item]);
  }
  return [...groups].map(([key, group]) => {
    const item = [...group].sort((a, b) => URGENCY.indexOf(a.kind) - URGENCY.indexOf(b.kind) || a.ts - b.ts)[0]!;
    const thread = byId.get(item.threadId);
    const parent = thread?.parentThreadId ? byId.get(thread.parentThreadId) : undefined;
    const own = key === item.threadId && thread !== undefined;
    const ticket = own ? threadTicket(thread) : null;
    const away = own ? parent !== undefined && parent.location.machineId !== item.machineId : thread !== undefined;
    const word = waitingWord(item, sourceNameOf(item.id));
    return {
      key,
      item,
      ticket,
      title: taskDisplayTitle(own ? thread.title : item.title, ticket),
      detail: [away && item.machineName, word, group.length > 1 && String(group.length)].filter(Boolean).join(" · "),
    };
  });
}
