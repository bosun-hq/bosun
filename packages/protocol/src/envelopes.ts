import { parsePrCheckoutReply, type PrCheckoutResult } from "./pr-checkout.ts";
import type { GitHubPreview } from "./github-preview.ts";
import { parseMcpAuthResult, type McpAuthResult } from "./mcp.ts";
import { parseScratchDirectories, type ScratchDirectory } from "./scratch.ts";
import { readProjectFolders, type ProjectFolders } from "./project-folders.ts";
import { parseThreadMoveResult, type ThreadMoveResult } from "./thread-move.ts";
import { readProjectWorkspaces, type ProjectWorkspaces } from "./workspace.ts";
import { readCodexResetCreditDetailsResult, type CodexResetCreditDetails } from "./runtime-quota.ts";
// Envelope size budget (§2), ids derived from authenticated commands (§5.1) and command results (§5.5).
// Contract: #113. Command and frame envelopes themselves are built and opened by @bosun/identity (`buildCommand`,
// `openCommand`) and ./frame.ts (`buildFrame`, `openFrame`, signed frames from #108).
import { canonicalBytes, sha256 } from "@bosun/crypto";
import { parseTaskPolicyResult, type TaskPolicyResultFields } from "./task-policy.ts";
import { readPermissionResult, type PermissionResult } from "./permissions.ts";
import { b64u } from "./b64.ts";
import { parseHandoffPreview, type HandoffPreview } from "./paused-actions.ts";
import { ProtocolError } from "./validate.ts";

/**
 * Largest authenticated envelope (`rec`, `frm`, `cmd`, `meta`) on the wire: UTF-8 bytes of the compact JSON
 * text as sent, headers and base64url included. The relay refuses larger messages; writers never build one.
 */
export const MAX_ENVELOPE_BYTES = 1_048_576;

const encoder = new TextEncoder();
/** Wire size of an envelope (compact JSON, UTF-8). */
export const envelopeBytes = (envelope: object): number => encoder.encode(JSON.stringify(envelope)).length;

const ID = /^[A-Za-z0-9_.:-]{1,128}$/;
const fail = (msg: string): never => { throw new ProtocolError("invalid", msg); };

// ── derived ids (§5.1, §5.5) ────────────────────────────────────────────────

const B32 = "abcdefghijklmnopqrstuvwxyz234567";
function base32(bytes: Uint8Array): string {
  let out = "", acc = 0, bits = 0;
  for (const b of bytes) {
    acc = ((acc << 8) | b) & 0xffff;
    bits += 8;
    while (bits >= 5) { out += B32[(acc >>> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits > 0) out += B32[(acc << (5 - bits)) & 31];
  return out;
}

/** `prefix` + base32(sha256(utf8(domain) || 0x00 || JCS({from, to, id})))[0:26]: fixed width, domain-separated. */
function derivedId(prefix: string, domain: string, ref: CommandRef): string {
  const digest = sha256(encoder.encode(domain), new Uint8Array([0]), canonicalBytes({ from: ref.from, to: ref.to, id: ref.id }));
  return `${prefix}${base32(digest).slice(0, 26)}`;
}

/** An authenticated command: sender, target and the sender-chosen command id. */
export interface CommandRef { from: string; to: string; id: string }

/** `user_message` item id of a `send` (§5.1): a redelivered or retried command maps to the same item. */
export const userMessageItemId = (ref: CommandRef): string => derivedId("msg_", "bosun/user-message/v0", ref);

/** Envelope id of the `command_result` for a command (§5.5): one result per command, re-sent with the same id. */
export const resultCommandId = (ref: CommandRef): string => derivedId("res_", "bosun/command-result/v0", ref);

/** Digest of a decrypted command body, stored with the dedupe entry to detect a reused id with other content. */
export const commandDigest = (body: unknown): string => b64u(sha256(canonicalBytes(body)));

// ── command results (§5.5) ──────────────────────────────────────────────────

export const RESULT_REASONS = [
  "invalid", "unsupported_op", "not_client", "too_large", "unknown_thread", "thread_exists", "unknown_project", "project_removed",
  "runtime_unavailable", "busy", "closed", "stale_run", "stale_attempt", "unknown_item", "already_dispatched", "cancelled",
  "unknown_request", "bind_mismatch", "choice_not_offered", "scope_not_offered", "stale_question", "invalid_answer",
  "runtime_error", "delivery_unknown", "internal_error",
  "attachment_unavailable", "not_a_repo", "invalid_base", "workspace_ineligible", "breaker_not_open",
  "unsupported_setting", "stale_runtime", "same_runtime", "unsupported_target", "read_only_thread", "unknown_candidate", "duplicate", "not_readable",
  // Identity outcomes (#107/#108 §11) for authenticated senders.
  "bad_thread_id", "missing_checkpoint", "list_behind", "wrong_account", "fork",
  "limited", "not_limited", "no_reset_time", "dispatch_unknown", "probe_unknown",
  "stale_secret", "stale_task", "stale_rule", "unknown_rule", "stale_revision", "expired", "already_resolved", "not_target", "delivery_not_offered",
  "not_found", "denied", "disk_full", "invalid_path", "invalid_ref", "invalid_range", "unavailable", "unsupported_content",
  "gh_missing", "gh_not_logged_in", "github_no_access",
  "unauthorized", "auth", "not_installed", "rate_limited", "stale", "conflict", "checks_required", "refused",
  "oauth_expired", "oauth_used", "oauth_unavailable", "oauth_state_mismatch",
  "stale_registration", "risk_changed", "unclassified_tool", "mcp_config_update_failed",
  "artifact_deleted", "thread_archived",
  // §8.8 user retry (`task_retry`).
  "retry_limit", "queue_full", "breaker_open", "read_only", "child_spawn_denied", "unknown_target", "policy_rejected",
  // §8.1b give-up and §8.8 carried context.
  "target_not_revoked", "carry_secret",
  // §5.17 thread moves, with what a workspace snapshot can run into.
  "moving", "open_subtasks", "is_subtask", "workspace_attached", "package_unavailable",
  "not_repo_root", "submodules", "git_lfs", "git_filter", "git_operation", "shallow_repository", "timeout", "exists", "missing_commits",
] as const;
export type ResultReason = (typeof RESULT_REASONS)[number];

/** Map any rejection code onto the bounded reason set (unknown codes become `internal_error`). */
export function resultReason(code: string): ResultReason {
  return (RESULT_REASONS as readonly string[]).includes(code) ? (code as ResultReason) : "internal_error";
}

export type ResultOutcome = "accepted" | "rejected" | "indeterminate";
export type ResultDisposition = "queued" | "dispatched" | "applied";

/** Sealed to the originating device in its mailbox; signed by the command's target (§5.5). */
export interface CommandResultBody extends Partial<TaskPolicyResultFields> {
  op: "command_result";
  replyTo: string;
  outcome: ResultOutcome;
  /** `accepted` only. */
  disposition?: ResultDisposition;
  /** `rejected` and `indeterminate`. */
  reason?: ResultReason;
  thread?: string;
  item?: string;
  run?: string;
  project?: string;
  permissions?: PermissionResult;
  at: number;
  mcpAuth?: McpAuthResult;
  scratchDirectories?: ScratchDirectory[];
  machineStatus?: { inventorySeq: number };
  /** `task_handoff_preview` (§8.8): a private, requester-only result. */
  handoff?: HandoffPreview;
  codexResetCredits?: CodexResetCreditDetails;
  githubPreview?: GitHubPreview;
  prCheckout?: PrCheckoutResult;
  retryAt?: number;
  projectFolders?: ProjectFolders;
  projectWorkspaces?: ProjectWorkspaces;
  /** `thread_move` (§5.17). */
  move?: ThreadMoveResult;
  /** With the reasons `moving` and `closed`: the thread that takes over. */
  to?: string;
}

export function parseCommandResult(body: Record<string, unknown>): CommandResultBody {
  if (body.op !== "command_result" || typeof body.replyTo !== "string" || !ID.test(body.replyTo)) fail("result needs replyTo");
  const outcome = body.outcome;
  if (outcome !== "accepted" && outcome !== "rejected" && outcome !== "indeterminate") fail("result outcome");
  if (typeof body.at !== "number") fail("result at");
  const out: CommandResultBody = { op: "command_result", replyTo: body.replyTo as string, outcome: outcome as ResultOutcome, at: body.at as number };
  if (outcome === "accepted") {
    if (body.disposition !== "queued" && body.disposition !== "dispatched" && body.disposition !== "applied") fail("result disposition");
    out.disposition = body.disposition as ResultDisposition;
  } else {
    if (!(RESULT_REASONS as readonly unknown[]).includes(body.reason)) fail("result reason");
    out.reason = body.reason as ResultReason;
  }
  for (const k of ["thread", "item", "run"] as const) {
    if (body[k] === undefined) continue;
    if (typeof body[k] !== "string" || !ID.test(body[k] as string)) fail(`result ${k}`);
    out[k] = body[k] as string;
  }
  if (body.project !== undefined) {
    if (typeof body.project !== "string" || !/^prj_[a-z0-9_-]{1,60}$/.test(body.project)) fail("result project");
    out.project = body.project as string;
  }
  if (body.mcpAuth !== undefined) {
    const auth = parseMcpAuthResult(body.mcpAuth);
    if (!auth || out.disposition !== "applied") fail("result mcpAuth");
    out.mcpAuth = auth!;
  }
  if (body.permissions !== undefined) {
    const permissions = readPermissionResult(body.permissions);
    if (!permissions || outcome !== "accepted" || out.disposition !== "applied") return fail("result permissions");
    out.permissions = permissions;
  }
  if (body.scratchDirectories !== undefined) {
    if (outcome !== "accepted" || out.disposition !== "applied" ||
        Object.keys(body).some(key => !["op", "replyTo", "outcome", "disposition", "at", "scratchDirectories", "ckpt"].includes(key))) {
      return fail("result scratchDirectories");
    }
    out.scratchDirectories = parseScratchDirectories(body.scratchDirectories);
  }
  if (body.projectFolders !== undefined) {
    const listing = readProjectFolders(body.projectFolders);
    if (!listing || outcome !== "accepted" || out.disposition !== "applied" ||
        Object.keys(body).some(key => !["op", "replyTo", "outcome", "disposition", "at", "projectFolders", "ckpt"].includes(key))) {
      return fail("result projectFolders");
    }
    out.projectFolders = listing;
  }
  if (body.projectWorkspaces !== undefined) {
    const listing = readProjectWorkspaces(body.projectWorkspaces);
    if (!listing || outcome !== "accepted" || out.disposition !== "applied" ||
        Object.keys(body).some(key => !["op", "replyTo", "outcome", "disposition", "at", "projectWorkspaces", "ckpt"].includes(key))) {
      return fail("result projectWorkspaces");
    }
    out.projectWorkspaces = listing;
  }
  if (Object.hasOwn(body, "handoff")) {
    if (outcome !== "accepted" || out.disposition !== "applied") fail("result handoff");
    out.handoff = parseHandoffPreview(body.handoff);
  }
  if (Object.hasOwn(body, "machineStatus")) {
    if (outcome !== "accepted" || out.disposition !== "applied" || !Number.isSafeInteger(body.at) ||
        Object.keys(body).some(key => !["op", "replyTo", "outcome", "disposition", "at", "machineStatus", "ckpt"].includes(key))) {
      return fail("result machineStatus");
    }
    const status = body.machineStatus;
    if (!status || typeof status !== "object" || Object.keys(status).length !== 1 || !("inventorySeq" in status) ||
        typeof status.inventorySeq !== "number" || !Number.isSafeInteger(status.inventorySeq) || status.inventorySeq < 1) {
      return fail("result machineStatus");
    }
    out.machineStatus = { inventorySeq: status.inventorySeq };
  }
  if (Object.hasOwn(body, "codexResetCredits")) {
    const details = readCodexResetCreditDetailsResult(body);
    if (!details) return fail("result codexResetCredits");
    out.codexResetCredits = details;
  }
  if (Object.hasOwn(body, "prCheckout")) {
    const checkout = parsePrCheckoutReply(body, out.thread);
    if (checkout.outcome !== "accepted") return fail("result prCheckout");
    out.prCheckout = checkout.prCheckout;
  }
  if (Object.hasOwn(body, "move")) {
    if (outcome !== "accepted" || out.disposition !== "applied") return fail("result move");
    out.move = parseThreadMoveResult(body.move);
  }
  // Another device chose the thread that `to` names, so a reader checks it before it follows it.
  if ((out.reason === "moving" || out.reason === "closed") && typeof body.to === "string" && /^thr_[A-Za-z0-9_-]{1,100}$/.test(body.to)) {
    out.to = body.to;
  }
  return { ...out, ...parseTaskPolicyResult(body) };
}
