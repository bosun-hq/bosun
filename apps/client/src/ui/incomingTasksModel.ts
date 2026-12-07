// Shared incoming task-admission view helpers (pure TS, no nsh import so Bun tests cover them directly).
import type { RuntimeMode } from "../commands/types";
import { matchesIncomingTaskScope, TASK_MODE_LABELS, type IncomingTask, type IncomingTaskEntry, type IncomingTaskFocus, type TaskDecisionResult } from "../data/incoming-tasks";
import { MODE_LABEL, MODE_RANK, strictestMode } from "../data/permissions";
import { pastClockText } from "../data/reset-time";
import type { Machine } from "../data/types";
import { INCOMING_WITHDRAWN, profileName } from "../data/native-profiles";

export const INCOMING_STATUS_TEXT = {
  sending: "正在等待目标机器确认…",
  sendingSlow: "仍在等待目标机器确认接单决定，已超过 10 秒…",
  confirmed: "目标机器已确认决定。",
  remember_skipped: "决定已生效。接单规则已更新，本次没有修改规则。",
  stale: "这次尝试已不再等待接单决定。",
  not_sent: "决定未发送，可以重试。",
  unknown: "暂时无法确认决定是否生效。等待目标机器同步。",
} as const;

export const isPendingOffer = (e: IncomingTaskEntry, now: number): boolean => e.state === "pending" && e.request.expiresAt > now;

export const pendingIncomingCount = (entries: readonly IncomingTaskEntry[], now: number): number =>
  entries.reduce((n, e) => n + (isPendingOffer(e, now) ? 1 : 0), 0);

/** Next wakeup delay in ms for pending offers: exact expiry when <= 1 min away (or `countdown` is false), else 1 min. */
export function nextIncomingTickMs(entries: readonly IncomingTaskEntry[], now: number, countdown = true): number | null {
  let earliest = Infinity;
  for (const e of entries) if (e.state === "pending" && e.request.expiresAt > now && e.request.expiresAt < earliest) earliest = e.request.expiresAt;
  if (!Number.isFinite(earliest)) return null;
  const rem = Math.max(0, earliest - now);
  return Math.min(countdown && rem > 60_000 ? 60_000 : rem, 2_147_483_647);
}

/** Filters to `focus` when present and splits pending offers (soonest-expiring first) from history (newest first). */
export function partitionIncomingEntries(entries: readonly IncomingTaskEntry[], focus: IncomingTaskFocus | null, now: number) {
  const pending: IncomingTaskEntry[] = [], history: IncomingTaskEntry[] = [];
  for (const e of entries) {
    if (focus && !matchesIncomingTaskScope(e.request, focus)) continue;
    (isPendingOffer(e, now) ? pending : history).push(e);
  }
  pending.sort((a, b) => a.request.expiresAt - b.request.expiresAt);
  history.sort((a, b) => (b.state === "resolved" ? b.at : b.request.expiresAt) - (a.state === "resolved" ? a.at : a.request.expiresAt));
  return { pending, history };
}

/** Remaining time until an offer expires ("2 小时 15 分钟", "不足 1 分钟", "已过期"). */
export function formatOfferExpiry(expiresAt: number, now: number): string {
  if (!Number.isFinite(expiresAt) || expiresAt <= now) return "已过期";
  const ms = expiresAt - now;
  if (ms < 60_000) return "不足 1 分钟";
  if (ms < 3_600_000) return `${Math.ceil(ms / 60_000)} 分钟`;
  if (ms < 86_400_000) {
    const h = Math.floor(ms / 3_600_000), m = Math.floor((ms % 3_600_000) / 60_000);
    return m ? `${h} 小时 ${m} 分钟` : `${h} 小时`;
  }
  return `${Math.floor(ms / 86_400_000)} 天`;
}

/** Requested mode, plus a narrowing note when the target machine advertises a stricter cap (Rule 4). */
export function offerModeText(requested: RuntimeMode, target: Pick<Machine, "machineSettings"> | null | undefined): string {
  const base = TASK_MODE_LABELS[requested], policy = target?.machineSettings?.taskPolicy;
  if (!policy) return base;
  const cap = strictestMode(policy.default.maxMode, policy.cap ?? undefined, policy.localCap ?? undefined);
  return MODE_RANK[cap] < MODE_RANK[requested === "auto" ? "auto_edit" : requested] ? `${base}（目标上限：${MODE_LABEL[cap]}）` : base;
}

export const offerBadge = (e: IncomingTaskEntry, pending: boolean): { text: string; tone: "warning" | "success" | "muted" } =>
  e.state === "resolved"
    ? (e.decision === "accept" ? { text: "已接单", tone: "success" } : { text: "已拒绝", tone: "muted" })
    : pending ? { text: "等你允许", tone: "warning" }
    : e.state === "expired" && e.withdrawn ? { text: "已撤回", tone: "muted" } : { text: "已过期", tone: "muted" };

export function offerMetaLine(
  request: IncomingTask,
  opts: { projectName: string; runtimeName?: string; target: Pick<Machine, "machineSettings"> | null | undefined; resolved: boolean; pending: boolean; now: number;
    withdrawn?: boolean },
): string {
  const expiry = opts.resolved || opts.runtimeName || opts.withdrawn ? "" : opts.pending ? `剩余 ${formatOfferExpiry(request.expiresAt, opts.now)}` : "已过期";
  // A profile request runs only in 需审批 under its profile, whatever cap the rule shows.
  const mode = request.profile !== undefined ? `${TASK_MODE_LABELS.approval_required} · ${profileName(request.profile) ?? "执行配置"}` : offerModeText(request.mode, opts.target);
  return [opts.projectName, opts.runtimeName, mode, expiry].filter(Boolean).join(" · ");
}

/** Honest reason a pending offer cannot be submitted right now. */
export const offerBlockReason = (o: {
  readOnly: boolean; online: boolean; focusValid: boolean; availability: IncomingTaskEntry["availability"]; targetName: string;
}): string =>
  o.readOnly ? "当前为只读状态，无法处理此请求。"
    : !o.online ? "当前已离线，重新连接后可处理。"
    : !o.focusValid ? "这次尝试已不再等待接单决定。"
    : o.availability === "offline" ? `${o.targetName} 当前离线，上线后可处理。`
    : "当前无法在这台设备上处理此请求。";

export function offerResolutionText(
  decidedBy: string, at: number, now: number,
  devices?: readonly { id: string; name: string; current?: boolean }[],
  machines?: readonly Pick<Machine, "id" | "name">[],
): string {
  const d = devices?.find((x) => x.id === decidedBy);
  const name = d ? (d.current ? "这台设备" : d.name.trim()) : decidedBy === "this-device" ? "这台设备" : machines?.find((m) => m.id === decidedBy)?.name.trim();
  return `由 ${name || "另一台设备"} 处理 · ${pastClockText(at, now)}`;
}

export type OfferNote = { testID: string; text: string; tone: "description" | "warning" };

export function offerNotes(o: {
  id: string; entry: IncomingTaskEntry; pending: boolean; ready: boolean; status: "sending" | TaskDecisionResult | undefined;
  slowSending: boolean; readOnly: boolean; online: boolean; focusValid: boolean; targetName: string; now: number;
  devices?: readonly { id: string; name: string; current?: boolean }[];
  machines?: readonly Pick<Machine, "id" | "name">[];
}): OfferNote[] {
  const out: OfferNote[] = [];
  if (o.entry.state === "resolved") out.push({ testID: `incoming-resolved:${o.id}`, text: offerResolutionText(o.entry.decidedBy, o.entry.at, o.now, o.devices, o.machines), tone: "description" });
  if (o.entry.state === "expired" && o.entry.withdrawn) out.push({ testID: `incoming-withdrawn:${o.id}`, text: INCOMING_WITHDRAWN, tone: "description" });
  const st = o.pending || o.status === "remember_skipped" ? o.status : undefined;
  if (st) out.push({ testID: `incoming-status:${o.id}`, text: st === "sending" && o.slowSending ? INCOMING_STATUS_TEXT.sendingSlow : INCOMING_STATUS_TEXT[st], tone: st === "not_sent" || st === "stale" ? "warning" : "description" });
  else if (o.pending && !o.ready) out.push({ testID: `incoming-unavailable:${o.id}`, text: o.entry.request.unsupportedProfile ? "此客户端无法识别这项执行配置。请使用支持它的客户端处理。" :
    offerBlockReason({ ...o, availability: o.entry.availability }), tone: "warning" });
  return out;
}
