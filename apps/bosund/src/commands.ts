import { hasOnly } from "./secrets/tools.ts";
import { MODEL_EFFORTS, type ModelEffort } from "./inventory/types.ts";
import type { SettingSelection, SettingsPatch } from "./thread-settings.ts";
// Command bodies (protocol §5.2) as bosund accepts them, validated at the entry point. Bodies arrive
// decrypted from a signature-verified envelope; anything malformed is rejected with `invalid`.
import { isBlobId, isStorageId } from "@bosun/crypto";
import {
  MAX_COMMAND_TEXT_UNITS, normalizePermissionMode, parseArtifactDeleteCommand, parseArtifactReplyCommand, parseLimitResume, parseSendNotAfter,
  parseWorkspaceSelection, ProtocolError, FORK_SEED_ATTEMPT, isProfileId, type ForkSeedChoice, type ArtifactDeleteCommand, type ArtifactReplyCommand, type LimitResume,
  type WorkspaceAttachSelection, type WorkspaceSelection,
} from "@bosun/protocol";
import type { ApprovalChoice, ApprovalScope, AttachmentMeta, BosunMode, QuestionAnswer } from "./adapters/types.ts";
import { profilesEnforced } from "./profile-enforcement.ts";

export type CommandBody =
  | LimitResume
  | ArtifactReplyCommand
  | ArtifactDeleteCommand
  | { op: "session_restart"; thread: string }
  /** Client-signed creation on a registered project or in the writer's private scratch directory. */
  | ({ op: "thread_create"; thread: string; nonce: string; project: string | null; runtime: string; mode: BosunMode; profile?: string } & SettingSelection & (WorkspaceSelection | WorkspaceAttachSelection))
  | { op: "thread_continue_import"; thread: string; nonce: string; project: string; sourceThread: string; method: "native" | "context" }
  | ThreadForkCommand
  | { op: "thread_fork_seed_settle"; thread: string; item: string; attempt: string; choice: ForkSeedChoice }
  /** `pauseId`: switch at that usage pause, which the switch ends (§10.3). */
  | ({ op: "thread_runtime_switch"; thread: string; expectedRuntimeEpoch: number; runtime: string; profile?: string; pauseId?: string } &
    Omit<SettingSelection, "effort"> & { effort?: string })
  | ({ op: "thread_settings"; thread: string; expectedRuntime?: string; expectedRuntimeEpoch?: number; profile?: string } & SettingsPatch)
  | {
    op: "send"; thread: string; text: string; delivery: "new" | "queue" | "steer"; expectedRun?: string;
    attachments?: AttachmentMeta[]; refs?: { ref: string }[]; notAfter?: number;
  }
  | { op: "interrupt"; thread: string; run: string; force: boolean }
  | { op: "queue_edit"; thread: string; queuedItem: string; action: "text"; text: string }
  | { op: "queue_edit"; thread: string; queuedItem: string; action: "cancel" }
  | { op: "queue_edit"; thread: string; queuedItem: string; action: "promote"; expectedRun: string }
  /** Explicit retry of a refused or delivery-unknown item (never automatic, #113 item 7). */
  | { op: "queue_edit"; thread: string; queuedItem: string; action: "retry" }
  | {
    op: "approve"; thread: string; request: string; decision: ApprovalChoice; bind: string; scope: ApprovalScope;
    planHash?: string; mode?: BosunMode; feedback?: string;
    /** The profile a subtask approval names (§8.4); kept only by a writer that enforces profiles. */
    profile?: string;
  }
  | { op: "answer"; thread: string; item: string; request: string; bind: string; answer: Record<string, QuestionAnswer>; origin: "user"; decline?: true };

/** `thread_fork`: `method: "native"` parses and is refused at admission. */
export type ThreadForkCommand = {
  op: "thread_fork"; thread: string; nonce: string; sourceThread: string; item: string; expectedRuntimeEpoch: number;
  method: "context" | "native"; mode: BosunMode; profile?: string;
} & WorkspaceSelection;

export class CommandError extends Error {
  constructor(readonly code: string, message = code) {
    super(message);
    this.name = "CommandError";
  }
}

const ID = /^[A-Za-z0-9_.:-]{1,128}$/;
const DECISIONS: readonly string[] = ["approve_once", "approve_session", "decline", "cancel"];
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

export const isCommandId = (value: unknown): value is string => typeof value === "string" && ID.test(value);
export const isNonNegativeInteger = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

function id(o: Record<string, unknown>, k: string): string {
  const v = o[k];
  if (!isCommandId(v)) throw new CommandError("invalid", `${k} must be an id`);
  return v;
}

function text(o: Record<string, unknown>, k: string, allowEmpty = false): string {
  const v = o[k];
  if (typeof v !== "string" || (!allowEmpty && v.length === 0) || v.length > MAX_COMMAND_TEXT_UNITS) throw new CommandError("invalid", `${k} must be text`);
  return v;
}

function optional<T>(o: Record<string, unknown>, k: string, read: (o: Record<string, unknown>, k: string) => T): T | undefined {
  return o[k] === undefined || o[k] === null ? undefined : read(o, k);
}

/** The descriptor nonce the thread id commits to (§11.3): base64url, at most 64 characters. */
function nonce(o: Record<string, unknown>, k: string): string {
  const v = o[k];
  if (typeof v !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(v)) throw new CommandError("invalid", `${k} must be base64url`);
  return v;
}

function mode(o: Record<string, unknown>, k: string): BosunMode {
  const v = o[k];
  const normalized = normalizePermissionMode(v);
  if (!normalized) throw new CommandError("invalid", `${k} must be a mode`);
  return v === "auto" ? v : normalized;
}

function attachments(o: Record<string, unknown>, k: string): AttachmentMeta[] {
  const v = o[k];
  if (!Array.isArray(v)) throw new CommandError("invalid", `${k} must be a list`);
  return v.map((a) => {
    if (!isObj(a) || typeof a.id !== "string" || typeof a.name !== "string" || typeof a.mime !== "string" || typeof a.size !== "number") {
      throw new CommandError("invalid", "attachment needs id, name, mime and size");
    }
    const limit = a.mime.startsWith("image/") ? 10_000_000 : 50_000_000;
    if (!Number.isSafeInteger(a.size) || a.size < 0 || a.size > limit) throw new CommandError("too_large");
    const { blob, fileKey, storageId } = a;
    if (!isBlobId(blob) || !isBlobId(fileKey)) throw new CommandError("attachment_unavailable");
    if (storageId !== undefined && !isStorageId(storageId)) throw new CommandError("attachment_unavailable");
    return {
      id: a.id, name: a.name, mime: a.mime, size: a.size,
      blob, fileKey,
      ...(storageId !== undefined ? { storageId } : {}),
    };
  });
}

function refs(o: Record<string, unknown>, k: string): { ref: string }[] {
  const v = o[k];
  if (!Array.isArray(v)) throw new CommandError("invalid", `${k} must be a list`);
  return v.map((r) => ({ ref: id(isObj(r) ? r : {}, "ref") }));
}

function answers(o: Record<string, unknown>, k: string): Record<string, QuestionAnswer> {
  const v = o[k];
  if (!isObj(v)) throw new CommandError("invalid", "answer must be an object");
  const out: Record<string, QuestionAnswer> = {};
  for (const [q, a] of Object.entries(v)) {
    if (!isObj(a) || !Array.isArray(a.selected) || !a.selected.every((s) => typeof s === "string")) {
      throw new CommandError("invalid", "answer entries need selected[]");
    }
    out[q] = {
      selected: a.selected as string[],
      other: typeof a.other === "string" ? a.other : null,
      note: typeof a.note === "string" ? a.note : null,
    };
  }
  return out;
}

function readEffort(body: Record<string, unknown>, key: string): ModelEffort {
  const value = body[key] as ModelEffort;
  if (!MODEL_EFFORTS.includes(value)) throw new CommandError("unsupported_setting");
  return value;
}

function readFast(body: Record<string, unknown>, key: string): boolean {
  const value = body[key];
  if (typeof value !== "boolean") throw new CommandError("invalid");
  return value;
}

/** Validate a decrypted command body. Throws `CommandError("invalid" | "unsupported_op")`. */
export function parseCommandBody(body: Record<string, unknown>): CommandBody {
  const thread = id(body, "thread");
  switch (body.op) {
    case "session_restart":
      if (Object.keys(body).some(key => key !== "op" && key !== "thread")) throw new CommandError("invalid");
      return { op: "session_restart", thread };
    case "limit_resume":
      try { return parseLimitResume(body); } catch { throw new CommandError("invalid"); }
    case "artifact_reply":
      try { return parseArtifactReplyCommand(body); }
      catch (err) { throw new CommandError(err instanceof ProtocolError ? err.code : "invalid"); }
    case "artifact_delete":
      try { return parseArtifactDeleteCommand(body); }
      catch (err) { throw new CommandError(err instanceof ProtocolError ? err.code : "invalid"); }
    case "send": {
      const delivery = body.delivery;
      if (delivery !== "new" && delivery !== "queue" && delivery !== "steer") throw new CommandError("invalid", "delivery");
      const expectedRun = optional(body, "expectedRun", id);
      if (delivery === "steer" && expectedRun === undefined) throw new CommandError("invalid", "steer needs expectedRun");
      const att = optional(body, "attachments", attachments);
      const rf = optional(body, "refs", refs);
      let notAfter: number | undefined;
      if (Object.hasOwn(body, "notAfter")) {
        try { notAfter = parseSendNotAfter(body.notAfter); }
        catch (err) { throw new CommandError(err instanceof ProtocolError ? err.code : "invalid"); }
      }
      return {
        op: "send", thread, text: text(body, "text", !!att?.length || !!rf?.length), delivery,
        ...(expectedRun !== undefined ? { expectedRun } : {}),
        ...(att?.length ? { attachments: att } : {}),
        ...(rf?.length ? { refs: rf } : {}),
        ...(notAfter !== undefined ? { notAfter } : {}),
      };
    }
    case "thread_create": {
      const scratch = body.project === null;
      const profiles = profilesEnforced();
      if (scratch && !hasOnly(body, ["op", "thread", "nonce", "project", "runtime", "model", "effort", "fast", "mode", "ckpt",
        ...(profiles ? ["profile"] : [])])) {
        throw new CommandError("invalid");
      }
      const model = optional(body, "model", (x, y) => text(x, y));
      const effort = optional(body, "effort", readEffort);
      const fast = optional(body, "fast", readFast);
      const profile = profiles && body.profile !== undefined ? id(body, "profile") : undefined;
      return {
        op: "thread_create", thread, nonce: nonce(body, "nonce"), project: scratch ? null : id(body, "project"), runtime: id(body, "runtime"),
        mode: optional(body, "mode", mode) ?? "approval_required", ...(profile !== undefined && { profile }), ...(model !== undefined && { model }),
        ...(effort !== undefined && { effort }), ...(fast !== undefined && { fast }), ...parseWorkspaceSelection(body, { attach: true }),
      };
    }
    case "thread_runtime_switch": {
      const { expectedRuntimeEpoch, model, effort, fast } = body;
      const profiles = profilesEnforced();
      if (!hasOnly(body, ["op", "thread", "expectedRuntimeEpoch", "runtime", "model", "effort", "fast", "ckpt", "pauseId",
        ...(profiles ? ["profile"] : [])]) || !isNonNegativeInteger(expectedRuntimeEpoch)) {
        throw new CommandError("invalid");
      }
      const profile = profiles && body.profile !== undefined ? id(body, "profile") : undefined;
      return { op: "thread_runtime_switch", thread, expectedRuntimeEpoch, runtime: id(body, "runtime"),
        ...(profile !== undefined && { profile }),
        ...(body.pauseId !== undefined && { pauseId: id(body, "pauseId") }),
        ...(model !== undefined && { model: text(body, "model") }),
        ...(effort !== undefined && { effort: text(body, "effort") }),
        ...(fast !== undefined && { fast: readFast(body, "fast") }),
      };
    }
    case "thread_continue_import": {
      const { method } = body;
      if (!hasOnly(body, ["op", "thread", "nonce", "project", "sourceThread", "method"]) ||
          (method !== "native" && method !== "context")) throw new CommandError("invalid");
      return { op: "thread_continue_import", thread, nonce: nonce(body, "nonce"), project: id(body, "project"),
        sourceThread: id(body, "sourceThread"), method };
    }
    case "thread_fork": {
      const { method, expectedRuntimeEpoch, profile } = body;
      if (!hasOnly(body, ["op", "thread", "nonce", "sourceThread", "item", "expectedRuntimeEpoch", "method", "mode", "profile",
        "workspace", "base", "ckpt"]) || (method !== "context" && method !== "native") || !isNonNegativeInteger(expectedRuntimeEpoch)) {
        throw new CommandError("invalid");
      }
      if (profile !== undefined && !isProfileId(profile)) throw new CommandError("invalid");
      let workspace: WorkspaceSelection;
      try { workspace = parseWorkspaceSelection(body, { attach: false }); }
      catch (err) { throw new CommandError(err instanceof ProtocolError ? err.code : "invalid"); }
      return { op: "thread_fork", thread, nonce: nonce(body, "nonce"), sourceThread: id(body, "sourceThread"), item: id(body, "item"),
        expectedRuntimeEpoch, method, mode: mode(body, "mode"), ...(profile !== undefined && { profile }),
        ...workspace };
    }
    case "thread_fork_seed_settle": {
      const { attempt, choice } = body;
      if (!hasOnly(body, ["op", "thread", "item", "attempt", "choice", "ckpt"]) || typeof attempt !== "string" ||
          !FORK_SEED_ATTEMPT.test(attempt) || (choice !== "resend" && choice !== "without")) throw new CommandError("invalid");
      return { op: "thread_fork_seed_settle", thread, item: id(body, "item"), attempt, choice };
    }
    case "thread_settings": {
      const { model, effort, fast } = body;
      const profiles = profilesEnforced();
      const profile = profiles ? body.profile : undefined;
      if (model === undefined && effort === undefined && fast === undefined && profile === undefined) throw new CommandError("invalid");
      if (Object.keys(body).some(key => !["op", "thread", "model", "effort", "fast", "ckpt",
        ...(profiles ? ["expectedRuntime", "expectedRuntimeEpoch", "profile"] : [])].includes(key))) {
        throw new CommandError("invalid");
      }
      const expectedRuntime = profiles && body.expectedRuntime !== undefined ? id(body, "expectedRuntime") : undefined;
      const expectedRuntimeEpoch = profiles ? body.expectedRuntimeEpoch : undefined;
      if (expectedRuntimeEpoch !== undefined && !isNonNegativeInteger(expectedRuntimeEpoch)) throw new CommandError("invalid");
      return { op: "thread_settings", thread,
        ...(expectedRuntime !== undefined && { expectedRuntime }),
        ...(expectedRuntimeEpoch !== undefined && { expectedRuntimeEpoch }),
        ...(profile !== undefined && { profile: id(body, "profile") }),
        ...(model !== undefined && { model: model === null ? null : text(body, "model") }),
        ...(effort !== undefined && { effort: effort === null ? null : readEffort(body, "effort") }),
        ...(fast !== undefined && { fast: fast === null ? null : readFast(body, "fast") }),
      };
    }
    case "interrupt":
      return { op: "interrupt", thread, run: id(body, "run"), force: body.force === true };
    case "queue_edit": {
      const queuedItem = text(body, "queuedItem");
      if (body.cancel === true) return { op: "queue_edit", thread, queuedItem, action: "cancel" };
      if (body.retry === true) return { op: "queue_edit", thread, queuedItem, action: "retry" };
      if (body.promote === true) return { op: "queue_edit", thread, queuedItem, action: "promote", expectedRun: id(body, "expectedRun") };
      if (typeof body.text === "string") return { op: "queue_edit", thread, queuedItem, action: "text", text: text(body, "text") };
      throw new CommandError("invalid", "queue_edit needs text, cancel, promote or retry");
    }
    case "approve": {
      const decision = body.decision;
      if (typeof decision !== "string" || !DECISIONS.includes(decision)) throw new CommandError("invalid", "decision");
      const scope = body.scope ?? "once";
      if (scope !== "once" && scope !== "session" && scope !== "project" && scope !== "machine") throw new CommandError("invalid", "scope");
      const planHash = optional(body, "planHash", (x, y) => text(x, y));
      const m = optional(body, "mode", (value, key) => {
        return normalizePermissionMode(mode(value, key))!;
      });
      const feedback = optional(body, "feedback", (x, y) => text(x, y, true));
      // The approval of a profile subtask must name the profile; whether it matches is the approval's check.
      const profile = profilesEnforced() ? optional(body, "profile", (x, y) => id(x, y)) : undefined;
      return {
        op: "approve", thread, request: id(body, "request"), decision: decision as ApprovalChoice, bind: text(body, "bind"), scope,
        ...(planHash !== undefined ? { planHash } : {}), ...(m !== undefined ? { mode: m } : {}), ...(feedback !== undefined ? { feedback } : {}),
        ...(profile !== undefined && { profile }),
      };
    }
    case "answer":
      if (body.origin !== "user") throw new CommandError("invalid", "answer origin must be user");
      if (body.decline !== undefined && body.decline !== true) throw new CommandError("invalid", "decline must be true");
      return { op: "answer", thread, item: text(body, "item"), request: id(body, "request"), bind: text(body, "bind"), answer: answers(body, "answer"), origin: "user",
        ...(body.decline === true && { decline: true as const }) };
    default:
      throw new CommandError("unsupported_op", `op ${String(body.op).slice(0, 32)} is not handled yet`);
  }
}

/** Ops a person issues from a client device. A machine on the device list may not use them (#109 review): its
 *  messages travel the task path with agent provenance (§8.3, not implemented yet). */
export const CLIENT_OPS: ReadonlySet<string> = new Set([
  "thread_create", "thread_continue_import", "thread_settings", "thread_runtime_switch", "send", "interrupt", "queue_edit",
  "approve", "answer", "limit_resume", "session_restart", "artifact_reply", "artifact_delete",
]);
