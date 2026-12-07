// Review-all eligibility and snapshot pinning for ApprovalReviewModal (P1 #1).
// Pure helpers: no UI dependencies, never logs commands or paths.
import type { ApprovalItem, ThreadId, TokenizedDiff } from "./types";

const EXCLUDED_RECORD_TYPES: ReadonlySet<string> = new Set([
  "permissions", "plan", "plan_review", "secret", "secret_request", "dispatch",
]);

export type ReviewApprovalItem = ApprovalItem & { subagent?: string };

/** Whether a pending approval may enter the "审阅全部（N）" review list.
 * Includes main-thread and subagent command/file/tool approvals that have a pinned
 * (request, bind) and offer `once`; excludes permissions, plan, secret, and cross-machine
 * Bosun dispatch approvals so those always stay handled individually. */
export function reviewEligible(item: ReviewApprovalItem): boolean {
  if (item.state !== "pending") return false;
  if (!item.request || !item.approvalBind) return false;
  // A request that names an execution profile is consented to on its own card only.
  if ((item as { profile?: unknown }).profile) return false;
  // A mediated runtime's request (Antigravity, DSH) is bound to its exact call, which only its own card shows in full.
  if (item.mediated || item.onceOnly || item.exact) return false;
  if (item.offeredScopes && !item.offeredScopes.includes("once")) return false;
  const recordType = item.recordType ?? item.type ?? "command";
  if (EXCLUDED_RECORD_TYPES.has(recordType)) return false;
  if (item.tool?.server === "bosun" || item.recordTool === "spawn_task" || item.recordTool?.startsWith("mcp__bosun__")) {
    return false;
  }
  if (recordType === "command") return item.command.trim().length > 0;
  return true;
}

export interface ReviewEntry<Owner> {
  owner: Owner;
  threadId: ThreadId;
  item: ReviewApprovalItem;
  sourceLabel: string;
  cwdLabel: string;
}

export interface ReviewPin {
  threadId: ThreadId;
  id: string;
  request: string;
  bind: string;
}

export function reviewPinOf<Owner>(entry: ReviewEntry<Owner>): ReviewPin {
  return {
    threadId: entry.threadId,
    id: entry.item.id,
    request: entry.item.request ?? "",
    bind: entry.item.approvalBind ?? "",
  };
}

export function reviewPinKey(pin: ReviewPin): string {
  return `${pin.threadId}\u0000${pin.id}\u0000${pin.request}\u0000${pin.bind}`;
}

export function reviewRowKey(threadId: ThreadId, itemId: string): string {
  return `${threadId}:${itemId}`;
}

/** Deduplicated snapshot of eligible entries in display order. */
export function reviewSnapshot<Owner>(entries: readonly ReviewEntry<Owner>[]): ReviewEntry<Owner>[] {
  const seen = new Set<string>();
  const out: ReviewEntry<Owner>[] = [];
  for (const entry of entries) {
    if (!reviewEligible(entry.item)) continue;
    const key = reviewRowKey(entry.threadId, entry.item.id);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(entry);
  }
  return out;
}

/** Counts live eligible approvals that were not in the pinned snapshot (newly arrived OR mutated request/bind). */
export function countNewReviewArrivals<Owner>(
  snapshot: readonly ReviewEntry<Owner>[],
  live: readonly ReviewEntry<Owner>[],
): number {
  const pinned = new Set(snapshot.map((entry) => reviewPinKey(reviewPinOf(entry))));
  let count = 0;
  const seen = new Set<string>();
  for (const entry of live) {
    if (!reviewEligible(entry.item)) continue;
    const row = reviewRowKey(entry.threadId, entry.item.id);
    if (seen.has(row)) continue;
    seen.add(row);
    if (!pinned.has(reviewPinKey(reviewPinOf(entry)))) count++;
  }
  return count;
}

/** Whether a review row renders a shell/argv command that must pass P0 full-text verification before selection. */
export function reviewNeedsCommandVerify(item: ReviewApprovalItem): boolean {
  const kind = item.recordType ?? item.type ?? "command";
  return kind === "command" && item.command.length > 0;
}

export interface ReviewFileDiff {
  key: string;
  path: string;
  diff: TokenizedDiff;
}

/** All modified file paths covered by a `file_change` approval, in order without duplicates. */
export function reviewFilePaths(item: ReviewApprovalItem): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const add = (p?: string) => {
    const trimmed = p?.trim();
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    out.push(trimmed);
  };
  for (const change of item.fileChanges ?? []) add(change.path);
  for (const change of item.diffs ?? []) add(change.diff.file);
  add(item.diff?.file);
  add(item.path);
  return out;
}

/** All renderable diffs covered by a `file_change` approval (every file in `item.diffs`, else legacy `item.diff`). */
export function reviewFileDiffs(item: ReviewApprovalItem): ReviewFileDiff[] {
  if (item.diffs?.length) {
    return item.diffs.map((change) => ({
      key: String(change.index),
      path: change.diff.file,
      diff: change.diff,
    }));
  }
  if (item.diff) {
    return [{ key: "0", path: item.diff.file ?? item.path ?? "", diff: item.diff }];
  }
  return [];
}

/** True when a `file_change` approval covers more files than have renderable diffs in the modal. */
export function reviewHasMissingFileDiffs(item: ReviewApprovalItem): boolean {
  const kind = item.recordType ?? item.type ?? "command";
  if (kind !== "file_change") return false;
  const diffs = reviewFileDiffs(item);
  const expected = Math.max(item.changeCount ?? 0, item.fileChanges?.length ?? 0);
  return expected > 0 && diffs.length < expected;
}

/** Whether a `file_change` review row must have all modified files & diffs expanded and verified before selection. */
export function reviewNeedsDiffVerify(item: ReviewApprovalItem): boolean {
  const kind = item.recordType ?? item.type ?? "command";
  if (kind !== "file_change") return false;
  return reviewFileDiffs(item).length > 0 || reviewHasMissingFileDiffs(item);
}

export function reviewSourceLabel(
  lookup: { subagentTitle(id: string): string | undefined; threadTitle?: string | undefined },
  item: ReviewApprovalItem,
  isSplitPane: boolean,
): string {
  if (item.subagent) {
    const title = lookup.subagentTitle(item.subagent)?.trim();
    return title ? `子任务：${title}` : "子任务";
  }
  if (isSplitPane) {
    const title = lookup.threadTitle?.trim();
    return title ? `分屏子任务：${title}` : "分屏线程";
  }
  return "主线程";
}
