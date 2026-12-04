// Notification policy, signals and deep links (BOS-408), without the UI.
//   nsh test Notify.test.ts
import { expect, test } from "nsh/test";
import type { NotificationsModule, NotificationPermission, NotificationPress } from "nsh";
import { FakeDataSource } from "./testing/fixtures/fake";
import type { DataEvent, SubtaskItem } from "./src/data/types";
import { formatLink, parseLink } from "./src/notify/deeplink";
import { createNotifier, defaultSettings, type SettingsStore } from "./src/notify/notifier";
import { compose, type Focus, type Notification, NotificationPolicy, type NotifySettings, type Signal } from "./src/notify/policy";
import { SignalTracker } from "./src/notify/signals";
import { memorySink, nshSink } from "./src/notify/sink";
import { createStore } from "./src/store";

// A policy on a hand-moved clock: `tick` runs the coalescing timer when it is due.
function harness(init: Partial<NotifySettings> = {}, focus: Focus = { threadId: null, active: true }) {
  let now = 0;
  let timer: { fn: () => void; at: number } | null = null;
  const state = { settings: { enabled: true, showContent: true, muted: [] as string[], ...init }, focus };
  const shown: { n: Notification; replaces: string | null }[] = [];
  const closed: string[] = [];
  const policy = new NotificationPolicy({
    settings: () => state.settings,
    focus: () => state.focus,
    show: (n, replaces) => shown.push({ n, replaces }),
    close: (id) => closed.push(id),
    now: () => now,
    setTimer: (fn, ms) => (timer = { fn, at: now + ms }),
    clearTimer: () => (timer = null),
  });
  const tick = (ms: number) => {
    now += ms;
    if (timer && timer.at <= now) {
      const t = timer;
      timer = null;
      t.fn();
    }
  };
  return { policy, state, shown, closed, tick };
}

const approval = (threadId = "t-pay", itemId = "pay-ap1"): Signal => ({ kind: "approval", threadId, itemId, title: "支付回调偶发 500", subject: "Claude Code · Mac mini" });

test("policy: one signal becomes one notification after the window", () => {
  const h = harness();
  expect(h.policy.offer(approval())).toBe("queued");
  h.tick(1000);
  expect(h.shown).toHaveLength(0);
  h.tick(600);
  expect(h.shown).toHaveLength(1);
  expect(h.shown[0]!.n).toMatchObject({ title: "支付回调偶发 500", body: "Claude Code · Mac mini 等你批准", count: 1 });
  expect(h.shown[0]!.n.link).toEqual({ kind: "thread", threadId: "t-pay", itemId: "pay-ap1" });
});

test("policy: when to notify — every kind, off, muted, focused", () => {
  const kinds = ["approval", "question", "secret", "subtask_done", "subtask_failed", "limit_paused", "auto_resumed", "auto_resume_stopped"] as const;
  for (const kind of kinds) {
    const h = harness();
    expect(h.policy.offer({ kind, threadId: "t-x", itemId: "i" })).toBe("queued");
  }
  expect(harness({ enabled: false }).policy.offer(approval())).toBe("disabled");
  expect(harness({ muted: ["t-pay"] }).policy.offer(approval())).toBe("muted");
  expect(harness({ muted: ["t-pay"] }).policy.offer(approval("t-berth", "x"))).toBe("queued");
  // The thread is open with the app in front: the user sees it already.
  expect(harness({}, { threadId: "t-pay", active: true }).policy.offer(approval())).toBe("focused");
  // Open but the app is behind another app: notify.
  expect(harness({}, { threadId: "t-pay", active: false }).policy.offer(approval())).toBe("queued");
  // Another thread is open: notify.
  expect(harness({}, { threadId: "t-sync", active: true }).policy.offer(approval())).toBe("queued");
});

test("policy: coalesces a thread's signals, and later ones replace the shown notification", () => {
  const h = harness();
  h.policy.offer(approval());
  h.tick(500);
  h.policy.offer({ kind: "question", threadId: "t-pay", itemId: "q1", title: "支付回调偶发 500" });
  h.tick(500);
  h.policy.offer({ kind: "subtask_done", threadId: "t-pay", itemId: "st1", title: "支付回调偶发 500", subject: "修复签名" });
  // Repeats of an item already counted do not count twice.
  expect(h.policy.offer(approval())).toBe("duplicate");
  h.tick(1500);
  expect(h.shown).toHaveLength(1);
  expect(h.shown[0]!.n).toMatchObject({ title: "支付回调偶发 500", body: "2 件事等你处理，1 个子任务已完成", count: 3 });
  // The newest item is where a press goes.
  expect(h.shown[0]!.n.link).toEqual({ kind: "thread", threadId: "t-pay", itemId: "st1" });
  // A later signal merges into the notification still showing and replaces it.
  h.tick(60_000);
  h.policy.offer({ kind: "secret", threadId: "t-pay", itemId: "sec1", title: "支付回调偶发 500" });
  h.tick(1500);
  expect(h.shown).toHaveLength(2);
  expect(h.shown[1]!.n.body).toBe("3 件事等你处理，1 个子任务已完成");
  expect(h.shown[1]!.replaces).toBe(h.shown[0]!.n.id);
});

test("policy: a stream of signals goes out by the maximum delay", () => {
  const h = harness();
  for (let i = 0; i < 10; i++) {
    h.policy.offer({ kind: "approval", threadId: `t-${i}`, itemId: "a" });
    h.tick(900);
  }
  // 10 × 900 ms with a 1500 ms window would never settle; the 5 s cap sends what came by then.
  expect(h.shown.length).toBeGreaterThan(0);
  expect(h.shown.length).toBeLessThan(10);
});

test("policy: different threads stay separate; a usage reset is one notification (D2)", () => {
  const h = harness();
  h.policy.offer(approval("t-pay", "a"));
  h.policy.offer(approval("t-berth", "b"));
  for (const t of ["t-pay", "t-berth", "t-sync"]) h.policy.offer({ kind: "auto_resumed", threadId: t, title: t });
  h.tick(1500);
  const bodies = h.shown.map((s) => s.n.body).sort();
  expect(bodies).toEqual(["Claude Code · Mac mini 等你批准", "Claude Code · Mac mini 等你批准", "用量已重置，3 个线程已自动继续"]);
  const reset = h.shown.find((s) => s.n.key === "limit:resumed")!.n;
  expect(reset.title).toBe("Bosun");
  expect(reset.link).toEqual({ kind: "usage" });
  // Threads of the same reset resume up to 90 s apart: still one notification.
  h.tick(60_000);
  h.policy.offer({ kind: "auto_resumed", threadId: "t-web" });
  h.tick(1500);
  expect(h.shown[h.shown.length - 1]!.n.body).toBe("用量已重置，4 个线程已自动继续");
  expect(h.shown[h.shown.length - 1]!.replaces).toBe(reset.id);
});

test("policy: keeps reset windows separate and removes a focused or muted thread from a shared notification", () => {
  const h = harness();
  const resumed = (threadId: string, resetAt: string): Signal => ({ kind: "auto_resumed", threadId, resetAt });
  h.policy.offer(resumed("t-a", "18:00"));
  expect(h.policy.offer(resumed("t-a", "18:00"))).toBe("duplicate");
  h.policy.offer(resumed("t-b", "18:00"));
  h.policy.offer(resumed("t-c", "19:00"));
  h.tick(1500);
  expect(h.shown.map(({ n }) => n.count)).toEqual([2, 1]);
  h.policy.acknowledge("t-a");
  expect(h.shown.at(-1)?.n).toMatchObject({ count: 1, link: { kind: "thread", threadId: "t-b" } });
  h.tick(91_000);
  expect(h.policy.offer(resumed("t-b", "18:00"))).toBe("queued");
  h.tick(1500);
  expect(h.shown.at(-1)?.n.count).toBe(1);
});

test("policy: a waiting item resolved during debounce never shows", () => {
  const h = harness();
  h.policy.offer(approval());
  h.policy.updateWaiting("t-pay", "pay-ap1");
  h.tick(1500);
  expect(h.shown).toEqual([]);
});

test("policy: with 通知中显示内容 off, only D2's fixed wording", () => {
  const off = (s: Signal[]) => compose(s[0]!.kind.startsWith("limit") || s[0]!.kind.startsWith("auto") ? `limit:x` : `thread:${s[0]!.threadId}`, s, false);
  expect(off([approval()])).toMatchObject({ title: "Bosun", body: "1 个任务等你批准" });
  expect(off([{ kind: "question", threadId: "t", itemId: "q" }]).body).toBe("1 个问题等你回答");
  expect(off([{ kind: "secret", threadId: "t", itemId: "s" }]).body).toBe("1 个凭据请求等你处理");
  expect(off([{ kind: "subtask_failed", threadId: "t", itemId: "s", subject: "跑测试" }]).body).toBe("1 个子任务失败");
  expect(off([{ kind: "limit_paused", threadId: "t", title: "支付回调偶发 500", resetAt: "18:00" }])).toMatchObject({ title: "Bosun", body: "一个线程因用量上限暂停" });
  expect(off([{ kind: "auto_resume_stopped", threadId: "t", title: "支付回调偶发 500" }]).body).toBe("自动继续已停止");
  const three = ["a", "b", "c"].map((t): Signal => ({ kind: "auto_resumed", threadId: t, title: "secret title" }));
  expect(off(three)).toMatchObject({ title: "Bosun", body: "用量已重置，3 个线程已自动继续" });
  // Nothing of the thread leaks into hidden content.
  for (const n of [off([approval()]), off(three)]) {
    expect(`${n.title} ${n.body}`).not.toContain("支付");
    expect(`${n.title} ${n.body}`).not.toContain("Mac mini");
    expect(`${n.title} ${n.body}`).not.toContain("secret title");
  }
  // With content: the title and the reset time of the one paused thread.
  expect(compose("limit:paused", [{ kind: "limit_paused", threadId: "t", title: "支付回调偶发 500", resetAt: "18:00" }], true)).toMatchObject({
    title: "支付回调偶发 500",
    body: "因用量上限暂停 · 18:00 重置",
  });
});

test("policy: opening the thread closes its notification and drops what waits", () => {
  const h = harness();
  h.policy.offer(approval());
  h.tick(1500);
  const id = h.shown[0]!.n.id;
  h.policy.offer({ kind: "question", threadId: "t-pay", itemId: "q" });
  h.policy.acknowledge("t-pay");
  expect(h.closed).toEqual([id]);
  h.tick(5000);
  expect(h.shown).toHaveLength(1);
  // Muted while it waited: dropped at send time.
  h.policy.offer(approval("t-berth", "b"));
  h.state.settings.muted = ["t-berth"];
  h.tick(1500);
  expect(h.shown).toHaveLength(1);
  // Focused while it waited: dropped too.
  h.policy.offer(approval("t-sync", "c"));
  h.state.focus = { threadId: "t-sync", active: true };
  h.tick(1500);
  expect(h.shown).toHaveLength(1);
});

test("signals: only transitions into waiting, done and failed notify", () => {
  const tracker = new SignalTracker({ titleOf: (id) => (id === "t-pay" ? "支付回调偶发 500" : undefined), machine: (id) => id, place: (item) => item.target.split(" · ").slice(2).join(" · ") });
  const item = (state: string, extra: Partial<SubtaskItem> = {}): DataEvent => ({
    type: "item",
    threadId: "t-pay",
    position: { epoch: 1, seq: 1 },
    seq: 1,
    item: { kind: "subtask", id: "st1", target: "dev-vm · Codex · ~/src/pay-core", machineId: "dev-vm", title: "修复签名", state, body: "", ...extra } as SubtaskItem,
  });
  expect(tracker.take(item("running"))).toEqual([]);
  expect(tracker.take(item("waiting_approval"))).toEqual([{ kind: "approval", threadId: "t-pay", itemId: "st1", title: "支付回调偶发 500", subject: "dev-vm · Codex · ~/src/pay-core" }]);
  expect(tracker.take(item("waiting_approval"))).toEqual([]);
  expect(tracker.take(item("running"))).toEqual([]);
  expect(tracker.take(item("waiting_input"))[0]?.kind).toBe("question");
  expect(tracker.take(item("done"))[0]).toMatchObject({ kind: "subtask_done", subject: "修复签名" });
  expect(tracker.take(item("failed"))[0]?.kind).toBe("subtask_failed");
  // The approval card, and the question / secret cards of #99 by shape.
  const loose = (kind: string, state: string) => ({ type: "item", threadId: "t-pay", item: { kind, id: `${kind}1`, state, machine: "Mac mini", runtime: "Claude" } }) as unknown as DataEvent;
  expect(tracker.take({ type: "item", threadId: "t-pay", position: { epoch: 1, seq: 1 }, seq: 1, item: { kind: "approval", id: "ap", who: "Claude Code · Mac mini", cwd: "", command: "", reason: "", state: "pending" } })[0]?.kind).toBe("approval");
  expect(tracker.take(loose("question", "waiting"))[0]).toMatchObject({ kind: "question", subject: "Mac mini · Claude" });
  expect(tracker.take(loose("secret", "waiting"))[0]?.kind).toBe("secret");
  expect(tracker.take(loose("secret", "saved"))).toEqual([]);
  expect(tracker.take({ type: "delta", threadId: "t-pay", itemId: "a", text: "x" })).toEqual([]);
  expect(tracker.take({ type: "limit", threadId: "t-pay", state: "paused", resetAt: "18:00" })).toEqual([{ kind: "limit_paused", threadId: "t-pay", title: "支付回调偶发 500", resetAt: "18:00" }]);
  expect(tracker.take({ type: "limit", threadId: "t-pay", state: "resumed" })[0]?.kind).toBe("auto_resumed");
});

test("deep links: format, parse, and refuse what is not ours", () => {
  expect(formatLink({ kind: "thread", threadId: "t-pay", itemId: "pay-st1" })).toBe("bosun://thread/t-pay?item=pay-st1");
  expect(parseLink("bosun://thread/t-pay?item=pay-st1")).toEqual({ kind: "thread", threadId: "t-pay", itemId: "pay-st1" });
  expect(parseLink("bosun://thread/t-pay?item=pay-st1#thread:t-pay")).toEqual({ kind: "thread", threadId: "t-pay", itemId: "pay-st1" });
  expect(parseLink("bosun://thread/t-pay")).toEqual({ kind: "thread", threadId: "t-pay" });
  expect(parseLink("bosun://usage")).toEqual({ kind: "usage" });
  for (const bad of ["https://thread/t-pay", "bosun://thread/", "bosun://thread/a/b", "bosun://thread/t%2Fx", "bosun://thread/t-pay?item=", "bosun://thread/t-pay?x=1", "bosun://thread/t-pay?item=a&b=c", "bosun://thread/%E0", `bosun://thread/${"a".repeat(600)}`, "bosun://usage?x"]) {
    expect(parseLink(bad)).toBeNull();
  }
  expect(parseLink("bosun://usage??ignored")).toBeNull();
  expect(parseLink("bosun://thread/t-pay?item=pay-st1?ignored")).toBeNull();
  const long = { kind: "thread", threadId: ":".repeat(128), itemId: ":".repeat(128) } as const;
  expect(parseLink(formatLink(long))).toEqual(long);
  // Round trip through the notification id, which carries the coalescing key.
  const n = compose("thread:t-pay", [approval()], true);
  expect(parseLink(n.id)).toEqual(n.link);
});

// The notifier over the fake source and a recording sink.

const memoryStore = (initial: string | null = null): SettingsStore & { value: string | null } => {
  const s = {
    value: initial,
    load: async () => s.value,
    save: async (v: string) => {
      s.value = v;
    },
  };
  return s;
};

const until = async (cond: () => boolean, ms = 5_000) => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("condition not met in time");
    await new Promise((r) => setTimeout(r, 10));
  }
};

async function setup(permission: "granted" | "unavailable" = "granted", saved: string | null = null) {
  const source = new FakeDataSource({ connectDelayMs: 0, tokensPerSecond: 400, subtaskRunMs: 20 });
  const store = createStore(source);
  const sink = memorySink(permission);
  const settingsStore = memoryStore(saved);
  const notifier = createNotifier(store, { sink, settingsStore, os: "macos", active: () => true, policy: { windowMs: 10, maxDelayMs: 50 } });
  await notifier.ready;
  await store.load();
  return { source, store, sink, notifier, settingsStore };
}

class NotificationSource extends FakeDataSource {
  private subscribers = new Set<(event: DataEvent) => void>();

  override subscribe(listener: (event: DataEvent) => void): () => void {
    this.subscribers.add(listener);
    const unsubscribe = super.subscribe(listener);
    return () => { this.subscribers.delete(listener); unsubscribe(); };
  }

  publish(event: DataEvent) {
    for (const listener of this.subscribers) listener(event);
  }
}

function nativeNotifications(permission: NotificationPermission = "granted") {
  const log: (string | { id: string; title: string; body?: string | null })[] = [];
  let press: ((event: NotificationPress) => void) | undefined;
  const api: NotificationsModule = {
    permission: async () => { log.push("probe"); return permission; },
    requestPermission: async () => { log.push("request"); return permission; },
    show: async (n) => { log.push(n); return true; },
    close: async (id) => { log.push(`close:${id}`); },
    closeAll: async () => {},
    setBadge: async () => {},
    on: (_event, listener) => {
      press = listener;
      return () => { press = undefined; };
    },
  };
  return {
    api, log,
    press: (id: string) => press?.({ id }),
    setPermission: (next: NotificationPermission) => { permission = next; },
    shown: () => log.filter((entry) => typeof entry !== "string"),
  };
}

for (const os of ["macos", "linux"] as const) {
  test(`native API fixture (${os}): a newly waiting subtask delivers and coalesces approvals, then opens the latest item`, async () => {
    const source = new NotificationSource({ connectDelayMs: 0 });
    const store = createStore(source);
    const native = nativeNotifications();
    const notifier = createNotifier(store, {
      sink: nshSink(os, native.api), os, active: () => true, settingsStore: memoryStore(),
    });
    try {
      await notifier.ready;
      await store.load();
      await store.select("t-sync");
      const records = await source.timeline("t-pay", 50);
      const task = records.find(({ item }) => item.kind === "subtask" && item.state === "waiting_approval")!;
      const approval = records.find(({ item }) => item.kind === "approval" && item.state === "pending")!;
      const item = task.item as SubtaskItem;
      source.publish({ type: "item", ...task, item: { ...item, state: "running" } });
      expect(notifier.policy.showing()).toEqual({});
      source.publish({ type: "item", ...task });
      notifier.policy.flush();
      await until(() => native.shown().length === 1);
      const first = native.shown()[0]!;
      expect(first.body).toContain("等你批准");
      expect(parseLink(first.id)).toEqual({ kind: "thread", threadId: "t-pay", itemId: item.id });
      source.publish({ type: "item", ...task });
      source.publish({ type: "item", ...approval });
      notifier.policy.flush();
      await until(() => native.shown().length === 2);
      const latest = native.shown()[1]!;
      expect(latest.body).toBe("2 件事等你处理");
      expect(native.log.indexOf(`close:${first.id}`)).toBe(native.log.indexOf(latest) - 1);
      expect(notifier.banners()).toEqual([]);
      native.press(latest.id);
      await until(() => store.loadedId() === "t-pay" && store.match()?.itemId === approval.item.id);
    } finally {
      notifier.dispose();
      store.dispose();
    }
  });
}

// dogfood v12: a subtask on another machine notified as "dev_… · Codex · prj_… 等你批准".
const RAW_MACHINE = `dev_${"q".repeat(26)}`;
class RawIdSource extends NotificationSource {
  constructor(private readonly machineName: string) { super({ connectDelayMs: 0 }); }
  override async machines() {
    return [...await super.machines(), { id: RAW_MACHINE, name: this.machineName, online: true, lastSeen: "刚刚" }];
  }
}

for (const [label, name, shown] of [
  ["a machine the inventory has not named", RAW_MACHINE, "另一台机器"],
  ["a named machine", "Build box", "Build box"],
] as const) {
  test(`notifier: a waiting subtask on ${label} is named by the machine's name, never its id`, async () => {
    const source = new RawIdSource(name);
    const store = createStore(source);
    const sink = memorySink("granted");
    const notifier = createNotifier(store, { sink, settingsStore: memoryStore(), os: "macos", active: () => true, policy: { windowMs: 10, maxDelayMs: 50 } });
    try {
      await notifier.ready;
      await store.load();
      await store.select("t-sync");
      const task = (await source.timeline("t-pay", 50)).find(({ item }) => item.kind === "subtask" && item.state === "waiting_approval")!;
      const item = { ...(task.item as SubtaskItem), id: "st-raw", machineId: RAW_MACHINE, target: `${RAW_MACHINE} · Codex · prj_pay` };
      source.publish({ type: "item", ...task, item });
      notifier.policy.flush();
      await until(() => sink.visible().length === 1);
      const first = sink.visible()[0]!;
      expect(first.body).toBe(`${shown} · Codex · pay 等你批准`);
      expect(`${first.title} ${first.body}`).not.toMatch(/\b(?:dev|thr|prj)_/);
      // With the content setting off, the same signal is the fixed wording: no machine, no project.
      notifier.setShowContent(false);
      await until(() => sink.visible()[0]?.body === "1 个任务等你批准");
      expect(sink.visible()[0]!.title).toBe("Bosun");
    } finally {
      notifier.dispose();
      store.dispose();
    }
  });
}

test("store.machineLabel: machines the directory does not list are told apart by order, never by an id", async () => {
  const source = new RawIdSource("Build box");
  const store = createStore(source);
  try {
    await store.load();
    const a = `dev_${"a".repeat(26)}`, b = `dev_${"b".repeat(26)}`;
    expect(store.machineLabel(RAW_MACHINE)).toBe("Build box");
    expect([store.machineLabel(a), store.machineLabel(b), store.machineLabel(a)]).toEqual(["另一台机器", "另一台机器 2", "另一台机器"]);
    // A name a source wrote where it had no id (a fixture, an import, an older record) stays as written, and a known id is its name.
    expect(store.machineLabel("MacBook Pro")).toBe("MacBook Pro");
    expect(store.machineLabel("dev-vm")).toBe("dev-vm");
    expect(store.machineLabel("mbp")).toBe("MacBook Pro");
  } finally {
    store.dispose();
  }
});

test("freedesktop: an unavailable daemon falls back to banners and a recheck uses the session bus probe", async () => {
  const source = new NotificationSource({ connectDelayMs: 0 });
  const store = createStore(source);
  const native = nativeNotifications("unavailable");
  const notifier = createNotifier(store, {
    sink: nshSink("linux", native.api), os: "linux", active: () => false, settingsStore: memoryStore(),
  });
  try {
    await notifier.ready;
    await store.load();
    const records = await source.timeline("t-pay", 50);
    const task = records.find(({ item }) => item.kind === "subtask" && item.state === "waiting_approval")!;
    source.publish({ type: "item", ...task });
    notifier.policy.flush();
    expect(notifier.banners()).toHaveLength(1);
    expect(native.shown()).toEqual([]);
    native.setPermission("granted");
    expect(await notifier.requestPermission()).toBe("granted");
    expect(native.log).toEqual(["probe", "probe"]);
    const approval = records.find(({ item }) => item.kind === "approval" && item.state === "pending")!;
    source.publish({ type: "item", ...approval });
    notifier.policy.flush();
    await until(() => native.shown().length === 1);
    expect(notifier.banners()).toEqual([]);
  } finally {
    notifier.dispose();
    store.dispose();
  }
});

test("macOS: granting permission still uses the native request", async () => {
  const native = nativeNotifications("default");
  await nshSink("macos", native.api).requestPermission();
  expect(native.log).toEqual(["request"]);
});

test("notifier: a subtask finishing in another thread notifies; pressing it opens the thread at the item", async () => {
  const { store, sink } = await setup();
  expect(store.selectedId()).toBe("t-pay");
  await store.approve("pay-st1", "approve_once");
  await store.select("t-sync"); // look elsewhere while it runs
  await until(() => sink.visible().length > 0);
  const shown = sink.visible()[0]!;
  expect(shown).toMatchObject({ title: "支付回调偶发 500", body: "子任务完成：定位 SignatureMismatch 的根因，给出最小修复 diff，并跑签名相关测试" });
  expect(parseLink(shown.id)).toEqual({ kind: "thread", threadId: "t-pay", itemId: "pay-st1" });
  sink.press(shown.id);
  await until(() => store.selectedId() === "t-pay" && store.loadedId() === "t-pay");
  expect(store.view()).toBe("thread");
  expect(store.match()).toEqual({ itemId: "pay-st1" });
});

test("notifier: opens a deep link outside the initial history page", async () => {
  const { store, notifier } = await setup();
  expect(await notifier.open("bosun://thread/t-long?item=h41")).toBe(true);
  expect(store.match()).toEqual({ itemId: "h41" });
  expect(store.hasNewer()).toBe(true);
});

test("notifier: nothing for the open thread; opening a thread closes its notification", async () => {
  const first = await setup();
  await first.store.approve("pay-st1", "approve_once");
  await new Promise((r) => setTimeout(r, 150));
  expect(first.sink.log.filter((l) => l.op === "show")).toEqual([]);

  const { store, sink } = await setup();
  await store.approve("pay-st1", "approve_once");
  await store.select("t-sync");
  await until(() => sink.visible().length > 0);
  const id = sink.visible()[0]!.id;
  await store.select("t-pay");
  await until(() => sink.visible().length === 0);
  expect(sink.log.some((entry) => entry.op === "close" && entry.id === id)).toBe(true);
});

test("notifier: mute a thread, turn content off, settings persist", async () => {
  const { store, sink, notifier, settingsStore } = await setup();
  notifier.toggleMute("t-pay");
  expect(notifier.isMuted("t-pay")).toBe(true);
  await store.approve("pay-st1", "approve_once");
  await store.select("t-sync");
  await new Promise((r) => setTimeout(r, 150));
  expect(sink.visible()).toEqual([]);
  notifier.setShowContent(false);
  await until(() => settingsStore.value !== null && JSON.parse(settingsStore.value).showContent === false);
  expect(JSON.parse(settingsStore.value!)).toEqual({ enabled: true, showContent: false, muted: ["t-pay"] });
  // A new notifier on the same storage starts from the saved settings.
  const again = await setup("granted", settingsStore.value);
  expect(again.notifier.settings()).toEqual({ enabled: true, showContent: false, muted: ["t-pay"] });
  // Desktop default: content shown; elsewhere hidden.
  const fresh = await setup();
  expect(fresh.notifier.settings().showContent).toBe(true);
  expect(defaultSettings("linux").showContent).toBe(true);
  expect(defaultSettings("ios").showContent).toBe(false);
});

test("notifier: without system permission, notifications become in-app banners", async () => {
  const { store, sink, notifier } = await setup("unavailable");
  await store.approve("pay-st1", "approve_once");
  await store.select("t-sync");
  await until(() => notifier.banners().length > 0);
  expect(sink.visible()).toEqual([]);
  expect(notifier.banners()[0]).toMatchObject({ key: "thread:t-pay", body: "子任务完成：定位 SignatureMismatch 的根因，给出最小修复 diff，并跑签名相关测试" });
  expect(await notifier.open(notifier.banners()[0]!.id)).toBe(true);
  expect(store.selectedId()).toBe("t-pay");
  expect(notifier.banners()).toEqual([]);
  // Links from elsewhere are untrusted: unknown threads and foreign links do nothing.
  expect(await notifier.open("bosun://thread/t-nope")).toBe(false);
  expect(await notifier.open("https://example.com")).toBe(false);
  expect(store.selectedId()).toBe("t-pay");
  expect(await notifier.open("bosun://usage")).toBe(true);
  expect(store.view()).toBe("usage");
});

test("notifier: usage-limit events from a source notify through the same policy", async () => {
  const { store, sink, notifier } = await setup();
  notifier.ingest({ type: "limit", threadId: "t-berth", state: "resumed" });
  notifier.ingest({ type: "limit", threadId: "t-sync", state: "resumed" });
  await until(() => sink.visible().length > 0);
  expect(sink.visible()).toEqual([{ id: "bosun://usage#limit:resumed", title: "Bosun", body: "用量已重置，2 个线程已自动继续" }]);
  const lastBadge = () => sink.log.findLast((entry) => entry.op === "badge");
  const waiting = store.waiting().length;
  expect(lastBadge()).toMatchObject({ count: waiting });
  await store.approve("pay-st1", "decline");
  await until(() => lastBadge()?.count === waiting - 1);
  expect(lastBadge()).toMatchObject({ count: waiting - 1 });
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

test("notifier: a late delivery success or failure cannot resurrect an acknowledged notification", async () => {
  for (const accepted of [true, false]) {
    const { store, sink, notifier } = await setup();
    const entered = deferred<void>();
    const reply = deferred<boolean>();
    const show = sink.show;
    sink.show = async (n) => {
      entered.resolve();
      return (await reply.promise) && show(n);
    };
    notifier.policy.offer(approval("t-sync", "pending"));
    notifier.policy.flush();
    await entered.promise;
    if (accepted) await store.select("t-sync");
    else notifier.toggleMute("t-sync");
    reply.resolve(accepted);
    await until(() => sink.log.some((entry) => entry.op === "close"));
    expect(sink.visible()).toEqual([]);
    expect(notifier.banners()).toEqual([]);
  }
});

test("notifier: hiding content replaces visible notifications and disabling clears the badge", async () => {
  const { sink, notifier } = await setup();
  notifier.policy.offer(approval("t-sync", "pending"));
  notifier.policy.flush();
  await until(() => sink.visible().length === 1);
  notifier.setShowContent(false);
  await until(() => sink.visible()[0]?.title === "Bosun");
  expect(sink.visible()[0]?.body).toBe("1 个任务等你批准");
  notifier.setEnabled(false);
  await until(() => sink.visible().length === 0 && sink.log.findLast((entry) => entry.op === "badge")?.count === 0);
});

test("notifier: startup suppresses alerts until saved settings load and merges early edits", async () => {
  const old = deferred<string | null>();
  const sink = memorySink();
  const settingsStore = memoryStore();
  settingsStore.load = () => old.promise;
  const store = createStore(new FakeDataSource({ connectDelayMs: 0 }));
  const notifier = createNotifier(store, { sink, settingsStore, os: "macos" });
  notifier.toggleMute("t-new");
  expect(notifier.policy.offer(approval("t-other", "pending"))).toBe("disabled");
  old.resolve(JSON.stringify({ enabled: true, showContent: false, muted: ["t-old"] }));
  await notifier.ready;
  await until(() => settingsStore.value !== null);
  expect(JSON.parse(settingsStore.value!)).toEqual({ enabled: true, showContent: false, muted: ["t-old", "t-new"] });
  expect(sink.visible()).toEqual([]);
});
