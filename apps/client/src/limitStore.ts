// UI state of usage limits (#116) over a `LimitSource`: the composer strip of the open thread, the
// queue gate, paused subtasks and their groups, the reassign picker and the "达到用量上限时"
// settings (stored on the device; there is no settings page yet).
import { batch, computed, effect, signal, Storage, untracked } from "nsh";
import {
  accountOf,
  attemptLook,
  type AttemptPause,
  gates,
  groupKey,
  LIMIT_SETTINGS_KEY,
  type LimitGroupItem,
  type LimitSettings,
  type LimitSnapshot,
  type LimitSource,
  LONG_RESET_MS,
  parseLimitSettings,
  pickerOptions,
  type ReassignChoice,
  type ResumeTarget,
  resetText,
  stripState,
  type ThreadLimit,
  DEFAULT_LIMIT_SETTINGS,
} from "./data/limits";
import { knownWindows, projectQuotaStatus } from "./data/status";
import type { UsageLimitSettingsSource } from "./data/usage-limit-settings";
import { usageQuota } from "./data/usage-quota";
import type { ConnectionState, Machine, SubtaskItem, ThreadId, ThreadSummary, TimelineItem } from "./data/types";
import type { DetailMode, UsageRange, UsageTab } from "./data/usageModel";
export type { UsageTab } from "./data/usageModel";

type Deps = {
  selectedId: () => ThreadId | null;
  threads: () => ThreadSummary[];
  items: () => TimelineItem[];
  machines: () => Machine[];
  usageMachines?: () => Machine[];
  connection: () => ConnectionState;
  accountSettings?: UsageLimitSettingsSource | undefined;
};

/** The reassign picker (C6): what it reassigns (one attempt, a group's attempts, or the thread's
 * run for 换个运行时) and which control opened it. */
export type PickerState = { thread: ThreadId; targets: ResumeTarget[]; anchor: string };

export type SidebarIndicator = { kind: "limit"; text: string; label: string } | { kind: "paused"; count: number; label: string } | null;

const targetKey = (thread: ThreadId, t: ResumeTarget) => `${thread}|${"run" in t ? `run:${t.run}` : `attempt:${t.attempt}`}`;

export function createLimitStore(src: LimitSource, deps: Deps) {
  const snap = signal<LimitSnapshot>(src.snapshot());
  const now = signal(src.now());
  const localSettings = signal<LimitSettings>({ ...DEFAULT_LIMIT_SETTINGS });
  const settingsError = signal(false);
  const verifiedSettings = computed(() => { deps.connection(); now(); return deps.accountSettings?.read(); });
  const settings = computed(() => ({ ...localSettings(), ...verifiedSettings() }));
  const accountControlsAvailable = () => deps.accountSettings ? !!verifiedSettings() : src.canReassign === true;
  /** A1 strips dismissed this session, by account, window and reset. */
  const dismissed = signal<ReadonlySet<string>>(new Set());
  /** Runs and attempts whose auto-continue the user turned off: auto mode leaves them alone. */
  const optedOut = new Set<string>();
  const picker = signal<PickerState | null>(null);
  /** 带上子会话摘要和已改文件 (C6). */
  const carry = signal(true);
  /** Notice rows whose 详情 is open, by item id. */
  const openNotices = signal<ReadonlySet<string>>(new Set());
  /** A short answer to 现在重试 when the quota is not back yet. */
  const retryNote = signal<{ key: string; text: string } | null>(null);
  /** Attempts whose signed command failed in a bulk action: the error shows on that row only. */
  const failures = signal<Readonly<Record<string, string>>>({});
  /** The usage page (#53): its tab, filters and chart or table. */
  const usageTab = signal<UsageTab>("cost");
  const usageMachine = signal<string | null>(null);
  const usageRuntime = signal<string | null>(null);
  const usageAccount = signal<string | null>(null);
  const usageRange = signal<UsageRange>("30d");
  const usageDetail = signal<DetailMode>("model");
  /** Bumped by the refresh button so the page re-reads what the machines last reported. */
  const usageStamp = signal(0);

  const unsubscribe = src.subscribe((s) =>
    batch(() => {
      snap.set(s);
      now.set(src.now());
    }),
  );
  // The strip's countdown and the 12-hour rule follow the clock.
  const timer = setInterval(() => now.set(src.now()), 30_000);

  // A change made before the stored settings arrive wins over them.
  let touched = false;
  const settingsLoaded = Storage.getItem(LIMIT_SETTINGS_KEY)
    .then((raw) => {
      if (!touched) localSettings.set(parseLimitSettings(raw));
    })
    .catch(() => {});

  const accounts = computed(() => snap().accounts);
  const account = (id: string | null | undefined) => (id ? accountOf(accounts(), id) : null);
  const boundAccount = (thread: ThreadId) => account(snap().bindings[thread]);

  /** The thread's `limit` record; for a thread that has none yet but whose account is limited, a
   * record of that limit (no run to resume), so it shows A2 before it hits the limit (#116 §6). */
  const threadLimit = (thread: ThreadId | null): ThreadLimit | null => {
    if (!thread) return null;
    const own = snap().threads[thread];
    if (own) return own;
    const a = boundAccount(thread);
    if (!a?.limited) return null;
    return { account: a.account, window: a.limited.window, resetAt: a.limited.resetAt, autoResume: false, resumeAt: null, attempts: 0, run: "", since: now() };
  };

  const strip = computed(() => {
    const id = deps.selectedId();
    if (!id) return null;
    const limit = threadLimit(id);
    const thread = deps.threads().find(row => row.id === id);
    const advisory = !limit && thread ? projectQuotaStatus(usageQuota((deps.usageMachines ?? deps.machines)(), deps.connection(), {
      machineId: thread.location.machineId, runtime: thread.location.runtime,
    }, now(), true))[0] : undefined;
    const blocked = advisory?.limited;
    // The hint keeps the conservative `resetAt` (null while any limited window has none): the strip offers no continue from
    // a reset that may not lift the block. Only its words use the earlier known reset (`displayResetAt`).
    const hint = blocked && advisory ? { account: advisory.account, window: blocked.window, resetAt: blocked.resetAt,
      ...(blocked.displayResetAt !== undefined && { displayResetAt: blocked.displayResetAt }), autoResume: false,
      resumeAt: null, attempts: 0, run: "", since: advisory.updatedAt ?? 0 } : null;
    return stripState({
      limit: limit ?? hint,
      account: limit ? account(limit.account) : boundAccount(id) ?? (advisory ? knownWindows(advisory) : null),
      settings: settings(),
      dismissed: dismissed(),
      now: now(),
    });
  });
  // Advisory machine quotas are scoped to the current login. Only a verified thread pause holds sends.
  const gated = computed(() => {
    const state = strip();
    if (!state || state.kind === "near") return false;
    if (state.limit.pauseId) return true;
    const id = deps.selectedId();
    return (state.limit.run !== "" || !!(id && boundAccount(id))) && gates(state);
  });

  const attempt = (id: string): AttemptPause | null => snap().attempts[id] ?? null;

  /** The selected thread's timeline with paused subtasks of one (machine, account, window) merged
   * into one group row (C5) where the first of them was. */
  const timeline = computed<TimelineItem[]>(() => {
    const items = deps.items();
    const attempts = snap().attempts;
    const keyOf = (i: TimelineItem) => {
      if (i.kind !== "subtask" || i.state !== "paused") return null;
      const a = attempts[i.id];
      return a ? groupKey(i.machineId, a) : null;
    };
    const members = new Map<string, string[]>();
    for (const i of items) {
      const k = keyOf(i);
      if (!k) continue;
      const group = members.get(k);
      if (group) group.push(i.id);
      else members.set(k, [i.id]);
    }
    const out: TimelineItem[] = [];
    const placed = new Set<string>();
    for (const i of items) {
      const k = keyOf(i);
      const group = k ? members.get(k)! : null;
      if (!k || !group || group.length < 2) {
        out.push(i);
        continue;
      }
      if (placed.has(k)) continue;
      placed.add(k);
      out.push({ kind: "limit_group", id: `group:${k}`, key: k, members: group } satisfies LimitGroupItem);
    }
    return out;
  });

  const subtaskItem = (id: string) => deps.items().find((i): i is SubtaskItem => i.kind === "subtask" && i.id === id) ?? null;

  /** D1: an amber gauge and the reset time for a thread that paused itself; "N 暂停" for one whose
   * subtasks paused. */
  const sidebarIndicator = (t: ThreadSummary): SidebarIndicator => {
    const lim = snap().threads[t.id];
    if (lim) {
      const when = resetText(lim.autoResume ? lim.resumeAt : lim.resetAt, now());
      return { kind: "limit", text: when, label: `因用量暂停，${when}${lim.autoResume ? "自动继续" : "重置"}` };
    }
    const n = t.subtasks.filter((s) => s.state === "paused").length;
    return n > 0 ? { kind: "paused", count: n, label: `${n} 个子任务因用量暂停` } : null;
  };

  /** 详情 of a notice: what else the same account paused, here and in other threads. */
  const affected = (thread: ThreadId, accountId: string) => {
    const attempts = Object.values(snap().attempts).filter((a) => a.account === accountId);
    const here = attempts.filter((a) => a.thread === thread).length;
    const otherThreads = new Set([
      ...attempts.filter((a) => a.thread !== thread).map((a) => a.thread),
      ...Object.entries(snap().threads)
        .filter(([id, l]) => id !== thread && l.account === accountId)
        .map(([id]) => id),
    ]);
    return { here, others: otherThreads.size };
  };

  const resume = async (thread: ThreadId, target: ResumeTarget, enabled: boolean) => {
    if (enabled) optedOut.delete(targetKey(thread, target));
    else optedOut.add(targetKey(thread, target));
    await src.limitResume(thread, target, enabled);
  };
  const reportResume = async (thread: ThreadId, target: ResumeTarget, enabled: boolean) => {
    const key = targetKey(thread, target);
    try {
      await resume(thread, target, enabled);
    } catch {
      retryNote.set({ key, text: "无法更新，当前暂停状态可能已经变更" });
    }
  };

  /** One signed command per attempt; a failure is kept on that attempt's row only. */
  const bulk = async (ids: string[], run: (id: string) => Promise<unknown>) => {
    const unique = new Set(ids);
    const failed: Record<string, string> = {};
    await Promise.all(
      [...unique].map(async (id) => {
        try {
          await run(id);
        } catch (e) {
          failed[id] = e instanceof Error ? e.message : String(e);
        }
      }),
    );
    failures.update((f) => {
      const next = { ...f };
      for (const id of unique) delete next[id];
      return { ...next, ...failed };
    });
  };

  // 重置后自动继续 as the default (D3): runs and attempts that hit a limit resetting within 12
  // hours get their limit_resume, unless the user turned it off for them.
  effect(() => {
    const st = settings();
    if (st.onLimit !== "auto") return;
    const s = snap();
    const t = now();
    untracked(() => {
      for (const [thread, l] of Object.entries(s.threads)) {
        const key = targetKey(thread, { run: l.run });
        if (l.pauseId || l.autoResume || l.stopped || l.resetAt === null || l.resetAt - t > LONG_RESET_MS || optedOut.has(key)) continue;
        optedOut.add(key); // once: the user can still turn it off
        void src.limitResume(thread, { run: l.run }, true).catch(() => {});
      }
      if (!st.subtasks) return;
      for (const a of Object.values(s.attempts)) {
        const key = targetKey(a.thread, { attempt: a.attempt });
        if (a.pauseId || a.autoResume || a.resetAt === null || a.resetAt - t > LONG_RESET_MS || optedOut.has(key)) continue;
        optedOut.add(key);
        void src.limitResume(a.thread, { attempt: a.attempt }, true).catch(() => {});
      }
    });
  });

  const options = computed(() => pickerOptions(accounts(), deps.machines(), now()));
  return {
    dispose: () => { unsubscribe(); clearInterval(timer); },
    source: src,
    snapshot: snap,
    now,
    accounts,
    account,
    boundAccount,
    threadLimit,
    strip,
    /** While limited, every send of the open thread queues. */
    gated,
    attempt,
    attemptLook: (a: AttemptPause) => attemptLook(a, now()),
    subtaskItem,
    timeline,
    sidebarIndicator,
    affected,
    failures,
    pickerOptions: options,
    picker,
    carry,
    openPicker: (state: PickerState) => picker.set(state),
    closePicker: () => picker.set(null),
    /** Reassigns what the picker was opened for to `to` (one command per attempt). */
    reassign: async (to: ReassignChoice) => {
      const p = picker();
      if (!src.canReassign || !p || !options().some((o) => o.machineId === to.machineId && o.account.account === to.account && !o.disabled)) return;
      picker.set(null);
      const keep = carry();
      await bulk(
        p.targets.map((t) => ("attempt" in t ? t.attempt : `run:${t.run}`)),
        (id) => src.reassign(p.thread, id.startsWith("run:") ? { run: id.slice(4) } : { attempt: id }, to, keep),
      );
    },
    resume: reportResume,
    /** 全部重置后继续: a limit_resume for every attempt of the group. */
    resumeAll: (thread: ThreadId, attempts: string[], enabled = true) => bulk(attempts, (id) => resume(thread, { attempt: id }, enabled)),
    cancel: (thread: ThreadId, attemptId: string) => bulk([attemptId], (id) => src.cancelAttempt(thread, id)),
    cancelAll: (thread: ThreadId, ids: string[]) => bulk(ids, (id) => src.cancelAttempt(thread, id)),
    retryNow: async (thread: ThreadId, target: ResumeTarget) => {
      const key = targetKey(thread, target);
      try {
        if (await src.retryNow(thread, target)) return true;
      } catch {
        retryNote.set({ key, text: "无法确认额度已重置" });
        return false;
      }
      const l = "run" in target ? threadLimit(thread) : attempt(target.attempt);
      retryNote.set({ key, text: `仍未重置${l?.resetAt ? `，${resetText(l.resetAt, now())} 再试` : ""}` });
      setTimeout(() => retryNote()?.key === key && retryNote.set(null), 4000);
      return false;
    },
    retryNote,
    targetKey,
    dismissed,
    dismiss: (key: string) => dismissed.update((d) => new Set([...d, key])),
    openNotices,
    toggleNotice: (id: string) =>
      openNotices.update((s) => {
        const next = new Set(s);
        if (!next.delete(id)) next.add(id);
        return next;
      }),
    usageTab,
    usageMachine,
    usageRuntime,
    usageAccount,
    usageRange,
    usageDetail,
    usageStamp,
    reload: () => batch(() => {
      snap.set(src.snapshot());
      now.set(src.now());
    }),
    refreshUsage: () => batch(() => {
      now.set(src.now());
      usageStamp.update(n => n + 1);
    }),
    settings,
    settingsError,
    accountControlsAvailable,
    /** Resolves once the stored settings are read. */
    settingsLoaded,
    setSettings: async ({ remind, ...accountPatch }: Partial<LimitSettings>) => {
      settingsError.set(false);
      try {
        if (remind !== undefined || !deps.accountSettings) {
          touched = true;
          const next = { ...localSettings(), ...(!deps.accountSettings && accountPatch), ...(remind !== undefined && { remind }) };
          localSettings.set(next);
          await Storage.setItem(LIMIT_SETTINGS_KEY, JSON.stringify(next));
        }
        if (deps.accountSettings && (accountPatch.onLimit !== undefined || accountPatch.subtasks !== undefined)) {
          await deps.accountSettings.update(accountPatch);
          now.set(src.now());
        }
      } catch { settingsError.set(true); }
    },
  };
}

export type LimitStore = ReturnType<typeof createLimitStore>;
