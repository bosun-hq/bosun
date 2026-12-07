// Whether a finished subtask's outcome has reached the parent thread's agent, read from the parent thread's own records
// (protocol §8.1 step 5 and §8.4). The writer publishes `task_result_delivered` (item `ntc_task_result_<attempt>`) once per
// verified receipt, by either path: the native queue or a `task_status` reply. A result on the native path is first a queued
// `user_message` tagged with `taskResultAttempt` (item `itm_task_result_<attempt>`, a redelivery adds `_<n>`).
//
// Only the current attempt with a final outcome is judged. With neither a receipt nor a result message, nothing in the
// records says the agent has the outcome: the writer may still be about to hand it over, the agent may be reading it through
// `task_status`, or automatic delivery may have ended. The note says only what is true in all of those.
//
// The parent's records are read whole (the projection reads every page of the thread, and a state snapshot carries the
// latest version of every item), so a missing receipt is not an artefact of a partial window. A summary cached by a build
// that did not derive this carries no judgement, and no note is shown for it.
// Pure, no UI imports: the root `bun test` covers it (tests/client-task-result-delivery).
import type { RecordBody } from "@bosun/protocol";
import { queuedResultText } from "./queue-copy";
import type { SubtaskState } from "./types";

/** `delivered`: a receipt confirms delivery. `queued`: waits in the parent's queue; `unknown`: handed to the runtime without
 * a confirmed receipt; `unconfirmed`: back from the child, with no result message and no receipt. */
export type TaskResultDelivery = "delivered" | "queued" | "unknown" | "unconfirmed";

/** Outcomes the writer hands to the parent agent (§8.4 "Final outcome"). */
const FINAL: ReadonlySet<SubtaskState> = new Set(["done", "failed", "cancelled", "declined", "not_started"]);

const RECEIPT_ITEM = "ntc_task_result_";

/**
 * An index over one parent thread's records: for a task card's current attempt and state, how far its outcome is known to
 * have travelled, or `undefined` when the state is not a final outcome or the card names no attempt.
 * `resultAttempt` names the attempt a result message carries (`taskResultOf` in data/record-view).
 */
export function taskResultDeliveries(
  items: Iterable<RecordBody>, resultAttempt: (body: RecordBody) => string | undefined,
): (attempt: string | undefined, state: SubtaskState) => TaskResultDelivery | undefined {
  const received = new Set<string>();
  const receipts = new Set<string>();
  const messages = new Map<string, "queued" | "unknown">();
  const rank = { unconfirmed: 0, unknown: 1, queued: 2 } as const;
  for (const body of items) {
    if (body.kind === "notice") {
      if (body.data.code !== "task_result_delivered") continue;
      if (typeof body.data.attempt === "string") received.add(body.data.attempt);
      receipts.add(body.item);
      continue;
    }
    if (body.kind !== "user_message") continue;
    const attempt = resultAttempt(body);
    if (!attempt) continue;
    const state: "queued" | "unknown" | undefined = body.status === "pending" || body.status === "running" ? "queued"
      : body.status === "completed" || body.status === "waiting" ? "unknown" : undefined;
    // A cancelled result message was never handed over: it counts as no message.
    if (!state) continue;
    const prior = messages.get(attempt);
    if (!prior || rank[state] > rank[prior]) messages.set(attempt, state);
  }
  return (attempt, state) => {
    if (!attempt || !FINAL.has(state)) return;
    if (received.has(attempt) || receipts.has(RECEIPT_ITEM + attempt)) return "delivered";
    return messages.get(attempt) ?? "unconfirmed";
  };
}

/** The quiet line a subtask card (and its task board card) shows for an outcome that has not verifiably reached the agent.
 * A queued result says what it waits for in the thread's queue instead. */
export function taskResultNote(delivery: TaskResultDelivery | undefined): string | undefined {
  if (delivery === "unconfirmed") return "结果已返回，尚未确认 agent 已收到";
  if (delivery === "unknown") return queuedResultText({ unknown: true, limited: false, behindRefused: false, working: false });
  return undefined;
}
