// Usage limits (#116) at the store level, on the fake source and its fake clock:
//   nsh test Limits.test.ts
import { expect, test } from "nsh/test";
import { Storage } from "nsh";
import { FakeDataSource } from "./testing/fixtures/fake";
import { LIMIT_SETTINGS_KEY, type LimitSnapshot, type LimitSource, parseLimitSettings, resetText, type ResumeTarget, untilText } from "./src/data/limits";
import { createLimitStore } from "./src/limitStore";
import { quotaStaleText } from "./src/data/status";
import { limitClockStart, limitTimes } from "./testing/fixtures/limitFixtures";
import type { SubtaskItem } from "./src/data/types";
import { createStore, type Store } from "./src/store";

const until = async (cond: () => boolean, ms = 5_000) => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("condition not met in time");
    await new Promise((r) => setTimeout(r, 10));
  }
};

const START = limitClockStart();
const T = limitTimes(START);
const MIN = 60_000;

const start = async (thread: string) => {
  const source = new FakeDataSource({ connectDelayMs: 0, tokensPerSecond: 400, limits: { start: START } });
  const store = createStore(source);
  await store.load();
  await store.select(thread);
  return { source, store };
};

const subtask = (s: Store, id: string) => s.items().find((i): i is SubtaskItem => i.kind === "subtask" && i.id === id)!;
const userTexts = (s: Store) => s.items().flatMap((i) => (i.kind === "user" ? [i.md] : []));
const kinds = (s: Store) => s.items().map((i) => i.kind);
/** Moves the fake clock to `at` (plus the jitter). */
const moveTo = (source: FakeDataSource, at: number) => source.limits.advance(at - source.limits.now() + 60_000);

test("words: reset times and countdowns", () => {
  expect(resetText(T.today18, START)).toBe("18:00");
  expect(resetText(T.friday18, START)).toBe("周五 18:00");
  expect(resetText(T.thursday08, START)).toBe("明天 08:00");
  expect(resetText(null, START)).toBe("重置时间未知");
  expect(untilText(T.today18 - START)).toBe("1 小时 20 分钟后");
  expect(untilText(T.friday18 - START)).toBe("2 天 1 小时后");
});

test("A2: a limited thread queues every send, and the send button gates", async () => {
  const { store: s } = await start("t-lim-sign");
  expect(s.limits.strip()?.kind).toBe("limited");
  expect(s.limits.gated()).toBe(true);
  const before = s.items().length;
  await s.submit("顺便把 L94 的日志级别也看下");
  await s.queueOrSend("跑完测试再提交");
  expect(s.queued().map((q) => q.text)).toEqual(["顺便把 L94 的日志级别也看下", "跑完测试再提交"]);
  expect(s.items().length).toBe(before); // nothing went to the runtime
  expect(s.generating()).toBe(false);
});

test("A3 → reset: the fixed continue first, then the queued messages in order", async () => {
  const { source, store: s } = await start("t-lim-sign");
  await s.submit("顺便把 L94 的日志级别也看下");
  await s.submit("跑完测试再提交");
  await s.limits.resume("t-lim-sign", { run: "run-sign-3" }, true);
  expect(s.limits.strip()?.kind).toBe("scheduled");
  expect(s.limits.gated()).toBe(true);
  // 现在重试 before the reset: still limited, nothing changes.
  expect(await s.limits.retryNow("t-lim-sign", { run: "run-sign-3" })).toBe(false);
  expect(s.limits.retryNote()?.text).toBe("仍未重置，18:00 再试");

  moveTo(source, T.today18);
  expect(s.limits.strip()).toBeNull();
  expect(kinds(s)).toContain("limit_divider");
  // The continue reply streams first; the queue goes out after it, in order.
  await until(() => userTexts(s).includes("跑完测试再提交"), 10_000);
  const texts = s.items().flatMap((i) => (i.kind === "user" || i.kind === "assistant" ? [i.md] : []));
  const cont = texts.findIndex((t) => t.startsWith("继续。复现用例已加在"));
  expect(cont).toBeGreaterThan(-1);
  expect(texts.indexOf("顺便把 L94 的日志级别也看下")).toBeGreaterThan(cont);
  expect(texts.indexOf("跑完测试再提交")).toBeGreaterThan(texts.indexOf("顺便把 L94 的日志级别也看下"));
});

test("A4: still limited at reset postpones, at most 3 times, then stops (back to A2)", async () => {
  const { source, store: s } = await start("t-lim-sign");
  await s.limits.resume("t-lim-sign", { run: "run-sign-3" }, true);
  // The weekly window runs out behind the 5-hour one.
  source.limits.exhaust("cl-2", "weekly", T.friday18);
  moveTo(source, T.today18);
  expect(s.limits.strip()?.kind).toBe("postponed");
  const lim = s.limits.threadLimit("t-lim-sign")!;
  expect(lim).toMatchObject({ window: "weekly", resetAt: T.friday18, attempts: 1, autoResume: true });
  expect(s.items().some((i) => i.kind === "limit_notice" && i.variant === "postponed")).toBe(true);
  // Each time the probe comes, the weekly window has run out again (two hours later).
  for (let n = 2; n <= 4; n++) {
    const due = s.limits.threadLimit("t-lim-sign")!.resetAt!;
    source.limits.exhaust("cl-2", "weekly", due + 120 * MIN);
    moveTo(source, due);
    expect(s.limits.threadLimit("t-lim-sign")!.attempts).toBe(n);
  }
  const stopped = s.limits.threadLimit("t-lim-sign")!;
  expect(stopped.stopped).toBe(true);
  expect(stopped.autoResume).toBe(false);
  expect(s.limits.strip()?.kind).toBe("limited");
  expect(s.items().some((i) => i.kind === "limit_notice" && i.variant === "stopped")).toBe(true);
  // 取消自动继续 on A4 goes back to A2 as well.
  await s.limits.resume("t-lim-sign", { run: "run-sign-3" }, true);
  await s.limits.resume("t-lim-sign", { run: "run-sign-3" }, false);
  expect(s.limits.strip()?.kind).toBe("limited");
});

test("C5: paused subtasks of one account and window merge; the bulk action signs one command per attempt", async () => {
  const { source, store: s } = await start("t-lim-multi");
  const group = s.limits.timeline().find((i) => i.kind === "limit_group");
  expect(group && group.kind === "limit_group" ? group.members : []).toEqual(["m-st4", "m-st5", "m-st6", "m-st7"]);
  // m-st8 is on another account and window: its own card (C3).
  expect(s.limits.timeline().some((i) => i.id === "m-st8")).toBe(true);
  expect(s.limits.attemptLook(s.limits.attempt("m-st8")!)).toBe("long");

  const sent: ResumeTarget[] = [];
  const real = source.limits.limitResume.bind(source.limits);
  source.limits.limitResume = (thread, target, enabled) => {
    sent.push(target);
    return real(thread, target, enabled);
  };
  await s.limits.resumeAll("t-lim-multi", ["m-st4", "m-st5", "m-st6", "m-st7", "m-st4"]);
  expect(sent).toEqual([{ attempt: "m-st4" }, { attempt: "m-st5" }, { attempt: "m-st6" }, { attempt: "m-st7" }]);
  for (const id of ["m-st4", "m-st5", "m-st6", "m-st7"]) expect(s.limits.attempt(id)?.autoResume).toBe(true);
  expect(s.limits.attempt("m-st8")?.autoResume).toBe(false);

  moveTo(source, T.today18);
  for (const id of ["m-st4", "m-st5", "m-st6", "m-st7"]) expect(subtask(s, id).state).toBe("running");
  expect(s.limits.timeline().some((i) => i.kind === "limit_group")).toBe(false);
  expect(subtask(s, "m-st8").state).toBe("paused");
});

test("C6: the picker sorts by what is left and keeps limited accounts, disabled", async () => {
  const { source, store: s } = await start("t-lim-multi");
  const opts = s.limits.pickerOptions();
  expect(opts.map((o) => [o.title, o.detail, o.disabled])).toEqual([
    ["dev-vm · Codex", "剩 64%", null],
    ["MacBook Pro · Codex", "剩 64%", null],
    ["dev-vm · DSH · DeepSeek", "按量计费 · 今天 ¥3.20", null],
    ["Mac mini · Claude · 账号 1", "剩 7%", null],
    ["Mac mini · Claude · 账号 2", "剩 0%", "已达上限 · 18:00"],
    ["dev-vm · Claude · 账号 3", "剩 0%", "已达上限 · 周五 18:00"],
  ]);
  const sent: string[] = [];
  const reassign = source.limits.reassign.bind(source.limits);
  source.limits.reassign = (thread, target, to, carry) => {
    sent.push(to.account);
    return reassign(thread, target, to, carry);
  };
  // A limited account cannot be picked, even when asked for.
  s.limits.openPicker({ thread: "t-lim-multi", targets: [{ attempt: "m-st8" }], anchor: "t" });
  await s.limits.reassign({ machineId: "mac-mini", account: "cl-2" });
  await s.limits.reassign({ machineId: "mac-mini", account: "cx-1" });
  expect(sent).toEqual([]);
  expect(s.limits.picker()).not.toBeNull();
  expect(subtask(s, "m-st8").state).toBe("paused");
  // An open one starts a new attempt there.
  s.limits.openPicker({ thread: "t-lim-multi", targets: [{ attempt: "m-st8" }], anchor: "t" });
  await s.limits.reassign({ machineId: "dev-vm", account: "cx-1" });
  expect(sent).toEqual(["cx-1"]);
  expect(subtask(s, "m-st8")).toMatchObject({ state: "running", target: "dev-vm · Codex · ~/src/bosun" });
  expect(s.limits.attempt("m-st8")).toBeNull();
  expect(s.limits.picker()).toBeNull();
});

test("换个运行时: the thread continues on the picked account", async () => {
  const { store: s } = await start("t-lim-sign");
  s.limits.openPicker({ thread: "t-lim-sign", targets: [{ run: "run-sign-3" }], anchor: "strip" });
  await s.limits.reassign({ machineId: "dev-vm", account: "cx-1" });
  expect(s.limits.strip()).toBeNull();
  expect(s.summary()?.location).toMatchObject({ machineId: "dev-vm", runtime: "Codex" });
  expect(s.items().some((i) => i.kind === "limit_divider" && i.text === "已换到 dev-vm · Codex，接着做")).toBe(true);
});

test("A1: near the limit only with the 90 % reminder, dismissable, never gating", async () => {
  const { store: s } = await start("t-pay");
  expect(s.limits.strip()).toBeNull();
  await s.limits.setSettings({ remind: true });
  const st = s.limits.strip();
  expect(st?.kind).toBe("near");
  expect(s.limits.gated()).toBe(false);
  if (st?.kind === "near") s.limits.dismiss(st.key);
  expect(s.limits.strip()).toBeNull();
  await s.limits.setSettings({ remind: false });
});

test("a thread on a limited account knows before it hits the limit, and sends after the reset", async () => {
  const { source, store: s } = await start("t-sign");
  source.limits.exhaust("cl-1", "five_hour", T.today19);
  expect(s.limits.strip()?.kind).toBe("limited");
  await s.submit("先排着");
  expect(s.queued().map((q) => q.text)).toEqual(["先排着"]);
  moveTo(source, T.today19);
  await until(() => userTexts(s).includes("先排着"));
  expect(s.queued()).toEqual([]);
});

test("the reset passed with nothing scheduled: 现在继续", async () => {
  const { source, store: s } = await start("t-lim-sign");
  moveTo(source, T.today18);
  expect(s.limits.strip()?.kind).toBe("ready");
  expect(s.limits.gated()).toBe(false);
  expect(s.limits.attemptLook(s.limits.attempt("lim-st1")!)).toBe("ready");
  expect(await s.limits.retryNow("t-lim-sign", { run: "run-sign-3" })).toBe(true);
  expect(s.limits.strip()).toBeNull();
  expect(await s.limits.retryNow("t-lim-sign", { attempt: "lim-st1" })).toBe(true);
  expect(subtask(s, "lim-st1").state).toBe("running");
});

test("settings: stored on the device, read back, and auto-continue schedules what resets within 12 hours", async () => {
  await Storage.removeItem(LIMIT_SETTINGS_KEY);
  const first = await start("t-lim-multi");
  await first.store.limits.settingsLoaded;
  expect(first.store.limits.settings()).toEqual({ onLimit: "ask", subtasks: true, remind: false });
  await first.store.limits.setSettings({ onLimit: "auto", remind: true });
  expect(parseLimitSettings(await Storage.getItem(LIMIT_SETTINGS_KEY))).toEqual({ onLimit: "auto", subtasks: true, remind: true });

  const again = await start("t-lim-multi");
  await again.store.limits.settingsLoaded;
  expect(again.store.limits.settings()).toEqual({ onLimit: "auto", subtasks: true, remind: true });
  // Auto mode: the thread and the attempts resetting at 18:00 are scheduled, the weekly one is not.
  await until(() => !!again.store.limits.threadLimit("t-lim-sign")?.autoResume);
  for (const id of ["m-st4", "m-st5", "m-st7", "lim-st1"]) expect(again.store.limits.attempt(id)?.autoResume).toBe(true);
  expect(again.store.limits.attempt("m-st8")?.autoResume).toBe(false);
  // Turned off by hand, it stays off.
  await again.store.limits.resume("t-lim-sign", { run: "run-sign-3" }, false);
  await new Promise((r) => setTimeout(r, 30));
  expect(again.store.limits.threadLimit("t-lim-sign")?.autoResume).toBe(false);

  await Storage.removeItem(LIMIT_SETTINGS_KEY);
  expect(parseLimitSettings("{nope")).toEqual({ onLimit: "ask", subtasks: true, remind: false });
});

test("an active turn finishing under an account limit leaves the FIFO intact and preserves child replies at reset", async () => {
  const { source, store: s } = await start("t-pay");
  const target = { subtaskId: "pay-st1", label: "回复子任务", runtime: "Codex" };
  await s.submit("当前回合");
  expect(s.generating()).toBe(true);
  s.replyTarget.set(target);
  await s.queueOrSend("留给子任务");
  source.limits.exhaust("cl-1", "five_hour", T.today19);
  s.replyTarget.set(target);
  await s.submit("再回复子任务");
  await s.submit("排队第一条");
  await source.steer("t-pay", "过期界面的插话", [
    { id: "queued-file", name: "queued.txt", bytes: 10, kind: "file", status: "encrypted" },
  ]);
  await until(() => !s.generating());
  expect(s.queued().map((q) => [q.text, q.replyTo?.subtaskId])).toEqual([
    ["留给子任务", "pay-st1"], ["再回复子任务", "pay-st1"],
    ["排队第一条", undefined], ["过期界面的插话", undefined],
  ]);
  expect(subtask(s, "pay-st1").replies ?? []).toEqual([]);
  expect(userTexts(s)).not.toContain("排队第一条");

  moveTo(source, T.today19);
  await until(() => userTexts(s).includes("过期界面的插话"));
  expect(subtask(s, "pay-st1").replies?.map((reply) => reply.text)).toEqual(["留给子任务", "再回复子任务"]);
  expect(userTexts(s)).not.toContain("留给子任务");
  expect(userTexts(s).indexOf("排队第一条")).toBeLessThan(userTexts(s).indexOf("过期界面的插话"));
  expect(s.queued()).toEqual([]);
});

test("an open account with a scheduled paused run holds the queue until the probe", async () => {
  const { source, store: s } = await start("t-lim-sign");
  await s.submit("重置前排队");
  await s.limits.resume("t-lim-sign", { run: "run-sign-3" }, true);
  source.limits.advance(T.today18 + 10_000 - source.limits.now());
  expect(s.limits.account("cl-2")?.limited).toBeNull();
  await source.sendMessage("t-lim-sign", "排到探测之后");
  expect(s.generating()).toBe(false);
  expect(s.queued().map((q) => q.text)).toEqual(["重置前排队", "排到探测之后"]);

  moveTo(source, T.today18);
  await until(() => userTexts(s).includes("排到探测之后"));
  const divider = s.items().findIndex((item) => item.kind === "limit_divider");
  const next = s.items()[divider + 1];
  expect(divider).toBeGreaterThan(-1);
  expect(next?.kind === "assistant" && next.md.startsWith("继续。")).toBe(true);
  expect(userTexts(s).slice(-2)).toEqual(["重置前排队", "排到探测之后"]);
});

test("a manual send on a ready run continues it before the earlier queue and the new message", async () => {
  const { source, store: s } = await start("t-lim-sign");
  await s.submit("此前排队");
  moveTo(source, T.today18);
  expect(s.limits.strip()?.kind).toBe("ready");
  await s.submit("现在发送");
  await until(() => userTexts(s).includes("现在发送"));
  const divider = s.items().findIndex((item) => item.kind === "limit_divider");
  const next = s.items()[divider + 1];
  expect(divider).toBeGreaterThan(-1);
  expect(next?.kind === "assistant" && next.md.startsWith("继续。")).toBe(true);
  expect(userTexts(s).slice(-2)).toEqual(["此前排队", "现在发送"]);
});

test("rolling a nonexhausted window refreshes the usage snapshot without freeing any account", async () => {
  const { source, store: s } = await start("t-sign");
  moveTo(source, T.today18);
  expect(s.limits.account("cx-1")?.windows[0]?.used).toBe(0.2);
  moveTo(source, T.today19);
  expect(s.limits.account("cx-1")?.windows[0]).toMatchObject({ used: 0, recovered: 0.2 });
});

test("a child reply whose upload finishes while limited keeps its destination and attachment in the queue", async () => {
  const { source, store: s } = await start("t-pay");
  s.replyTarget.set({ subtaskId: "pay-st1", label: "回复子任务", runtime: "Codex" });
  s.draft.set("给子任务的文件");
  await s.addAttachments([{ id: "limited-file", name: "example.txt", bytes: 10, kind: "file", status: "uploading" }]);
  await s.sendWhenUploaded("给子任务的文件", false);
  expect(s.waitingSend()).not.toBeNull();
  source.limits.exhaust("cl-1", "five_hour", T.today19);
  await until(() => s.waitingSend() === null);
  expect(s.queued()).toMatchObject([{ text: "给子任务的文件", replyTo: { subtaskId: "pay-st1" },
    attachments: [{ id: "limited-file", status: "encrypted" }] }]);
  expect(subtask(s, "pay-st1").replies ?? []).toEqual([]);

  moveTo(source, T.today19);
  expect(subtask(s, "pay-st1")).toMatchObject({ replies: [{ text: "给子任务的文件" }], replyAttachments: ["limited-file"] });
  expect(s.queued()).toEqual([]);
});

test("a steer held for its upload is not queued instead when a usage limit pauses its turn", async () => {
  const source = new FakeDataSource({ connectDelayMs: 0, tokensPerSecond: 20, limits: { start: START } });
  const s = createStore(source);
  await s.load();
  await s.select("t-sync");
  for (const a of s.attachments()) s.removeAttachment(a.id);
  await s.submit("先跑测试");
  await until(() => s.generating());
  s.draft.set("插一句");
  await s.addAttachments([{ id: "held-steer-file", name: "example.txt", bytes: 10, kind: "file", status: "uploading" }]);
  await s.sendWhenUploaded("插一句", false);
  expect(s.waitingSend()?.mode).toBe("steer");
  source.limits.exhaust("cx-1", "primary", T.today19);
  await until(() => s.waitingSend() === null);
  // The person decides again: nothing went into the queue or the turn, and the text and the file are still in the composer.
  expect(s.heldNotice()).toBe("要插话的那一轮已因用量上限暂停，消息没有发送");
  expect(s.queued()).toEqual([]);
  expect(userTexts(s)).not.toContain("插一句");
  expect(s.draft()).toBe("插一句");
  expect(s.attachments().map((a) => a.id)).toEqual(["held-steer-file"]);
  s.dispose();
});

test("the strip's observation wording: empty while a reading is fresh, the usual line once it is old or undated", () => {
  const now = limitClockStart();
  expect(quotaStaleText(now - 5 * 60_000, now)).toBe("");
  expect(quotaStaleText(now - 30 * 60_000, now)).toBe("");
  expect(quotaStaleText(now + 60_000, now)).toBe("");
  expect(quotaStaleText(now + 6 * 60_000, now)).toBe("更新于 16:46");
  expect(quotaStaleText(now - 31 * 60_000, now)).toBe("更新于 16:09");
  expect(quotaStaleText(undefined, now)).toBe("更新时间未知");
  expect(quotaStaleText(null, now)).toBe("更新时间未知");
});

/** A limit source whose cancel the writer refuses for the attempts in `refuse`. */
function refusingSource(refuse: Set<string>) {
  const calls: [string, string][] = [];
  const snapshot: LimitSnapshot = { accounts: [], threads: {}, attempts: {}, bindings: {} };
  const src: LimitSource = {
    now: () => START,
    canCancelAttempt: true,
    snapshot: () => snapshot,
    subscribe: () => () => {},
    limitResume: async () => {},
    retryNow: async () => false,
    reassign: async () => { throw new Error("unexpected reassign"); },
    cancelAttempt: async (thread, attempt) => {
      calls.push([thread, attempt]);
      if (refuse.has(attempt)) throw new Error(`refused ${attempt}`);
    },
  };
  const deps = { selectedId: () => "thr_1", threads: () => [], items: () => [], machines: () => [], connection: () => "connected" as const };
  return { limits: createLimitStore(src, deps), calls };
}

test("取消 on one paused card: a refusal stays on that attempt's row and a later success clears it", async () => {
  const refuse = new Set(["tsk_1"]);
  const { limits, calls } = refusingSource(refuse);
  try {
    await limits.cancel("thr_1", "tsk_1");
    expect(calls).toEqual([["thr_1", "tsk_1"]]);
    expect(limits.failures()).toEqual({ tsk_1: "refused tsk_1" });
    refuse.clear();
    await limits.cancel("thr_1", "tsk_1");
    expect(limits.failures()).toEqual({});
  } finally {
    limits.dispose();
  }
});

test("停止全部 signs one cancel per attempt; a later single cancel touches only its own row", async () => {
  const { limits, calls } = refusingSource(new Set(["tsk_2"]));
  try {
    await limits.cancelAll("thr_1", ["tsk_1", "tsk_2", "tsk_1"]);
    expect(calls).toEqual([["thr_1", "tsk_1"], ["thr_1", "tsk_2"]]);
    expect(limits.failures()).toEqual({ tsk_2: "refused tsk_2" });
    await limits.cancel("thr_1", "tsk_1");
    expect(limits.failures()).toEqual({ tsk_2: "refused tsk_2" });
  } finally {
    limits.dispose();
  }
});
