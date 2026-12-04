// §5.2.3. Envelope authentication and checkpoint verification precede these body checks.
import { ProtocolError } from "./validate.ts";

export const PROJECT_REMOVE = "project_remove";
export const MAX_PROJECT_REMOVAL_TTL_MS = 300_000;
const PROJECT_ID = /^prj_[a-z0-9_-]{1,60}$/;
const REQUEST_ID = /^[A-Za-z0-9_.:-]{1,128}$/;
const REJECTION_REASONS = [
  "busy", "not_target", "not_client", "expired", "invalid", "unsupported_op", "unavailable", "internal_error",
  "bad_thread_id", "missing_checkpoint", "wrong_account", "fork",
] as const;

export type ProjectRemoveCommand = { op: typeof PROJECT_REMOVE; project: string; expiresAt: number };
export type ProjectRemoveDisposition =
  | { outcome: "accepted"; disposition: "applied"; project: string; removed: true; already: false }
  | { outcome: "accepted"; disposition: "applied"; project: string; removed: false; already: true }
  | { outcome: "indeterminate"; reason: "delivery_unknown" }
  | { outcome: "rejected"; reason: typeof REJECTION_REASONS[number] };

export function parseProjectRemove(body: Record<string, unknown>): ProjectRemoveCommand {
  if (body.op !== PROJECT_REMOVE || typeof body.project !== "string" || !PROJECT_ID.test(body.project) ||
      typeof body.expiresAt !== "number" || !Number.isSafeInteger(body.expiresAt) ||
      Object.keys(body).some(key => !["op", "project", "expiresAt", "ckpt"].includes(key))) {
    throw new ProtocolError("invalid", "Invalid project removal command");
  }
  return { op: PROJECT_REMOVE, project: body.project, expiresAt: body.expiresAt };
}

export function projectRemoveDeadline(expiresAt: number, now: number): void {
  if (expiresAt <= now) throw new ProtocolError("expired", "Project removal deadline has passed");
  if (expiresAt - now > MAX_PROJECT_REMOVAL_TTL_MS) throw new ProtocolError("invalid", "Project removal deadline is too far ahead");
}

export function parseProjectRemoveResult(body: Record<string, unknown>, request: { id: string; project: string }):
    ProjectRemoveDisposition & { replyTo: string; at: number } {
  const { op, replyTo, outcome, disposition, project, removed, already, reason, at } = body;
  const fields = ["op", "replyTo", "outcome", "at", "ckpt"];
  const validCommon = op === "command_result" && typeof replyTo === "string" && REQUEST_ID.test(replyTo) &&
    replyTo === request.id && typeof at === "number" && Number.isSafeInteger(at) && at >= 0 && Object.hasOwn(body, "ckpt");
  const invalid = () => new ProtocolError("invalid", "Invalid project removal result");
  if (!validCommon) throw invalid();
  const common = { replyTo, at };
  if (outcome === "accepted") {
    fields.push("disposition", "project", "removed", "already");
    if (disposition !== "applied" || typeof project !== "string" || !PROJECT_ID.test(project) ||
        project !== request.project || Object.keys(body).some(key => !fields.includes(key))) throw invalid();
    if (removed === true && already === false) return { ...common, outcome, disposition, project, removed, already };
    if (removed === false && already === true) return { ...common, outcome, disposition, project, removed, already };
  } else if (Object.keys(body).every(key => fields.includes(key) || key === "reason")) {
    if (outcome === "indeterminate" && reason === "delivery_unknown") return { ...common, outcome, reason };
    const registered = REJECTION_REASONS.find(code => code === reason);
    if (outcome === "rejected" && registered) return { ...common, outcome, reason: registered };
  }
  throw invalid();
}
