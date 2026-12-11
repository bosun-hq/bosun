// What an ACP adapter does with every name of the pinned ACP v1 schema (./acp-schema/). Each name sits in
// exactly one tier; acp.test.ts checks the tables against the vendored schema in both directions, and the
// adapters dispatch through them, so a schema bump that adds or removes a name fails the tests.
import type { FailureClass } from "../types.ts";

/** The vendored schema release the tables below were written against. */
export const ACP_SCHEMA_TAG = "schema-v1.34.1";

type Table<T extends string> = Readonly<Record<string, readonly [tier: T, reason: string]>>;

/** Client-to-agent methods (`meta.json` `agentMethods`). */
export const AGENT_METHODS = {
  "initialize": ["sent", "Negotiates protocol version 1 and reads the agent capabilities."],
  "session/new": ["sent", "Opens the native session for a new Bosun thread."],
  "session/resume": ["sent", "Continues the native session of an existing thread."],
  "session/set_config_option": ["sent", "Selects the thread's model through the model select option."],
  "session/prompt": ["sent", "Starts one turn."],
  "session/cancel": ["sent", "Interrupts the running turn."],
  "authenticate": ["never_sent", "The runtime signs in through its own store; Bosun does not drive ACP authentication."],
  "logout": ["never_sent", "Bosun never signs the runtime out."],
  "session/load": ["never_sent", "Bosun resumes with session/resume and keeps its own history; a replay would duplicate it."],
  "session/list": ["never_sent", "Bosun tracks native sessions itself."],
  "session/delete": ["never_sent", "Native session lifetime belongs to the runtime."],
  "session/close": ["never_sent", "The session ends with the process."],
  "session/set_mode": ["never_sent", "Bosun enforces its permission mode through approvals, not ACP session modes."],
} as const satisfies Table<"sent" | "never_sent">;

/** Agent-to-client requests (`meta.json` `clientMethods` that expect a response). */
export const CLIENT_REQUESTS = {
  "session/request_permission": ["answered", "Becomes a Bosun approval card for a one-time decision."],
  "elicitation/create": ["refused", "Refused with -32601 and a native_secret_unsupported notice: the prompt may ask for a secret."],
  "fs/read_text_file": ["refused", "Refused with -32601: Bosun advertises no file system capability."],
  "fs/write_text_file": ["refused", "Refused with -32601: Bosun advertises no file system capability."],
  "terminal/create": ["refused", "Refused with -32601: Bosun advertises no terminal capability."],
  "terminal/output": ["refused", "Refused with -32601: Bosun advertises no terminal capability."],
  "terminal/release": ["refused", "Refused with -32601: Bosun advertises no terminal capability."],
  "terminal/wait_for_exit": ["refused", "Refused with -32601: Bosun advertises no terminal capability."],
  "terminal/kill": ["refused", "Refused with -32601: Bosun advertises no terminal capability."],
} as const satisfies Table<"answered" | "refused">;

/** Agent-to-client notifications (`clientMethods` without a response, and `protocolMethods`). */
export const CLIENT_NOTIFICATIONS = {
  "session/update": ["consumed", "Dispatched by sessionUpdate kind (SESSION_UPDATES)."],
  "elicitation/complete": ["unhandled", "Bosun never accepts an elicitation, so there is nothing to complete."],
  "$/cancel_request": ["unhandled", "A cancelled permission request stays open until the turn ends."],
} as const satisfies Table<"consumed" | "unhandled">;

/** What a runtime's descriptor says Bosun does with `elicitation/create`: relay forms as questions, or refuse every one. */
export type ElicitationCapability = "form" | "reject";

/** The request and notification tiers of one runtime. The tables above are the `reject` view. */
export function elicitationTiers(capability: ElicitationCapability) {
  const form = capability === "form";
  return {
    requests: withTiers<"answered" | "refused", typeof CLIENT_REQUESTS>(CLIENT_REQUESTS, form ? {
      "elicitation/create": ["answered", "A form becomes a question card; any other request of this method is cancelled."],
    } : {}),
    notifications: withTiers<"consumed" | "unhandled", typeof CLIENT_NOTIFICATIONS>(CLIENT_NOTIFICATIONS, form ? {
      "elicitation/complete": ["unhandled", "Only URL elicitations complete this way, and Bosun opens no URL."],
      "$/cancel_request": ["consumed", "Closes the question card of the cancelled request and answers it with error -32800."],
    } : {}),
  };
}

/** `session/update` discriminators (`SessionUpdate.sessionUpdate`). */
export const SESSION_UPDATES = {
  "agent_message_chunk": ["rendered", "One assistant_message record and text frame per chunk."],
  "agent_thought_chunk": ["rendered", "One reasoning record and reasoning frame per chunk."],
  "plan": ["rendered", "The run's plan record; its final status follows the run."],
  "usage_update": ["rendered", "The latest valid context occupancy becomes the run's usage record."],
  "compaction_update": ["rendered", "A completed compaction becomes a compaction record."],
  "tool_call": ["consumed", "Tracked as live tool input for approval binding; no tool row."],
  "tool_call_update": ["consumed", "Updates the tracked tool input and invalidates a stale approval; no tool row."],
  "user_message_chunk": ["consumed", "An echo of the prompt, already recorded as user_message; a mismatch is traced."],
  "available_commands_update": ["consumed", "Bosun offers no runtime command palette."],
  "session_info_update": ["consumed", "Bosun owns thread titles."],
  "current_mode_update": ["unhandled", "Bosun does not track ACP session modes."],
  "config_option_update": ["unhandled", "The route model is read once when the session opens."],
  "plan_update": ["unhandled", "Bosun advertises no plan capability."],
  "plan_removed": ["unhandled", "Bosun advertises no plan capability."],
  "notice": ["unhandled", "No notice code exists for a runtime-authored notice."],
  "compaction_summary_chunk": ["unhandled", "The compaction record has no summary text."],
  "subagent_update": ["unhandled", "Bosun advertises no subagent capability."],
  "session_message": ["unhandled", "Bosun has no record for messages between native sessions."],
  "session_message_chunk": ["unhandled", "Bosun has no record for messages between native sessions."],
} as const satisfies Table<"rendered" | "consumed" | "unhandled">;

/** `ContentBlock.type` inside agent message and thought chunks. */
export const MESSAGE_CONTENT = {
  "text": ["rendered", "Becomes the record text."],
  "resource_link": ["rendered", "Becomes a Markdown link to the resource."],
  "image": ["unhandled", "assistant_message and reasoning records carry no attachments."],
  "audio": ["unhandled", "Bosun has no audio record."],
  "resource": ["unhandled", "Embedded resource contents have no bounded place in a message record."],
} as const satisfies Table<"rendered" | "unhandled">;

/** `ToolCallContent.type`. ACP tool calls feed approval cards only, so their output is not shown. */
export const TOOL_CONTENT = {
  "content": ["unhandled", "No tool row carries ACP tool output."],
  "diff": ["unhandled", "No tool row carries ACP tool output."],
  "terminal": ["unhandled", "Bosun advertises no terminal capability."],
  "session": ["unhandled", "Bosun advertises no subagent capability."],
} as const satisfies Table<"rendered" | "unhandled">;

/** `PermissionOptionKind`: options Bosun can select on the user's behalf. */
export const PERMISSION_OPTIONS = {
  "allow_once": ["selected", "Offered as approve_once."],
  "reject_once": ["selected", "Offered as decline."],
  "allow_always": ["never_selected", "Bosun approvals are one-time; the runtime would remember the choice outside Bosun."],
  "reject_always": ["never_selected", "Bosun approvals are one-time; the runtime would remember the choice outside Bosun."],
} as const satisfies Table<"selected" | "never_selected">;

/** `RequestPermissionOutcome.outcome`. */
export const PERMISSION_OUTCOMES = {
  "selected": ["sent", "Answers an approval card decision."],
  "cancelled": ["sent", "Answers a cancelled card, an interrupt, or a request Bosun cannot review."],
} as const satisfies Table<"sent">;

/** `ToolCallStatus`. */
export const TOOL_STATUSES = {
  "pending": ["consumed", "Kept with the tracked tool input, left out of the approval action."],
  "in_progress": ["consumed", "Kept with the tracked tool input, left out of the approval action."],
  "completed": ["consumed", "Kept with the tracked tool input, left out of the approval action."],
  "failed": ["consumed", "Kept with the tracked tool input, left out of the approval action."],
} as const satisfies Table<"consumed">;

/** A failure whose message is the runtime's display name followed by `predicate` (see outcome.ts). */
export interface FailureTemplate {
  class: Exclude<FailureClass, "usage_limit">;
  retryable: boolean;
  predicate: string;
}

export type TurnEndTemplate =
  | { status: "completed" }
  | { status: "cancelled" }
  | { status: "failed"; failure: FailureTemplate };

/** `StopReason` to the run outcome Bosun reports. `cancelled` becomes `interrupted` after an interrupt. */
export const STOP_REASONS = {
  "end_turn": [{ status: "completed" }, "The turn ended normally."],
  "cancelled": [{ status: "cancelled" }, "The turn stopped after session/cancel."],
  "max_tokens": [{ status: "failed", failure: {
    class: "provider_error", retryable: false, predicate: "reached the output token limit" } },
  "A truncated answer is not a clean completion."],
  "max_turn_requests": [{ status: "failed", failure: {
    class: "provider_error", retryable: false, predicate: "reached the request limit for one turn" } },
  "The agent stopped before finishing the task."],
  "refusal": [{ status: "failed", failure: {
    class: "provider_error", retryable: false, predicate: "refused to continue" } },
  "The turn is excluded from the next prompt, so the user must see it did not complete."],
} as const satisfies Readonly<Record<string, readonly [TurnEndTemplate, string]>>;

/** A stop reason this schema does not define. */
export const UNKNOWN_STOP: FailureTemplate = {
  class: "unknown", retryable: false, predicate: "ended the turn for an unrecognized reason",
};

export type ErrorEntryTemplate =
  /** The table decides, before any HTTP status the error data carries. */
  | { kind: "failure"; failure: FailureTemplate }
  /** A generic code: an HTTP status in the error data decides first, then this failure. */
  | { kind: "provider"; failure: FailureTemplate }
  /** The request was cancelled: reported like the `cancelled` stop reason. */
  | { kind: "cancelled" };

/** `ErrorCode` (JSON-RPC 2.0 and ACP) to Bosun's failure classes. Other codes fall back to the HTTP status. */
export const ERROR_CODES = {
  [-32700]: [{ kind: "failure", failure: { class: "transport_error", retryable: true, predicate: "could not parse the request" } },
    "Parse error: the request was damaged in transit."],
  [-32600]: [{ kind: "failure", failure: { class: "validation_error", retryable: false, predicate: "rejected the request" } },
    "Invalid request."],
  [-32601]: [{ kind: "failure", failure: { class: "runtime_unavailable", retryable: false, predicate: "does not support this request" } },
    "Method not found: the installed runtime lacks the method."],
  [-32602]: [{ kind: "failure", failure: { class: "validation_error", retryable: false, predicate: "rejected the request" } },
    "Invalid params."],
  [-32603]: [{ kind: "provider", failure: { class: "provider_error", retryable: true, predicate: "failed to complete the request" } },
    "Internal error: provider failures arrive here with their HTTP status in the error data."],
  [-32800]: [{ kind: "cancelled" }, "Request cancelled."],
  [-32000]: [{ kind: "failure", failure: { class: "runtime_unavailable", retryable: false, predicate: "requires sign-in" } },
    "Authentication required."],
  [-32002]: [{ kind: "failure", failure: { class: "validation_error", retryable: false, predicate: "could not find the requested resource" } },
    "Resource not found."],
} as const satisfies Readonly<Record<number, readonly [ErrorEntryTemplate, string]>>;

/**
 * One runtime's view of a tier table: the shared entries with some replaced by that runtime's own tier and reason.
 * Only names the table already has may be replaced, so every runtime's view covers exactly the pinned schema.
 */
export function withTiers<Tier extends string, T extends Table<Tier>>(table: T,
  changes: Partial<Record<keyof T, readonly [Tier, string]>>): Readonly<Record<keyof T, readonly [Tier, string]>> {
  for (const name of Object.keys(changes)) {
    if (!Object.hasOwn(table, name)) throw new Error(`ACP tier override names an unknown entry: ${name}`);
  }
  return Object.freeze({ ...table, ...changes }) as Readonly<Record<keyof T, readonly [Tier, string]>>;
}

export function tier<T extends Table<string>>(table: T, name: unknown): T[keyof T][0] | undefined {
  return typeof name === "string" && Object.hasOwn(table, name) ? table[name as keyof T]![0] : undefined;
}

/** A name from the runtime as it may appear in a log line: schema-shaped names only, never free text. */
export function logName(value: unknown): string {
  return typeof value === "string" && /^[A-Za-z0-9_.:/$-]{1,64}$/.test(value) ? value : "<invalid>";
}
