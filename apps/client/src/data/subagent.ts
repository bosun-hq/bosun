// A runtime's own subagent (protocol `subagent`): Claude `Agent`/`Task` and Codex `spawnAgent`.
// The record becomes one card in the parent's timeline. Claude records read
// `{origin, title, subagentType, nativeChild, lastActivity, result, usage, startedAt, endedAt, prompt}`;
// Codex records read `{title (the prompt), model, nativeChildren, agentsStates, parent}`. A field a record
// lacks stays absent: no times means no duration, no prompt means no task description.
import type { RecordBody } from "@bosun/protocol";
import { nativeSubagentStatus, runtimeName } from "./threadRelationships";
import { threadDisplayTitle } from "./threadTitle";
import type { SubagentItem, SubagentState, TimelineItem } from "./types";
import { recordTraits } from "./runtime-registry";

const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const text = (value: unknown) => typeof value === "string" ? value.trim() : "";
const millis = (value: unknown) => typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
const clip = (value: string, max: number) => value.length > max ? `${value.slice(0, max - 1)}…` : value;

/** The most of a result the card keeps (the daemon records up to 16 KiB); the card shows a few lines of it
 * and the whole transcript is in the right panel. */
export const RESULT_LIMIT = 4000;
const TITLE_LIMIT = 120;

/** A status this build does not know is 状态未知, never 运行中: a record from a newer writer must not leave a card spinning. */
export const subagentState = (status: RecordBody["status"]): SubagentState => {
  switch (status) {
    case "completed": return "done";
    case "failed": return "failed";
    case "cancelled": case "interrupted": case "declined": return "cancelled";
    case "pending": case "running": case "waiting": return "running";
    default: return "unknown";
  }
};

const settled = (state: SubagentState) => state === "done" || state === "failed" || state === "cancelled";

/** True for a state a subagent has finished in. */
export const settledSubagent = (state: SubagentState) => state === "done" || state === "failed" || state === "cancelled";

/**
 * Settled states latch in what the card shows: a stale progress tick never returns a finished subagent to
 * running (or to unknown). A settled outcome may still be rewritten by another settled one (the daemon only
 * guards revival too), and an unknown state is not settled: it may go on to running or to an outcome.
 */
export function canReplaceSubagentState(current: SubagentState, next: SubagentState): boolean {
  return !settledSubagent(current) || settledSubagent(next);
}

/**
 * Applies the latch to the cards of a timeline: a card whose earlier version had settled and whose newer version
 * would revive it shows the settled version. `held` is the last shown version per card (the caller keeps it for
 * one thread); the rows themselves stay the latest verified records.
 */
export function latchSubagents(held: Map<string, SubagentItem>, items: readonly TimelineItem[]): readonly TimelineItem[] {
  let out: TimelineItem[] | undefined;
  items.forEach((item, at) => {
    if (item.kind !== "subagent" || item.subagent) return;
    const before = held.get(item.id);
    if (before && !canReplaceSubagentState(before.state, item.state)) {
      out ??= [...items];
      out[at] = before;
    } else held.set(item.id, item);
  });
  return out ?? items;
}

/** The id a tagged record carries: the item that is its subagent. */
export function subagentTag(data: Record<string, unknown>): string | undefined {
  const tag = data.subagent;
  return typeof tag === "string" && tag ? tag : undefined;
}

/** A result is text, or an object holding its summary. */
function resultText(value: unknown): string {
  if (typeof value === "string") return value.trim();
  const { summary, text: body, message } = object(value);
  return text(summary) || text(body) || text(message);
}

export function subagentItem(body: RecordBody): SubagentItem {
  const { data, item: id } = body;
  const state = recordTraits(body.native?.provider).namesNativeChildren && nativeSubagentStatus(data, text(data.nativeChild)) === "notFound"
    ? "unknown" : subagentState(body.status);
  const usage = object(data.usage);
  const runtime = runtimeName(body.native?.provider);
  const title = clip(threadDisplayTitle({ title: text(data.title) || text(data.subagentType), fallback: "子智能体" }), TITLE_LIMIT);
  const role = text(data.subagentType);
  const total = usage.total_tokens;
  const tokens = typeof total === "number" && Number.isFinite(total) && total >= 0 ? total : undefined;
  const model = text(data.model);
  const prompt = text(data.prompt);
  const startedAt = millis(data.startedAt);
  const recordedEnd = startedAt === undefined ? undefined : millis(data.endedAt);
  const durationMs = millis(usage.duration_ms);
  // The daemon stamps `endedAt` when the card first reaches a terminal status. For a Claude subagent that runs in the
  // background that is the Task call's own launch result, a fraction of a second after the spawn, while the subagent goes
  // on and the card's later records keep the first `endedAt`. `usage.duration_ms` is the SDK's own run time, so a settled
  // card whose recorded end falls short of it ends at its start plus that duration.
  const endedAt = startedAt !== undefined && settledSubagent(state) && durationMs !== undefined &&
    (recordedEnd === undefined || recordedEnd - startedAt < durationMs) ? startedAt + durationMs : recordedEnd;
  const result = resultText(data.result);
  const activity = text(data.lastActivity);
  return {
    kind: "subagent", id, state,
    title,
    body: state === "running" ? activity : result ? clip(result, RESULT_LIMIT) : activity,
    ...(runtime && { runtime }),
    ...(model && { model }),
    ...(role && role !== title && { role }),
    ...(prompt && { prompt }),
    ...(tokens !== undefined && { tokens }),
    ...(body.run && { run: body.run }),
    ...(typeof body.native?.item === "string" && body.native.item && { toolUse: body.native.item }),
    ...(startedAt !== undefined && { startedAt }),
    ...(endedAt !== undefined && { endedAt }),
    ...(durationMs !== undefined && { durationMs }),
  };
}

/** Milliseconds the subagent has run, as far as the record tells: ticking while it runs. */
export function subagentElapsed(item: SubagentItem, now: number): number | undefined {
  if (item.startedAt !== undefined) {
    if (item.endedAt !== undefined) return Math.max(0, item.endedAt - item.startedAt);
    if (item.state === "running") return Math.max(0, now - item.startedAt);
  }
  return item.durationMs;
}

/** "2:14", "1:02:09". */
export function formatElapsed(ms: number): string {
  const total = Math.floor(ms / 1000);
  const seconds = String(total % 60).padStart(2, "0");
  const minutes = Math.floor(total / 60);
  return minutes < 60 ? `${minutes}:${seconds}` : `${Math.floor(minutes / 60)}:${String(minutes % 60).padStart(2, "0")}:${seconds}`;
}

/** The footer's time: "运行 2:14" while it runs, "2:14" once it ended; nothing when the record has no times. */
export function elapsedLabel(item: SubagentItem, now: number): string | undefined {
  const elapsed = subagentElapsed(item, now);
  if (elapsed === undefined) return;
  return item.state === "running" ? `运行 ${formatElapsed(elapsed)}` : formatElapsed(elapsed);
}

export function isWaitingDecision(item: TimelineItem): boolean {
  if (item.kind === "approval") return item.state === "pending";
  return (item.kind === "question" || item.kind === "plan_review" || item.kind === "secret") && item.state === "waiting";
}

/** Attribution must never hide a live decision when paging omits its subagent card. */
export function parentTimelineItems(items: readonly TimelineItem[]): TimelineItem[] {
  // Nested subagents live in the transcript and do not own a visible card in this timeline.
  const owners = new Set(items.filter(item => item.kind === "subagent" && !item.subagent).map(item => item.id));
  return items.filter(item => !item.subagent || (!owners.has(item.subagent) && isWaitingDecision(item)));
}
