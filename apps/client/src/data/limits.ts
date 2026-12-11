// Usage limits (#116, design board Desktop-Usage-Limit) and the account snapshot (BOS-303).
//
// The protocol contract for #116 is still in review, so every shape the client reads from it lives
// here, next to the pure functions that turn them into what the UI shows. When the contract lands,
// this file (and the fake behind `LimitSource`) is what changes; the UI only sees the view models.
// TODO: the usage-limit contract has merged (#118, packages/protocol limit types). The local shapes
// below overlap it; this adapter module should adopt the protocol types instead. Not refactored here.
import { parseFailure, parseLimit, parseLimitRecord, type LimitState, type RecordBody } from "@bosun/protocol";
import { clockText, resetText } from "./reset-time";
import type { MachineId, Runtime, ThreadId, ThreadSummary, TimelineItem } from "./types";
import { machineName } from "./machine-name";
import { runtimeByLabel, withoutCodeSuffix } from "./runtime-registry";

// ---------------------------------------------------------------------------------------------
// Contract shapes (proposal in #116; field names as proposed)

/** Which window of an account ran out (`failure.window`). Claude: five_hour / weekly; Codex:
 * primary / secondary; DSH and runtimes that do not say: unknown. */
export type LimitWindow = "five_hour" | "weekly" | "primary" | "secondary" | "unknown";

/** `failure` of a run or attempt with `class = usage_limit` (§3.x). `account` is the local account
 * id, never an email. `resetAt` may be null: then no auto-continue is offered. */
export type UsageLimitFailure = {
  class: "usage_limit";
  window: LimitWindow;
  account: string;
  resetAt: number | null;
  /** The runtime's own text ("You've hit your limit · resets 6pm"), decrypted on this device only. */
  raw?: string;
};

/** The thread's `limit` record, kept by the writer machine; clients only read it (#116 §2). */
export type ThreadLimit = {
  account: string;
  window: LimitWindow;
  resetAt: number | null;
  /** Words only (the strip's hint for an account-level limit): the latest reset known to be ahead while `resetAt` is null. */
  displayResetAt?: number | null;
  autoResume: boolean;
  /** `resetAt + jitter(0–90 s)` while `autoResume` is on. */
  resumeAt: number | null;
  /** How many times the probe at `resumeAt` found the account still limited and moved it. */
  attempts: number;
  /** Client-side extras the contract still has to name: the paused run (`limit_resume.run`), when
   * it paused, and whether auto-continue gave up after `MAX_POSTPONES`. */
  run: string;
  since: number;
  stopped?: boolean;
  pauseId?: string;
};

/** A subtask attempt in the new `paused` state (§8): `paused → running | cancelled | reassigned`. */
export type AttemptPause = {
  attempt: string;
  thread: ThreadId;
  state: "paused";
  reason: "usage_limit";
  window: LimitWindow;
  account: string;
  resetAt: number | null;
  autoResume: boolean;
  resumeAt: number | null;
  attempts: number;
  since: number;
  pauseId?: string;
};

/** `limit_resume { thread, run | attempt, enabled }`, signed by a client device (#116 §3). */
export type ResumeTarget = { run: string } | { attempt: string };

/** One window of an account, from Claude's `rate_limit_event` or Codex's `account/rateLimits`. */
export type AccountWindow = {
  window: LimitWindow;
  /** A model-specific window ("每周 · Fable"), when the source reports one. */
  model?: string;
  /** Length of the window in minutes (300, 10080), for the labels and the pace line. */
  lengthMin: number;
  /** Share used, 0…1. */
  used: number;
  resetAt: number | null;
  observedAt?: number;
  /** Share the last reset gave back, 0…1 ("上次重置恢复了 4%"). */
  recovered?: number;
};

/** A runtime account as the machines that use it report it (BOS-303), plus `limited` (#116 §6). */
export type AccountSnapshot = {
  account: string;
  runtime: Runtime;
  /** "账号 1": a local name, never the login. */
  label: string;
  plan?: string;
  /** The machines signed in to this account (one account can be shared by several). */
  machines: MachineId[];
  /** "window": quota windows that reset; "metered": pay as you go (DSH), no window. */
  billing: "window" | "metered";
  windows: AccountWindow[];
  /** `resetAt` is the conservative figure auto-continue may trust (the latest reset; null when any limited window has none).
   * `displayResetAt` is for words only: the latest reset known to be ahead among the limited windows, so an account-level
   * entry without a reset never hides a weekly window's known one. Nothing schedules from it. */
  limited: { window: LimitWindow; resetAt: number | null; displayResetAt?: number | null } | null;
  /** Metered accounts: what today cost so far, as the runtime bills it ("¥3.20"). */
  spentToday?: string;
};

/** Sealed usage sums for one machine, account and UTC hour or scanner-local day. */
export type UsageDay = {
  day: string;
  machineId: MachineId;
  runtime: Runtime;
  account: string | null;
  costUsd: number;
  fastExtraUsd?: number;
  inputTokens: number;
  outputTokens: number;
  requests: number;
  unpriced: number;
  models?: {
    model: string;
    inputTokens: number;
    outputTokens: number;
    estimatedCostUsd: number | null;
    cacheSavingsUsd?: number | null;
    /** Input tokens served from / written to the prompt cache (both are part of `inputTokens`). */
    cacheReadTokens?: number;
    cacheWriteTokens?: number;
  }[];
};

export type LimitSnapshot = {
  accounts: AccountSnapshot[];
  /** `limit` records of the threads that have one. */
  threads: Readonly<Record<ThreadId, ThreadLimit>>;
  /** Paused attempts by attempt (subtask) id. */
  attempts: Readonly<Record<string, AttemptPause>>;
  /** Verified binding of a thread to a specific account, when available. */
  bindings: Readonly<Record<ThreadId, string>>;
};

type ObservedLimit = Pick<ThreadLimit, "account" | "window" | "resetAt" | "autoResume" | "resumeAt" | "attempts" | "since" | "pauseId">;

/** The window of a signed `limit` or `failure`, as the client names it: `slot` for Codex's other and unknown windows. */
export function limitWindow(window: LimitState["window"]): LimitWindow {
  return window.kind === "other" || window.kind === "unknown" ? window.slot ?? "unknown" : window.kind;
}

function observedLimit(data: LimitState, at: number): ObservedLimit {
  const window = limitWindow(data.window);
  return { account: data.account, window, resetAt: data.resetAt, autoResume: data.autoResume,
    resumeAt: data.resumeAt, attempts: data.postponed, since: at, pauseId: data.pauseId };
}

export function threadPause(record: RecordBody): ThreadLimit | undefined {
  if (record.kind !== "limit" || record.status !== "waiting") return;
  try {
    const { run, data, ts } = parseLimitRecord(record);
    return { ...observedLimit(data, ts), run: run!, ...(data.dispatch && { stopped: true }) };
  } catch { /* Ignore unsupported pause records without dropping the thread summary. */ }
}

/** The paused run's own record (`run`, failed, `failure.class = usage_limit`) as the timeline's one-line
 * notice. It carries what the daemon recorded and nothing else: the window, the opaque account id, the
 * reset time (null when the runtime gave none) and the runtime's message. */
export function usageLimitNotice(record: RecordBody): LimitNoticeItem | undefined {
  if (record.kind !== "run" || record.status !== "failed" || record.data.failure === undefined) return;
  try {
    const failure = parseFailure(record.data.failure);
    if (failure.class !== "usage_limit") return;
    const ended = record.data.endedAt;
    return {
      kind: "limit_notice", id: record.item, run: record.run ?? record.item,
      at: typeof ended === "number" && Number.isFinite(ended) ? ended : record.ts,
      failure: { class: "usage_limit", window: limitWindow(failure.window), account: failure.account, resetAt: failure.resetAt,
        ...(failure.message.trim() && { raw: failure.message }) },
    };
  } catch { /* A run whose failure cannot be validated stays out of the timeline. */ }
}

/** The notice's one line ("16:19 因 Claude 用量上限暂停 · 已排定 18:00 自动继续"). `live` is the thread's
 * waiting `limit` when it is this notice's run: its schedule is the current one; otherwise the failure's
 * reset time is what is known. No reset time: say so, and that nothing continues by itself. */
export function limitNoticeLine(item: LimitNoticeItem, runtime: string, live: ThreadLimit | undefined, now: number): string {
  const at = clockText(item.at);
  if (item.variant === "postponed") return `${at} ${windowShort(item.failure.window)}上限仍未重置 · 自动继续顺延到 ${resetText(item.failure.resetAt, now)}`;
  if (item.variant === "stopped") return `${at} 顺延 3 次仍受限 · 自动继续已停止`;
  const lim = live && live.run === item.run ? live : null;
  const resetAt = lim ? lim.resetAt : item.failure.resetAt;
  const tail = resetAt === null
    ? " · 重置时间未知，不会自动继续"
    : lim?.autoResume
      ? ` · 已排定 ${resetText(resetAt, now)} 自动继续`
      : ` · ${resetText(resetAt, now)} 重置`;
  return `${at} 因 ${runtimeShort(runtime)} 用量上限暂停${tail}`;
}

/** The `limit_resumed` notice: where the continued reply starts. */
export function limitResumedDivider(record: RecordBody): LimitDividerItem | undefined {
  if (record.kind !== "notice" || record.data.code !== "limit_resumed") return;
  return { kind: "limit_divider", id: record.item, at: record.ts, text: "已接着原会话继续" };
}

export function attemptPause(thread: ThreadId, record: RecordBody, attempt: string): AttemptPause | undefined {
  try {
    const data = parseLimit(record.data.limit);
    if (data.attempt !== attempt) return;
    return { ...observedLimit(data, record.ts), thread, attempt, state: "paused", reason: "usage_limit" };
  } catch { /* A paused card can still be shown when its optional details are absent. */ }
}

export function projectLimits(summaries: Iterable<ThreadSummary>): LimitSnapshot {
  const threads: Record<string, ThreadLimit> = {};
  const attempts: Record<string, AttemptPause> = {};
  for (const summary of summaries) {
    if (summary.writerRevoked || summary.historyUnavailable) continue;
    if (summary.usagePause) {
      threads[summary.id] = summary.usagePause;
    }
    for (const task of summary.subtasks) {
      if (task.state === "paused" && task.usagePause) {
        attempts[task.id] = task.usagePause;
      }
    }
  }
  return { accounts: [], threads, attempts, bindings: {} };
}

/** The client's side of #116: reads the snapshot, sends the signed commands. The fake implements
 * it on a fake clock (./fakeLimits.ts); the relay client will implement it on the sync protocol. */
export interface LimitSource {
  /** The source's clock (the fake one moves when a test moves it). */
  now(): number;
  readonly canReassign?: boolean;
  /** Only for a source without signed card commands (the fake): `cancelAttempt` works at all. A source with them is gated
   * per card instead (`store.limitCancel`). */
  readonly canCancelAttempt?: boolean;
  snapshot(): LimitSnapshot;
  /** `limit_resume`: schedules (or cancels) the continue at reset for a run or an attempt. */
  limitResume(thread: ThreadId, target: ResumeTarget, enabled: boolean): Promise<void>;
  /** 现在重试: probe now and continue if the quota is back. Resolves with whether it continued. */
  retryNow(thread: ThreadId, target: ResumeTarget): Promise<boolean>;
  /** 改派 / 换个运行时: a new attempt on another account, with the session summary and diff when
   * `carry`. Never automatic (#116 §8). */
  reassign(thread: ThreadId, target: ResumeTarget, to: ReassignChoice, carry: boolean): Promise<void>;
  cancelAttempt(thread: ThreadId, attempt: string): Promise<void>;
  subscribe(listener: (snapshot: LimitSnapshot) => void): () => void;
}

/** Timeline records of a limit (Desktop-Usage-Limit B): a one-line notice, not a red error block. */
export type LimitNoticeItem = {
  kind: "limit_notice";
  id: string;
  /** Which run paused, to read its live state (scheduled or not) from the thread's `limit`. */
  run: string;
  at: number;
  failure: UsageLimitFailure;
  /** The writer machine; absent on a notice projected from a record (the open thread's machine then). */
  machineId?: MachineId;
  /** "postponed": the probe at reset found the account still limited (A4). "stopped": gave up. */
  variant?: "paused" | "postponed" | "stopped";
};

/** "18:00 · 用量已重置，自动继续": the only thing between the paused reply and the continued one. */
export type LimitDividerItem = {
  kind: "limit_divider";
  id: string;
  at: number;
  /** Instead of the reset text: "已换到 dev-vm · Codex，接着做" after 换个运行时. */
  text?: string;
};

/** A real failure (model service 500), drawn red, for contrast with the amber limit rows. */
export type RunFailureItem = { kind: "run_failure"; id: string; at: number; text: string; retried?: boolean };

/** C5: paused subtasks of one (machine, account, window) group, merged into one card. Built by the
 * store from the timeline (./limitStore), never sent by a source. */
export type LimitGroupItem = { kind: "limit_group"; id: string; key: string; members: string[] };

export type LimitTimelineItem = LimitNoticeItem | LimitDividerItem | RunFailureItem | LimitGroupItem;

/** A grouped timeline row also represents the underlying searchable subtask records. */
export function matchesTimelineItem(item: TimelineItem, id: string | undefined): boolean {
  return id !== undefined && (item.id === id ||
    ((item.kind === "limit_group" || item.kind === "worklog" || item.kind === "subagent_group" || item.kind === "warning_group") && !!item.members?.includes(id)) ||
    (item.kind === "subagent_group" && item.receipts.includes(id)));
}

// ---------------------------------------------------------------------------------------------
// Rules from the board

/** A1 shows at this share used. */
/** Below this share left, a limit counts as low. */

export const NEAR_LIMIT = 0.9;
/** Auto-continue gives up after this many postponements (A4 → A2). */
export const MAX_POSTPONES = 3;
/** Resets further away than this make 改派到… the primary action (C3), and are not auto-continued. */
export const LONG_RESET_MS = 12 * 60 * 60 * 1000;
/** `resumeAt = resetAt + jitter(0–90 s)`. */
export const RESUME_JITTER_MS = 90_000;
/** Metered accounts (no window) sort as if half their quota were left in the reassign picker. */
const METERED_RANK = 0.5;

// ---------------------------------------------------------------------------------------------
// Settings (Settings → Chat → 达到用量上限时, D3)

export type LimitSettings = {
  /** "ask": show the strip, do nothing. "auto": continue at reset when it is within 12 hours. */
  onLimit: "ask" | "auto";
  /** 子任务也照此处理. */
  subtasks: boolean;
  /** 用量到 90% 时提醒 (A1). */
  remind: boolean;
};

export const DEFAULT_LIMIT_SETTINGS: LimitSettings = { onLimit: "ask", subtasks: true, remind: false };
export const LIMIT_SETTINGS_KEY = "bosun.settings.chat.usageLimit";

/** Reads stored settings; anything unknown falls back to the default. */
export function parseLimitSettings(raw: string | null): LimitSettings {
  if (!raw) return { ...DEFAULT_LIMIT_SETTINGS };
  try {
    const v = JSON.parse(raw) as Partial<LimitSettings>;
    return {
      onLimit: v.onLimit === "auto" ? "auto" : "ask",
      subtasks: typeof v.subtasks === "boolean" ? v.subtasks : DEFAULT_LIMIT_SETTINGS.subtasks,
      remind: typeof v.remind === "boolean" ? v.remind : DEFAULT_LIMIT_SETTINGS.remind,
    };
  } catch {
    return { ...DEFAULT_LIMIT_SETTINGS };
  }
}

// ---------------------------------------------------------------------------------------------
// Words

// The clock and the reset wording live in ./reset-time (one formatter for every surface); re-exported for the callers here.
export { clockText, resetText };

export { untilText } from "./limitReset";

export const runtimeShort: (r: Runtime | string) => string = withoutCodeSuffix;

/** "会话（5 小时）", "每周", "主窗口"; DSH and unknown windows: "用量". */
export function windowLabel(w: Pick<AccountWindow, "window" | "lengthMin" | "model"> | LimitWindow): string {
  const kind = typeof w === "string" ? w : w.window;
  const len = typeof w === "string" ? 0 : w.lengthMin;
  const label = kind === "five_hour" || len === 300 ? "会话（5 小时）" :
    kind === "weekly" || len === 10080 ? "每周" : kind === "primary" ? "主窗口" : kind === "secondary" ? "次窗口" : "用量";
  return typeof w !== "string" && w.model ? `${label} · ${w.model}` : label;
}

/** "5 小时窗口", "每周上限": how the strip and notice name a window. */
export function windowShort(w: LimitWindow): string {
  return w === "five_hour" ? "5 小时窗口" : w === "weekly" ? "每周" : w === "primary" ? "主窗口" : w === "secondary" ? "次窗口" : "";
}

export const pct = (share: number) => `${Math.round(share * 100)}%`;

// ---------------------------------------------------------------------------------------------
// View models

export function accountOf(accounts: AccountSnapshot[], id: string): AccountSnapshot | null {
  return accounts.find((a) => a.account === id) ?? null;
}

/** Share left before the tightest window runs out; null for metered accounts. */
export function remaining(a: AccountSnapshot): number | null {
  if (a.billing === "metered") return null;
  if (a.limited) return 0;
  return a.windows.reduce((min, w) => Math.min(min, 1 - w.used), 1);
}

/** The window an account is closest to running out of (A1), if it passed `NEAR_LIMIT`. */
export function nearWindow(a: AccountSnapshot): AccountWindow | null {
  if (a.limited || a.billing === "metered") return null;
  const w = [...a.windows].sort((x, y) => y.used - x.used)[0];
  return w && w.used >= NEAR_LIMIT && w.used < 1 ? w : null;
}

/** Where the pace line sits: what would be left now if the window were used evenly. */
export function paceShare(w: AccountWindow, now: number): number | null {
  if (w.resetAt === null || !w.lengthMin) return null;
  return Math.min(1, Math.max(0, (w.resetAt - now) / (w.lengthMin * 60_000)));
}

export type StripState =
  | { kind: "near"; key: string; account: AccountSnapshot; window: AccountWindow }
  | { kind: "limited"; limit: ThreadLimit; account: AccountSnapshot | null }
  | { kind: "scheduled"; limit: ThreadLimit; account: AccountSnapshot | null }
  | { kind: "postponed"; limit: ThreadLimit; account: AccountSnapshot | null }
  /** The reset passed and nothing was scheduled: the run waits for 继续. */
  | { kind: "ready"; limit: ThreadLimit; account: AccountSnapshot | null };

/** The thread's one strip on the composer (A1–A4), or none. A thread's own limit wins over A1;
 * A1 shows only with the 90 % reminder on and until dismissed for that window. */
export function stripState(input: {
  limit: ThreadLimit | null;
  account: AccountSnapshot | null;
  settings: LimitSettings;
  dismissed: ReadonlySet<string>;
  now: number;
}): StripState | null {
  const { limit, account } = input;
  if (limit) {
    if (!limit.autoResume && !limit.stopped && limit.resetAt !== null && limit.resetAt <= input.now && !account?.limited) return { kind: "ready", limit, account };
    if (limit.autoResume && !limit.stopped) return { kind: limit.attempts > 0 ? "postponed" : "scheduled", limit, account };
    return { kind: "limited", limit, account };
  }
  if (!account || !input.settings.remind) return null;
  const w = nearWindow(account);
  if (!w) return null;
  const key = `${account.account}:${w.window}:${w.resetAt ?? ""}`;
  return input.dismissed.has(key) ? null : { kind: "near", key, account, window: w };
}

/** While the thread's own run is limited, sends queue (#116 §5); A1 does not gate. */
export const gates = (s: StripState | null) => !!s && s.kind !== "near" && s.kind !== "ready";

export type AttemptLook = "paused" | "scheduled" | "long" | "ready";

/** C1 paused, C2 scheduled, C3 a reset more than 12 hours away (改派到… first), or ready: the
 * reset passed and the attempt can continue. */
export function attemptLook(p: AttemptPause, now: number): AttemptLook {
  if (p.autoResume) return "scheduled";
  if (p.resetAt !== null && p.resetAt <= now) return "ready";
  if (p.resetAt === null || p.resetAt - now > LONG_RESET_MS) return "long";
  return "paused";
}

/** C5 groups paused attempts by (machine, account, window): only the same group merges. */
export const groupKey = (machineId: string, p: AttemptPause) => `${machineId}|${p.account}|${p.window}`;

export type ReassignChoice = { machineId: MachineId; account: string };

export type PickerOption = {
  key: string;
  machineId: MachineId;
  machine: string;
  online: boolean;
  account: AccountSnapshot;
  /** "MacBook Pro · Codex", "dev-vm · DSH · DeepSeek", "Mac mini · Claude · 账号 2". */
  title: string;
  /** Share left, null for metered. */
  left: number | null;
  /** Why it cannot be picked ("已达上限 · 18:00"), or null. */
  disabled: string | null;
  /** "剩 64%", "按量计费 · 今天 ¥3.20". */
  detail: string;
};

/** C6: every (machine, account) the snapshot knows, by share left; limited ones stay in the list,
 * disabled, saying why. Metered accounts rank as if half were left. */
export function pickerOptions(
  accounts: AccountSnapshot[],
  machines: { id: MachineId; name: string; online: boolean }[],
  now: number,
): PickerOption[] {
  const sameRuntime = (a: AccountSnapshot) => accounts.filter((x) => x.runtime === a.runtime).length > 1;
  const out: PickerOption[] = [];
  for (const a of accounts) {
    for (const machineId of a.machines) {
      const m = machines.find((x) => x.id === machineId);
      const name = machineName(m, machineId);
      const left = remaining(a);
      const title = [name, runtimeShort(a.runtime), runtimeByLabel(a.runtime)?.usage.accountName ?? (sameRuntime(a) ? a.label : null)]
        .filter(Boolean)
        .join(" · ");
      out.push({
        key: `${machineId}|${a.account}`,
        machineId,
        machine: name,
        online: m?.online ?? false,
        account: a,
        title,
        left,
        disabled: a.limited ? `已达上限 · ${resetText(a.limited.displayResetAt ?? a.limited.resetAt, now)}` : null,
        detail: left === null ? `按量计费${a.spentToday ? ` · 今天 ${a.spentToday}` : ""}` : `剩 ${pct(left)}`,
      });
    }
  }
  const rank = (o: PickerOption) => (o.disabled ? -1 : (o.left ?? METERED_RANK));
  return out.sort((x, y) => rank(y) - rank(x) || Number(y.online) - Number(x.online) || x.title.localeCompare(y.title));
}

/** "等待 8 个子任务 · 3 个运行中 · 5 个因用量暂停": the waiting footer, paused counted apart. */
export function waitingText(states: string[]): { total: number; running: number; paused: number } {
  const live = states.filter((s) => s === "running" || s === "paused" || s === "waiting_approval" || s === "waiting_input" || s === "not_started" || s === "sending");
  return { total: live.length, running: live.filter((s) => s === "running").length, paused: live.filter((s) => s === "paused").length };
}
