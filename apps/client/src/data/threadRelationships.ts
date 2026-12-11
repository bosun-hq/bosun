import type { RecordBody } from "@bosun/protocol";
import type { Child } from "./children";
import { subtaskTitle } from "./subtask-title";
import { threadDisplayTitle } from "./threadTitle";
import type { SubtaskState, ThreadSummary } from "./types";
import { recordTraits, runtimeById } from "./runtime-registry";
import { isImportSource } from "./t3";

type Payload = Record<string, unknown>;
type TaskIdentity = { task?: string | undefined; attempt?: string | undefined };

export type RelationshipHeader = {
  parent: (TaskIdentity & { thread: string }) | undefined;
  imported: boolean;
  previous: { provider: string; id: string; cwd?: string }[];
  codexChild?: string;
};

export type ChildRelationship = Child & TaskIdentity & {
  kind: "native" | "remote";
  childThread: string | undefined;
  /** A native subagent: the item of its card, whose own transcript the right panel can show. */
  item?: string | undefined;
  codexChild?: string | undefined;
};

export type RelationshipRow = {
  id: string;
  kind: "native" | "remote" | "previous";
  title: string;
  machine: string;
  runtime: string;
  state?: string;
  openThread?: string | undefined;
  revealItem?: string;
  /** A native subagent with a card of its own: pressing the row opens its transcript on the right. */
  subagentItem?: string;
  /** What tells an earlier session from another of the same runtime: its folder, else the start of its id. */
  detail?: string;
};

/** The last part of the session's folder (`.worktrees/retry` is `retry`), else the first characters of its native id. */
export function previousSessionDetail(session: { id: string; cwd?: string | undefined }): string {
  const folder = session.cwd?.split(/[\\/]/).filter(Boolean).pop();
  return folder ?? session.id.slice(0, 8);
}

function object(value: unknown): Payload {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Payload : {};
}

function id(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

export function runtimeName(value: unknown): string {
  return runtimeById(value)?.label ?? id(value) ?? "";
}

/** Headers come from authenticated records or their committed local projection. */
export function relationshipHeader(value: unknown): RelationshipHeader | undefined {
  const record = object(value);
  if (record.item !== "itm_thread" || record.kind !== "thread" || record.status !== "completed") return;
  const data = object(record.data);
  const raw = object(data.parent);
  const thread = id(raw.thread);
  // A malformed task or attempt must not be treated as a native or legacy link.
  const parent = thread && (raw.task === undefined || id(raw.task)) &&
    (raw.attempt === undefined || id(raw.attempt))
    ? { thread, task: id(raw.task), attempt: id(raw.attempt) }
    : undefined;
  const sessions = Array.isArray(data.nativeSessions) ? data.nativeSessions.map(object) : [];
  const active = sessions.filter((session) => session.active === true);
  const previous = new Map<string, RelationshipHeader["previous"][number]>();
  for (const session of sessions) {
    const provider = id(session.provider);
    const sessionId = id(session.id);
    if (!provider || !sessionId || session.active !== false ||
        active.some((current) => current.provider === provider && current.id === sessionId)) continue;
    const cwd = id(session.cwd);
    previous.set(JSON.stringify([provider, sessionId]), { provider, id: sessionId, ...(cwd && { cwd }) });
  }
  // T3, Claude Code and Codex imports all carry provenance.
  const source = object(data.importedFrom).source;
  const native = object(record.native);
  const codexChild = source === undefined && parent && !parent.task && !parent.attempt && recordTraits(data.runtime).namesNativeChildren &&
    data.mode === "read_only" && native.provider === data.runtime
    ? id(native.thread) : undefined;
  return { parent, imported: isImportSource(source), previous: [...previous.values()],
    ...(codexChild && { codexChild }) };
}

export function taskRelationship(body: RecordBody, state: SubtaskState): ChildRelationship {
  const { data } = body;
  const target = object(data.target);
  const task = id(data.task);
  const attempt = id(data.attempt);
  const validAttempt = attempt && task && attempt.startsWith(`${task}.`) && attempt.length > task.length + 1;
  return { kind: "remote", id: body.item, title: subtaskTitle({ title: data.title, instruction: object(data.contextSent).text, task, attempt }), state,
    machine: id(target.machine) ?? "", runtime: runtimeName(target.runtime), task, attempt,
    childThread: data.attempt === undefined || validAttempt ? id(data.childThread) : undefined };
}

const nativeState: Record<RecordBody["status"], SubtaskState> = {
  pending: "not_started", running: "running", waiting: "waiting_input", completed: "done",
  failed: "failed", cancelled: "cancelled", interrupted: "cancelled", declined: "declined",
};

const codexChildState: Readonly<Record<string, string>> = {
  pendingInit: "not_started", running: "running", completed: "done", interrupted: "cancelled",
  shutdown: "cancelled", errored: "failed", notFound: "状态未知", idle: "空闲",
};

export function nativeSubagentStatus(data: Payload, child: string): string | undefined {
  return id(object(object(data.agentsStates)[child]).status);
}

/** `runtime` names the runtime of a subagent record that does not name its own provider: a fixed one, or the one that wrote each record. */
export function nativeRelationships(bodies: readonly RecordBody[], machine: string, runtime: string | ((body: RecordBody) => string)): ChildRelationship[] {
  const rows = new Map<string, ChildRelationship>();
  for (const body of bodies) {
    if (body.kind !== "subagent") continue;
    const { data } = body;
    const receivers = Array.isArray(data.nativeChildren) ? data.nativeChildren.flatMap((value) => id(value) ?? []) : null;
    const nativeId = id(data.nativeChild);
    // A collaboration call with no receivers does not identify a child yet.
    if (receivers?.length === 0) continue;
    const childRuntime = runtimeName(body.native?.provider) || (typeof runtime === "string" ? runtime : runtime(body));
    for (const child of receivers ?? [nativeId]) {
      const key = child ? `native:${JSON.stringify([childRuntime, id(data.parent), child])}` : body.item;
      const previous = rows.get(key);
      const status = nativeSubagentStatus(data, child ?? "");
      const state = receivers
        ? (status && Object.hasOwn(codexChildState, status) ? codexChildState[status] : previous?.state) ?? "状态未知"
        : recordTraits(body.native?.provider).namesNativeChildren && status === "notFound" ? "状态未知" : nativeState[body.status];
      // Only the explicit Bosun link can join a provider child to a transcript.
      const childThread = data.childThread === undefined ? previous?.childThread
        : receivers && receivers.length > 1 ? undefined : id(data.childThread);
      const codexChild = recordTraits(body.native?.provider).namesNativeChildren && body.native && data.origin === "native" &&
        data.parent === body.native.thread && child === nativeId ? nativeId : undefined;
      // The latest record that names the child is the card that shows it.
      rows.set(key, { kind: "native", id: key, title: threadDisplayTitle({ title: id(data.title) ?? previous?.title, fallback: "子智能体" }), state,
        machine, runtime: childRuntime, childThread, item: id(body.item), ...(codexChild && { codexChild }) });
    }
  }
  return [...rows.values()];
}

function canOpen(parent: ThreadSummary, row: ChildRelationship, child: ThreadSummary): boolean {
  const header = child.relationshipHeader;
  const link = header?.parent;
  if (child.id === parent.id || link?.thread !== parent.id) return false;
  if (row.kind === "native") {
    return !!row.machine && child.location.machineId === row.machine && !link.task && !link.attempt &&
      (!row.codexChild || header?.codexChild === row.codexChild);
  }
  if (!row.task || link.task !== row.task || link.attempt !== row.attempt) return false;
  if (row.attempt) return !!row.machine && child.location.machineId === row.machine;
  // Imported task rows predate attempt IDs. The importer writes both sides and retains the mapped task ID.
  return parent.relationshipHeader?.imported === true && header?.imported === true && !!parent.location.machineId &&
    child.location.machineId === (row.machine || parent.location.machineId);
}

/** Match the selected card and the child header from the verified thread index. */
export function codexChildThread(parent: ThreadSummary, item: string, index: readonly ThreadSummary[]): string | undefined {
  const row = parent.childRelationships?.find(row => row.kind === "native" && row.item === item && row.codexChild);
  if (!row?.childThread) return;
  const child = index.find(thread => thread.id === row.childThread);
  if (child && canOpen(parent, row, child)) return child.id;
}

/** The thread index contains transcripts the source knows how to open. A parent pointer alone is insufficient. */
export function threadRelationships(parent: ThreadSummary, children: readonly Child[], index: readonly ThreadSummary[]): RelationshipRow[] {
  const byThread = new Map(index.map((thread) => [thread.id, thread]));
  const rows = new Map<string, RelationshipRow>(children.map((child) => [child.id, { ...child, kind: "remote", revealItem: child.id }]));
  const taskCards = new Set(rows.keys());
  for (const row of parent.childRelationships ?? []) {
    const { id, kind, title, machine, runtime, state, childThread, item } = row;
    const child = childThread ? byThread.get(childThread) : undefined;
    rows.set(id, { id, kind, title, machine, runtime, state,
      openThread: child && canOpen(parent, row, child) ? child.id : undefined,
      ...(kind === "remote" && taskCards.has(id) && { revealItem: id }),
      ...(kind === "native" && item && { subagentItem: item }) });
  }
  for (const { provider, id, cwd } of parent.relationshipHeader?.previous ?? []) {
    const key = `previous:${JSON.stringify([provider, id])}`;
    rows.set(key, { id: key, kind: "previous", title: runtimeName(provider), machine: parent.location.machineId, runtime: "",
      detail: previousSessionDetail({ id, cwd }) });
  }
  return [...rows.values()];
}

export function runningRelationships(rows: readonly RelationshipRow[]): number {
  return rows.filter(({ state }) => state === "running" || state === "waiting_approval" || state === "waiting_input").length;
}
