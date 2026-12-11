// Subtask state machine (§8.2). Anything not listed is rejected.
import type { TaskState } from "./types.ts";
import { ProtocolError } from "./validate.ts";

const T: Record<TaskState, readonly TaskState[]> = {
  requested: ["not_delivered", "accepted", "pending_policy", "not_started", "cancelling"],
  not_delivered: ["accepted", "pending_policy", "not_started", "cancelling"],
  pending_policy: ["accepted", "not_started", "declined", "cancelling", "cancelled"],
  accepted: ["running", "not_started", "cancelling", "cancelled"],
  not_started: ["cancelled"],
  running: ["waiting_approval", "waiting_input", "stalled", "paused", "done", "failed", "cancelling", "cancelled"],
  waiting_approval: ["running", "stalled", "done", "failed", "cancelling", "cancelled"],
  waiting_input: ["running", "stalled", "done", "failed", "cancelling", "cancelled"],
  stalled: ["running", "waiting_approval", "waiting_input", "paused", "done", "failed", "cancelling", "cancelled"],
  // Usage limit (§5.7): not terminal and never derived into stalled; a reassign is cancelling + a new attempt.
  paused: ["running", "cancelling", "cancelled"],
  cancelling: ["cancelled", "done", "failed", "declined", "not_started"],
  done: [], failed: [], cancelled: [], declined: [],
};

export type TaskWriter = "parent" | "target";
export interface TransitionOpts {
  /** Who writes the new state. Defaults to "target". */
  by?: TaskWriter;
  /** Parent only: a successful relay revoke of the undelivered spawn (§8.1a). */
  revoked?: boolean;
  /** Parent only: the target's terminal ack for this attempt. */
  terminalAck?: boolean;
  /** Set only after binding this update to a carried first turn for the attempt. */
  carriedFirstTurn?: boolean;
  /** Reason of the proposed state update. */
  reason?: string;
}

/**
 * §8.2. There is no edge from requested/not_delivered straight to cancelled. A parent reaches
 * cancelled only from cancelling, and only with a relay revoke or the target's terminal ack;
 * the other direct "-> cancelled" edges are the target's own terminal state.
 */
export function canTransition(from: TaskState, to: TaskState, opts: TransitionOpts = {}): boolean {
  if (from === "accepted" && to === "failed") {
    return opts.carriedFirstTurn === true && opts.reason === "delivery_unconfirmed" &&
      (opts.by !== "parent" || opts.terminalAck === true);
  }
  if (!T[from].includes(to)) return false;
  if ((opts.by ?? "target") === "parent") {
    if (to === "cancelled" && from !== "cancelling") return false;
    if (from === "cancelling") return opts.terminalAck === true || (to === "cancelled" && opts.revoked === true);
  }
  return true;
}

export function transition(from: TaskState, to: TaskState, opts: TransitionOpts = {}): TaskState {
  if (!canTransition(from, to, opts)) throw new ProtocolError("illegal_transition", `task cannot go from ${from} to ${to}`);
  return to;
}

export const isTerminal = (s: TaskState) => T[s].length === 0;
