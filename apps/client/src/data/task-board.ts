// The 任务 view as data: every task this client can verify, one card each, in three groups (待处理, 执行中, 已结束).
//
// Inputs are the verified thread summaries (each parent's `subtasks`, projected from its signed `task` records), the incoming-task
// inbox (§8.6 `task_request` cards this client can decrypt), the machine directory and the time. A card is keyed by its parent
// thread and stable task ID (the timeline item when a record has no task ID), and shows only the current attempt. An inbox
// entry joins the parent's card when the parent thread's writer is the request's source and the task and attempt are the same;
// a request whose parent thread this client does not have is a card of its own. A card's state is always the record's own:
// the group only decides where it sits, and the words are the ones the subtask card uses (data/subtask-copy). A state this
// build does not know is never drawn as running.
//
// The result does not depend on the order of the inputs, so two clients with the same records draw the same cards.
// Pure, no UI imports: the root `bun test` covers it (tests/client-task-board).
import { incomingAttemptKey, type IncomingTask, type IncomingTaskEntry } from "./incoming-tasks";
import { linkedChild } from "./pending-approvals";
import { SUBTASK_STATE_LABEL } from "./subtask-copy";
import { isImported } from "./t3";
import type { Machine, MachineId, SubtaskState, SubtaskSummary, ThreadId, ThreadSummary } from "./types";

export type TaskGroup = "pending" | "active" | "ended";

/** Where each state sits. Anything not listed (a state a newer writer adds) is 待处理, never 执行中. */
const GROUP: Readonly<Record<SubtaskState, TaskGroup>> = {
  queued: "pending", blocked: "pending", blocked_failed: "pending", sending: "pending", not_delivered: "pending",
  accepted: "pending", pending_policy: "pending", waiting_permission: "pending", waiting_approval: "pending",
  waiting_input: "pending", unknown: "pending",
  running: "active", stalled: "active", paused: "active", cancelling: "active",
  done: "ended", failed: "ended", cancelled: "ended", declined: "ended", not_started: "ended",
};

export function taskGroup(state: SubtaskState): TaskGroup {
  return Object.hasOwn(GROUP, state) ? GROUP[state] : "pending";
}

/** States that wait for a person's decision: an approval, an answer, or admission on the target. */
const NEEDS_YOU: ReadonlySet<SubtaskState> = new Set(["waiting_approval", "waiting_input", "pending_policy", "waiting_permission"]);

/** The colour family of the 6px status dot. The words carry the state; the dot only repeats it. */
export type TaskDot = "attention" | "progress" | "ok" | "failed" | "idle" | "ended";

const DOT: Readonly<Record<SubtaskState, TaskDot>> = {
  waiting_approval: "attention", waiting_input: "attention", pending_policy: "attention", waiting_permission: "attention",
  stalled: "attention", paused: "attention", not_started: "attention",
  sending: "progress", cancelling: "progress",
  running: "ok", done: "ok",
  failed: "failed", blocked_failed: "failed",
  accepted: "idle", queued: "idle", blocked: "idle", not_delivered: "idle", unknown: "idle",
  cancelled: "ended", declined: "ended",
};

/** What an inbox entry says about itself, for a request whose parent thread this client does not have. */
export type OfferState = "waiting" | "accepted" | "declined" | "expired";
const OFFER_LABEL: Readonly<Record<OfferState, string>> = { waiting: "等你允许", accepted: "已接单", declined: "已拒绝", expired: "已过期" };

export type TaskCard = {
  /** Stable across clients: `[parent thread, task]`, or `[parent thread, item]` for a record without a task ID, or
   * `["", source, task]` for an inbox request without its parent thread here. */
  key: string;
  group: TaskGroup;
  /** The record's state; null for a card that is only an inbox request (its words are in `label`). */
  state: SubtaskState | null;
  offer?: OfferState;
  /** The state as words, exactly as the subtask card or the inbox card says it. */
  label: string;
  dot: TaskDot;
  /** Waits for a decision only a person can make (in the thread or the inbox). */
  needsYou: boolean;
  title: string;
  task?: string;
  attempt?: string;
  /** The machine that runs (or would run) the task. */
  machineId: MachineId;
  /** "Claude Code", "Codex", "DSH"; empty when the record names none. */
  runtime: string;
  /** False only when the machine directory says the target is offline; unknown presence is not offline. */
  targetOffline: boolean;
  /** The thread that dispatched it, and the task card's item there. */
  parent?: { threadId: ThreadId; title: string; itemId: string; machineId: MachineId; subtask: SubtaskSummary };
  /** The child thread, only when its own header verifiably points back at this exact task and attempt. */
  childThreadId?: ThreadId;
  /** The current inbox request of this attempt, when this client sees one. */
  incoming?: IncomingTask;
  /** One line of the latest summary the verified task record carries. */
  latest?: string;
  /** When the record last changed, from the verified record (or the inbox decision). */
  updatedAt?: number;
  /** A waiting inbox request's deadline. */
  expiresAt?: number;
};

export type TaskBoard = { pending: TaskCard[]; active: TaskCard[]; ended: TaskCard[] };

/** 已结束 shows this many cards before 显示更多. */
export const ENDED_PAGE = 30;

/** The attempt's number (`tsk_3.a2` → 2), or 0 when the record has none. */
export function attemptNumber(task: string | undefined, attempt: string | undefined): number {
  if (!task || !attempt || !attempt.startsWith(`${task}.a`)) return 0;
  const n = Number(attempt.slice(task.length + 2));
  return Number.isSafeInteger(n) && n > 0 ? n : 0;
}

const compareText = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;

/** Of two records of one task, the current attempt: the higher attempt, then the newer record, then the item ID, so the
 * answer is the same whichever is seen first. */
function newer(a: SubtaskSummary, b: SubtaskSummary): boolean {
  const an = attemptNumber(a.task, a.attempt), bn = attemptNumber(b.task, b.attempt);
  if (an !== bn) return an > bn;
  const at = a.updatedAt ?? 0, bt = b.updatedAt ?? 0;
  if (at !== bt) return at > bt;
  return compareText(a.id, b.id) > 0;
}

function presenceOffline(machines: ReadonlyMap<MachineId, Machine>, id: MachineId): boolean {
  const machine = machines.get(id);
  return !!machine && !machine.online && machine.presenceUnknown !== true;
}

function offerOf(entry: IncomingTaskEntry, now: number): OfferState {
  if (entry.state === "resolved") return entry.decision === "accept" ? "accepted" : "declined";
  return entry.state === "pending" && entry.request.expiresAt > now ? "waiting" : "expired";
}

const OFFER_GROUP: Readonly<Record<OfferState, TaskGroup>> = { waiting: "pending", accepted: "pending", declined: "ended", expired: "ended" };
const OFFER_DOT: Readonly<Record<OfferState, TaskDot>> = { waiting: "attention", accepted: "idle", declined: "ended", expired: "ended" };

/** Of two inbox entries for one attempt key, the one to show: a waiting one first, then the newest decision, then a stable order. */
function preferEntry(a: IncomingTaskEntry, b: IncomingTaskEntry, now: number): boolean {
  const rank = (e: IncomingTaskEntry) => offerOf(e, now) === "waiting" ? 2 : e.state === "resolved" ? 1 : 0;
  if (rank(a) !== rank(b)) return rank(a) > rank(b);
  const at = a.state === "resolved" ? a.at : a.request.expiresAt, bt = b.state === "resolved" ? b.at : b.request.expiresAt;
  if (at !== bt) return at > bt;
  return compareText(a.request.request, b.request.request) > 0;
}

/** The task board for these verified records at `now`. */
export function taskBoard(input: {
  threads: readonly ThreadSummary[];
  incoming?: readonly IncomingTaskEntry[];
  machines?: readonly Machine[];
  now: number;
}): TaskBoard {
  const { now } = input;
  const machines = new Map((input.machines ?? []).map((m) => [m.id, m]));
  const threads = input.threads.filter((thread) => !isImported(thread));
  const byId = new Map(threads.map((thread) => [thread.id, thread]));

  // One record per (parent, task): the current attempt.
  const current = new Map<string, { parent: ThreadSummary; subtask: SubtaskSummary }>();
  for (const parent of threads) {
    for (const subtask of parent.subtasks) {
      const key = JSON.stringify([parent.id, subtask.task ?? `item:${subtask.id}`]);
      const seen = current.get(key);
      if (!seen || newer(subtask, seen.subtask)) current.set(key, { parent, subtask });
    }
  }

  // The inbox, one entry per attempt (target, task, attempt).
  const entries = new Map<string, IncomingTaskEntry>();
  for (const entry of input.incoming ?? []) {
    const key = incomingAttemptKey(entry.request);
    const seen = entries.get(key);
    if (!seen || preferEntry(entry, seen, now)) entries.set(key, entry);
  }

  // A parent's card for an inbox entry: the parent thread is written by the request's source, and its task names the same task.
  // Task IDs are unique per source; were two parents to match, the smallest thread ID takes it, whatever the input order.
  const parentOf = new Map<string, string>();
  for (const [key, { parent, subtask }] of current) {
    if (!subtask.task) continue;
    const match = JSON.stringify([parent.location.machineId, subtask.machine, subtask.task]);
    const seen = parentOf.get(match);
    if (!seen || compareText(key, seen) < 0) parentOf.set(match, key);
  }

  const cards: TaskCard[] = [];
  const joined = new Map<string, IncomingTaskEntry>();
  const standalone = new Map<string, IncomingTaskEntry>();
  for (const entry of entries.values()) {
    const { source, target, task, attempt } = entry.request;
    const key = parentOf.get(JSON.stringify([source, target, task]));
    if (key) {
      const subtask = current.get(key)!.subtask;
      // Only the parent's current attempt joins its card, and an older request is history. A newer one (the parent's record
      // has not caught up yet) is shown on its own below, so a request that waits for a decision is never hidden.
      if (subtask.attempt === attempt) { joined.set(key, entry); continue; }
      if (attemptNumber(task, attempt) <= attemptNumber(subtask.task, subtask.attempt)) continue;
    }
    const own = JSON.stringify(["", source, task]);
    const seen = standalone.get(own);
    if (!seen || attemptNumber(task, attempt) > attemptNumber(task, seen.request.attempt) ||
        (attemptNumber(task, attempt) === attemptNumber(task, seen.request.attempt) && preferEntry(entry, seen, now))) {
      standalone.set(own, entry);
    }
  }

  for (const [key, { parent, subtask }] of current) {
    const entry = joined.get(key);
    const offer = entry && offerOf(entry, now);
    const child = linkedChild(byId, parent, subtask);
    cards.push({
      key, group: taskGroup(subtask.state), state: subtask.state,
      label: Object.hasOwn(SUBTASK_STATE_LABEL, subtask.state) ? SUBTASK_STATE_LABEL[subtask.state] : SUBTASK_STATE_LABEL.unknown,
      dot: Object.hasOwn(DOT, subtask.state) ? DOT[subtask.state] : "idle",
      needsYou: NEEDS_YOU.has(subtask.state) || offer === "waiting",
      title: subtask.title,
      ...(subtask.task && { task: subtask.task }), ...(subtask.attempt && { attempt: subtask.attempt }),
      machineId: subtask.machine, runtime: subtask.runtime,
      targetOffline: presenceOffline(machines, subtask.machine),
      parent: { threadId: parent.id, title: parent.title, itemId: subtask.id, machineId: parent.location.machineId, subtask },
      ...(child && { childThreadId: child.id }),
      ...(entry && { incoming: entry.request }),
      ...(subtask.latest && { latest: subtask.latest }),
      ...(subtask.updatedAt !== undefined && { updatedAt: subtask.updatedAt }),
      ...(offer === "waiting" && { expiresAt: entry!.request.expiresAt }),
    });
  }

  for (const [key, entry] of standalone) {
    const offer = offerOf(entry, now);
    const request = entry.request;
    cards.push({
      key, group: OFFER_GROUP[offer], state: null, offer, label: OFFER_LABEL[offer], dot: OFFER_DOT[offer],
      needsYou: offer === "waiting",
      title: request.textPreview, task: request.task, attempt: request.attempt,
      machineId: request.target, runtime: RUNTIME_NAME[request.runtime],
      targetOffline: presenceOffline(machines, request.target),
      incoming: request,
      ...(entry.state === "resolved" && { updatedAt: entry.at }),
      ...(offer === "waiting" && { expiresAt: request.expiresAt }),
    });
  }

  const board: TaskBoard = { pending: [], active: [], ended: [] };
  for (const card of cards) board[card.group].push(card);
  board.pending.sort(byAttentionThenTime);
  board.active.sort(byTime);
  board.ended.sort(byTime);
  return board;
}

const RUNTIME_NAME: Readonly<Record<IncomingTask["runtime"], string>> = { claude: "Claude Code", codex: "Codex", dsh: "DSH" };

/** A waiting inbox request has no time of its own: it sorts as if it changed now (by its deadline among its peers). */
const sortTime = (card: TaskCard) => card.updatedAt ?? (card.expiresAt !== undefined ? Number.MAX_SAFE_INTEGER - card.expiresAt : 0);

function byTime(a: TaskCard, b: TaskCard): number {
  return sortTime(b) - sortTime(a) || compareText(a.key, b.key);
}

function byAttentionThenTime(a: TaskCard, b: TaskCard): number {
  return Number(b.needsYou) - Number(a.needsYou) || byTime(a, b);
}

/** How many cards wait for a person: the dot on the sidebar's 任务 button. */
export function taskBoardNeedsYou(board: TaskBoard): number {
  return board.pending.filter((card) => card.needsYou).length;
}
