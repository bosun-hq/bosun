// The 任务 view as data: every task this client can verify, one card each, in three groups (待处理, 执行中, 已结束).
//
// Inputs are the verified thread summaries (each parent's `subtasks`, projected from its signed `task` records), the incoming-task
// inbox (§8.6 `task_request` cards this client can decrypt), the machine directory and the time. A card is keyed by its parent
// thread and stable task ID (the timeline item when a record has no task ID), and shows only the current attempt. An inbox
// entry joins the parent's card when the parent thread's writer is the request's source, the target and task are the same and
// the attempt is the parent's (or the parent's record names no attempt). The parent and the target write their records in
// threads that sync on their own, so the inbox can be ahead of the parent: a request for a later attempt than the parent has
// recorded (a retry, or a reassign once the recorded attempt has ended) is shown on the parent's card, as that attempt, until
// the parent catches up; a request for an earlier attempt is history. A request whose parent thread this client does not
// have is a card of its own, and becomes the parent's card when the parent arrives: one task is one card in every order.
// A lagging parent cannot roll a verified terminal child back into the queue. Otherwise the card has the parent's own state.
// The group only decides where it sits, and the words are the ones the subtask
// card uses (data/subtask-copy). A state this build does not know is never drawn as running.
//
// The result does not depend on the order of the inputs, so two clients with the same records draw the same cards.
// Pure, no UI imports: the root `bun test` covers it (tests/client-task-board).
import { incomingAttemptKey, taskAttempt, type IncomingTask, type IncomingTaskEntry } from "./incoming-tasks";
import { linkedChild } from "./pending-approvals";
import { SUBTASK_STATE_LABEL, subtaskStateText } from "./subtask-copy";
import { targetParts } from "./subtask-target";
import { isImported } from "./t3";
import type { TaskResultDelivery } from "./task-result-delivery";
import type { Machine, MachineId, SubtaskItem, SubtaskState, SubtaskSummary, ThreadId, ThreadSummary } from "./types";
import { runtimeNames } from "./runtime-registry";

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

/** States in which the target's admission decision is the open question: a joined inbox request decides whether the card
 * waits for you. Once the target has acknowledged anything past admission, a request still shown as pending is stale. */
const ADMISSION: ReadonlySet<SubtaskState> = new Set(["sending", "not_delivered", "pending_policy", "waiting_permission"]);

/** States in which the recorded attempt can no longer be the live one, so a later attempt on another machine may replace it. */
const retired = (state: SubtaskState) => taskGroup(state) === "ended" || state === "cancelling";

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
  /** An execution state from the parent task or verified target child. Null for an intake receipt alone. */
  state: SubtaskState | null;
  /** The state of the inbox request shown on this card, when there is one. */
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
  /** Delivery evidence for the final outcome, derived from the parent's records. */
  resultDelivery?: TaskResultDelivery;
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
export function newerSubtaskAttempt(a: SubtaskSummary, b: SubtaskSummary): boolean {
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

const OFFER_GROUP: Readonly<Record<OfferState, TaskGroup>> = { waiting: "pending", accepted: "ended", declined: "ended", expired: "ended" };
const OFFER_DOT: Readonly<Record<OfferState, TaskDot>> = { waiting: "attention", accepted: "idle", declined: "ended", expired: "ended" };

/** Of two inbox entries for one attempt key, the one to show: a waiting one first, then the newest decision, then a stable order. */
function preferEntry(a: IncomingTaskEntry, b: IncomingTaskEntry, now: number): boolean {
  const rank = (e: IncomingTaskEntry) => offerOf(e, now) === "waiting" ? 2 : e.state === "resolved" ? 1 : 0;
  if (rank(a) !== rank(b)) return rank(a) > rank(b);
  const at = a.state === "resolved" ? a.at : a.request.expiresAt, bt = b.state === "resolved" ? b.at : b.request.expiresAt;
  if (at !== bt) return at > bt;
  return compareText(a.request.request, b.request.request) > 0;
}

type TaskInput = {
  threads: readonly ThreadSummary[];
  incoming?: readonly IncomingTaskEntry[];
  now: number;
};

const canSettle = (state: SubtaskState) => ADMISSION.has(state) || state === "accepted" || state === "queued" ||
  state === "running" || state === "stalled";

/** One join for the task board and the open timeline. Never write child evidence back into the signed parent. */
function matchTasks(input: TaskInput) {
  const { now } = input;
  const threads = input.threads.filter((thread) => !isImported(thread));
  const byId = new Map(threads.map((thread) => [thread.id, thread]));
  const children = new Map<string, ThreadSummary | null>();
  for (const child of threads) {
    const parent = child.relationshipHeader?.parent;
    const target = child.location.machineId;
    if (!target || !parent?.task || !taskAttempt(parent.task, parent.attempt) || child.id === parent.thread ||
        child.writerRevoked || child.historyUnavailable) continue;
    const key = incomingAttemptKey({ target, task: parent.task, attempt: parent.attempt });
    children.set(key, children.has(key) ? null : child);
  }
  const childFor = (entry: IncomingTaskEntry) => {
    if (entry.state !== "resolved" || entry.decision !== "accept") return;
    const child = children.get(incomingAttemptKey(entry.request));
    const parent = child?.relationshipHeader?.parent;
    if (!child || !parent) return;
    const indexedParent = byId.get(parent.thread);
    if (indexedParent && indexedParent.location.machineId !== entry.request.source) return;
    return child;
  };

  // One record per (parent, task): the current attempt.
  const current = new Map<string, { parent: ThreadSummary; subtask: SubtaskSummary }>();
  for (const parent of threads) {
    for (const subtask of parent.subtasks) {
      const key = JSON.stringify([parent.id, subtask.task ?? `item:${subtask.id}`]);
      const seen = current.get(key);
      if (!seen || newerSubtaskAttempt(subtask, seen.subtask)) current.set(key, { parent, subtask });
    }
  }

  // The inbox, one entry per attempt (target, task, attempt).
  const entries = new Map<string, IncomingTaskEntry>();
  for (const entry of input.incoming ?? []) {
    const key = incomingAttemptKey(entry.request);
    const seen = entries.get(key);
    if (!seen || preferEntry(entry, seen, now)) entries.set(key, entry);
  }

  // A parent's card for an inbox entry: the parent thread is written by the request's source, and its task names the same task
  // (on the same target, or, for a later attempt, on any target once the recorded attempt has ended). Task IDs are unique per
  // source; were two parents to match, the smallest thread ID takes it, whatever the input order.
  const parentOf = new Map<string, string>();
  const parentOfTask = new Map<string, string>();
  const smallest = (map: Map<string, string>, match: string, key: string) => {
    const seen = map.get(match);
    if (!seen || compareText(key, seen) < 0) map.set(match, key);
  };
  for (const [key, { parent, subtask }] of current) {
    if (!subtask.task) continue;
    smallest(parentOf, JSON.stringify([parent.location.machineId, subtask.machine, subtask.task]), key);
    smallest(parentOfTask, JSON.stringify([parent.location.machineId, subtask.task]), key);
  }

  /** Of two entries for one card, the later attempt, then the one `preferEntry` shows. */
  const pick = (map: Map<string, IncomingTaskEntry>, key: string, entry: IncomingTaskEntry) => {
    const seen = map.get(key);
    const { task, attempt } = entry.request;
    const a = attemptNumber(task, attempt), b = seen ? attemptNumber(seen.request.task, seen.request.attempt) : -1;
    if (!seen || a > b || (a === b && preferEntry(entry, seen, now))) map.set(key, entry);
  };

  const joined = new Map<string, IncomingTaskEntry>();
  const ahead = new Map<string, IncomingTaskEntry>();
  const standalone = new Map<string, IncomingTaskEntry>();
  for (const entry of entries.values()) {
    const { source, target, task, attempt } = entry.request;
    const exact = parentOf.get(JSON.stringify([source, target, task]));
    let key = exact;
    if (!key) {
      // A reassign: the parent's record still names the earlier attempt on another machine. Only an attempt that has ended
      // gives its card to a later one elsewhere, so another machine's request can never hide a live attempt's card.
      const other = parentOfTask.get(JSON.stringify([source, task]));
      const subtask = other ? current.get(other)!.subtask : undefined;
      const recorded = subtask ? attemptNumber(subtask.task, subtask.attempt) : 0;
      if (subtask && recorded > 0 && retired(subtask.state) && attemptNumber(task, attempt) > recorded) key = other;
    }
    if (key) {
      const subtask = current.get(key)!.subtask;
      // The parent's current attempt joins its card (as does any attempt, on the same target, when the record names none).
      // A later attempt is the card's current attempt until the parent's record catches up; an earlier one is history.
      if (subtask.attempt === attempt || (exact && !subtask.attempt)) pick(joined, key, entry);
      else if (attemptNumber(task, attempt) > attemptNumber(subtask.task, subtask.attempt)) pick(ahead, key, entry);
      continue;
    }
    pick(standalone, JSON.stringify(["", source, task]), entry);
  }

  const settled = new Map<ThreadId, Map<string, SubtaskSummary>>();
  for (const [key, value] of current) {
    if (ahead.has(key)) continue;
    const { parent, subtask } = value;
    const entry = joined.get(key);
    const offer = entry && offerOf(entry, now);
    // The parent can sync after the target. A terminal run on the unique matching child
    // settles an admitted attempt, but never overrides a decision, an approval or a retry.
    if (subtask.task && subtask.attempt && !parent.writerRevoked && !parent.historyUnavailable &&
        (offer === "accepted" || !entry && subtask.childThreadId && !ADMISSION.has(subtask.state)) &&
        !subtask.awaitingApproval && canSettle(subtask.state)) {
      const target = children.get(incomingAttemptKey({ target: subtask.machine, task: subtask.task, attempt: subtask.attempt }));
      const state = target && childExecution(target);
      if (target && state && taskGroup(state) === "ended" && !target.waiting.length &&
          target.relationshipHeader?.parent?.thread === parent.id &&
          (!subtask.childThreadId || subtask.childThreadId === target.id) &&
          target.location.runtime === subtask.runtime && (!entry || runtimeNames[entry.request.runtime] === subtask.runtime)) {
        // A progress preview (e.g. "Waiting for target machine") is stale too. Do not claim
        // that the result has reached the dispatching agent until the parent confirms it.
        const latest = state === "done" ? "目标机器已完成任务" : state === "failed" ? "目标机器报告任务失败" : "目标机器已取消任务";
        value.subtask = { ...subtask, state, latest, childThreadId: target.id, updatedAt: target.delegatedRun!.at };
        const updates = settled.get(parent.id) ?? new Map<string, SubtaskSummary>();
        updates.set(subtask.id, value.subtask);
        settled.set(parent.id, updates);
      }
    }
  }
  return { current, joined, ahead, standalone, childFor, byId, settled };
}

/** The only projected rows are exact, verified terminal matches. This index is independent of timeline streaming. */
export function terminalTaskUpdates(input: TaskInput) {
  return matchTasks(input).settled;
}

/** An open page can still have another attempt, a pending decision or a different child. Keep those rows untouched. */
export function settleTaskItem(item: SubtaskItem, update: SubtaskSummary | undefined): SubtaskItem {
  if (!update?.childThreadId || !item.task || !item.attempt || item.awaitingApproval || !canSettle(item.state) ||
      item.id !== update.id || item.task !== update.task || item.attempt !== update.attempt ||
      item.machineId !== update.machine || targetParts(item.target).runtime !== update.runtime ||
      (item.childThreadId && item.childThreadId !== update.childThreadId)) return item;
  const { queue: _queue, ...rest } = item;
  return { ...rest, state: update.state, body: update.latest ?? "", childThreadId: update.childThreadId };
}

/** The task board for these verified records at `now`. */
export function taskBoard(input: TaskInput & { machines?: readonly Machine[] }): TaskBoard {
  const { now } = input;
  const machines = new Map((input.machines ?? []).map((m) => [m.id, m]));
  const { current, joined, ahead, standalone, childFor, byId } = matchTasks(input);
  const cards: TaskCard[] = [];
  for (const [key, { parent, subtask }] of current) {
    const parentRef = { threadId: parent.id, title: parent.title, itemId: subtask.id, machineId: parent.location.machineId, subtask };
    const later = ahead.get(key);
    if (later) {
      cards.push({ ...offerCard(key, later, now, machines, childFor(later)), title: subtask.title, parent: parentRef });
      continue;
    }
    const entry = joined.get(key);
    const offer = entry && offerOf(entry, now);
    const child = linkedChild(byId, parent, subtask);
    // Admission is decided once the joined request is no longer waiting: the card says so and stops waiting for you, even
    // while the parent's record has not caught up. A request that still waits only counts while the record waits for admission.
    const admitted = offer !== undefined && offer !== "waiting" && (subtask.state === "pending_policy" || subtask.state === "waiting_permission");
    const offerWaits = offer === "waiting" && ADMISSION.has(subtask.state);
    cards.push({
      key, group: taskGroup(subtask.state), state: subtask.state,
      label: admitted ? offerLabel(entry!, offer) : subtaskStateText(subtask),
      dot: admitted ? OFFER_DOT[offer] : subtask.awaitingApproval ? "attention" : Object.hasOwn(DOT, subtask.state) ? DOT[subtask.state] : "idle",
      // A profile attempt waits for the person's approval in its parent thread before it is sent.
      needsYou: !admitted && (NEEDS_YOU.has(subtask.state) || offerWaits || subtask.awaitingApproval === true),
      title: subtask.title,
      ...(subtask.task && { task: subtask.task }), ...(subtask.attempt && { attempt: subtask.attempt }),
      machineId: subtask.machine, runtime: subtask.runtime,
      targetOffline: presenceOffline(machines, subtask.machine),
      parent: parentRef,
      ...(child && { childThreadId: child.id }),
      ...(entry && { incoming: entry.request }),
      ...(offer && { offer }),
      ...(subtask.latest && { latest: subtask.latest }),
      ...(subtask.resultDelivery && { resultDelivery: subtask.resultDelivery }),
      ...(subtask.updatedAt !== undefined && { updatedAt: subtask.updatedAt }),
      ...(offerWaits && { expiresAt: entry!.request.expiresAt }),
    });
  }

  for (const [key, entry] of standalone) cards.push(offerCard(key, entry, now, machines, childFor(entry)));

  const board: TaskBoard = { pending: [], active: [], ended: [] };
  for (const card of cards) board[card.group].push(card);
  board.pending.sort(byAttentionThenTime);
  board.active.sort(byTime);
  board.ended.sort(byTime);
  return board;
}

/** An inbox request's label; one withdrawn before anyone decided says so instead of 已过期. */
const offerLabel = (entry: IncomingTaskEntry, offer: OfferState): string =>
  offer === "expired" && entry.state === "expired" && entry.withdrawn ? "已撤回" : OFFER_LABEL[offer];

function childExecution(child?: ThreadSummary): SubtaskState | null {
  if (child?.usagePause) return "paused";
  switch (child?.delegatedRun?.status) {
    case "running":
    case "waiting":
      return child.waiting.includes("question") ? "waiting_input" :
        child.waiting.length > 0 ? "waiting_approval" : "running";
    case "completed": return "done";
    case "failed": return "failed";
    case "cancelled": return "cancelled";
    // A native interruption alone does not settle an attempt that may resume.
    default: return null;
  }
}

/** A target's receipt when its parent execution record has not arrived. */
function offerCard(key: string, entry: IncomingTaskEntry, now: number, machines: ReadonlyMap<MachineId, Machine>, child?: ThreadSummary): TaskCard {
  const offer = offerOf(entry, now);
  const request = entry.request;
  const state = childExecution(child);
  return {
    key, group: state ? taskGroup(state) : OFFER_GROUP[offer], state, offer,
    label: state ? SUBTASK_STATE_LABEL[state] : offerLabel(entry, offer), dot: state ? DOT[state] : OFFER_DOT[offer],
    needsYou: offer === "waiting" || (state !== null && NEEDS_YOU.has(state)),
    title: request.textPreview, task: request.task, attempt: request.attempt,
    machineId: request.target, runtime: runtimeNames[request.runtime],
    targetOffline: presenceOffline(machines, request.target),
    incoming: request,
    ...(child && { childThreadId: child.id }),
    ...(entry.state === "resolved" && { updatedAt: child?.delegatedRun?.at ?? entry.at }),
    ...(offer === "waiting" && { expiresAt: request.expiresAt }),
  };
}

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

/** The next time the board changes on its own (the earliest deadline of a waiting inbox request), or null when nothing on it
 * changes with time. A view that reads the board recomputes it then, and not on a polling timer. */
export function nextTaskBoardChange(board: TaskBoard, now: number): number | null {
  let next = Infinity;
  for (const card of [...board.pending, ...board.active, ...board.ended]) {
    if (card.expiresAt !== undefined && card.expiresAt > now && card.expiresAt < next) next = card.expiresAt;
  }
  return Number.isFinite(next) ? next : null;
}
