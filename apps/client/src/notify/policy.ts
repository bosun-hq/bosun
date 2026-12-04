// When to notify and what to say (BOS-408). Pure: signals come in, notifications to show or
// close go out through callbacks, so the rules are tested without a platform.
//
// Rules:
// - Off, or the thread is muted: nothing.
// - The thread is open and the app is in front: nothing (the user is looking at it).
// - Signals are held for a short window and merged by key: one notification per thread, one for a
//   usage-limit pause and one per reset. A later signal for a key still showing replaces that notification with a merged one.
// - Opening the thread takes its notification away.
// - Content: with "通知中显示内容" on, the thread title and the machine; off, only fixed
//   wording ("1 个任务等你批准"), with no title, machine, runtime or account.
import { isOpaqueId } from "../data/threadTitle";
import type { ThreadId } from "../data/types";
import { type DeepLink, formatLink, threadLink } from "./deeplink";

export type NotifyKind =
  | "approval"
  | "question"
  | "secret"
  | "subtask_done"
  | "subtask_failed"
  | "limit_paused"
  | "auto_resumed"
  | "auto_resume_stopped";

/** Something that may deserve a notification. */
export type Signal = {
  kind: NotifyKind;
  threadId: ThreadId;
  /** The item a press opens the thread at. */
  itemId?: string;
  /** The thread's title (shown only with `showContent`). */
  title?: string;
  /** "dev-vm · Codex", a subtask's title (shown only with `showContent`). */
  subject?: string;
  /** Usage limits: when the window resets ("18:00"). */
  resetAt?: string;
};

export type NotifySettings = {
  enabled: boolean;
  /** 通知中显示内容: thread titles and machines in notifications. */
  showContent: boolean;
  /** Explicit opt-in to Android 16's promoted Live Updates. */
  liveProgress?: boolean;
  muted: ThreadId[];
};

export type Focus = { threadId: ThreadId | null; active: boolean };

export type Notification = {
  /** Unique per key and link; what the platform replaces and reports on a press. */
  id: string;
  key: string;
  title: string;
  body: string;
  link: DeepLink;
  /** How many signals it stands for. */
  count: number;
};

export type Verdict = "disabled" | "muted" | "focused" | "queued" | "duplicate";

export type PolicyOptions = {
  settings: () => NotifySettings;
  focus: () => Focus;
  /** Shows `n`, closing `replaces` (the key's notification still showing) first. */
  show: (n: Notification, replaces: string | null) => void;
  close: (id: string, key: string) => void;
  /** Signals wait this long for more before they go out (1500 ms); each new one restarts it… */
  windowMs?: number;
  /** …but never past this after the first (5000 ms). */
  maxDelayMs?: number;
  /** A shown notification merges later signals of its key for this long (30 min for threads; a
   * usage reset's threads resume within 90 s of each other). */
  mergeMs?: number;
  limitMergeMs?: number;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
};

const WAITING = new Set<NotifyKind>(["approval", "question", "secret"]);
const LIMIT_KEYS: Partial<Record<NotifyKind, string>> = {
  limit_paused: "limit:paused",
  auto_resumed: "limit:resumed",
  auto_resume_stopped: "limit:stopped",
};

export function keyOf(s: Signal): string {
  const limit = LIMIT_KEYS[s.kind];
  return limit ? (s.resetAt ? `${limit}:${s.resetAt}` : limit) : `thread:${s.threadId}`;
}

type Shown = { notification: Notification; signals: Signal[]; at: number };

export class NotificationPolicy {
  private pending = new Map<string, Signal[]>();
  private shown = new Map<string, Shown>();
  private timer: unknown = null;
  private firstAt = 0;
  private readonly o: Required<Omit<PolicyOptions, "setTimer" | "clearTimer">> & Pick<PolicyOptions, "setTimer" | "clearTimer">;

  constructor(options: PolicyOptions) {
    this.o = { windowMs: 1500, maxDelayMs: 5000, mergeMs: 30 * 60_000, limitMergeMs: 90_000, now: () => Date.now(), ...options };
  }

  /** Takes a signal; says what happened to it. */
  offer(s: Signal): Verdict {
    const why = this.blocked(s);
    if (why) return why;
    const key = keyOf(s);
    const list = this.pending.get(key) ?? [];
    const same = (x: Signal) => x.kind === s.kind && x.threadId === s.threadId && x.itemId === s.itemId;
    if ((s.itemId || LIMIT_KEYS[s.kind]) && (list.some(same) || this.recent(key)?.signals.some(same))) return "duplicate";
    this.pending.set(key, [...list, s]);
    this.arm();
    return "queued";
  }

  /** Sends what is waiting now (the window ran out, or a test wants it). */
  flush(): void {
    this.disarm();
    const now = this.o.now();
    for (const [key, list] of this.pending) {
      // Mute, focus or the setting may have changed while the signals waited.
      const live = list.filter((s) => !this.blocked(s));
      if (live.length === 0) continue;
      const previous = this.recent(key, now);
      const signals = previous?.signals.filter((s) => !this.blocked(s)) ?? [];
      this.show(key, [...signals, ...live], key.startsWith("limit:") && previous ? previous.at : now);
    }
    this.pending.clear();
  }

  /** The user opened `threadId` (or brought the app to the front on it): drop what waits for it
   * and close its notification. */
  acknowledge(threadId: ThreadId): void {
    this.retract((s) => s.threadId === threadId);
  }

  /** Removes a resolved request before it can notify or inflate a later notification. */
  updateWaiting(threadId: ThreadId, itemId: string, kind?: NotifyKind): void {
    this.retract((s) => s.threadId === threadId && s.itemId === itemId && WAITING.has(s.kind) && s.kind !== kind);
  }

  updateLimit(next: Signal): void {
    this.retract((s) => s.threadId === next.threadId && LIMIT_KEYS[s.kind] !== undefined && keyOf(s) !== keyOf(next));
  }

  /** Removes only the affected signals, including from a multi-thread usage notification. */
  retract(predicate: (signal: Signal) => boolean): void {
    for (const [key, shown] of this.shown) {
      const keep = shown.signals.filter((s) => !predicate(s));
      if (keep.length === shown.signals.length) continue;
      if (keep.length) this.show(key, keep, shown.at);
      else this.close(key, shown);
    }
    for (const [key, list] of this.pending) {
      const keep = list.filter((s) => !predicate(s));
      if (keep.length) this.pending.set(key, keep);
      else this.pending.delete(key);
    }
    if (!this.pending.size) this.disarm();
  }

  refreshContent(): void {
    for (const [key, shown] of this.shown) this.show(key, shown.signals, shown.at);
  }

  dismiss(id: string): void {
    for (const [key, shown] of this.shown) {
      if (shown.notification.id === id) this.close(key, shown);
    }
  }

  cancelPending(): void {
    this.pending.clear();
    this.disarm();
  }

  isShowing(notification: Notification): boolean {
    return this.shown.get(notification.key)?.notification === notification;
  }

  /** Ids of the notifications showing, by key (tests and the in-app layer). */
  showing(): Record<string, string> {
    return Object.fromEntries([...this.shown].map(([k, v]) => [k, v.notification.id]));
  }

  private recent(key: string, now = this.o.now()): Shown | undefined {
    const current = this.shown.get(key);
    const merge = key.startsWith("limit:") ? this.o.limitMergeMs : this.o.mergeMs;
    return current && now - current.at <= merge ? current : undefined;
  }

  private show(key: string, signals: Signal[], at: number): void {
    const previous = this.shown.get(key)?.notification.id ?? null;
    const notification = compose(key, signals, this.o.settings().showContent);
    this.shown.set(key, { notification, signals, at });
    this.o.show(notification, previous);
  }

  private close(key: string, shown: Shown): void {
    this.shown.delete(key);
    this.o.close(shown.notification.id, key);
  }

  private blocked(s: Signal): Verdict | null {
    const settings = this.o.settings();
    if (!settings.enabled) return "disabled";
    if (settings.muted.includes(s.threadId)) return "muted";
    const f = this.o.focus();
    if (f.active && f.threadId === s.threadId) return "focused";
    return null;
  }

  private arm(): void {
    const now = this.o.now();
    if (this.timer === null) this.firstAt = now;
    this.disarm();
    const wait = Math.max(0, Math.min(this.o.windowMs, this.firstAt + this.o.maxDelayMs - now));
    const set = this.o.setTimer ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
    this.timer = set(() => {
      this.timer = null;
      this.flush();
    }, wait);
  }

  private disarm(): void {
    if (this.timer === null) return;
    const clear = this.o.clearTimer ?? ((h: unknown) => clearTimeout(h as number));
    clear(this.timer);
    this.timer = null;
  }
}

// Wording

const FIXED_ONE: Record<NotifyKind, string> = {
  approval: "1 个任务等你批准",
  question: "1 个问题等你回答",
  secret: "1 个凭据请求等你处理",
  subtask_done: "1 个子任务已完成",
  subtask_failed: "1 个子任务失败",
  limit_paused: "一个线程因用量上限暂停",
  auto_resumed: "用量已重置，1 个线程已自动继续",
  auto_resume_stopped: "自动继续已停止",
};

function counts(signals: Signal[]): string {
  const waiting = signals.filter((s) => WAITING.has(s.kind)).length;
  const done = signals.filter((s) => s.kind === "subtask_done").length;
  const failed = signals.filter((s) => s.kind === "subtask_failed").length;
  const parts: string[] = [];
  if (waiting) parts.push(`${waiting} 件事等你处理`);
  if (failed) parts.push(`${failed} 个子任务失败`);
  if (done) parts.push(`${done} 个子任务已完成`);
  return parts.join("，");
}

/** The last gate before text reaches the screen: a source names machines and projects (SignalTracker), and whatever generated id
 * still slipped through (`dev_…`, `thr_…`, `acc_…`, `itm_…`, `tsk_…`, a UUID) is dropped here. A `prj_` id is a slug that cannot be told
 * from a project's name, so projects are named before this point (`targetPlace`), never filtered here. */
const withoutIds = (text: string | undefined) => (text ?? "").split(" · ").filter(part => part.trim() && !isOpaqueId(part)).join(" · ");

function detailed(signal: Signal): string {
  const s = { ...signal, subject: withoutIds(signal.subject) };
  const subject = s.subject ? `${s.subject} ` : "";
  switch (s.kind) {
    case "approval":
      return `${subject}等你批准`;
    case "question":
      return `${subject}有问题等你回答`;
    case "secret":
      return `${subject}需要一个凭据`;
    case "subtask_done":
      return s.subject ? `子任务完成：${s.subject}` : "子任务已完成";
    case "subtask_failed":
      return s.subject ? `子任务失败：${s.subject}` : "子任务失败";
    case "limit_paused":
      return s.resetAt ? `因用量上限暂停 · ${s.resetAt} 重置` : "因用量上限暂停";
    case "auto_resumed":
      return "用量已重置，已自动继续";
    case "auto_resume_stopped":
      return "自动继续已停止";
  }
}

function limitText(kind: NotifyKind, threads: number): string {
  if (kind === "limit_paused") return threads === 1 ? FIXED_ONE.limit_paused : `${threads} 个线程因用量上限暂停`;
  if (kind === "auto_resumed") return `用量已重置，${threads} 个线程已自动继续`;
  return threads === 1 ? FIXED_ONE.auto_resume_stopped : `${threads} 个线程的自动继续已停止`;
}

/** The notification for `signals` of one key (oldest first). */
export function compose(key: string, signals: Signal[], showContent: boolean): Notification {
  const last = signals[signals.length - 1]!;
  const threads = [...new Set(signals.map((s) => s.threadId))];
  let title = "Bosun";
  let body: string;
  let link: DeepLink;
  if (key.startsWith("limit:")) {
    link = threads.length === 1 ? threadLink(last.threadId) : { kind: "usage" };
    if (showContent && threads.length === 1) {
      title = last.title || "Bosun";
      body = detailed(last);
    } else {
      body = limitText(last.kind, threads.length);
    }
  } else {
    link = threadLink(last.threadId, last.itemId);
    if (showContent) title = last.title || "Bosun";
    if (signals.length === 1) body = showContent ? detailed(last) : FIXED_ONE[last.kind];
    else body = counts(signals);
  }
  return { id: `${formatLink(link)}#${key}`, key, title, body, link, count: signals.length };
}
