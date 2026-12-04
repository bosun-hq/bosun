// Runtime permission modes, by rank. Permissions only narrow (AGENTS.md hard rule 4): the mode a
// plan starts in is the strictest of the requested mode, the writer machine's cap for the thread,
// and, for a child thread, the ceiling it inherited (docs/protocol.md §3.3 plan_review, §8.2).
// Ranks are explicit; the order of a request's `modes` list means nothing.

import { MODE_LABEL, type PermissionMode } from "./permissions";

export const MODE_RANK = { 只读: 0, 需审批: 1, 自动: 2, 自动编辑: 2, 完全放行: 3 } as const;
export type Mode = keyof typeof MODE_RANK;

// The bridge to the four-mode system (permissions.ts). Plan review and incoming tasks stay on these
// ranks of `Mode` (自动编辑 ranks with 自动, 完全放行 above); a cap written in the new vocabulary is read as the legacy mode of its own rank, so it
// can only narrow: 自动编辑 and 完全放行 both allow the legacy 自动, which the contract decodes as 自动编辑.
// 完全放行 keeps its own rank above 自动, so a 完全放行 cap never narrows a 自动 request.
export const LEGACY_OF: Record<PermissionMode, Mode> = { read_only: "只读", approval_required: "需审批", auto_edit: "自动", full_access: "完全放行" };
/** The new mode a legacy mode decodes to. */
export const PERMISSION_OF: Record<Mode, PermissionMode> = { 只读: "read_only", 需审批: "approval_required", 自动: "auto_edit", 自动编辑: "auto_edit", 完全放行: "full_access" };

/** A limit in either vocabulary (a legacy label, a new label or id) as a legacy rank; unknown is the strictest. */
const limitRank = (m: string | undefined): number => {
  if (isMode(m)) return MODE_RANK[m];
  const named = (Object.keys(LEGACY_OF) as PermissionMode[]).find((id) => id === m || MODE_LABEL[id] === m);
  return named ? MODE_RANK[LEGACY_OF[named]] : 0;
};

export const isMode = (m: unknown): m is Mode => typeof m === "string" && Object.hasOwn(MODE_RANK, m);

/** Offered modes, strictest first (whatever order the request listed them in). */
export function byRank(modes: readonly string[]): Mode[] {
  return modes.filter(isMode).sort((a, b) => MODE_RANK[a] - MODE_RANK[b]);
}

/** The mode a "start" button uses: the request's current mode if it is still offered, else the
 * strictest offered one; null when nothing valid is offered. */
export function defaultMode(offered: readonly string[], current: string): Mode | null {
  const valid = byRank(offered);
  return isMode(current) && valid.includes(current) ? current : (valid[0] ?? null);
}

export type ModeLimits = {
  /** The writer machine's cap for this thread; unknown fails closed. */
  writerCap: string | undefined;
  /** Set for a child thread: the ceiling it inherited at spawn. A child without one fails closed. */
  child?: { ceiling: string | undefined };
};

/** The effective mode, or null when the request must be rejected (mode not offered or unknown). */
export function effectiveMode(requested: string, offered: readonly string[], limits: ModeLimits): Mode | null {
  if (!isMode(requested) || !byRank(offered).includes(requested)) return null;
  // A missing or unknown limit counts as the strictest mode.
  const rank = (m: string | undefined) => limitRank(m);
  let r = Math.min(MODE_RANK[requested], rank(limits.writerCap));
  if (limits.child) r = Math.min(r, rank(limits.child.ceiling));
  return MODE_RANK[requested] === r ? requested : (Object.keys(MODE_RANK) as Mode[]).find((m) => MODE_RANK[m] === r)!;
}
