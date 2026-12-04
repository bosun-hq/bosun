// Pure mapping from T3 projection rows to Bosun record bodies (docs/protocol.md §3.3).
import { canonicalBytes, sha256 } from "@bosun/crypto";
import { type ItemStatus, type RecordBody, parseRecordBody } from "@bosun/protocol";
import type { Json, T3Item, T3Message, T3Project, T3Run, T3Subagent, T3ThreadBundle } from "./source.ts";

// ---------------------------------------------------------------------------------------------
// Stable ids. Same T3 id in, same Bosun id out, on every machine and every run: that is what makes
// re-import idempotent. Ids are hashed (not copied) so arbitrary T3 ids always fit the protocol's
// id grammar (`[A-Za-z0-9_.:-]`, <= 128 chars).
// ---------------------------------------------------------------------------------------------
const B32 = "abcdefghijklmnopqrstuvwxyz234567";
const utf8 = new TextEncoder();

function base32(bytes: Uint8Array): string {
  let out = "";
  let bits = 0;
  let value = 0;
  for (const b of bytes) {
    value = (value << 8) | b;
    bits += 8;
    while (bits >= 5) {
      out += B32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}

export type IdKind = "thread" | "project" | "item" | "message" | "run" | "task" | "attachment" | "request";
const PREFIX: Record<IdKind, string> = {
  thread: "thr",
  project: "prj",
  item: "itm",
  message: "itm",
  run: "run",
  task: "tsk",
  attachment: "att",
  request: "req",
};

export function stableId(kind: IdKind, t3Id: string): string {
  const digest = sha256(utf8.encode(`t3:${kind}:${t3Id}`));
  return `${PREFIX[kind]}_t3${base32(digest).slice(0, 26)}`;
}

/** The header record's item id (protocol §3.3 `thread`). */
export const THREAD_ITEM = "itm_thread";

// ---------------------------------------------------------------------------------------------
// Size limits. Records are encrypted and synced to every device, so a few T3 rows (base64 screenshots
// in MCP tool output, huge diffs) are capped; the cap is visible in the record (`…Truncated`, `…Bytes`).
// ---------------------------------------------------------------------------------------------
export const LIMITS = {
  /** Protocol §3.3 `command`: output keeps at most 64 KiB. */
  commandOutput: 64 * 1024,
  toolJson: 64 * 1024,
  text: 1024 * 1024,
  reasoning: 256 * 1024,
  diff: 1024 * 1024,
  /** Hard cap for a whole body; anything larger is replaced by a stub. */
  body: 4 * 1024 * 1024,
} as const;

export interface Capped {
  text: string;
  bytes: number;
  truncated: boolean;
}

export function capText(value: string, max: number): Capped {
  if (value.length * 3 <= max) return { text: value, bytes: utf8.encode(value).length, truncated: false };
  const bytes = utf8.encode(value);
  if (bytes.length <= max) return { text: value, bytes: bytes.length, truncated: false };
  // Cut at a UTF-8 boundary: back off over continuation bytes (10xxxxxx).
  let end = max;
  while (end > 0 && ((bytes[end] ?? 0) & 0xc0) === 0x80) end--;
  return { text: new TextDecoder().decode(bytes.subarray(0, end)), bytes: bytes.length, truncated: true };
}

/** JSON values (tool input/output) are kept as-is below the cap, else replaced by a truncated text preview. */
function capJson(value: unknown, max: number): { value: unknown; truncated: boolean; bytes: number } {
  if (value === undefined) return { value: null, truncated: false, bytes: 0 };
  const text = JSON.stringify(value) ?? "null";
  const c = capText(text, max);
  return c.truncated ? { value: { preview: c.text }, truncated: true, bytes: c.bytes } : { value, truncated: false, bytes: c.bytes };
}

// ---------------------------------------------------------------------------------------------
// Small readers for untyped payloads.
// ---------------------------------------------------------------------------------------------
const obj = (v: unknown): Json | null => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Json) : null);
const str = (v: unknown): string | null => (typeof v === "string" ? v : null);
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

/** ISO timestamp to epoch ms; 0 when missing or unparsable (protocol `ts` is an integer >= 0). */
export function ms(value: unknown): number {
  if (typeof value !== "string") return 0;
  const t = Date.parse(value);
  return Number.isFinite(t) && t > 0 ? t : 0;
}
const msOrNull = (value: unknown): number | null => (ms(value) || null);

export function runtimeOf(provider: string | null | undefined): string {
  if (!provider) return "unknown";
  if (provider.startsWith("claude")) return "claude";
  if (provider.startsWith("codex")) return "codex";
  return provider;
}

/** T3 row status to protocol status. Nothing imported is live in Bosun, so in-flight states become `interrupted`. */
export function statusOf(t3: string): ItemStatus {
  switch (t3) {
    case "completed":
    case "succeeded":
    case "done":
      return "completed";
    case "failed":
    case "error":
      return "failed";
    case "cancelled":
    case "canceled":
      return "cancelled";
    case "declined":
      return "declined";
    default:
      return "interrupted";
  }
}

// ---------------------------------------------------------------------------------------------
// Item type table. `null` = deliberately not imported.
// ---------------------------------------------------------------------------------------------
export const SKIPPED_TYPES: ReadonlySet<string> = new Set(["checkpoint", "link_request"]);
export const MAPPED_TYPES: ReadonlySet<string> = new Set([
  "user_message", "assistant_message", "reasoning", "command_execution", "file_change", "dynamic_tool",
  "web_search", "approval_request", "user_input_request", "proposed_plan", "todo_list", "subagent",
  "notification", "system_notice", "handoff", "fork", "run_interrupt_request", "run_interrupt_result",
  "error", "compaction", "secret_request",
]);

export interface MappedProject {
  id: string;
  t3Id: string;
  title: string;
  path: string;
  createdAt: number;
  updatedAt: number;
  archived: boolean;
}

export function mapProject(p: T3Project): MappedProject {
  return {
    id: stableId("project", p.id),
    t3Id: p.id,
    title: p.title,
    path: p.workspaceRoot,
    createdAt: ms(p.createdAt),
    updatedAt: ms(p.updatedAt),
    archived: p.archivedAt !== null,
  };
}

export interface AttachmentRef {
  /** Bosun attachment id. */
  id: string;
  t3Id: string;
  thread: string;
  item: string;
  name: string;
  mime: string;
  size: number;
}

export interface MapContext {
  /** Device id of this machine (the writer of imported threads). */
  machine: string;
  projects: ReadonlyMap<string, MappedProject>;
}

export interface MappedThread {
  thread: string;
  t3Id: string;
  /** Header first, then the timeline in T3 order. */
  bodies: RecordBody[];
  attachments: AttachmentRef[];
  /** Counts only. */
  stats: {
    items: number;
    mapped: number;
    byKind: Record<string, number>;
    skipped: Record<string, number>;
    unknown: Record<string, number>;
    truncated: number;
    nativeSessions: number;
    nativeSessionsWithId: number;
  };
}

function bump(map: Record<string, number>, key: string, by = 1): void {
  map[key] = (map[key] ?? 0) + by;
}

/** Reports may expose only bounded item-type tokens from the source. */
function reportType(type: string): string {
  return typeof type === "string" && /^[a-z0-9_.:-]{1,64}$/.test(type) ? type : "other";
}

function attachmentsOf(raw: unknown, thread: string, item: string, out: AttachmentRef[]): Json[] {
  const list: Json[] = [];
  for (const a of arr(raw)) {
    const o = obj(a);
    const t3Id = str(o?.id);
    if (!o || !t3Id) continue;
    const ref: AttachmentRef = {
      id: stableId("attachment", t3Id),
      t3Id,
      thread,
      item,
      name: str(o.name) ?? "attachment",
      mime: str(o.mimeType) ?? "application/octet-stream",
      size: num(o.sizeBytes) ?? 0,
    };
    out.push(ref);
    // blob / fileKey are added when the bytes are encrypted and uploaded (BOS-205); until then `pending`.
    list.push({ id: ref.id, name: ref.name, mime: ref.mime, size: ref.size, pending: "upload" });
  }
  return list;
}

function fileChangeKind(diff: string): "add" | "delete" | "update" {
  const head = diff.slice(0, 2048);
  if (/^new file mode/m.test(head) || /^--- \/dev\/null$/m.test(head)) return "add";
  if (/^deleted file mode/m.test(head) || /^\+\+\+ \/dev\/null$/m.test(head)) return "delete";
  return "update";
}

const ERROR_CLASSES = new Set([
  "usage_limit", "provider_error", "transport_error", "permission_error", "validation_error", "runtime_unavailable", "unknown",
]);
const APPROVAL_TYPES = new Set(["command", "file_change", "permissions", "tool", "network"]);

interface Ctx {
  thread: string;
  provider: string;
  isChild: boolean;
  parentThread: string | null;
  subagents: Map<string, T3Subagent>;
  nativeByProviderThread: Map<string, string>;
  attachments: AttachmentRef[];
  truncated: number;
}

type Draft = { kind: RecordBody["kind"]; data: Json; status?: ItemStatus } | null;

function mapItemData(item: T3Item, ctx: Ctx, itemId: string): Draft {
  const p = item.payload;
  switch (item.type) {
    case "user_message": {
      const text = capText(str(p.text) ?? "", LIMITS.text);
      if (text.truncated) ctx.truncated++;
      const data: Json = {
        text: text.text,
        origin: ctx.isChild ? "agent" : "user",
        delivery: "new",
        attachments: attachmentsOf(p.attachments, ctx.thread, itemId, ctx.attachments),
      };
      if (ctx.isChild && ctx.parentThread) data.from = ctx.parentThread;
      if (text.truncated) Object.assign(data, { textTruncated: true, textBytes: text.bytes });
      return { kind: "user_message", data };
    }
    case "assistant_message": {
      const text = capText(str(p.text) ?? "", LIMITS.text);
      if (text.truncated) ctx.truncated++;
      const data: Json = { text: text.text, phase: "final" };
      if (text.truncated) Object.assign(data, { textTruncated: true, textBytes: text.bytes });
      return { kind: "assistant_message", data };
    }
    case "reasoning": {
      const text = capText(str(p.text) ?? "", LIMITS.reasoning);
      if (text.truncated) ctx.truncated++;
      const title = str(p.title);
      return { kind: "reasoning", data: { summary: title ? [title] : [], text: text.text || null, ...(text.truncated ? { textTruncated: true } : {}) } };
    }
    case "command_execution": {
      const out = capText(str(p.output) ?? "", LIMITS.commandOutput);
      if (out.truncated) ctx.truncated++;
      return {
        kind: "command",
        data: {
          // T3 (Claude Bash) records shell source; it is kept verbatim, never split or run (protocol #92).
          command: { shell: str(p.input) ?? "" },
          cwd: null,
          source: "agent",
          exitCode: num(p.exitCode),
          output: out.text,
          outputBytes: out.bytes,
          outputTruncated: out.truncated,
          ...(str(p.title) ? { title: str(p.title) } : {}),
        },
      };
    }
    case "file_change": {
      const diff = capText(str(p.diffStr) ?? "", LIMITS.diff);
      if (diff.truncated) ctx.truncated++;
      return {
        kind: "file_change",
        data: {
          changes: [
            { path: str(p.fileName) ?? "", kind: fileChangeKind(diff.text), diff: diff.text, ...(diff.truncated ? { diffTruncated: true, diffBytes: diff.bytes } : {}) },
          ],
        },
      };
    }
    case "dynamic_tool": {
      const toolName = str(p.toolName) ?? "unknown";
      const m = /^mcp__(.+?)__(.+)$/.exec(toolName);
      const input = capJson(p.input, LIMITS.toolJson);
      const output = capJson(p.output, LIMITS.toolJson);
      if (input.truncated || output.truncated) ctx.truncated++;
      return {
        kind: "tool_call",
        data: {
          server: m ? m[1] : null,
          name: m ? m[2] : toolName,
          input: input.value,
          output: output.value,
          ...(input.truncated ? { inputTruncated: true, inputBytes: input.bytes } : {}),
          ...(output.truncated ? { outputTruncated: true, outputBytes: output.bytes } : {}),
        },
      };
    }
    case "web_search": {
      const output = capJson(p.results ?? [], LIMITS.toolJson);
      if (output.truncated) ctx.truncated++;
      return {
        kind: "tool_call",
        data: { server: null, name: "web_search", input: { patterns: arr(p.patterns) }, output: output.value, ...(output.truncated ? { outputTruncated: true } : {}) },
      };
    }
    case "approval_request": {
      const type = str(p.requestKind) ?? "tool";
      // Historical record: resolved in T3, never actionable in Bosun (no `bind`, no `runtimeGen`).
      return {
        kind: "approval_request",
        status: item.status === "completed" ? "completed" : statusOf(item.status),
        data: {
          request: stableId("request", str(p.requestId) ?? item.id),
          type: APPROVAL_TYPES.has(type) ? type : "tool",
          reason: str(p.prompt) ?? "",
          choices: [],
          scope: [],
          resolution: { decision: "unknown", by: "t3" },
        },
      };
    }
    case "user_input_request": {
      const questions = arr(p.questions).map((q) => {
        const o = obj(q) ?? {};
        return {
          id: str(o.id),
          header: str(o.header),
          question: str(o.question) ?? "",
          multiSelect: o.multiSelect === true,
          options: arr(o.options).map((x) => str(obj(x)?.label) ?? "").filter((x) => x.length > 0),
        };
      });
      const answer = obj(p.questionAnswer);
      return {
        kind: "question",
        status: "completed",
        data: {
          request: stableId("request", str(p.requestId) ?? item.id),
          prompt: questions.map((q) => q.question).join("\n\n"),
          options: questions.length === 1 ? questions[0]?.options ?? [] : [],
          questions,
          answer: answer ? (answer.answers ?? null) : null,
        },
      };
    }
    case "proposed_plan":
    case "todo_list": {
      const raw = arr(p.items ?? p.todos ?? p.steps ?? p.entries);
      const steps = raw.map((s) => {
        const o = obj(s) ?? {};
        return { text: str(o.text) ?? str(o.content) ?? str(o.step) ?? str(o.title) ?? "", status: statusOf(str(o.status) ?? "pending") };
      });
      const text = str(p.text) ?? str(p.plan) ?? str(p.markdown);
      return { kind: "plan", data: { steps, ...(text ? { text: capText(text, LIMITS.text).text } : {}), source: item.type } };
    }
    case "subagent": {
      const row = ctx.subagents.get(str(p.subagentId) ?? "");
      const sp = row?.payload ?? {};
      const origin = row?.origin ?? str(p.origin) ?? "provider_native";
      const childT3 = row?.childThreadId ?? str(p.childThreadId);
      const title = str(sp.title) ?? str(p.title) ?? "";
      const result = str(sp.result) ?? str(p.result);
      if (origin === "app_owned") {
        const remote = obj(sp.remoteChild) ?? obj(p.remoteChild);
        const state = statusOf(row?.status ?? item.status);
        return {
          kind: "task",
          data: {
            task: stableId("task", row?.id ?? str(p.subagentId) ?? item.id),
            childThread: childT3 ? stableId("thread", childT3) : null,
            target: {
              runtime: runtimeOf(str(sp.driver) ?? row?.provider ?? null),
              model: str(sp.model),
              ...(remote ? { remote: str(remote.label) } : {}),
            },
            state: state === "completed" ? "done" : state === "failed" ? "failed" : state === "cancelled" ? "cancelled" : "stalled",
            since: ms(sp.startedAt ?? sp.updatedAt),
            title,
            contextSent: { text: capText(str(sp.prompt) ?? str(p.prompt) ?? "", LIMITS.text).text, refs: [], attachments: [], parentHistory: false },
            result: result === null ? null : capText(result, LIMITS.text).text,
          },
        };
      }
      const nativeRef = obj(sp.nativeTaskRef);
      return {
        kind: "subagent",
        data: {
          origin: "native",
          title,
          nativeChild: str(nativeRef?.nativeId),
          ...(childT3 ? { childThread: stableId("thread", childT3) } : {}),
          lastActivity: str(sp.progress) ?? str(p.progress),
          result: result === null ? null : capText(result, LIMITS.text).text,
        },
      };
    }
    case "notification": {
      const source = obj(p.source);
      return {
        kind: "notice",
        data: { level: "info", code: `t3_${str(source?.kind) ?? "notification"}`, text: str(p.summary) ?? str(p.title) ?? "", outcome: str(p.outcome) },
      };
    }
    case "system_notice":
      return { kind: "notice", data: { level: "info", code: "t3_system_notice", text: str(p.message) ?? "" } };
    case "secret_request":
      // The secret itself never reached T3's database; keep only the prompt label.
      return { kind: "notice", data: { level: "info", code: "t3_secret_request", text: str(p.label) ?? str(p.title) ?? "" } };
    case "handoff":
    case "fork":
    case "run_interrupt_request":
    case "run_interrupt_result":
      return {
        kind: "notice",
        data: { level: "info", code: `t3_${item.type}`, text: str(p.title) ?? str(p.message) ?? str(p.summary) ?? "" },
      };
    case "error": {
      const f = obj(p.failure) ?? {};
      const cls = str(f.class) ?? "unknown";
      return {
        kind: "error",
        status: "failed",
        data: {
          class: ERROR_CLASSES.has(cls) ? cls : "unknown",
          message: str(f.message) ?? str(p.title) ?? "",
          retryable: f.retryable === true,
          ...(str(f.code) ? { native: { code: str(f.code) } } : {}),
        },
      };
    }
    case "compaction":
      return { kind: "compaction", data: { beforeTokens: num(p.beforeTokenCount), afterTokens: num(p.afterTokenCount) } };
    default:
      return null;
  }
}

/** Keep the imported source label when optional history cannot fit in a record. */
export function previewT3ThreadHeader(body: RecordBody): RecordBody {
  const { native: _native, ...header } = body;
  const { data } = header;
  const title = capText(String(data.title), 1024);
  return { ...header, data: { ...data, model: null, cwd: null, project: null, nativeSessions: [],
    runtime: capText(String(data.runtime), 128).text, mode: capText(String(data.mode), 128).text,
    title: title.truncated ? title.text + "…" : title.text } };
}

export function omitT3AttachmentMetadata(body: RecordBody): RecordBody {
  if (!Array.isArray(body.data.attachments)) return body;
  return { ...body, data: { ...body.data, attachments: [], attachmentsTruncated: body.data.attachments.length } };
}

function finalize(body: RecordBody, ctx: { truncated: number }): RecordBody {
  let parsed = parseRecordBody(JSON.parse(JSON.stringify(body)) as unknown);
  if (canonicalBytes(parsed).length > LIMITS.body) {
    ctx.truncated++;
    if (parsed.kind === "thread") return previewT3ThreadHeader(parsed);
    if (parsed.kind === "user_message") return omitT3AttachmentMetadata(parsed);
    parsed = { ...parsed, data: { truncated: true, kind: parsed.kind } };
  }
  return parsed;
}

function messageBody(m: T3Message, ctx: Ctx): RecordBody | null {
  const item = stableId("message", m.id);
  const text = capText(str(m.payload.text) ?? "", LIMITS.text);
  if (text.truncated) ctx.truncated++;
  const run = m.runId ? stableId("run", m.runId) : undefined;
  const base = { item, ts: ms(m.createdAt), status: "completed" as const, ...(run ? { run } : {}) };
  if (m.role === "user") {
    const data: Json = {
      text: text.text,
      origin: ctx.isChild ? "agent" : "user",
      delivery: "new",
      attachments: attachmentsOf(m.payload.attachments, ctx.thread, item, ctx.attachments),
    };
    if (ctx.isChild && ctx.parentThread) data.from = ctx.parentThread;
    return { ...base, kind: "user_message", data };
  }
  if (m.role === "assistant") return { ...base, kind: "assistant_message", data: { text: text.text, phase: "final" } };
  return null;
}

function runBody(r: T3Run): RecordBody {
  const id = stableId("run", r.id);
  const model = str(obj(r.payload.modelSelection)?.model);
  return {
    item: id,
    kind: "run",
    run: id,
    ts: ms(r.requestedAt),
    status: statusOf(r.status),
    data: {
      trigger: "user",
      startedAt: msOrNull(r.payload.startedAt) ?? ms(r.requestedAt),
      endedAt: msOrNull(r.completedAt),
      ...(model ? { model } : {}),
    },
  };
}

/**
 * The provider thread a resume should continue. The projection's `active_provider_thread_id` column
 * wins, then the payload's copy. Without an active id, fall back only when it is unambiguous: exactly
 * one session with a native id, from the thread's own runtime. An active id whose session has no
 * native id, or an ambiguous history (several sessions, mixed runtimes), gets no `native` binding, so
 * nothing resumes automatically; every session is still listed in `nativeSessions`.
 */
export function activeSession(bundle: T3ThreadBundle): T3ThreadBundle["providerThreads"][number] | undefined {
  const t = bundle.thread;
  const activeId = t.activeProviderThreadId ?? str(t.payload.activeProviderThreadId);
  if (activeId) return bundle.providerThreads.find((p) => p.id === activeId && p.nativeId);
  const withId = bundle.providerThreads.filter((p) => p.nativeId);
  const only = withId.length === 1 ? withId[0] : undefined;
  return only && runtimeOf(only.provider) === runtimeOf(t.provider) ? only : undefined;
}

/**
 * Map one T3 thread to its Bosun records: a `thread` header, then runs, messages and turn items in
 * T3's order (`ordinal`). Item-less runs and user messages that have no turn item are merged in by time.
 */
export function mapThread(bundle: T3ThreadBundle, mc: MapContext): MappedThread {
  const t = bundle.thread;
  const thread = stableId("thread", t.id);
  const lineage = obj(t.payload.lineage);
  const parentLink = bundle.parentLinks[0];
  const parentT3 = parentLink?.threadId ?? str(lineage?.parentThreadId);
  const parentThread = parentT3 ? stableId("thread", parentT3) : null;
  const nativeByProviderThread = new Map<string, string>();
  for (const pt of bundle.providerThreads) if (pt.nativeId) nativeByProviderThread.set(pt.id, pt.nativeId);
  const ctx: Ctx = {
    thread,
    provider: runtimeOf(t.provider),
    isChild: parentThread !== null,
    parentThread,
    subagents: new Map(bundle.subagents.map((s) => [s.id, s])),
    nativeByProviderThread,
    attachments: [],
    truncated: 0,
  };
  const stats: MappedThread["stats"] = {
    items: bundle.items.length,
    mapped: 0,
    byKind: {},
    skipped: Object.create(null),
    unknown: Object.create(null),
    truncated: 0,
    nativeSessions: bundle.providerThreads.length,
    nativeSessionsWithId: nativeByProviderThread.size,
  };

  // Header.
  const project = mc.projects.get(t.projectId);
  const active = activeSession(bundle);
  const cwd = active?.cwd ?? str(t.payload.worktreePath) ?? project?.path ?? null;
  const header: RecordBody = {
    item: THREAD_ITEM,
    kind: "thread",
    ts: ms(t.createdAt),
    status: "completed",
    ...(active?.nativeId ? { native: { provider: runtimeOf(active.provider), thread: active.nativeId } } : {}),
    data: {
      machine: mc.machine,
      runtime: active ? runtimeOf(active.provider) : ctx.provider,
      model: str(obj(t.payload.modelSelection)?.model),
      mode: t.runtimeMode,
      title: t.title,
      cwd,
      project: project ? { id: project.id, path: project.path, title: project.title } : null,
      ...(parentThread
        ? {
            parent: {
              thread: parentThread,
              ...(parentLink?.origin === "app_owned" ? { task: stableId("task", parentLink.id) } : {}),
            },
          }
        : {}),
      archived: t.archivedAt !== null,
      importedFrom: {
        source: "t3",
        threadId: t.id,
        projectId: t.projectId,
        createdAt: ms(t.createdAt),
        updatedAt: ms(t.updatedAt),
        ...(t.archivedAt ? { archivedAt: ms(t.archivedAt) } : {}),
      },
      // Every native session the thread used, newest last; resume uses `cwd` on this machine (spike §影响 3).
      nativeSessions: bundle.providerThreads
        .filter((p) => p.nativeId)
        .map((p) => ({ provider: runtimeOf(p.provider), id: p.nativeId, cwd: p.cwd, active: p === active })),
    },
  };

  // Timeline.
  const itemEntries: RecordBody[] = [];
  const messagesWithItem = new Set<string>();
  for (const item of bundle.items) {
    const mid = str(item.payload.messageId);
    if (mid) messagesWithItem.add(mid);
    if (SKIPPED_TYPES.has(item.type)) {
      bump(stats.skipped, reportType(item.type));
      continue;
    }
    if (!MAPPED_TYPES.has(item.type)) {
      bump(stats.unknown, reportType(item.type));
      continue;
    }
    const itemId = stableId("item", item.id);
    const draft = mapItemData(item, ctx, itemId);
    if (!draft) {
      bump(stats.unknown, reportType(item.type));
      continue;
    }
    const p = item.payload;
    const nativeItem = str(obj(p.nativeItemRef)?.nativeId);
    const nativeThread = item.providerThreadId ? ctx.nativeByProviderThread.get(item.providerThreadId) : undefined;
    const run = item.runId ? stableId("run", item.runId) : undefined;
    itemEntries.push({
      item: itemId,
      kind: draft.kind,
      ...(run ? { run } : {}),
      ts: ms(p.startedAt) || ms(p.completedAt) || ms(item.updatedAt),
      status: draft.status ?? statusOf(item.status),
      ...(nativeItem || nativeThread
        ? { native: { provider: ctx.provider, ...(nativeThread ? { thread: nativeThread } : {}), ...(nativeItem ? { item: nativeItem } : {}) } }
        : {}),
      data: draft.data,
    });
    stats.mapped++;
  }

  const runBodies = new Map(bundle.runs.map((r) => [stableId("run", r.id), runBody(r)]));
  const runsWithItems = new Set(itemEntries.map((e) => e.run).filter((r): r is string => r !== undefined));
  const extras: RecordBody[] = [];
  for (const [id, body] of runBodies) if (!runsWithItems.has(id)) extras.push(body);
  for (const m of bundle.messages) {
    if (messagesWithItem.has(m.id)) continue;
    const body = messageBody(m, ctx);
    if (body) extras.push(body);
  }
  extras.sort((a, b) => a.ts - b.ts);

  const timeline: RecordBody[] = [];
  const emittedRuns = new Set<string>();
  let x = 0;
  for (const e of itemEntries) {
    while (x < extras.length && (extras[x]?.ts ?? 0) < e.ts) timeline.push(extras[x++] as RecordBody);
    if (e.run && !emittedRuns.has(e.run)) {
      emittedRuns.add(e.run);
      const rb = runBodies.get(e.run);
      if (rb) timeline.push(rb);
    }
    timeline.push(e);
  }
  while (x < extras.length) timeline.push(extras[x++] as RecordBody);

  const bodies = [header, ...timeline].map((b) => finalize(b, ctx));
  for (const b of bodies) bump(stats.byKind, b.kind);
  stats.truncated = ctx.truncated;
  return { thread, t3Id: t.id, bodies, attachments: ctx.attachments, stats };
}

/** Body hash used to detect changed items on re-import (base64url sha256 of canonical JSON). */
export function bodyHash(body: RecordBody): string {
  return Buffer.from(sha256(canonicalBytes(body))).toString("base64url");
}

export type { Json };
