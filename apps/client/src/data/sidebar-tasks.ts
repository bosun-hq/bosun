// Pure data model for high-volume sidebar task organization: ticket extraction (100% local, zero external permissions),
// unified task workflow states (waiting / running / review / todo / idle), in-place filtering, project/machine/status
// grouping, collapsed status summaries, and per-group folding. Free of UI imports so root `bun test` covers it directly.
import { TICKET_MAX, type WorkStatus } from "@bosun/protocol";
import { machineName } from "./machine-name";
import type { Project } from "./projects";
import { threadActivity } from "./sidebar-rows";
import { importedAt, isImported } from "./t3";
import { nestedChildIds, topLevelThreads } from "./thread-tree";
import type { Machine, MachineId, ThreadId, ThreadSummary } from "./types";
import { disambiguatedName } from "../projects/label";
import { SCRATCH_LABEL, scratchGroupKey } from "../projects/scratch";

export type TaskStatus = "waiting" | "running" | "review" | "todo" | "idle";
export type SidebarGroupMode = "project" | "machine" | "status";
export type SidebarStatusFilter = "all" | "attention" | "running" | "todo";

export type SidebarFilter = {
  query: string;
  machineId: MachineId | null;
  status: SidebarStatusFilter;
  groupBy: SidebarGroupMode;
};

export const DEFAULT_SIDEBAR_FILTER: SidebarFilter = {
  query: "",
  machineId: null,
  status: "all",
  groupBy: "project",
};

/** Max rows shown by default inside an expanded project/machine group before folding older idle threads. */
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

// Common technical acronyms and branch words followed by digits that are NOT issue/ticket keys.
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

const TICKET_FORBIDDEN = /[\p{Cc}\p{Bidi_Control}]/u;
const URL_ISSUE_RE = /\/(?:issue|browse)\/([A-Za-z]{2,10}-\d{1,6})(?:\/|$|[?#\s])/i;
const URL_GH_ISSUE_RE = /github\.com\/[^/\s]+\/[^/\s]+\/(?:issues|pull)\/(\d{1,6})(?:\/|$|[?#\s])/i;
const UPPER_KEY_RE = /(?:^|[^A-Za-z0-9])([A-Z]{2,10}-\d{1,6})(?=$|[^A-Za-z0-9])/g;
const BRANCH_KEY_RE = /(?:^|[/_\-.])([A-Za-z]{2,10}-\d{1,6})(?=$|[/_\-.])/g;
const HASH_KEY_RE = /(?:^|[\s([/（【，。：:；;])(#\d{1,5})(?=$|[\s)\],.:;!?）】，。：；、])/;
const GENERATED_BRANCH_RE = /^bosun\/(?:thr_|ws_|[a-z0-9]{16,})/i;
const FILLER_PREFIX_RE = /^(?:请帮我|帮我|麻烦帮我|麻烦|请)(?:看一下|看看|查看一下|查看|查一下|修一下|修复一下|修复|处理一下|处理|解决一下|解决|实现一下|实现|做一下|做)[：:\s,，]*/;

function isPlausibleTicket(key: string): boolean {
  const dash = key.indexOf("-");
  if (dash <= 0) return false;
  const prefix = key.slice(0, dash).toUpperCase();
  return !NON_TICKET_PREFIXES.has(prefix);
}

/** Extract a ticket identifier (e.g. BOS-412, ENG-108, or #234) from text or pasted issue URLs, without any network access. */
export function extractTicketFromText(text: string | null | undefined, allowHash = false): string | null {
  if (!text) return null;
  const urlMatch = URL_ISSUE_RE.exec(text);
  if (urlMatch && isPlausibleTicket(urlMatch[1]!)) return urlMatch[1]!.toUpperCase();
  UPPER_KEY_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = UPPER_KEY_RE.exec(text)) !== null) {
    if (isPlausibleTicket(match[1]!)) return match[1]!;
  }
  if (allowHash) {
    const ghMatch = URL_GH_ISSUE_RE.exec(text);
    if (ghMatch) return `#${ghMatch[1]!}`;
    const hash = HASH_KEY_RE.exec(text);
    if (hash) return hash[1]!;
  }
  return null;
}

/** Extract a ticket identifier from a git branch name (e.g. feat/bos-412-sidebar -> BOS-412). */
export function extractTicketFromBranch(branch: string | null | undefined): string | null {
  if (!branch) return null;
  const trimmed = branch.trim();
  if (!trimmed || trimmed === "main" || trimmed === "master" || GENERATED_BRANCH_RE.test(trimmed)) return null;
  BRANCH_KEY_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = BRANCH_KEY_RE.exec(trimmed)) !== null) {
    const candidate = match[1]!.toUpperCase();
    if (isPlausibleTicket(candidate)) return candidate;
  }
  return null;
}

/** Resolve the ticket key shown for a thread: explicit metadata wins (`null` explicitly clears it), else title, else branch. */
export function threadTicket(thread: Pick<ThreadSummary, "ticket" | "title" | "location" | "workspace">): string | null {
  if (thread.ticket !== undefined) {
    if (thread.ticket === null) return null;
    const trimmed = thread.ticket.trim();
    return trimmed || null;
  }
  return extractTicketFromText(thread.title, true)
    ?? extractTicketFromBranch(thread.workspace?.branch ?? thread.location.branch);
}

/** Strip a leading duplicate ticket key from a title so `[BOS-412]` is never immediately followed by `BOS-412`. */
export function taskDisplayTitle(title: string, ticket: string | null): string {
  const trimmed = title.trim();
  if (!ticket || !trimmed) return trimmed || title;
  const escaped = ticket.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const stripped = trimmed
    .replace(new RegExp(`^(?:\\[${escaped}\\]|\\(${escaped}\\)|${escaped})(?:\\s*[:：\\-–—/|·]\\s*|\\s+)`, "i"), "")
    .trim();
  return stripped || trimmed;
}

/** Validate a user-edited ticket key (blank clears it back to null). */
export function ticketEdit(input: string): { ok: true; ticket: string | null } | { ok: false; reason: "too_long" | "invalid" } {
  const trimmed = input.trim();
  if (!trimmed) return { ok: true, ticket: null };
  if (TICKET_FORBIDDEN.test(trimmed)) return { ok: false, reason: "invalid" };
  if ([...trimmed].length > TICKET_MAX) return { ok: false, reason: "too_long" };
  return { ok: true, ticket: trimmed };
}

/** Derive a clean optional ticket + task title from a raw new-thread prompt (strips issue URLs and filler phrases). */
export function extractTaskFromPrompt(prompt: string): { ticket: string | null; title: string } {
  const firstLine = prompt.split(/\r?\n/).map(line => line.trim()).find(Boolean) ?? "";
  const ticket = extractTicketFromText(prompt, true);
  // Extract a human-readable slug from a pasted issue URL if the line is only a URL.
  const urlSlug = /\/issue\/[A-Za-z]{2,10}-\d{1,6}\/([A-Za-z0-9][A-Za-z0-9-_]{2,80})/i.exec(firstLine);
  let cleaned = firstLine
    .replace(/https?:\/\/\S+/gi, " ")
    .replace(FILLER_PREFIX_RE, "")
    .replace(/\s+/g, " ")
    .trim();
  if (ticket) cleaned = taskDisplayTitle(cleaned, ticket);
  if (!cleaned && urlSlug) {
    cleaned = urlSlug[1]!.replace(/[-_]+/g, " ").trim();
  }
  return { ticket, title: cleaned };
}

/** Effective workflow state of a thread for sidebar grouping, badges and filtering. */
export function threadTaskStatus(
  thread: Pick<ThreadSummary, "badge" | "waiting" | "subtasks" | "workStatus" | "messageCount" | "imported">,
  opts: { subtaskWaits?: boolean; retainedReview?: boolean } = {},
): TaskStatus {
  const subtaskNeedsUser = !!opts.subtaskWaits || thread.subtasks.some(
    st => st.state === "waiting_approval" || st.state === "waiting_input" || st.state === "pending_policy",
  );
  const activity = threadActivity(thread, subtaskNeedsUser);
  if (activity === "waiting") return "waiting";
  if (activity === "running" || thread.subtasks.some(st => st.state === "running")) return "running";
  if (isImported(thread)) return "idle";
  if (thread.badge === "new_result" || thread.workStatus === "review" || opts.retainedReview) return "review";
  if (thread.workStatus === "todo") return "todo";
  if (thread.messageCount === 0 && thread.workStatus !== "done" && thread.workStatus !== "in_progress") return "todo";
  return "idle";
}

export function matchesStatusFilter(status: TaskStatus, filter: SidebarStatusFilter): boolean {
  switch (filter) {
    case "all": return true;
    case "attention": return status === "waiting" || status === "review";
    case "running": return status === "running";
    case "todo": return status === "todo";
  }
}

export function matchesSidebarQuery(
  thread: ThreadSummary,
  query: string,
  ctx: { machineLabel: (id: string) => string; status: TaskStatus; ticket?: string | null },
): boolean {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return true;
  const ticket = ctx.ticket ?? threadTicket(thread) ?? "";
  const fields = [
    ticket,
    thread.title,
    thread.location.project || "无项目",
    ctx.machineLabel(thread.location.machineId),
    thread.workspace?.branch ?? thread.location.branch,
    thread.location.runtime,
    TASK_STATUS_LABEL[ctx.status],
  ].map(field => field.toLowerCase());
  return words.every(word => fields.some(field => field.includes(word)));
}

export type StatusFilterCounts = Record<SidebarStatusFilter, number>;

export function statusFilterCounts(
  threads: readonly ThreadSummary[],
  statusOf: (t: ThreadSummary) => TaskStatus,
): StatusFilterCounts {
  const counts: StatusFilterCounts = { all: threads.length, attention: 0, running: 0, todo: 0 };
  for (const thread of threads) {
    const status = statusOf(thread);
    if (status === "waiting" || status === "review") counts.attention += 1;
    else if (status === "running") counts.running += 1;
    else if (status === "todo") counts.todo += 1;
  }
  return counts;
}

export type GroupCounts = { waiting: number; running: number; review: number; todo: number; total: number };

export type GroupSummaryBadge = { key: string; text: string; tone: "warning" | "success" | "info" | "muted" };

export function groupSummaryBadges(counts: GroupCounts): GroupSummaryBadge[] {
  const badges: GroupSummaryBadge[] = [];
  if (counts.waiting > 0) badges.push({ key: "waiting", text: `${counts.waiting}等`, tone: "warning" });
  if (counts.running > 0) badges.push({ key: "running", text: `${counts.running}跑`, tone: "success" });
  if (counts.review > 0) badges.push({ key: "review", text: `${counts.review}验`, tone: "info" });
  if (counts.todo > 0) badges.push({ key: "todo", text: `${counts.todo}待`, tone: "muted" });
  return badges;
}

export function groupCounts(threads: readonly ThreadSummary[], statusOf: (t: ThreadSummary) => TaskStatus): GroupCounts {
  const counts: GroupCounts = { waiting: 0, running: 0, review: 0, todo: 0, total: threads.length };
  for (const thread of threads) {
    const status = statusOf(thread);
    if (status === "waiting") counts.waiting += 1;
    else if (status === "running") counts.running += 1;
    else if (status === "review") counts.review += 1;
    else if (status === "todo") counts.todo += 1;
  }
  return counts;
}

/** Short meaningful git branch for the row's second line; omits default/generated branches and duplicates of the ticket badge. */
export function shortBranchLabel(thread: Pick<ThreadSummary, "location" | "workspace">, ticket: string | null): string | undefined {
  const raw = (thread.workspace?.branch ?? thread.location.branch ?? "").trim();
  if (!raw || raw === "main" || raw === "master" || raw === "HEAD" || GENERATED_BRANCH_RE.test(raw)) return undefined;
  if (ticket && raw.toUpperCase() === ticket.toUpperCase()) return undefined;
  return raw;
}

export type SidebarGroup = {
  key: string;
  kind: SidebarGroupMode;
  name: string;
  /** Present when this group corresponds to a single machine. */
  machineId?: MachineId;
  /** All distinct machines represented in this group. */
  machineIds: MachineId[];
  statusKind?: TaskStatus;
  threads: ThreadSummary[];
  visibleThreads: ThreadSummary[];
  hiddenCount: number;
  counts: GroupCounts;
  showMachineOnRows: boolean;
  showProjectOnRows: boolean;
};

const sortTime = (t: ThreadSummary) => importedAt(t) ?? t.updatedAt;

function foldGroupThreads(
  threads: ThreadSummary[],
  statusOf: (t: ThreadSummary) => TaskStatus,
  opts: { expanded: boolean; selectedId: ThreadId | null; limit: number },
): { visibleThreads: ThreadSummary[]; hiddenCount: number } {
  if (opts.expanded || threads.length <= opts.limit) {
    return { visibleThreads: threads, hiddenCount: 0 };
  }
  const priority = new Set<ThreadId>();
  for (const thread of threads) {
    const status = statusOf(thread);
    if (thread.id === opts.selectedId || thread.pinned || thread.lastRunFailed || status !== "idle") {
      priority.add(thread.id);
    }
  }
  let extra = Math.max(0, opts.limit - priority.size);
  const visibleThreads: ThreadSummary[] = [];
  for (const thread of threads) {
    if (priority.has(thread.id)) {
      visibleThreads.push(thread);
    } else if (extra > 0) {
      visibleThreads.push(thread);
      extra -= 1;
    }
  }
  return { visibleThreads, hiddenCount: threads.length - visibleThreads.length };
}

function sortGroupThreads(threads: ThreadSummary[]): ThreadSummary[] {
  return [...threads].sort((a, b) => Number(!!b.pinned) - Number(!!a.pinned) || sortTime(b) - sortTime(a));
}

/** Build the sidebar's grouped rows for project, machine, or status mode with multi-machine project consolidation and folding. */
export function buildSidebarGroups(input: {
  threads: readonly ThreadSummary[];
  registered?: readonly Project[];
  machines?: readonly Machine[];
  machineLabel: (id: string) => string;
  statusOf: (t: ThreadSummary) => TaskStatus;
  filter: SidebarFilter;
  expandedGroups?: ReadonlySet<string>;
  selectedId?: ThreadId | null;
  groupLimit?: number;
}): SidebarGroup[] {
  const { filter, statusOf, machineLabel } = input;
  const limit = input.groupLimit ?? DEFAULT_GROUP_LIMIT;
  const expanded = input.expandedGroups ?? new Set<string>();
  const selectedId = input.selectedId ?? null;
  const hasQuery = !!filter.query.trim();
  const hasFilter = hasQuery || filter.machineId !== null || filter.status !== "all";

  // Verified child threads stay hidden under their parent across default view and status tabs
  // (e.g. 待处理/待验收/运行中), even if parent and child hold different statuses.
  const hiddenChildren = !hasQuery && !filter.machineId ? nestedChildIds(input.threads) : null;
  const filtered = topLevelThreads(input.threads.filter((thread) => {
    if (hiddenChildren?.has(thread.id)) return false;
    if (filter.machineId && thread.location.machineId !== filter.machineId) return false;
    const status = statusOf(thread);
    if (!matchesStatusFilter(status, filter.status)) return false;
    if (hasQuery && !matchesSidebarQuery(thread, filter.query, { machineLabel, status })) return false;
    return true;
  }));

  if (filter.groupBy === "status") {
    const buckets = new Map<TaskStatus, ThreadSummary[]>();
    for (const thread of sortGroupThreads(filtered)) {
      const status = statusOf(thread);
      const list = buckets.get(status) ?? [];
      list.push(thread);
      buckets.set(status, list);
    }
    const groups: SidebarGroup[] = [];
    for (const status of STATUS_SECTION_ORDER) {
      const threads = buckets.get(status);
      if (!threads?.length) continue;
      const key = `status:${status}`;
      const machineIds = [...new Set(threads.map(t => t.location.machineId))];
      const folded = foldGroupThreads(threads, statusOf, { expanded: hasQuery || expanded.has(key), selectedId, limit });
      groups.push({
        key, kind: "status", name: STATUS_SECTION_TITLE[status], statusKind: status,
        machineIds, threads, ...folded, counts: groupCounts(threads, statusOf),
        showMachineOnRows: true, showProjectOnRows: true,
      });
    }
    return groups;
  }

  if (filter.groupBy === "machine") {
    const byMachine = new Map<MachineId, ThreadSummary[]>();
    for (const thread of [...filtered].sort((a, b) => sortTime(b) - sortTime(a))) {
      const list = byMachine.get(thread.location.machineId) ?? [];
      list.push(thread);
      byMachine.set(thread.location.machineId, list);
    }
    const machineMap = new Map((input.machines ?? []).map(m => [m.id, m]));
    const keys = [...byMachine.keys()].sort((a, b) => {
      const ma = machineMap.get(a), mb = machineMap.get(b);
      const onlineDiff = Number(!!mb?.online) - Number(!!ma?.online);
      if (onlineDiff !== 0) return onlineDiff;
      const ta = byMachine.get(a)?.[0] ? sortTime(byMachine.get(a)![0]!) : 0;
      const tb = byMachine.get(b)?.[0] ? sortTime(byMachine.get(b)![0]!) : 0;
      return tb - ta || machineLabel(a).localeCompare(machineLabel(b));
    });
    return keys.map((machineId) => {
      const key = `machine:${machineId}`;
      const threads = sortGroupThreads(byMachine.get(machineId)!);
      const folded = foldGroupThreads(threads, statusOf, { expanded: hasQuery || expanded.has(key), selectedId, limit });
      return {
        key, kind: "machine", name: machineName(machineMap.get(machineId), machineId),
        machineId, machineIds: [machineId], threads, ...folded, counts: groupCounts(threads, statusOf),
        showMachineOnRows: false, showProjectOnRows: true,
      };
    });
  }

  // Default: "project" mode. Same logical project across *different* machines merges into one group so it never
  // splinters, while distinct projectIds with the same folder name on the *same* machine stay separate.
  type ProjectBucket = {
    logicalKey: string;
    name: string;
    threads: ThreadSummary[];
    machineIds: Set<MachineId>;
    /** Distinct identity keys seen per machine, so two distinct repos with the same name on one machine do not merge. */
    machineProjectIds: Map<MachineId, string>;
    singleKeyCandidate?: string;
    scratch: boolean;
  };
  const buckets = new Map<string, ProjectBucket>();
  const ensureBucket = (
    logicalKey: string,
    name: string,
    machineId: MachineId,
    projectIdentity: string,
    singleKeyCandidate: string,
    scratch: boolean,
  ): ProjectBucket => {
    let key = logicalKey;
    const existing = buckets.get(logicalKey);
    if (existing) {
      const seenOnMachine = existing.machineProjectIds.get(machineId);
      if (seenOnMachine !== undefined && seenOnMachine !== projectIdentity) {
        // Distinct repository sharing the same folder name on the same machine: keep as its own group.
        key = singleKeyCandidate;
      }
    }
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = {
        logicalKey: key,
        name,
        threads: [],
        machineIds: new Set([machineId]),
        machineProjectIds: new Map([[machineId, projectIdentity]]),
        singleKeyCandidate,
        scratch,
      };
      buckets.set(key, bucket);
    } else {
      bucket.machineIds.add(machineId);
      if (!bucket.machineProjectIds.has(machineId)) bucket.machineProjectIds.set(machineId, projectIdentity);
    }
    return bucket;
  };

  for (const thread of [...filtered].sort((a, b) => sortTime(b) - sortTime(a))) {
    const machineId = thread.location.machineId;
    const imported = thread.imported?.data;
    const importedGroup = imported && "group" in imported ? imported.group : undefined;
    const candidate = importedGroup?.kind === "candidate" ? importedGroup.candidate : undefined;
    if (thread.location.scratch) {
      const bucket = ensureBucket("scratch", thread.location.project || SCRATCH_LABEL, machineId, "__scratch__", scratchGroupKey(machineId), true);
      bucket.threads.push(thread);
      continue;
    }
    const rawProject = thread.location.project.trim();
    const name = rawProject || "无项目";
    const identity = thread.location.projectId ?? candidate ?? (rawProject || "__none__");
    const singleKey = `${thread.location.projectId ?? candidate ?? thread.location.project}@${machineId}`;
    const logicalKey = rawProject ? `project:${rawProject.toLowerCase()}` : "project:__none__";
    const bucket = ensureBucket(logicalKey, name, machineId, identity, singleKey, false);
    bucket.threads.push(thread);
  }

  if (!hasFilter && input.registered?.length) {
    const sortedRegistered = [...input.registered].sort(
      (a, b) => (b.lastUsedAt ?? -1) - (a.lastUsedAt ?? -1) || a.name.localeCompare(b.name),
    );
    const seenEmptySingle = new Set<string>();
    for (const project of sortedRegistered) {
      const logicalKey = `project:${project.name.trim().toLowerCase()}`;
      const existing = buckets.get(logicalKey);
      const pairKey = `${project.name}@${project.machineId}`;
      const sameMachineOtherId = existing?.machineProjectIds.get(project.machineId);
      const isSameMachineDistinct = sameMachineOtherId !== undefined && sameMachineOtherId !== project.id && sameMachineOtherId !== project.name;
      if (existing && !isSameMachineDistinct) {
        if (existing.threads.length === 0) {
          existing.machineIds.add(project.machineId);
          existing.machineProjectIds.set(project.machineId, project.id);
        }
        continue;
      }
      const needsDisambig = isSameMachineDistinct || seenEmptySingle.has(pairKey);
      const singleKey = needsDisambig ? `${project.id}@${project.machineId}` : pairKey;
      seenEmptySingle.add(pairKey);
      const displayName = needsDisambig ? disambiguatedName(project) : project.name;
      ensureBucket(needsDisambig ? singleKey : logicalKey, displayName, project.machineId, project.id, singleKey, false);
    }
  }

  const result: SidebarGroup[] = [];
  for (const bucket of buckets.values()) {
    const machineIds = [...bucket.machineIds];
    const singleMachine = machineIds.length === 1 ? machineIds[0]! : undefined;
    const key = singleMachine && bucket.singleKeyCandidate ? bucket.singleKeyCandidate : bucket.logicalKey;
    const threads = sortGroupThreads(bucket.threads);
    const folded = foldGroupThreads(threads, statusOf, { expanded: hasQuery || expanded.has(key), selectedId, limit });
    result.push({
      key, kind: "project", name: bucket.name,
      ...(singleMachine ? { machineId: singleMachine } : {}),
      machineIds, threads, ...folded, counts: groupCounts(threads, statusOf),
      showMachineOnRows: !singleMachine,
      showProjectOnRows: false,
    });
  }
  return result;
}

/** Label shown on line 2 of a multi-machine merged project header (e.g. "Mac Studio · dev-vm"). */
export function multiMachineLine(
  machineIds: readonly MachineId[],
  machineOf: (id: MachineId) => Pick<Machine, "name" | "online" | "presenceUnknown"> | null | undefined,
): { text: string; anyOnline: boolean } {
  let anyOnline = false;
  const names = machineIds.map((id) => {
    const machine = machineOf(id);
    if (machine?.online && !machine.presenceUnknown) anyOnline = true;
    return machineName(machine, id);
  });
  return { text: names.join(" · "), anyOnline };
}

/** Filter choices for the sidebar machine dropdown, with active thread counts. */
export type MachineFilterChoice = {
  id: MachineId | null;
  label: string;
  online?: boolean | undefined;
  presenceUnknown?: boolean | undefined;
  count: number;
};

export function machineFilterChoices(
  machines: readonly Machine[],
  threads: readonly ThreadSummary[],
  machineLabel: (id: string) => string,
): MachineFilterChoice[] {
  const counts = new Map<MachineId, number>();
  for (const thread of threads) {
    counts.set(thread.location.machineId, (counts.get(thread.location.machineId) ?? 0) + 1);
  }
  const knownIds = new Set<MachineId>();
  const rows: MachineFilterChoice[] = [];
  for (const machine of machines) {
    knownIds.add(machine.id);
    rows.push({
      id: machine.id,
      label: machine.name,
      online: machine.online,
      presenceUnknown: machine.presenceUnknown,
      count: counts.get(machine.id) ?? 0,
    });
  }
  for (const [id, count] of counts) {
    if (!knownIds.has(id)) rows.push({ id, label: machineLabel(id), presenceUnknown: true, count });
  }
  rows.sort((a, b) => Number(!!b.online) - Number(!!a.online) || b.count - a.count || a.label.localeCompare(b.label));
  return [{ id: null, label: "全部机器", count: threads.length }, ...rows];
}

/** Whether a workStatus edit should be sent (idempotent against current & busy state). */
export function shouldSendWorkStatus(input: { current: WorkStatus | null | undefined; target: WorkStatus | null; busy: boolean }): boolean {
  return !input.busy && (input.current ?? null) !== input.target;
}
