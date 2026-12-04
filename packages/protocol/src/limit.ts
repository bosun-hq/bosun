import { LIMIT_MAX_POSTPONEMENTS, type ItemStatus, type LimitResume, type LimitState } from "./types.ts";

/** Match under the writer lock, including after any asynchronous probe. */
export function matchesLimitResume(
  resume: LimitResume,
  current: { thread: string; status: ItemStatus; run: string; data: LimitState },
): boolean {
  return current.status === "waiting"
    && current.thread === resume.thread
    && current.data.pauseId === resume.pauseId
    && (resume.attempt === undefined ? current.run === resume.run : current.data.attempt === resume.attempt);
}

/** Scheduling effect of an inconclusive turn-free probe (§5.7). */
export function onInconclusiveLimitProbe(limit: LimitState, trigger: "manual" | "timer", now: number):
  { outcome: "probe_unknown" | "not_due" | "stopped" | "postponed"; limit: LimitState } {
  if (trigger === "manual") return { outcome: "probe_unknown", limit };
  if (limit.resumeAt === null || limit.resumeAt > now) return { outcome: "not_due", limit };
  if (limit.postponed >= LIMIT_MAX_POSTPONEMENTS) {
    return { outcome: "stopped", limit: { ...limit, autoResume: false, resumeAt: null } };
  }
  return { outcome: "postponed", limit: { ...limit, postponed: limit.postponed + 1, resumeAt: now + 5 * 60_000 } };
}

export interface LimitContinueIntent {
  pauseId: string;
  run: string;
}

export interface ConfirmedLimitTurn extends LimitContinueIntent {
  nativeTurn: string;
  status: "active" | "terminal";
}

/** Receives only native evidence already verified for the saved session, account and route. */
export function recoverLimitContinue(limit: LimitState, intent: LimitContinueIntent, turn: ConfirmedLimitTurn | null):
  { outcome: "unknown" } | { outcome: "adopt"; run: string; nativeTurn: string; status: ConfirmedLimitTurn["status"] } {
  if (turn === null || intent.pauseId !== limit.pauseId || turn.pauseId !== intent.pauseId || turn.run !== intent.run
    || (limit.dispatch && limit.dispatch.run !== intent.run)) return { outcome: "unknown" };
  return { outcome: "adopt", run: turn.run, nativeTurn: turn.nativeTurn, status: turn.status };
}
