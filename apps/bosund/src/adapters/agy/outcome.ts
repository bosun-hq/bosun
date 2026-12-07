// The Antigravity CLI's view of the shared ACP tables, and how its errors map to Bosun failures (protocol §10.5).
import { AGENT_METHODS, SESSION_UPDATES, TOOL_CONTENT, withTiers } from "../acp/acp.ts";
import { errorCodes, stopReasons, type AcpOutcomeProfile } from "../acp/outcome.ts";
import { AcpRpcError } from "../acp/peer.ts";
import type { Failure } from "../types.ts";

/**
 * Failures name Antigravity. No quota error of the CLI has been captured, so a provider HTTP 429 is not reported as a
 * usage limit: it stays a provider error until one is.
 */
export const AGY_OUTCOMES: AcpOutcomeProfile = { displayName: "Antigravity", http429UsageLimit: false };

export const STOP_REASONS = stopReasons(AGY_OUTCOMES);
export const ERROR_CODES = errorCodes(AGY_OUTCOMES);

export const AGY_AGENT_METHODS = withTiers<"sent" | "never_sent", typeof AGENT_METHODS>(AGENT_METHODS, {
  "session/set_config_option": ["sent", "Selects the model and then the thought level after every open and before every prompt."],
  "session/set_mode": ["sent", "Selects native mode default when an open did not report it; Bosun never selects another mode."],
  "session/list": ["sent", "Discovery's sign-in check after the version gate; the rows are discarded unread."],
});

export const AGY_SESSION_UPDATES = withTiers<"rendered" | "consumed" | "unhandled", typeof SESSION_UPDATES>(SESSION_UPDATES, {
  "tool_call": ["rendered", "Checked against grants and refusals, bound to approval cards and shown as a command, file change or tool row."],
  "tool_call_update": ["rendered", "Checked against grants and refusals, rebinds a changed card and updates the call's row."],
  "current_mode_update": ["consumed", "Must stay default; a change Bosun did not request stops the turn."],
  "config_option_update": ["consumed", "Tracks model, thought level and mode; a mode change Bosun did not request stops the turn."],
});

export const AGY_TOOL_CONTENT = withTiers<"rendered" | "unhandled", typeof TOOL_CONTENT>(TOOL_CONTENT, {
  "content": ["rendered", "Text output of a tool call becomes its row's output."],
  "diff": ["rendered", "An edit's diff becomes its file change row."],
});

/** The CLI reports a missing session at `session/resume` as invalid params with this message. */
const MISSING_SESSION = /^Session not found:/;

export const AUTH_REQUIRED: Failure = { class: "runtime_unavailable", retryable: false, message: "Antigravity requires sign-in" };

/** `-32000`: the CLI is not signed in, whichever call reported it. */
export function authenticationRequired(error: unknown): boolean {
  return error instanceof AcpRpcError && error.code === -32000;
}

/** `-32602` at `session/resume` with the CLI's missing-session message. */
export function missingSession(error: unknown): boolean {
  return error instanceof AcpRpcError && error.code === -32602 && typeof error.detail === "string" && MISSING_SESSION.test(error.detail);
}

/**
 * A configuration call (`session/set_mode`, `session/set_config_option`) failed or reported something else than was
 * requested: no prompt is sent, and the message is not delivered. Sign-in comes first.
 */
export function configurationFailure(error: unknown, what: string): Failure {
  if (authenticationRequired(error)) return AUTH_REQUIRED;
  return { class: "validation_error", retryable: false, message: `Antigravity rejected the ${what}` };
}
