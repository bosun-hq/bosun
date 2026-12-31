import { ProtocolError, parseTaskClientCommand, parseTaskStagesCommand, type TaskClientCommand, type TaskStagesCommand } from "@bosun/protocol";
import type {
  AttentionItem, BosunDataSource, StageLevel, SubtaskIntegration, SubtaskIntegrationDecision, SubtaskIntegrationState, SubtaskItem, SubtaskReview, SubtaskState, ThreadId,
} from "../types.ts";
import { isThreadHandedOver } from "./thread-chain.ts";

/** Subtasks whose commits go into the branch of their parent thread, stage by stage (`docs/protocol.md` §8.10). */

const LEVELS: readonly StageLevel[] = ["each", "merge", "auto"];
const STATES: readonly SubtaskIntegrationState[] = [
  "working", "uncommitted", "conflict", "reviewing", "changes", "stale", "returned", "confirm", "queued", "merged", "unavailable",
];
const REASONS: readonly NonNullable<SubtaskIntegration["reason"]>[] = ["parent_busy", "target_dirty", "no_changes", "no_commits", "unrelated_history"];
const MAX_FILES = 30;
const MAX_PATH = 4096;
const MAX_FINDINGS = 10;
const COMMIT = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i;

const objectOf = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const oneOf = <T extends string>(all: readonly T[], value: unknown): T | undefined => all.find(known => known === value);
const text = (value: unknown, max: number): string | undefined => typeof value === "string" && value.trim() ? value.slice(0, max) : undefined;
const count = (value: unknown): number | undefined => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
const commit = (value: unknown): string | undefined => typeof value === "string" && COMMIT.test(value) ? value : undefined;
const list = (value: unknown, max: number): unknown[] => Array.isArray(value) ? value.slice(0, max) : [];

/** What a thread header says. A machine that never recorded a choice asks before a merge. */
export const readStageLevel = (value: unknown): StageLevel | undefined => oneOf(LEVELS, value);

function readReview(value: unknown): SubtaskReview | undefined {
  const review = objectOf(value);
  const task = text(review.task, 128);
  if (!task) return undefined;
  const verdict = oneOf(["pass", "changes"] as const, review.verdict);
  const summary = text(review.summary, 1000);
  const findings = list(review.findings, MAX_FINDINGS).flatMap(finding => text(finding, 400) ?? []);
  return { task, ...(verdict && { verdict }), ...(summary && { summary }), ...(findings.length > 0 && { findings }) };
}

/** Undefined for a state that this version does not know: it would not know what to offer either. */
function readIntegration(value: unknown): SubtaskIntegration | undefined {
  const card = objectOf(value);
  const state = oneOf(STATES, card.state);
  if (!state) return undefined;
  const head = commit(card.head);
  const target = typeof card.target === "string" && card.target.length <= 1024 ? text(card.target, 1024) : undefined;
  const reason = oneOf(REASONS, card.reason);
  const [merged, base] = [commit(card.merged), commit(card.base)];
  const files = Array.isArray(card.files) ? list(card.files, MAX_FILES).flatMap(value => {
    const file = objectOf(value);
    const path = text(file.path, MAX_PATH);
    return path ? [{ path, added: count(file.added) ?? 0, removed: count(file.removed) ?? 0 }] : [];
  }) : undefined;
  const [fileCount, added, removed] = [count(card.fileCount), count(card.added), count(card.removed)];
  const conflicts = list(card.conflicts, MAX_FILES).flatMap(path => text(path, MAX_PATH) ?? []);
  const review = readReview(card.review);
  return {
    state, level: readStageLevel(card.level) ?? "merge",
    ...(head && { head }), ...(target && { target }), ...(reason && { reason }), ...(merged && { merged }), ...(base && { base }),
    ...(files && { files }), ...(fileCount !== undefined && { fileCount }), ...(added !== undefined && { added }), ...(removed !== undefined && { removed }),
    ...(conflicts.length > 0 && { conflicts }), ...(review && { review }),
  };
}

/** The parts of a task card about stages. */
export function readStageFields(card: Record<string, unknown> | undefined | null): Pick<SubtaskItem, "integration" | "reviews" | "held"> {
  const integration = readIntegration(card?.integration);
  const reviews = text(card?.reviews, 128);
  return { ...(integration && { integration }), ...(reviews && { reviews }), ...(card?.held === true && { held: true }) };
}

/** What only the person can do about a subtask now: start it, or merge its commits. */
export function stageAsks({ held, state, integration }: SubtaskItem): "start" | "merge" | undefined {
  if (held && state === "queued") return "start";
  return integration?.state === "confirm" ? "merge" : undefined;
}

export const STAGE_ASK_LABEL = { start: "等你开始", merge: "等你合并" } as const;

export function stageAttention(source: Pick<BosunDataSource, "subtasks" | "threads">): AttentionItem[] {
  const asking = source.subtasks().flatMap(task => {
    const asks = stageAsks(task);
    return asks ? [{ task, asks }] : [];
  });
  if (asking.length === 0) return [];
  const threads = new Map(source.threads().map(thread => [thread.id, thread]));
  return asking.flatMap(({ task, asks }) => {
    const thread = threads.get(task.parentThreadId);
    if (!thread || thread.archived || thread.location.machineRemoved || isThreadHandedOver(thread)) return [];
    // The machine of the thread merges and starts, also when the subtask is on another one.
    const { machineId, machineName, runtime } = thread.location;
    return [{
      id: `${thread.id}:${task.id}:${asks}`, threadId: thread.id, threadTitle: thread.title, machineId, machineName, runtime,
      kind: "stage" as const, itemId: task.id, title: task.title, subtitle: STAGE_ASK_LABEL[asks], ts: task.updatedAt,
    }];
  });
}

/** What a queued subtask waits for, where only a code says it. */
export const stageWait = (state: SubtaskState, reason: unknown): string | undefined =>
  state === "queued" && reason === "sending_commits" ? "正在把起点的提交发给目标机器" : undefined;

/** The signed decision about exactly the commit and the branch that the subtask shows. */
export function integrateCommand(task: SubtaskItem, decision: SubtaskIntegrationDecision): TaskClientCommand {
  const { head, target } = task.integration ?? {};
  if (!task.attemptId || decision.action !== "start" && !(head && target)) throw new ProtocolError("stale", STALE);
  return parseTaskClientCommand({
    op: "task_integrate", thread: task.parentThreadId, task: task.id, attempt: task.attemptId, origin: "user", ...decision,
    ...(decision.action !== "start" && { head, target }),
    ...(decision.action === "return" && { reason: decision.reason.trim() }),
  });
}

export const stagesCommand = (thread: ThreadId, level: StageLevel): TaskStagesCommand =>
  parseTaskStagesCommand({ op: "task_stages_set", thread, level, origin: "user" });

const STALE = "提交或分支刚刚变过，这次没有处理。请看最新的改动再决定。";

/** `stale` means here that the commits moved on, not that someone answered already. */
export async function aboutCommits<T>(answer: Promise<T>): Promise<T> {
  try {
    return await answer;
  } catch (error) {
    throw error instanceof ProtocolError && error.code === "stale" ? new ProtocolError("stale", STALE) : error;
  }
}

/** Undefined when the machine of the thread cannot merge stages, so that nothing is offered. */
export function stageLevelOf(source: Pick<BosunDataSource, "machines" | "thread" | "threads">, threadId: ThreadId): StageLevel | undefined {
  const thread = source.thread(threadId)?.summary ?? source.threads().find(({ id }) => id === threadId);
  const machine = source.machines().find(({ id }) => id === thread?.location.machineId);
  return thread && machine?.mergesStages ? thread.stages ?? "merge" : undefined;
}
