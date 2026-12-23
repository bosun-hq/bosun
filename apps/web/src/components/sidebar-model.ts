import type {
  ConnectionState,
  Machine,
  MachineId,
  SubtaskItem,
  ThreadId,
  ThreadSummary,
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

export const GROUP_MODE_LABEL: Readonly<Record<SidebarGroupMode, string>> = {
  project: "按项目",
  machine: "按机器",
  status: "按状态",
};

export const STATUS_FILTER_LABEL: Readonly<Record<SidebarStatusFilter, string>> = {
  all: "全部",
  attention: "待处理",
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

export function threadTicket(thread: Pick<ThreadSummary, "title" | "location">): string | null {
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

export function threadTaskStatus(
  thread: ThreadSummary,
  threadSubtasks: readonly SubtaskItem[] = [],
): TaskStatus {
  const subWaiting = threadSubtasks.some(
    s => s.state === "waiting_approval" || s.state === "waiting_input",
  );
  if (thread.waiting.length > 0 || thread.badge === "waiting_approval" || subWaiting) return "waiting";
  const subRunning = threadSubtasks.some(s => s.state === "running");
  if (thread.running || thread.badge === "running" || subRunning) return "running";
  if (thread.badge === "new_result") return "review";
  if (thread.messageCount === 0) return "todo";
  return "idle";
}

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

function sortGroupThreads(threads: readonly ThreadSummary[]): ThreadSummary[] {
  return [...threads].sort((a, b) => Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)) || b.updatedAt - a.updatedAt);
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

export function buildSidebarGroups(input: {
  threads: readonly ThreadSummary[];
  machines: readonly Machine[];
  subtasksByParent: ReadonlyMap<ThreadId, readonly SubtaskItem[]>;
  filter: SidebarFilterState;
  expandedGroups: ReadonlySet<string>;
  selectedId: ThreadId | null;
  groupLimit?: number;
}): SidebarGroup[] {
  const { filter, machines, subtasksByParent, expandedGroups, selectedId } = input;
  const limit = input.groupLimit ?? DEFAULT_GROUP_LIMIT;
  const machineMap = new Map(machines.map(m => [m.id, m]));
  const statusOf = (t: ThreadSummary) => threadTaskStatus(t, subtasksByParent.get(t.id) ?? []);
  const q = filter.query.trim().toLowerCase();
  const hasQuery = Boolean(q);
  const hasFilter = hasQuery || filter.machineId !== null || filter.status !== "all";
  const words = q.split(/\s+/).filter(Boolean);

  const filtered = input.threads.filter(t => {
    if (filter.machineId && t.location.machineId !== filter.machineId) return false;
    const st = statusOf(t);
    if (!matchesStatusFilter(st, filter.status)) return false;
    if (words.length > 0) {
      const ticket = threadTicket(t) ?? "";
      const fields = [
        ticket,
        t.title,
        t.location.project || "无项目",
        machineMap.get(t.location.machineId)?.name ?? t.location.machineName,
        t.location.branch,
        t.location.runtime,
        TASK_STATUS_LABEL[st],
      ].map(s => s.toLowerCase());
      if (!words.every(w => fields.some(f => f.includes(w)))) return false;
    }
    return true;
  });

  if (filter.groupBy === "status") {
    const buckets = new Map<TaskStatus, ThreadSummary[]>();
    for (const t of sortGroupThreads(filtered)) {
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

  if (filter.groupBy === "machine") {
    const byMachine = new Map<MachineId, ThreadSummary[]>();
    for (const t of filtered) {
      const list = byMachine.get(t.location.machineId) ?? [];
      list.push(t);
      byMachine.set(t.location.machineId, list);
    }
    const keys = [...byMachine.keys()].sort((a, b) => {
      const ma = machineMap.get(a);
      const mb = machineMap.get(b);
      const onlineDiff = Number(Boolean(mb?.online)) - Number(Boolean(ma?.online));
      if (onlineDiff !== 0) return onlineDiff;
      const ta = Math.max(...(byMachine.get(a)?.map(x => x.updatedAt) ?? [0]));
      const tb = Math.max(...(byMachine.get(b)?.map(x => x.updatedAt) ?? [0]));
      return tb - ta || (ma?.name ?? a).localeCompare(mb?.name ?? b);
    });
    return keys.map(machineId => {
      const key = `machine:${machineId}`;
      const m = machineMap.get(machineId);
      const list = sortGroupThreads(byMachine.get(machineId)!);
      const folded = foldGroupThreads(list, statusOf, { expanded: hasQuery || expandedGroups.has(key), selectedId, limit });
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

  // Default `"project"` mode: consolidate same logical project name across different machines
  // while keeping distinct projectIds on the same machine separate (`sidebar-tasks.ts:408-455`).
  type ProjectBucket = {
    key: string;
    name: string;
    threads: ThreadSummary[];
    machineIds: Set<MachineId>;
    machineProjectIds: Map<MachineId, string>;
    fallbackMachineName: string;
    scratch: boolean;
  };
  const buckets = new Map<string, ProjectBucket>();
  const ensureBucket = (
    name: string,
    machineId: MachineId,
    machineNameFallback: string,
    projectIdentity: string,
    scratch: boolean,
  ): ProjectBucket => {
    const logicalKey = scratch ? `scratch:${machineId}` : `project:${name.toLowerCase()}`;
    const singleKey = `${machineId}:${projectIdentity}`;
    let key = logicalKey;
    const existing = buckets.get(logicalKey);
    if (existing) {
      const seenOnMachine = existing.machineProjectIds.get(machineId);
      if (seenOnMachine !== undefined && seenOnMachine !== projectIdentity) {
        key = singleKey;
      }
    }
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = {
        key,
        name,
        threads: [],
        machineIds: new Set([machineId]),
        machineProjectIds: new Map([[machineId, projectIdentity]]),
        fallbackMachineName: machineNameFallback,
        scratch,
      };
      buckets.set(key, bucket);
    } else {
      bucket.machineIds.add(machineId);
      if (!bucket.machineProjectIds.has(machineId)) {
        bucket.machineProjectIds.set(machineId, projectIdentity);
      }
    }
    return bucket;
  };

  for (const t of filtered) {
    const projName = t.location.project.trim() || "无项目";
    const scratch = t.location.workspaceMode === "scratch" || !t.location.project.trim();
    const projectIdentity = t.location.projectId ?? projName;
    const bucket = ensureBucket(projName, t.location.machineId, t.location.machineName, projectIdentity, scratch);
    bucket.threads.push(t);
  }

  // Include registered projects with 0 threads when no active filter narrows the list
  if (!hasFilter) {
    for (const m of machines) {
      if (filter.machineId && m.id !== filter.machineId) continue;
      for (const p of m.projects) {
        ensureBucket(p.name, m.id, m.name, p.id, false);
      }
    }
  }

  const ordered = [...buckets.values()].sort((a, b) => {
    const aHas = a.threads.length > 0 ? 1 : 0;
    const bHas = b.threads.length > 0 ? 1 : 0;
    if (aHas !== bHas) return bHas - aHas;
    const aMax = a.threads.reduce((m, t) => Math.max(m, t.updatedAt), 0);
    const bMax = b.threads.reduce((m, t) => Math.max(m, t.updatedAt), 0);
    if (aMax !== bMax) return bMax - aMax;
    return a.name.localeCompare(b.name);
  });

  return ordered.map(bucket => {
    const list = sortGroupThreads(bucket.threads);
    const machineIds = [...bucket.machineIds];
    const singleMachineId = machineIds.length === 1 ? machineIds[0] : undefined;
    const folded = foldGroupThreads(list, statusOf, {
      expanded: hasQuery || expandedGroups.has(bucket.key),
      selectedId,
      limit,
    });
    let presence: "online" | "offline" | "none" = "none";
    let secondLine = "";
    if (singleMachineId) {
      const m = machineMap.get(singleMachineId);
      const mName = m?.name ?? bucket.fallbackMachineName;
      presence = m ? (m.online ? "online" : "offline") : "none";
      secondLine = presence === "offline" ? `${mName} · 离线` : mName;
    } else {
      const onlineCount = machineIds.filter(id => machineMap.get(id)?.online).length;
      presence = onlineCount > 0 ? "online" : "offline";
      secondLine =
        onlineCount === machineIds.length
          ? `${machineIds.length} 台机器`
          : onlineCount === 0
            ? `${machineIds.length} 台机器 · 离线`
            : `${machineIds.length} 台机器 · ${onlineCount} 在线`;
    }
    return {
      key: bucket.key,
      kind: "project",
      name: bucket.name,
      ...(singleMachineId ? { machineId: singleMachineId } : {}),
      machineIds,
      presence,
      secondLine,
      threads: list,
      ...folded,
      counts: countGroup(list, statusOf),
      showMachineOnRows: machineIds.length > 1,
      showProjectOnRows: false,
    };
  });
}

/** Exact `apps/client/src/ui/Sidebar.tsx:728-733` connection wording. */
export function sidebarConnectionLabel(connection: ConnectionState, isNativeLocal: boolean): string {
  if (isNativeLocal) return "本机加密";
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
      return "离线 · 恢复后同步";
  }
}

/** Exact `apps/client/src/data/status.ts:285-300` status bar responsive density & slot calculation. */
export type StatusDensity = "full" | "medium" | "numbers";

export function statusDensity(mainWidth: number): StatusDensity {
  return mainWidth >= 960 ? "full" : mainWidth >= 720 ? "medium" : "numbers";
}

export function statusSlots(
  mainWidth: number,
  sizes?: { system: number; readings: readonly number[]; more: number },
): number {
  const cap = ({ full: 3, medium: 2, numbers: 1 } as const)[statusDensity(mainWidth)];
  if (!sizes) return cap;
  const available = mainWidth - sizes.system - 2 * (10 + 4 + 6);
  let taken = 0;
  for (let i = 0; i < Math.min(cap, sizes.readings.length); i++) {
    taken += sizes.readings[i]! + (i ? 17 : 0);
    const extra = i + 1 < sizes.readings.length ? 8 + sizes.more : 0;
    if (taken + extra > available) return i;
  }
  return Math.min(cap, sizes.readings.length);
}
