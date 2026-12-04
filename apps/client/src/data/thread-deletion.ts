// The signed `thread_delete` command from the client's side (protocol §5.2.4, #731): its closed body, how a failure maps
// to an outcome the person can be told about, and the strict reader of the writer's reply. Pure TypeScript with no UI
// imports, so `bun test` covers it from tests/client-threads.
//
// The contract types stay here, behind the `deleteThread` port, because packages/protocol has no parser for them yet
// (a change there needs a `contract` issue and a second reviewer, AGENTS.md rule 7).
import { ProtocolError } from "@bosun/protocol";
import type { ThreadDeleteOutcome } from "./thread-actions";

export const THREAD_DELETE = "thread_delete";
/** §5.2.4: a writer answers `invalid` for a deadline more than 300 000 ms ahead of its own clock. */
export const THREAD_DELETE_DEADLINE_MAX_MS = 300_000;
/** The deadline this client signs: a minute under the limit, so a client clock a little ahead of the writer's still passes. */
export const THREAD_DELETE_DEADLINE_MS = 240_000;

// The protocol thread id shape (§11.3), as in packages/protocol: `thr_` and 26 base32 characters.
const THREAD_ID = /^thr_[a-z2-7]{26}$/;

/** The closed `thread_delete` body (the signer adds `ckpt`). The deadline is computed when sending, never when a dialog opens. */
export function threadDeleteBody(thread: string, now: number): { op: typeof THREAD_DELETE; thread: string; expiresAt: number } {
  if (typeof thread !== "string" || !THREAD_ID.test(thread) || !Number.isFinite(now)) throw new ProtocolError("invalid", "Invalid thread");
  return { op: THREAD_DELETE, thread, expiresAt: Math.floor(now) + THREAD_DELETE_DEADLINE_MS };
}

type Failure = { code?: unknown; result?: { outcome?: unknown; reason?: unknown } };

/**
 * Maps what a signed `thread_delete` threw to an outcome. `sealed` is whether the command was signed: before that nothing
 * can have reached the writer. After it, anything that is not a signed refusal (an `indeterminate` result, no answer, a
 * reply this client could not read, a closed client) is `unknown`, never "failed": the thread may be gone. A bare
 * `unknown_thread` is a refusal that proves nothing about the relay copy (§5.2.4), so it is `failed`, never success.
 */
export function threadDeleteFailure(error: unknown, sealed = true): ThreadDeleteOutcome {
  const { code, result } = (typeof error === "object" && error !== null ? error : {}) as Failure;
  if (!sealed) {
    if (code === "fork") return { kind: "paused" };
    if (code === "list_behind") return { kind: "behind" };
    return { kind: "not_sent" };
  }
  if (result && typeof result === "object") {
    if (result.outcome === "indeterminate") return { kind: "unknown" };
    switch (result.reason) {
      case "busy": return { kind: "busy" };
      case "not_target": return { kind: "not_target" };
      case "expired": return { kind: "expired" };
      case "invalid": return { kind: "invalid" };
      case "unavailable": return { kind: "unavailable" };
      case "unsupported_op": return { kind: "unsupported" };
      // Refusals that a repeat cannot change: this device is not allowed, or the device list is not usable (§11.2).
      case "fork": case "missing_checkpoint": case "not_client": case "wrong_account": case "list_behind": return { kind: "refused" };
      case "delivery_unknown": return { kind: "unknown" };
      default: return { kind: "failed" };
    }
  }
  // The relay refused the envelope or the connection would not take it: it never left.
  if (code === "not_sent" || code === "mailbox_full") return { kind: "not_sent" };
  return { kind: "unknown" };
}

const REJECTIONS: ReadonlySet<string> = new Set([
  "busy", "unknown_thread", "not_target", "expired", "invalid", "unsupported_op", "unavailable", "internal_error",
  "not_client", "missing_checkpoint", "wrong_account", "fork",
]);
const ACCEPTED_FIELDS = ["op", "replyTo", "outcome", "disposition", "thread", "at", "ckpt"];
const REJECTED_FIELDS = ["op", "replyTo", "outcome", "reason", "at", "ckpt"];
const INDETERMINATE_FIELDS = [...REJECTED_FIELDS, "thread"];
const ID = /^[A-Za-z0-9_.:-]{1,128}$/;

export type ThreadDeleteReply =
  | { outcome: "accepted"; disposition: "applied"; replyTo: string; at: number; thread: string }
  | { outcome: "rejected"; reason: string; replyTo: string; at: number }
  | { outcome: "indeterminate"; reason: "delivery_unknown"; replyTo: string; at: number; thread?: string };

/**
 * Strict reader of the writer's reply to `thread_delete` (§5.2.4): success is `accepted/applied` with the matching
 * `thread` and no other field; a rejection carries exactly the common fields; the one indeterminate answer is
 * `delivery_unknown`. Anything else is `invalid`, and the caller treats it as uncertain.
 */
export function parseThreadDeleteReply(body: Record<string, unknown>, thread: string | undefined): ThreadDeleteReply {
  const { replyTo, outcome, at } = body;
  const fields = outcome === "accepted" ? ACCEPTED_FIELDS : outcome === "rejected" ? REJECTED_FIELDS : INDETERMINATE_FIELDS;
  if (body.op !== "command_result" || typeof replyTo !== "string" || !ID.test(replyTo) || !Number.isSafeInteger(at) || (at as number) < 0 ||
      (outcome !== "accepted" && outcome !== "rejected" && outcome !== "indeterminate") ||
      Object.keys(body).some(key => !fields.includes(key))) {
    throw new ProtocolError("invalid", "Invalid thread deletion reply");
  }
  const common = { replyTo, at: at as number };
  if (outcome === "accepted") {
    if (body.disposition !== "applied" || !thread || body.thread !== thread) throw new ProtocolError("invalid", "Unexpected thread deletion outcome");
    return { ...common, outcome, disposition: "applied", thread };
  }
  if (outcome === "rejected") {
    if (typeof body.reason !== "string" || !ID.test(body.reason)) throw new ProtocolError("invalid", "Invalid thread deletion reason");
    return { ...common, outcome, reason: REJECTIONS.has(body.reason) ? body.reason : "internal_error" };
  }
  if (body.reason !== "delivery_unknown" || (body.thread !== undefined && body.thread !== thread)) {
    throw new ProtocolError("invalid", "Unexpected thread deletion outcome");
  }
  return { ...common, outcome, reason: "delivery_unknown", ...(thread !== undefined && body.thread === thread && { thread }) };
}
