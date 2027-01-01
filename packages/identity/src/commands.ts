// Commands (§5.1) sealed to the recipient's device key and verified against the device list, and the client-only
// check for approvals and answers (§5.3, §8.3, AGENTS.md rule 3).
import { canonicalBytes, openSealedBox, sealBox } from "@bosun/crypto";
import { FORK_CLIENT_OPS, ARTIFACT_CLIENT_OPS, b64u, CAPTURE_REF, CODEX_RESET_CREDIT_DETAILS, MACHINE_SETTINGS_NETWORK_OPS, MCP_CLIENT_OPS, PERMISSION_CLIENT_OPS, PROJECT_REMOVE, fromB64u, isClientTaskCancellation, ProtocolError, PR_CHECKOUT, RUNTIME_BILLING_SET, RUNTIME_SIGN_IN, RUNTIME_UPDATE_CHECKS_SET, SCRATCH_DIRECTORY_OPS, TASK_POLICY_CLIENT_OPS, TERMINAL_POLICY_SET, THREAD_MOVE, WORKSPACE_CLIENT_OPS, type CommandEnvelope } from "@bosun/protocol";
import type { DeviceIdentity } from "./account.ts";
import type { DeviceInfo, DeviceList } from "./device-list.ts";
import { isDeviceId } from "./ids.ts";
import { THREAD_DELETE } from "./thread-deletion.ts";
import { bin, closed, isObj, parseJson, randomBytes, sign, str, verify, without } from "./wire.ts";

const CMD_FIELDS = ["v", "t", "to", "from", "id", "nonce", "ct", "sig"] as const;

export function parseCommandEnvelope(value: unknown): CommandEnvelope {
  const o = closed(value, "cmd", CMD_FIELDS);
  return {
    v: 0, t: "cmd", to: str(o, "to", isDeviceId), from: str(o, "from", isDeviceId), id: str(o, "id"),
    nonce: bin(o, "nonce", { exact: 24 }), ct: bin(o, "ct", { min: 48 }), sig: bin(o, "sig", { exact: 64 }),
  };
}

/**
 * Seals `body` to `to` (looked up in the verified list) and signs it as `from`. The body gets `ckpt`, the sender's
 * verified device-list checkpoint (§11.2). While the list is frozen (fork seen), sensitive ops are refused.
 */
export function buildCommand(input: { list: DeviceList; from: DeviceIdentity; to: string; id: string; body: { op: string; [k: string]: unknown } }): CommandEnvelope {
  if (SENSITIVE_OPS.has(input.body.op) || createsScratch(input.body) || attachesWorkspace(input.body) || continuesThread(input.body) || isClientTaskCancellation(input.body) ||
      isCodexResetCreditReply(input.body) || recordsProfile(input.body)) input.list.requireOpen();
  const recipient = input.list.requireActive(input.to);
  const header = { v: 0 as const, t: "cmd" as const, to: input.to, from: input.from.device, id: input.id, nonce: b64u(randomBytes(24)) };
  const ct = sealBox(recipient.box, canonicalBytes({ ...input.body, ckpt: input.list.checkpoint() }));
  return { ...header, ct: b64u(ct), sig: b64u(sign(input.from.sign.seed, header, ct)) };
}

/** Ops whose effect is a decision only the person may make: accepted from active clients only. */
export const CLIENT_ONLY_OPS: ReadonlySet<string> = new Set([PR_CHECKOUT, CODEX_RESET_CREDIT_DETAILS, ...ARTIFACT_CLIENT_OPS, ...TASK_POLICY_CLIENT_OPS, ...WORKSPACE_CLIENT_OPS, ...MCP_CLIENT_OPS, ...PERMISSION_CLIENT_OPS, ...SCRATCH_DIRECTORY_OPS, ...MACHINE_SETTINGS_NETWORK_OPS, "machine_remove", THREAD_DELETE, THREAD_MOVE, CAPTURE_REF, "native_rule_revoke", "approve", "answer", "limit_resume", "secret_provide", "secret_decline", "secret_delete", "project_add", "project_folders", "project_folder_add", PROJECT_REMOVE, "machine_direct_set", "development_ports_set", TERMINAL_POLICY_SET, RUNTIME_BILLING_SET, RUNTIME_SIGN_IN, RUNTIME_UPDATE_CHECKS_SET, "quota_refresh", "runtime_refresh", "usage_history_import", "thread_settings", "thread_runtime_switch", "thread_continue_import", "task_reopen", "task_retry", "task_handoff_preview", "task_integrate", "task_stages_set", ...FORK_CLIENT_OPS]);

export function parseMachineDirectSet(body: { op: string; [k: string]: unknown }): boolean {
  if (body.op !== "machine_direct_set" || Object.keys(body).length !== 3 || !("ckpt" in body) || typeof body.enabled !== "boolean") {
    throw new ProtocolError("invalid", "invalid private listener setting");
  }
  return body.enabled;
}
/** Ops applied only after the sender's device-list checkpoint agrees with ours (§11.2): approvals, answers, task spawns. */
export const SENSITIVE_OPS: ReadonlySet<string> = new Set([...CLIENT_ONLY_OPS, "task_spawn", "task_send"].filter(op => op !== "thread_settings"));

function createsScratch(body: { op: string; [field: string]: unknown }): boolean {
  return body.op === "thread_create" && body.project === null;
}

/** A `thread_create` that attaches an existing worktree: only the person may ask, as a sensitive operation (§11.2). */
function attachesWorkspace(body: { op: string; [field: string]: unknown }): boolean {
  return body.op === "thread_create" && body.workspace === "attach";
}

/** A `thread_create` that carries on a thread of another machine (§5.17) takes over its files and queued messages. */
function continuesThread(body: { op: string; [field: string]: unknown }): boolean {
  return body.op === "thread_create" && Object.hasOwn(body, "continues");
}

/** A `thread_settings` that carries `profile` records an execution profile (§5.9), a sensitive operation (§11.2). */
export function recordsProfile(body: { op: string; [field: string]: unknown }): boolean {
  return body.op === "thread_settings" && Object.hasOwn(body, "profile");
}

function isCodexResetCreditReply(body: { op: string; [field: string]: unknown }): boolean {
  return body.op === "command_result" && Object.hasOwn(body, "codexResetCredits");
}

/**
 * Verifies and opens a command addressed to `me`: the sender must be an active device of the list and its signature
 * must verify. `approve`, `answer` and `secret_*` additionally require the sender to be a client (`not_client` otherwise), so a
 * parent agent, another machine or the relay can never produce an accepted approval. Sensitive ops also check the
 * sender's checkpoint against the list (`fork`, `list_behind`, `missing_checkpoint`).
 */
export function authenticateCommand(raw: unknown, ctx: { list: DeviceList; me: DeviceIdentity; historicalClient?: boolean }): { envelope: CommandEnvelope; body: { op: string; [k: string]: unknown }; sender: DeviceInfo } {
  const env = parseCommandEnvelope(raw);
  if (env.to !== ctx.me.device) throw new ProtocolError("wrong_recipient", `command is addressed to ${env.to}`);
  const sender = ctx.historicalClient ? ctx.list.requireKnown(env.from, "client") : ctx.list.requireActive(env.from);

  const ct = fromB64u(env.ct);
  if (!verify(sender.sign, without(env, "ct", "sig"), env.sig, ct)) throw new ProtocolError("bad_signature", "command signature does not verify");
  let plain: Uint8Array;
  try { plain = openSealedBox(ctx.me.box.secretKey, ct); } catch { throw new ProtocolError("decrypt_failed", "command does not open"); }
  const body = parseJson(plain, "command body");
  if (!isObj(body) || typeof body.op !== "string") throw new ProtocolError("invalid", "command body needs op");
  return { envelope: env, body: body as { op: string }, sender };
}

/** Display-only verification of an authorization already stored by the receiving machine. */
export function openHistoricalClientCommand(raw: unknown, ctx: { list: DeviceList; me: DeviceIdentity }) {
  const opened = authenticateCommand(raw, { ...ctx, historicalClient: true });
  const checkpoint = opened.body.ckpt as { seq?: unknown } | undefined;
  if (opened.sender.revokedSeq !== undefined &&
      (typeof checkpoint?.seq !== "number" || checkpoint.seq >= opened.sender.revokedSeq)) {
    throw new ProtocolError("invalid", "Authorization does not predate device revocation");
  }
  ctx.list.acceptCheckpoint(checkpoint);
  return opened;
}

/** Role and checkpoint checks before a new operation can be applied. */
export function authorizeCommand(opened: ReturnType<typeof authenticateCommand>, list: DeviceList): void {
  const { body, sender } = opened;
  const scratch = createsScratch(body);
  const attach = attachesWorkspace(body);
  const continues = continuesThread(body);
  const profile = recordsProfile(body);
  const clientCancel = isClientTaskCancellation(body);
  const resetCreditReply = isCodexResetCreditReply(body);
  if (body.op === "task_cancel" && sender.role === "client" && !clientCancel) {
    throw new ProtocolError("invalid", "client task cancellation needs the client command form");
  }
  if (scratch || attach || continues || clientCancel || CLIENT_ONLY_OPS.has(body.op)) list.approver(sender.device);
  if (resetCreditReply) list.requireActive(sender.device, "machine");
  // A fork or an unverifiable checkpoint pauses the op: `fork` (guard frozen) or `list_behind` (fetch, extend, retry).
  if (scratch || attach || continues || clientCancel || resetCreditReply || profile || SENSITIVE_OPS.has(body.op)) list.acceptCheckpoint(body.ckpt);
}

export function openCommand(raw: unknown, ctx: { list: DeviceList; me: DeviceIdentity }) {
  const opened = authenticateCommand(raw, ctx);
  authorizeCommand(opened, ctx.list);
  return opened;
}
