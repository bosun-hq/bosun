import { isProjectId } from "@bosun/identity";
import type { RecordBody } from "@bosun/protocol";
import type { MachineId, ThreadId, ThreadSummary, TimelineItem } from "./types";

/** The JSON report from `bosun import t3 --json` (BOS-601). */
export type T3ImportReport = {
  dryRun: boolean;
  schemaVersion: number;
  projects: { total: number; new: number; changed: number };
  threads: { total: number; new: number; changed: number; unchanged: number; deletedSkipped: number };
  records: { appended: number; byKind: Record<string, number> };
  items: { total: number; mapped: number; skipped: Record<string, number>; unknown: Record<string, number>; truncated: number; coverage: number };
  attachments: { referenced: number; new: number; found: number; missing: number; resolved: number; unresolved: number };
  nativeSessions: { total: number; withNativeId: number };
};

/** Where an imported thread came from: T3, or a local Claude Code or Codex session. */
export type ImportSource = "t3" | "claude" | "codex";
export type NativeImportSource = Exclude<ImportSource, "t3">;
/** The CLIs whose own session history can be imported (a closed list of the import format). */
export const isNativeImportSource = (value: unknown): value is NativeImportSource => value === "claude" || value === "codex";
export const isImportSource = (value: unknown): value is ImportSource => value === "t3" || isNativeImportSource(value);

/** Fields the client reads from BOS-601's imported thread record. */
export type T3ThreadHeader = {
  item: "itm_thread";
  kind: "thread";
  ts: number;
  status: "completed";
  native?: { provider: string; thread: string };
  data: {
    machine: MachineId;
    runtime: string;
    model: string | null;
    mode: string;
    title: string;
    cwd: string | null;
    project: { id: string; path: string; title: string } | null;
    parent?: { thread: string; task?: string };
    archived: boolean;
    importedFrom: { source: "t3"; threadId: string; projectId: string; createdAt: number; updatedAt: number; archivedAt?: number };
    nativeSessions: { provider: string; id: string; cwd: string | null; active: boolean }[];
  };
};

type NativeSessionEntry<S extends NativeImportSource> = { provider: S; id: string; cwd: string; active: true };

/**
 * The closed header of a Claude Code or Codex session import (protocol §5, "Local runtime history
 * import", #306). The daemon of #322 still names the project `name` and omits `archived`, so the
 * reader accepts either spelling of the project name and an absent `archived`.
 */
export type NativeImportHeader<S extends NativeImportSource> = {
  item: "itm_thread";
  kind: "thread";
  ts: number;
  status: "completed";
  native?: { provider: S; thread: string };
  data: {
    machine: MachineId;
    runtime: S;
    model: string | null;
    mode: "read_only";
    readOnly: true;
    title: string;
    cwd: string | null;
    group: { kind: "project"; id: string } | { kind: "candidate"; candidate: string } | { kind: "none" };
    project: { id: string; path: string; title?: string; name?: string } | null;
    archived?: boolean;
    /** Unix milliseconds. `0` marks an unknown time. */
    importedFrom: { source: S; sessionId: string; createdAt: number; updatedAt: number };
    nativeSessions: [] | [NativeSessionEntry<S>];
  };
};

/** Imported provenance is a discriminated union on `data.importedFrom.source`. */
export type ImportedThreadHeader = T3ThreadHeader | NativeImportHeader<"claude"> | NativeImportHeader<"codex">;

export type NativeResume = {
  machineId: MachineId;
  provider: "claude" | "codex";
  nativeThreadId: string;
  cwd: string;
  fork: true;
};

export type ResumeIssue = "ambiguous" | "unbound" | "missing-cwd" | "unsupported";
export type ContinueMethod = "native" | "context";
export type ContinueResult =
  | { ok: true; threadId: ThreadId }
  | { ok: false; reason: ResumeIssue | "offline" | "session-unavailable" | "failed" };

const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const identifier = (value: unknown): value is string =>
  typeof value === "string" && value.trim().length > 0 && !/[\u0000-\u001f\u007f]/.test(value);
const nullableString = (value: unknown) => value === null || typeof value === "string";
const timestamp = (value: unknown) => Number.isSafeInteger(value);

/** An imported thread, including one whose header failed validation. Imports are always read only. */
export const isImported = (summary: Pick<ThreadSummary, "imported"> | null | undefined) => summary?.imported !== undefined;

export const importLabels: Readonly<Record<ImportSource, string>> = { t3: "T3", claude: "Claude Code", codex: "Codex" };
/** Compact marks for sidebar rows. */
export const importMarks: Readonly<Record<ImportSource, string>> = { t3: "T3", claude: "Claude", codex: "Codex" };

/** The source of a valid import, or null for an ordinary thread or a malformed import header. */
export const importSource = (summary: ThreadSummary | null | undefined): ImportSource | null =>
  summary?.imported?.data.importedFrom.source ?? null;

/** The original time of an import: the last update, else the start. Null when the source did not record one. */
export function importedAt(summary: ThreadSummary | null | undefined): number | null {
  const origin = summary?.imported?.data.importedFrom;
  if (!origin) return null;
  if (origin.updatedAt > 0) return origin.updatedAt;
  return origin.createdAt > 0 ? origin.createdAt : null;
}

/** `11/13` (short) or `11 月 13 日` (long); the year joins when it is not the current one. */
export function importedTimeLabel(at: number, style: "short" | "long", now = Date.now()): string {
  const date = new Date(at);
  const year = date.getFullYear() === new Date(now).getFullYear() ? "" : date.getFullYear();
  const month = date.getMonth() + 1;
  const day = date.getDate();
  if (style === "short") return `${year ? `${year}/` : ""}${month}/${day}`;
  return `${year ? `${year} 年 ` : ""}${month} 月 ${day} 日`;
}

function isNativeSession(value: unknown): value is T3ThreadHeader["data"]["nativeSessions"][number] {
  const session = object(value);
  return identifier(session.provider) && identifier(session.id) && nullableString(session.cwd) && typeof session.active === "boolean";
}

function isNativeSessionList(value: unknown): value is T3ThreadHeader["data"]["nativeSessions"] {
  if (!Array.isArray(value)) return false;
  for (const session of value) if (!isNativeSession(session)) return false;
  return true;
}

function isT3Header(value: unknown): value is T3ThreadHeader {
  const header = object(value);
  const data = object(header.data);
  const origin = object(data.importedFrom);
  const project = object(data.project);
  const parent = object(data.parent);
  const native = object(header.native);
  return header.item === "itm_thread" && header.kind === "thread" && header.status === "completed" &&
    timestamp(header.ts) && header.ts === origin.createdAt &&
    origin.source === "t3" && identifier(origin.threadId) && identifier(origin.projectId) &&
    timestamp(origin.updatedAt) && (origin.archivedAt === undefined || timestamp(origin.archivedAt)) &&
    identifier(data.machine) && identifier(data.runtime) && typeof data.mode === "string" &&
    typeof data.title === "string" && nullableString(data.model) && nullableString(data.cwd) &&
    typeof data.archived === "boolean" &&
    (data.project === null || (identifier(project.id) && typeof project.path === "string" && typeof project.title === "string")) &&
    (data.parent === undefined || (identifier(parent.thread) && (parent.task === undefined || identifier(parent.task)))) &&
    (header.native === undefined || (identifier(native.provider) && identifier(native.thread))) &&
    isNativeSessionList(data.nativeSessions);
}

const SESSION_ID_MAX = 128;
const nativeTime = (value: unknown) => timestamp(value) && (value as number) >= 0;
const absolutePath = (value: unknown): value is string => identifier(value) && value.startsWith("/");

/** A Claude Code or Codex session header: closed, read only, and bound to its own session only. */
function isNativeHeader(value: unknown): value is NativeImportHeader<NativeImportSource> {
  const header = object(value);
  const data = object(header.data);
  const origin = object(data.importedFrom);
  const project = object(data.project);
  const group = object(data.group);
  const native = object(header.native);
  const source = origin.source;
  if (!isNativeImportSource(source)) return false;
  const sessionId = origin.sessionId;
  if (!identifier(sessionId) || sessionId.length > SESSION_ID_MAX) return false;
  const sessions = data.nativeSessions;
  if (!Array.isArray(sessions)) return false;
  // A binding is both halves or neither: the header's `native` and exactly one active entry.
  if (header.native === undefined) {
    if (sessions.length !== 0) return false;
  } else {
    const session = object(sessions[0]);
    if (native.provider !== source || native.thread !== sessionId || sessions.length !== 1 ||
        session.provider !== source || session.id !== sessionId || session.active !== true || !absolutePath(session.cwd)) return false;
  }
  return header.item === "itm_thread" && header.kind === "thread" && header.status === "completed" &&
    nativeTime(header.ts) && header.ts === origin.createdAt && nativeTime(origin.updatedAt) &&
    identifier(data.machine) && data.runtime === source && data.mode === "read_only" && data.readOnly === true &&
    typeof data.title === "string" && nullableString(data.model) && nullableString(data.cwd) &&
    (data.archived === undefined || typeof data.archived === "boolean") &&
    (data.project === null || (identifier(project.id) && typeof project.path === "string" &&
      (project.title === undefined || typeof project.title === "string") &&
      (project.name === undefined || typeof project.name === "string"))) &&
    (group.kind === "none" || (group.kind === "project" && identifier(group.id)) ||
      (group.kind === "candidate" && identifier(group.candidate)));
}

/** The header when it is a complete T3, Claude Code or Codex import record, else null. */
export function readImportedHeader(value: unknown): ImportedThreadHeader | null {
  const source = object(object(object(value).data).importedFrom).source;
  if (source === "t3") return isT3Header(value) ? value : null;
  return isNativeHeader(value) ? value as ImportedThreadHeader : null;
}

/** Null marks malformed import history. An absent marker denotes an ordinary thread. */
export function projectedImport(value: unknown, allowLegacyData = false, writer?: string): Pick<ThreadSummary, "imported"> {
  const header = object(value);
  const data = object(header.data ?? (allowLegacyData ? header : undefined));
  if (!Object.hasOwn(data, "importedFrom")) return {};
  // Older indexes kept just the data. Only a complete record can supply the native binding.
  const candidate = allowLegacyData && header.data === undefined
    ? { item: "itm_thread", kind: "thread", status: "completed", ts: object(data.importedFrom).createdAt, data }
    : value;
  const imported = readImportedHeader(candidate);
  if (nativeImportGroup(imported) && writer !== undefined && imported?.data.machine !== writer) {
    return { imported: null };
  }
  return { imported };
}

export function nativeImportGroup(imported: ImportedThreadHeader | null | undefined) {
  const data = imported?.data;
  return data && "group" in data ? data.group : undefined;
}

/** Project authority from a regrouping notice in a verified native import. */
export function importProjectChange(item: RecordBody): string | undefined {
  if (item.kind === "notice" && item.status === "completed" && item.data.code === "import_project_changed" &&
      isProjectId(item.data.project)) return item.data.project;
}

/** Read lineage only from a canonical destination header admitted under its writer. */
export function projectedContinuation(value: unknown, thread: ThreadId, writer: MachineId): Pick<ThreadSummary, "continuedFrom"> {
  const header = object(value);
  const data = object(header.data);
  if (header.item !== "itm_thread" || header.kind !== "thread" || header.status !== "completed" ||
      !writer || data.machine !== writer || Object.hasOwn(data, "importedFrom")) return {};
  const origin = object(data.continuedFrom);
  const { sourceThread, method } = origin;
  if (Object.keys(origin).length !== 2 || !Object.hasOwn(origin, "sourceThread") || !Object.hasOwn(origin, "method") ||
      typeof sourceThread !== "string" || !/^thr_[a-z2-7]{26}$/.test(sourceThread) || sourceThread === thread ||
      (method !== "native" && method !== "context")) return {};
  return { continuedFrom: { threadId: sourceThread, method } };
}

/** Match only the binding the importer chose. Historical candidates may belong to other runtimes. */
export function resolveImportedResume(value: unknown): { session: NativeResume } | { reason: ResumeIssue } {
  const raw = object(value);
  const sessions = object(raw.data).nativeSessions;
  if (!isNativeSessionList(sessions)) return { reason: "unbound" };
  const active = sessions.filter((session) => session.active === true);
  if (active.length > 1 || (raw.native === undefined && sessions.length > 1)) return { reason: "ambiguous" };
  const header = readImportedHeader(value);
  if (!header) return { reason: "unbound" };
  const { native, data } = header;
  const session = active[0];
  if (!native || !session || session.id !== native.thread || session.provider !== native.provider || data.runtime !== native.provider) {
    return { reason: "unbound" };
  }
  if (!isNativeImportSource(native.provider)) return { reason: "unsupported" };
  // The header's cwd can be a project/worktree fallback. Resume needs the native session's cwd.
  if (!identifier(session.cwd) || !session.cwd.startsWith("/")) return { reason: "missing-cwd" };
  return { session: { machineId: data.machine, provider: native.provider, nativeThreadId: native.thread, cwd: session.cwd, fork: true } };
}

/** The name apps/bosund's T3 publication test imports. Prefer `resolveImportedResume`. */
export const resolveT3Resume = resolveImportedResume;

/** Recent message text only. The handoff never includes tool state, approvals or attachments. */
export function handoffMessages(items: TimelineItem[]): { role: "user" | "assistant"; text: string }[] {
  const context: { role: "user" | "assistant"; text: string }[] = [];
  let remaining = 12_000;
  for (let i = items.length - 1; i >= 0 && remaining > 0; i--) {
    const item = items[i]!;
    if ((item.kind !== "user" && item.kind !== "assistant") || !item.md.trim()) continue;
    const text = item.md.slice(0, remaining);
    context.push({ role: item.kind, text });
    remaining -= text.length;
  }
  return context.reverse();
}
