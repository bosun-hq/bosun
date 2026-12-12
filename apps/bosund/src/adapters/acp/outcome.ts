// How an ACP turn ends, as Bosun reports it: the stop reason of a `session/prompt` result, or the error that
// rejected it. The tables in acp.ts decide; a profile supplies what differs between runtimes.
import { httpFailure, retryAfter, usageLimit } from "../failures.ts";
import type { Failure, RunOutcome } from "../types.ts";
import {
  ERROR_CODES, STOP_REASONS, UNKNOWN_STOP, type ErrorEntryTemplate, type FailureTemplate, type TurnEndTemplate,
} from "./acp.ts";
import { AcpRpcError } from "./peer.ts";

export interface AcpOutcomeProfile {
  /** Runtime name at the start of every failure message. */
  displayName: string;
  /** An HTTP 429 in the data of a generic error code is reported as a usage limit. */
  http429UsageLimit: boolean;
  /** Additional runtime-specific JSON-RPC error codes that denote a rate / usage limit. */
  rateLimitCodes?: readonly number[];
}

type Instantiated<T> = T extends { failure: FailureTemplate } ? Omit<T, "failure"> & { failure: Failure } : T;
export type TurnEnd = Instantiated<TurnEndTemplate>;
export type ErrorEntry = Instantiated<ErrorEntryTemplate>;

/** The failure a template describes, in the runtime's words. */
export function failure(profile: AcpOutcomeProfile, template: FailureTemplate): Failure {
  return { class: template.class, retryable: template.retryable, message: `${profile.displayName} ${template.predicate}` };
}

function instantiate<T extends TurnEndTemplate | ErrorEntryTemplate>(profile: AcpOutcomeProfile, entry: T): Instantiated<T> {
  return ("failure" in entry ? { ...entry, failure: failure(profile, entry.failure) } : entry) as Instantiated<T>;
}

/** STOP_REASONS in the runtime's words. */
export function stopReasons(profile: AcpOutcomeProfile) {
  return Object.fromEntries(Object.entries(STOP_REASONS).map(([reason, [end, why]]) => [reason, [instantiate(profile, end), why]])) as
    unknown as { readonly [K in keyof typeof STOP_REASONS]: readonly [TurnEnd, string] };
}

/** ERROR_CODES in the runtime's words. */
export function errorCodes(profile: AcpOutcomeProfile) {
  return Object.fromEntries(Object.entries(ERROR_CODES).map(([code, [entry, why]]) => [code, [instantiate(profile, entry), why]])) as
    unknown as { readonly [K in keyof typeof ERROR_CODES]: readonly [ErrorEntry, string] };
}

export function turnEnd(profile: AcpOutcomeProfile, reason: string): TurnEnd | undefined {
  return Object.hasOwn(STOP_REASONS, reason) ? instantiate(profile, STOP_REASONS[reason as keyof typeof STOP_REASONS][0]) : undefined;
}

export function errorEntry(profile: AcpOutcomeProfile, code: unknown): ErrorEntry | undefined {
  return typeof code === "number" && Object.hasOwn(ERROR_CODES, code)
    ? instantiate(profile, ERROR_CODES[code as keyof typeof ERROR_CODES][0]) : undefined;
}

/** A continued turn whose delivery the runtime never confirmed. */
export function unconfirmedDelivery(profile: AcpOutcomeProfile): Failure {
  return { class: "transport_error", retryable: false, message: `${profile.displayName} continue delivery could not be confirmed` };
}

/**
 * The outcome of a `session/prompt` result's stop reason. `known` is false for a reason the schema does not define,
 * which the caller may trace.
 */
export function stopOutcome(profile: AcpOutcomeProfile, reason: string, interrupted: boolean):
  { status: RunOutcome["status"]; failure: Failure | undefined; known: boolean } {
  const end = turnEnd(profile, reason);
  return {
    status: !end ? "failed" : end.status === "cancelled" ? (interrupted ? "interrupted" : "cancelled") : end.status,
    failure: !end ? failure(profile, UNKNOWN_STOP) : end.status === "failed" ? end.failure : undefined,
    known: !!end,
  };
}

export type PromptError =
  /** The runtime cancelled the request: reported like the `cancelled` stop reason. */
  | { kind: "cancelled" }
  /** The provider's rate limit, as a usage limit. */
  | { kind: "usage_limit"; failure: Failure }
  /** A JSON-RPC error. `unknownCode` is the log-safe code when the table does not list it. */
  | { kind: "rpc"; error: AcpRpcError; failure: Failure; unknownCode?: string }
  /** The transport failed. */
  | { kind: "transport"; failure: Failure };

/**
 * Protocol-level answers that reject a prompt before any turn exists: parse error, invalid request or params, unknown
 * method, authentication required, unknown resource, or a session the runtime cannot continue. An internal or provider
 * error can follow partial execution and proves nothing.
 */
export function rejectedBeforeExecution(error: AcpRpcError): boolean {
  return !!error.sessionFailure || ([-32700, -32600, -32601, -32602, -32000, -32002] as unknown[]).includes(error.code);
}

/**
 * The failure a rejected `session/prompt` reports. `unconfirmed` is true while the runtime has not confirmed a
 * continued turn: only a validation or permission error is then reported as itself.
 */
export function promptError(profile: AcpOutcomeProfile, error: unknown, context: { account?: string | undefined; unconfirmed: boolean }): PromptError {
  if (!(error instanceof AcpRpcError)) {
    return { kind: "transport", failure: { class: "transport_error", retryable: true, message: `${profile.displayName} connection failed` } };
  }
  const entry = errorEntry(profile, error.code);
  if (entry?.kind === "cancelled") return { kind: "cancelled" };
  if (typeof error.code === "number" && profile.rateLimitCodes?.includes(error.code)) {
    return { kind: "usage_limit", failure: usageLimit(context.account, undefined, retryAfter(error.retryAfter, error.receivedAt)) };
  }
  if (profile.http429UsageLimit && entry?.kind !== "failure" && error.status === 429) {
    return { kind: "usage_limit", failure: usageLimit(context.account, undefined, retryAfter(error.retryAfter, error.receivedAt)) };
  }
  // A specific ACP code decides; a generic one defers to the provider's HTTP status in the error data.
  const http = entry?.kind === "failure" ? undefined : httpFailure(error.status);
  let result = http && (http.class !== "unknown" || !entry) ? http : entry!.failure;
  if (context.unconfirmed && !["validation_error", "permission_error"].includes(result.class)) result = unconfirmedDelivery(profile);
  return {
    kind: "rpc", error, failure: result,
    ...(!entry && { unknownCode: typeof error.code === "number" ? String(error.code) : "<invalid>" }),
  };
}
