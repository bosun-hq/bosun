// A thread's workspace chip (Part A of the workspace design): where the thread works (its own worktree, a subtask's worktree,
// the project's checkout or a scratch directory), the signed workspace item's state, and which `workspace_action`s it can
// take. Also how an action's answer reads: `clean_now` may be `accepted` and remove nothing (the owner only republishes the
// item as kept), so what happened is read from the item afterwards. Pure, so `bun test` covers it.
import {
  parseWorkspaceAttachment, parseWorkspaceRecord, ProtocolError,
  type RecordBody, type WorkspaceAction, type WorkspaceAttachmentView, type WorkspaceCleanupBlocker, type WorkspaceView,
} from "@bosun/protocol";
import { untilText } from "./limit-reset.ts";
import type { ThreadSummary } from "../types.ts";
import { indexedSharers, runningSharers, type SharingIndex } from "./workspace-sharing.ts";
import {
  ARCHIVE_KEEPS_TEXT, ATTACHED_MANAGED_NOTE, ATTACHED_USER_NOTE, ATTACH_LABEL, heldText, MISSING_TEXT, UNREACHABLE_TEXT, WORKSPACE_STATE_LABEL,
} from "./attach-workspace.ts";

/** `owned`: the thread's own worktree. `task`: a subtask's worktree (a thread with a parent). `checkout`: the project's
 * registered checkout. `scratch`: a private scratch directory. */
export type WorkspaceKind = "owned" | "task" | "checkout" | "scratch" | "attached" | "manual";
export type WorkspaceState = WorkspaceView["state"];
export type WorkspaceChipAction = "pin" | "unpin" | "clean_now" | "discard";
export type Tone = "neutral" | "success" | "warning" | "danger" | "info";

export const KIND_LABEL: Record<WorkspaceKind, string> = {
  owned: "新工作树", task: "子任务工作树", checkout: "主目录", scratch: "临时目录", attached: ATTACH_LABEL, manual: "手动工作树",
};

export const STATE_TONE: Record<WorkspaceState, Tone> = {
  active: "success", kept: "warning", eligible: "info", cleaned: "neutral",
};

export const ACTION_LABEL: Record<WorkspaceChipAction, string> = {
  pin: "固定", unpin: "取消固定", clean_now: "立即清理", discard: "丢弃…",
};

/** What a person reads for each cleanup blocker (§8.4.1), with the step that resolves it. */
export const BLOCKER_TEXT: Record<WorkspaceCleanupBlocker, { title: string; step: string }> = {
  changes: { title: "有未提交的改动", step: "提交或另存改动后，再立即清理" },
  stash: { title: "有 stash", step: "处理 stash 条目后，再立即清理" },
  detached_commits: { title: "有游离提交", step: "为这些提交建一个分支后，再立即清理" },
  unverified: { title: "无法确认", step: "机器无法确认是否可以安全删除，工作树会保留" },
};

export const CLEAN_CONFIRM = "删除这个工作树目录。已合并且没有改动时才会删除；分支在合并后删除。";

export function diskSize(bytes: number): string {
  if (bytes < 1024 * 1024) return `${Math.max(0, Math.round(bytes / 1024))} KB`;
  if (bytes < 1024 ** 3) return `${Math.round(bytes / 1024 ** 2)} MB`;
  return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
}

const short = (commit: string) => commit.slice(0, 7);

export type WorkspaceDiscard = {
  bind: string; head: string; modified: number; untracked: number; expiresAt: number; expired: boolean;
};

export type WorkspaceChip = {
  kind: WorkspaceKind;
  kindLabel: string;
  /** `bosun/<thread>` for a worktree, the project's branch for the checkout, "" when unknown or scratch. */
  branch: string;
  /** The chip's text: `bosun/thr_… · 新工作树`, `main · 主目录`, 临时目录. */
  text: string;
  /** The workspace item's id, which `workspace_action` names. Only for a worktree with an item. */
  workspace?: string;
  state?: WorkspaceState;
  stateLabel?: string;
  stateTone?: Tone;
  pinned: boolean;
  cleanAt: number | null;
  baseCommit?: string;
  bytes?: number;
  size?: string;
  blockers: { code: WorkspaceCleanupBlocker; title: string; step: string }[];
  discard?: WorkspaceDiscard;
  /** Other unarchived threads in the same directory, and how many of them are running. */
  sharers: number;
  running: number;
  actions: WorkspaceChipAction[];
  /** What attaching means for this directory: for an attached thread, or the owner of a held workspace. */
  note?: string;
  /** An attached thread's managed worktree belongs to this thread. */
  ownerTitle?: string;
  /** The committed threads attached to this thread's own workspace. */
  attachedThreads?: readonly string[];
  /** The attached worktree is proven gone: nothing more can be sent. */
  missing?: true;
};

type ChipSummary = Pick<ThreadSummary, "location" | "workspace" | "attachment" | "parentThreadId">;
/** What an attached thread's chip reads from elsewhere: the owner this device knows, and whether the writer last refused. */
export type AttachedContext = { owner?: Pick<ThreadSummary, "title" | "workspace"> | undefined; unreachable?: boolean };

export function workspaceKind(summary: ChipSummary): WorkspaceKind | null {
  if (summary.attachment) return summary.attachment.source === "managed" ? "attached" : "manual";
  if (summary.workspace) return summary.parentThreadId ? "task" : "owned";
  if (summary.location.workspaceMode === "scratch") return "scratch";
  if (summary.location.projectId) return "checkout";
  return null;
}

/** The actions an item offers: 固定 or 取消固定, 立即清理, and 丢弃… only while its signed discard bind is unexpired.
 * A cleaned workspace offers none. */
export function workspaceActions(item: WorkspaceView | undefined, now = Date.now()): WorkspaceChipAction[] {
  if (!item || item.state === "cleaned") return [];
  return [item.pinned ? "unpin" : "pin", "clean_now",
    ...(item.discardBind !== undefined && item.discardExpiresAt > now ? ["discard" as const] : [])];
}

/** The chip of a thread, or null for a thread that works in no known directory (an unknown project). */
export function workspaceChip(summary: ChipSummary, sharers: readonly Pick<ThreadSummary, "badge">[] = [], now = Date.now(),
  context: AttachedContext = {}): WorkspaceChip | null {
  const kind = workspaceKind(summary);
  if (!kind) return null;
  if (summary.attachment) return attachedChip(summary.attachment, kind, sharers, context);
  const item = summary.workspace;
  const branch = kind === "scratch" ? "" : item?.branch ?? summary.location.branch;
  const kindLabel = KIND_LABEL[kind];
  const shared = kind === "scratch" ? [] : sharers;
  const chip: WorkspaceChip = {
    kind, kindLabel, branch, text: branch ? `${branch} · ${kindLabel}` : kindLabel,
    pinned: item?.pinned ?? false, cleanAt: item?.cleanAt ?? null,
    blockers: (item?.cleanupBlockers ?? []).map(code => ({ code, ...BLOCKER_TEXT[code] })),
    sharers: shared.length, running: runningSharers(shared).length, actions: workspaceActions(item, now),
  };
  if (!item) return chip;
  if (item.held) {
    // §5.11: nothing removes a held workspace, so only pinning stays.
    chip.actions = chip.actions.filter(action => action === "pin" || action === "unpin");
    chip.note = `${heldText(item.attached)}。${ARCHIVE_KEEPS_TEXT}`;
    if (item.attached) chip.attachedThreads = item.attached;
  }
  chip.workspace = item.id;
  chip.state = item.state;
  chip.stateLabel = WORKSPACE_STATE_LABEL[item.state];
  chip.stateTone = STATE_TONE[item.state];
  chip.baseCommit = short(item.baseCommit);
  if (item.bytes !== undefined) {
    chip.bytes = item.bytes;
    chip.size = diskSize(item.bytes);
  }
  if (item.discardBind !== undefined) {
    chip.discard = { bind: item.discardBind, head: short(item.head), modified: item.statusSummary.modified,
      untracked: item.statusSummary.untracked, expiresAt: item.discardExpiresAt, expired: item.discardExpiresAt <= now };
  }
  return chip;
}

/**
 * A thread attached to a worktree it does not own. A managed one shows its owner's pin and size, with pin and unpin sent for
 * the owner's workspace; it is never cleaned or discarded from here. A user-made one has no actions.
 */
function attachedChip(attachment: NonNullable<ChipSummary["attachment"]>, kind: WorkspaceKind,
  sharers: readonly Pick<ThreadSummary, "badge">[], { owner, unreachable }: AttachedContext): WorkspaceChip {
  const branch = attachment.branch?.replace("refs/heads/", "") ?? "游离";
  const item = attachment.source === "managed" && owner?.workspace?.id === attachment.workspace ? owner.workspace : undefined;
  const missing = attachment.state === "missing";
  const chip: WorkspaceChip = {
    kind, kindLabel: KIND_LABEL[kind], branch, text: `${branch} · ${KIND_LABEL[kind]}`,
    pinned: item?.pinned ?? false, cleanAt: null, blockers: [], sharers: sharers.length, running: runningSharers(sharers).length,
    actions: missing || !item || item.state === "cleaned" ? [] : [item.pinned ? "unpin" : "pin"],
    note: attachment.source === "managed" ? ATTACHED_MANAGED_NOTE : ATTACHED_USER_NOTE,
    ...(attachment.source === "managed" && owner && { ownerTitle: owner.title }),
    ...(item && { workspace: item.id }),
    ...(item?.bytes !== undefined && { bytes: item.bytes, size: diskSize(item.bytes) }),
  };
  if (missing) Object.assign(chip, { missing: true, stateLabel: MISSING_TEXT, stateTone: "danger" });
  else if (unreachable) Object.assign(chip, { stateLabel: UNREACHABLE_TEXT, stateTone: "warning" });
  return chip;
}

/** The badges after the chip text: state, 📌, size, +N. */
export function chipBadges(chip: WorkspaceChip): string[] {
  return [chip.stateLabel ?? "", chip.pinned ? "📌" : "", chip.size ?? "", chip.sharers > 0 ? `+${chip.sharers}` : ""].filter(Boolean);
}

/** "2 小时后清理", 不自动清理 (pinned or kept), or nothing for a state without a deadline. */
export function cleanAtText(chip: Pick<WorkspaceChip, "cleanAt" | "state" | "pinned">, now = Date.now()): string | null {
  if (!chip.state || chip.state === "cleaned") return null;
  if (chip.cleanAt !== null) return `${untilText(chip.cleanAt - now).replace(/后$/, "")}后清理`;
  return chip.pinned || chip.state === "kept" ? "不自动清理" : null;
}

/** The WorkspaceAction a chip action sends. Discard carries the bind it was confirmed against. */
export function actionBody(action: WorkspaceChipAction, workspace: string, discardBind?: string): WorkspaceAction {
  if (action === "discard") {
    if (!discardBind) throw new ProtocolError("invalid", "Discard needs the confirmed bind");
    return { action, workspace, discardBind };
  }
  return { action, workspace };
}

/** The discard confirmation: what is thrown away, on which head. */
export function discardConfirmText(discard: Pick<WorkspaceDiscard, "head" | "modified" | "untracked">): string {
  return `丢弃 ${discard.head} 上的 ${discard.modified} 个已修改文件和 ${discard.untracked} 个未跟踪文件。未合并的分支会保留。`;
}

/** How long the confirmed bind stays valid, or 等待机器刷新 once it expired (the confirm button is then disabled). */
export function discardValidity(expiresAt: number, now = Date.now()): { text: string; expired: boolean } {
  const left = expiresAt - now;
  if (left <= 0) return { text: "等待机器刷新", expired: true };
  const seconds = Math.ceil(left / 1000);
  return { text: seconds < 60 ? `${seconds} 秒内有效` : `${Math.ceil(seconds / 60)} 分钟内有效`, expired: false };
}

/** Why an item that is still there was not removed: its blockers, pinned, the thread still running or using it, not merged. */
export function keptReason(item: WorkspaceView): string {
  if (item.cleanupBlockers?.length) return item.cleanupBlockers.map(code => BLOCKER_TEXT[code].title).join("、");
  if (item.pinned) return "工作树已固定";
  if (item.state === "active") return "线程正在运行或仍在使用这个工作树";
  if (item.state === "eligible") return "已可清理，等待机器完成";
  return "分支尚未合并";
}

/**
 * What `立即清理` did, read from the item after an `accepted` answer. `after` is the item now; `settled` says the wait for a
 * republished item is over. Null while the item has not changed and the wait is not over. An `accepted` answer that leaves
 * the item `kept` or `active` removed nothing (the owner only republished it): that reads 已检查，未清理 with the reason.
 */
export function explainAfterClean(before: WorkspaceView, after: WorkspaceView | undefined, settled: boolean): string | null {
  if (after?.state === "cleaned") return before.bytes ? `已清理，释放 ${diskSize(before.bytes)}` : "已清理";
  if (!settled && (!after || sameItem(before, after))) return null;
  const now = after ?? before;
  return `已检查，未清理：${keptReason(now)}`;
}

/** After an accepted discard: cleaned, or (as for clean) a reason. */
export function explainAfterDiscard(before: WorkspaceView, after: WorkspaceView | undefined, settled: boolean): string | null {
  if (after?.state === "cleaned") return "已丢弃并清理";
  return explainAfterClean(before, after, settled);
}

const sameItem = (a: WorkspaceView, b: WorkspaceView) => JSON.stringify(a) === JSON.stringify(b);

const UNCONFIRMED = "机器无法确认工作树，稍后再试";

/** What a refusal of a workspace action reads. `item` supplies the blocker lines for `workspace_ineligible`. */
export function actionRejection(action: WorkspaceChipAction, error: unknown, item?: WorkspaceView): string {
  const code = error instanceof ProtocolError ? error.code : null;
  switch (code) {
    case "stale": return action === "discard" ? "内容已变化，请重新确认" : "工作树正在清理或已清理";
    case "bind_mismatch": return "内容已变化，请重新确认";
    case "not_found": return "工作树不存在或所属线程已删除";
    case "busy": return "线程正在运行或工作树正被使用";
    case "workspace_ineligible": {
      const blockers = item?.cleanupBlockers ?? [];
      return blockers.length ? `不能清理：${blockers.map(blocker => BLOCKER_TEXT[blocker].title).join("、")}` : "不能清理：工作树不满足清理条件";
    }
    case "conflict":
    case "unavailable":
    case "denied": return UNCONFIRMED;
    default: return "操作未能完成，请重试";
  }
}

/** What 固定 / 取消固定 read once accepted. */
export function explainAfterPin(action: "pin" | "unpin"): string {
  return action === "pin" ? "已固定，不会自动清理" : "已取消固定";
}

/** A row of Settings → 项目's 工作区列表: a workspace this client knows on a machine, from its owner's summary. */
export type MachineWorkspaceRow = { thread: string; title: string; archived: boolean; chip: WorkspaceChip };

/** The workspaces of `machineId` known to this client (the owners' summaries it has synced, archived ones included), without
 * cleaned ones, newest first. A workspace whose owner thread was deleted has no summary and is not listed. */
export function machineWorkspaces(threads: readonly ThreadSummary[], machineId: string, index: SharingIndex, now = Date.now()): MachineWorkspaceRow[] {
  return threads
    .filter(thread => thread.location.machineId === machineId && thread.workspace && thread.workspace.state !== "cleaned")
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .flatMap(thread => {
      const chip = workspaceChip(thread, indexedSharers(thread, index), now);
      return chip ? [{ thread: thread.id, title: thread.title, archived: thread.archived === true, chip }] : [];
    });
}

/** The list's footer: what it cannot show. */
export const WORKSPACE_LIST_LIMITS = "只显示这台设备已同步的线程的工作区；所属线程已删除的工作区不会出现";

/** What a workspace record says about its thread. A record that cannot be read changes nothing. */
export function readThreadWorkspace(record: { kind: string; data: Record<string, unknown> }): Pick<ThreadSummary, "workspace" | "attachment"> {
  try {
    const body = { ...record, item: "", ts: 0, state: "completed" } as unknown as RecordBody;
    return record.kind === "workspace"
      ? { workspace: parseWorkspaceRecord(body).data as unknown as WorkspaceView }
      : { attachment: parseWorkspaceAttachment(body).data as unknown as WorkspaceAttachmentView };
  } catch {
    return {};
  }
}
