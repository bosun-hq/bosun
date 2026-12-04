import { normalizeApprovalMode, type ApprovalPolicyMode } from "../approval-policy.ts";
import type { BosunMode, PlanMode } from "./types.ts";

export const MODES: readonly PlanMode[] = ["read_only", "approval_required", "auto"];
const RANK: Record<ApprovalPolicyMode, number> = { read_only: 0, approval_required: 1, auto_edit: 2, full_access: 3 };

export function modeRank(mode: BosunMode): number {
  return RANK[normalizeApprovalMode(mode) ?? "read_only"];
}

/** The existing subtask and plan wire formats top out at auto-edit. */
export function toPlanMode(mode: BosunMode): PlanMode {
  return mode === "auto_edit" || mode === "full_access" ? "auto" : mode;
}

/** Hard rule 4: a mode only narrows. Order from strictest to widest. */
export function effectiveMode(requested: string, cap: BosunMode): BosunMode {
  const want = normalizeApprovalMode(requested) ?? "approval_required";
  return RANK[want] <= modeRank(cap) ? requested === "auto" ? "auto" : want : cap;
}
