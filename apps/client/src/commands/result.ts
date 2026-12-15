import { PR_CHECKOUT, parsePrCheckoutReply, type PrCheckoutRefusalDetail, type PrCheckoutResult, isGitHubPreviewOp, parseGitHubPreviewReply, type GitHubCheckRowVersion, type GitHubPreview } from "@bosun/protocol";
import { canonicalBytes, sha256 } from "@bosun/crypto";
import { base32, isProjectId } from "@bosun/identity";
import { parseScratchDirectories, type ScratchDirectory } from "../data/scratch";
import { PROJECT_REMOVE, parseProjectRemoveReply } from "../data/project-removal";
import { THREAD_DELETE, parseThreadDeleteReply } from "../data/thread-deletion";
import { TASK_CANCEL, TASK_REOPEN, parseTaskCommandReply } from "../data/subtask-actions";
import { TASK_RETRY, TASK_RETRY_REJECTIONS } from "../data/subtask-retry";
import { CONTINUE_IMPORT } from "./import-continuation";
import { MACHINE_SETTINGS_NETWORK_OPS, parseCommandResult, MCP_CLIENT_OPS, PERMISSION_CLIENT_OPS, parseMcpAuthResult, parseTaskPolicyResult, ProtocolError, RUNTIME_BILLING_SET, RUNTIME_UPDATE_CHECKS_SET, TERMINAL_POLICY_SET, type McpAuthResult, type TaskPolicyResultFields, type CommandEnvelope } from "@bosun/protocol";
import { readProjectWorkspaces, type HandoffPreview, type ProjectFolders, type ProjectWorkspaces } from "@bosun/protocol";

const ID = /^[A-Za-z0-9_.:-]{1,128}$/;

// §5.5 and the operation-specific reasons for commands implemented by this client.
const REASONS = new Set([
  "invalid", "unsupported_op", "not_client", "too_large", "unknown_thread", "thread_exists", "unknown_project",
  "runtime_unavailable", "busy", "closed", "stale_run", "unknown_item", "already_dispatched", "cancelled",
  "unknown_request", "bind_mismatch", "choice_not_offered", "scope_not_offered", "stale_question", "invalid_answer",
  "runtime_error", "delivery_unknown", "internal_error", "bad_thread_id", "missing_checkpoint", "wrong_account", "fork",
  "stale_secret", "stale_task", "stale_revision", "stale", "expired", "already_resolved", "not_target", "delivery_not_offered",
  "not_limited", "no_reset_time", "dispatch_unknown", "probe_unknown", "limited",
  "invalid_path", "invalid_ref", "invalid_range", "denied", "not_found", "unavailable", "unsupported_content",
  "unsupported_setting", "read_only_thread", "unknown_rule", "stale_rule", "unknown_candidate", "duplicate", "not_readable",
  "artifact_deleted", "thread_archived", "same_runtime", "carry_secret", "target_not_revoked", "policy_rejected",
]);
const FORK_REASONS = new Set(["stale_runtime", "unsupported_target", "project_removed", "invalid_base", "not_a_repo"]);
const MCP_REASONS = new Set([
  "oauth_expired", "oauth_used", "oauth_unavailable", "oauth_state_mismatch", "stale_registration",
  "unknown_rule", "risk_changed", "unclassified_tool", "mcp_config_update_failed",
]);
const MCP_RESULT_FIELDS = new Set(["op", "replyTo", "outcome", "disposition", "reason", "at", "mcpAuth", "ckpt"]);
const PR_MERGE_REASONS = new Set(["auth", "unauthorized", "checks_required", "conflict", "rate_limited", "refused", "not_installed"]);
const PR_DIFF_RESULT_FIELDS = new Set(["op", "replyTo", "outcome", "disposition", "thread", "at", "pr", "ckpt"]);
const MACHINE_SETTINGS_REASONS = new Set([
  "invalid", "expired", "not_client", "missing_checkpoint", "wrong_account", "fork",
  "unsupported_op", "unavailable", "internal_error",
]);
const MACHINE_PREFERENCE_RESULT_FIELDS = ["op", "replyTo", "outcome", "at", "ckpt"] as const;
const MACHINE_PREFERENCE_REASONS = new Set([
  "expired", "stale_revision", "missing_checkpoint", "wrong_account", "fork",
  "invalid", "not_client", "unsupported_op", "unavailable", "internal_error",
]);

export function wireId(value: unknown, field: string): string {
  if (typeof value !== "string" || !ID.test(value)) throw new ProtocolError("invalid", `Invalid ${field}`);
  return value;
}

// Protocol §5.1. The shared result helpers land with #109.
export function resultCommandId({ from, to, id }: Pick<CommandEnvelope, "from" | "to" | "id">): string {
  const domain = new TextEncoder().encode("bosun/command-result/v0\0");
  const hash = sha256(domain, canonicalBytes({ from, to, id }));
  return `res_${base32(hash).slice(0, 26)}`;
}

type ResultDetails = Partial<TaskPolicyResultFields> & { machineStatus?: { inventorySeq: number }; thread?: string; item?: string; run?: string; project?: string; removed?: boolean; already?: boolean; replyTo: string; at: number; mcpAuth?: McpAuthResult; reference?: Record<string, unknown>; pr?: Record<string, unknown>; permissions?: unknown; scratchDirectories?: ScratchDirectory[]; githubPreview?: GitHubPreview; prCheckout?: PrCheckoutResult; detail?: PrCheckoutRefusalDetail; retryAt?: number; projectFolders?: ProjectFolders; projectWorkspaces?: ProjectWorkspaces; handoff?: HandoffPreview };

export type CommandResult = ResultDetails & (
  | { outcome: "accepted"; disposition: "queued" | "dispatched" | "applied" }
  | { outcome: "rejected" | "indeterminate"; reason: string }
);

/** `project` is the registration a `project_remove` named; `checkRowVersion` is the format the request asked a PR `checks` page in (§5.6.2): the reply is validated against that format. */
export function parseResult(body: Record<string, unknown>, op?: string, attempt?: unknown, thread?: string, project?: string,
  checkRowVersion: GitHubCheckRowVersion = 1, checkoutRefusalDetails?: true,
): CommandResult {
  const { at, outcome, disposition, reason } = body;
  // §5.2.3 and §5.2.4: closed replies, validated against the signed request (the exact thread or project it named).
  if (op === THREAD_DELETE) return parseThreadDeleteReply(body, thread);
  if (op === PROJECT_REMOVE) return parseProjectRemoveReply(body, project);
  // §5.5, §8.1a, §8.8: closed replies naming the parent thread of the signed request (a retry has reasons of its own).
  if (op === TASK_CANCEL || op === TASK_REOPEN) return parseTaskCommandReply(body, thread);
  if (op === TASK_RETRY) return parseTaskCommandReply(body, thread, TASK_RETRY_REJECTIONS);
  // §8.8: a private reply; the excerpt is checked against its own digest by the shared parser.
  if (op === "task_handoff_preview") {
    const reply = parseCommandResult(body);
    const common = { replyTo: reply.replyTo, at: reply.at };
    if (reply.outcome === "accepted" && reply.disposition === "applied" && reply.handoff) {
      return { ...common, outcome: reply.outcome, disposition: reply.disposition, handoff: reply.handoff };
    }
    if (reply.outcome !== "accepted" && reply.reason) return { ...common, outcome: reply.outcome, reason: reply.reason };
    throw new ProtocolError("invalid", "Unexpected handoff preview reply");
  }
  if (Object.hasOwn(body, "handoff")) throw new ProtocolError("invalid", "Unexpected handoff result");
  if (op === PR_CHECKOUT) return parsePrCheckoutReply(body, thread, checkoutRefusalDetails);
  if (Object.hasOwn(body, "prCheckout")) throw new ProtocolError("invalid", "Unexpected PR checkout result");
  if (op === CONTINUE_IMPORT) {
    const result = parseCommandResult(body);
    const fields = ["op", "replyTo", "outcome", "at", "ckpt", "thread", outcome === "accepted" ? "disposition" : "reason"];
    if (!Number.isSafeInteger(result.at) || result.at < 0 ||
        Object.keys(body).some(key => !fields.includes(key))) {
      throw new ProtocolError("invalid", "Invalid import continuation reply");
    }
    const common = { replyTo: result.replyTo, at: result.at, ...(result.thread !== undefined && { thread: result.thread }) };
    if (outcome === "accepted" && disposition === "applied" && thread && result.thread === thread) {
      return { ...common, outcome, disposition };
    }
    if (outcome === "rejected" && result.reason && (result.thread === undefined || result.thread === thread)) {
      return { ...common, outcome, reason: result.reason };
    }
    throw new ProtocolError("invalid", "Unexpected import continuation outcome");
  }
  if (op && MACHINE_SETTINGS_NETWORK_OPS.has(op)) {
    const details = ["op", "replyTo", "outcome", "at", "ckpt"];
    const statusExpected = op === "machine_status_get" && outcome === "accepted";
    if (outcome === "accepted") details.push("disposition");
    else details.push("reason");
    if (statusExpected) details.push("machineStatus");
    if (Object.keys(body).some(key => !details.includes(key))) throw new ProtocolError("invalid", "Unexpected machine settings reply field");
    const result = parseCommandResult(body);
    if (!Number.isSafeInteger(result.at) || result.at < 0) throw new ProtocolError("invalid", "Invalid machine settings reply timestamp");
    const common = { replyTo: result.replyTo, at: result.at };
    if (result.outcome === "accepted" && result.disposition === "applied" && (!statusExpected || result.machineStatus)) {
      return { ...common, outcome: result.outcome, disposition: result.disposition,
        ...(result.machineStatus && { machineStatus: result.machineStatus }) };
    }
    if (result.outcome === "rejected" && result.reason &&
        (MACHINE_SETTINGS_REASONS.has(result.reason) ||
          (result.reason === "stale_revision" && op !== "machine_status_get"))) {
      return { ...common, outcome: result.outcome, reason: result.reason };
    }
    throw new ProtocolError("invalid", "Unexpected machine settings reply");
  }
  if (Object.hasOwn(body, "machineStatus")) throw new ProtocolError("invalid", "Unexpected machine status result");
  if (isGitHubPreviewOp(op)) {
    const details = parseGitHubPreviewReply(body, op, checkRowVersion);
    const common = { replyTo: wireId(body.replyTo, "replyTo"), at: at as number, ...details };
    return outcome === "accepted"
      ? { ...common, outcome, disposition: "applied", thread: wireId(body.thread, "thread") }
      : { ...common, outcome: "rejected", reason: wireId(reason, "reason") };
  }
  if (body.githubPreview !== undefined || body.retryAt !== undefined) throw new ProtocolError("invalid", "Unexpected GitHub preview result");
  if (op === TERMINAL_POLICY_SET || op === RUNTIME_BILLING_SET || op === RUNTIME_UPDATE_CHECKS_SET) {
    const field = outcome === "accepted" ? "disposition" : "reason";
    const fields = [...MACHINE_PREFERENCE_RESULT_FIELDS, field];
    const valid = outcome === "accepted" ? disposition === "applied"
      : outcome === "rejected" && typeof reason === "string" &&
        (MACHINE_PREFERENCE_REASONS.has(reason) || (op === RUNTIME_BILLING_SET && reason === "busy"));
    if (!valid || Object.keys(body).length !== fields.length || !fields.every(key => Object.hasOwn(body, key))) {
      throw new ProtocolError("invalid", "Invalid machine preference result");
    }
  }
  if (op === "pr.diff" && outcome === "accepted" && Object.keys(body).some(key => !PR_DIFF_RESULT_FIELDS.has(key))) {
    throw new ProtocolError("invalid", "Unexpected PR diff result field");
  }
  const mcpOperation = op !== undefined && MCP_CLIENT_OPS.has(op);
  if (mcpOperation &&
      (Object.keys(body).some(key => !MCP_RESULT_FIELDS.has(key)) || (outcome === "accepted" && disposition !== "applied"))) {
    throw new ProtocolError("invalid", "Unexpected MCP result");
  }
  const expectsMcpAuth = op === "mcp_auth_start" && outcome === "accepted";
  if (!expectsMcpAuth && body.mcpAuth !== undefined) throw new ProtocolError("invalid", "Unexpected MCP authorization result");
  // Framed success is limited to operations that explicitly define it (§5.5.2).
  if (body.blob !== undefined || body.file !== undefined) throw new ProtocolError("invalid", "Unexpected framed result");
  if (!Number.isSafeInteger(at) || typeof at !== "number" || at < 0) throw new ProtocolError("invalid", "Invalid result timestamp");
  const result: ResultDetails = { replyTo: wireId(body.replyTo, "replyTo"), at, ...parseTaskPolicyResult(body, op, attempt) };
  if (op === "project_folders" && outcome === "accepted") {
    const listing = parseCommandResult(body).projectFolders;
    if (!listing) throw new ProtocolError("invalid", "Invalid folder listing");
    result.projectFolders = listing;
  } else if (body.projectFolders !== undefined) throw new ProtocolError("invalid", "Unexpected folder listing");
  if (op === "project_folder_add" && outcome === "accepted") {
    if (disposition !== "applied" || !isProjectId(body.project)) throw new ProtocolError("invalid", "Invalid folder registration");
    result.project = body.project;
  }
  if (op === "project_add" && (outcome === "accepted" || reason === "duplicate")) {
    if (!isProjectId(body.project)) throw new ProtocolError("invalid", "Invalid registered project reply");
    result.project = body.project;
  }
  // §5.2.2: both commands are applied or refused; a queued or dispatched disposition is not a scratch answer.
  if ((op === "scratch_list" || op === "scratch_remove") && outcome === "accepted" && disposition !== "applied") {
    throw new ProtocolError("invalid", "Invalid scratch disposition");
  }
  if (op === "scratch_list" && outcome === "accepted") result.scratchDirectories = parseScratchDirectories(body.scratchDirectories);
  if (op === "project_workspaces" && outcome === "accepted") {
    const listing = readProjectWorkspaces(body.projectWorkspaces);
    if (!listing || disposition !== "applied") throw new ProtocolError("invalid", "Invalid workspace listing");
    result.projectWorkspaces = listing;
  }
  if (expectsMcpAuth) {
    const mcpAuth = parseMcpAuthResult(body.mcpAuth);
    if (!mcpAuth) throw new ProtocolError("invalid", "Invalid MCP authorization result");
    result.mcpAuth = mcpAuth;
  }
  if (op && PERMISSION_CLIENT_OPS.has(op) && outcome === "accepted") {
    result.permissions = body.permissions;
  }
  for (const field of ["thread", "item", "run"] as const) {
    if (body[field] !== undefined) result[field] = wireId(body[field], field);
  }
  for (const field of ["reference", "pr"] as const) {
    const value = body[field];
    if (value === undefined) continue;
    if (outcome !== "accepted" || typeof value !== "object" || value === null || Array.isArray(value)) {
      throw new ProtocolError("invalid", `Unexpected ${field}`);
    }
    result[field] = value as Record<string, unknown>;
  }
  if (outcome === "accepted" && reason === undefined && (disposition === "queued" || disposition === "dispatched" || disposition === "applied")) {
    return { ...result, outcome, disposition };
  }
  if (disposition === undefined && (outcome === "rejected" || (outcome === "indeterminate" && reason === "delivery_unknown"))) {
    const code = wireId(reason, "reason");
    const allowed = REASONS.has(code) || (op === "task_send" && code === "stale_attempt") ||
      ((op === "thread_fork" || op === "thread_fork_seed_settle") && FORK_REASONS.has(code)) ||
      (op === "thread_runtime_switch" && (code === "unsupported_target" || code === "stale_runtime")) ||
      (mcpOperation && MCP_REASONS.has(code)) || (op === "pr.merge" && PR_MERGE_REASONS.has(code)) ||
      (op === "pr.diff" && (code === "auth" || code === "rate_limited")) ||
      (op === "quota_refresh" && code === "rate_limited");
    return { ...result, outcome, reason: allowed ? code : "internal_error" };
  }
  throw new ProtocolError("invalid", "Invalid command outcome");
}
