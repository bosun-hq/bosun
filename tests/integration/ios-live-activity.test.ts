import { bindIosActivity } from "../../apps/client/src/notify/ios-session";
import { expect, test } from "bun:test";
import type { RunProgress } from "../../apps/client/src/data/progress";
import { ActivityRegistration, iosLiveActivity, projectActivityCounts } from "../../apps/client/src/notify/live-activity";
import { readVerifiedActivitySnapshot } from "../../apps/client/src/notify/activity-snapshot";
import { parseLink } from "../../apps/client/src/notify/deeplink";
import type { ThreadIndexEntry, ThreadSnapshot } from "../../apps/client/src/data/types";

test("only verified live turns contribute and approvals are a subset of waiting", () => {
  const run: RunProgress = { runId: "run", startedAt: 1, status: "running" };
  expect(projectActivityCounts([
    run,
    { ...run, status: "waiting", waitingFor: "approval" },
    { ...run, status: "waiting", waitingFor: "question" },
    { ...run, status: "completed" },
    { ...run, endedAt: 2 },
    { startedAt: 1, status: "running" },
    null,
  ])).toEqual({ running: 1, waiting: 2, approvals: 1 });
});

const indexEntry = (id: string, updatedAt: number, badge: ThreadIndexEntry["badge"]): ThreadIndexEntry => ({
  id, title: `Task ${id}`, updatedAt, badge, seq: 1, waiting: [], subtasks: [], messageCount: 0,
  location: { machineId: "dev_a", runtime: "Codex", project: "", path: "", model: "", branch: "", mode: "" },
});

test("activity orders approved-review, failed and live threads, and counts omitted verified work", async () => {
  const now = 10_000;
  const live = [indexEntry("approval", 1, "waiting_approval"), ...[4, 6, 5, 7]
    .map(n => indexEntry(`run-${n}`, n, "running"))];
  const failed = { ...indexEntry("failed", 2, null), activityLastRun: { startedAt: 1, endedAt: 2, status: "failed" as const } };
  const source = {
    threads: async () => [...live, failed, { ...indexEntry("revoked", 9, "running"), writerRevoked: true as const }],
    machines: async () => [{ id: "dev_a", name: "Mac", online: true, lastSeen: "" }],
    async thread(id: string): Promise<ThreadSnapshot> {
      const summary = live.find(entry => entry.id === id);
      if (!summary) throw new Error("Unexpected timeline hydration");
      return {
        summary, run: id, queued: [], details: null, seq: 1,
        progress: { runId: id, runtime: "Codex" as const, startedAt: 1, ...(id === "approval" ? { status: "waiting", waitingFor: "approval" } : { status: "running" }),
          subagents: [{ id: "sub", title: "Verify\nresult", state: "running" }],
          background: [{ id: "bg", title: "Finished", state: "done" }] },
      };
    },
    timeline: async () => [{ threadId: "approval", item: { id: "item", kind: "approval" as const, state: "pending" as const,
      who: "", cwd: "", command: "", reason: "" }, position: { epoch: 0, seq: 1 }, seq: 1 }],
  };
  const result = await readVerifiedActivitySnapshot(source, now);
  expect(result.counts).toEqual({ running: 4, waiting: 1, approvals: 1, failed: 1, subagents: 5, backgroundTasks: 5 });
  expect(result.state).toBe("approval");
  expect(result.threads.map(r => r.id)).toEqual(["approval", "failed", "run-7", "run-6"]);
  expect(result.threads[0]).toMatchObject({ currentStep: "Verify result", machine: "Mac", runtime: "Codex", approvalItem: "item" });
  expect(result.overflow).toBe(2);
  expect(parseLink("bosun://thread/approval?item=item")).toEqual({ kind: "thread", threadId: "approval", itemId: "item" });
  expect(parseLink("bosun://threads")).toEqual({ kind: "threads" });
  expect(parseLink("bosun://threads?item=item")).toBeNull();
});

test("the runtime of a finished run is the one it ran on, not the thread's current one, and none is shown when none is recorded", async () => {
  // The thread's header now says Codex (indexEntry) after a 换 agent; the run that just ended ran on Claude Code.
  const switched = { ...indexEntry("switched", 2, null), activityLastRun: { status: "completed" as const, startedAt: 1, endedAt: 2, runtime: "Claude Code" as const } };
  const unknown = { ...indexEntry("unknown", 2, null), activityLastRun: { status: "completed" as const, startedAt: 1, endedAt: 2 } };
  const result = await readVerifiedActivitySnapshot({
    threads: async () => [switched, unknown], machines: async () => [], timeline: async () => [],
    async thread() { throw new Error("An indexed terminal needs no timeline read"); },
  }, 4);
  const byId = Object.fromEntries(result.recentCompletions.map(row => [row.id, row]));
  expect(byId.switched?.runtime).toBe("Claude Code");
  expect(byId.unknown).toBeDefined();
  expect(byId.unknown).not.toHaveProperty("runtime");
});

test("a cancelled run supersedes an older completion without fabricating a terminal dwell", async () => {
  const complete = indexEntry("complete", 2, null);
  const cancelled = indexEntry("cancelled", 3, null);
  const result = await readVerifiedActivitySnapshot({
    threads: async () => [
      { ...complete, activityLastRun: { status: "completed", startedAt: 1, endedAt: 2 } },
      { ...cancelled, activityLastRun: { status: "cancelled", startedAt: 2, endedAt: 3 } },
    ],
    machines: async () => [], timeline: async () => [],
    async thread() { throw new Error("An indexed terminal needs no timeline read"); },
  }, 4);
  expect(result.state).toBe("idle");
  expect(result.terminalRun).toBeUndefined();
  expect(result.recentCompletions.map(r => r.id)).toEqual(["complete"]);
});

test("indexed terminals do not use the legacy budget and the budget survives refresh", async () => {
  const indexed = Array.from({ length: 12 }, (_, i) => ({ ...indexEntry(`indexed-${i}`, 20, null), activityLastRun: null }));
  const legacy = Array.from({ length: 13 }, (_, i) => indexEntry(`legacy-${i}`, 10, null));
  const reads: string[] = [];
  const budget = new Set<string>();
  const source = {
    threads: async () => [...indexed, ...legacy], machines: async () => [], timeline: async () => [],
    async thread(id: string): Promise<ThreadSnapshot> {
      reads.push(id);
      return { summary: indexEntry(id, 10, null), run: null, queued: [], details: null, seq: 1,
        lastRun: { runId: "turn", status: "failed", startedAt: 1, endedAt: 5 } };
    },
  };
  const first = await readVerifiedActivitySnapshot(source, 25, budget);
  expect(first.counts.failed).toBe(12);
  expect(first.terminalRun).toEqual({ thread: "legacy-0", run: "turn" });
  expect(first.partial).toBeTrue();
  expect(reads).toEqual(legacy.slice(0, 12).map(thread => thread.id));
  await readVerifiedActivitySnapshot({ ...source, threads: async () => [legacy[12]!, ...legacy.slice(0, 12)] }, 26, budget);
  expect(reads).not.toContain("legacy-12");
});

test("a roster change discards an in-flight snapshot assembled under the previous roster", async () => {
  let onChange = () => {};
  let release = () => {};
  const barrier = new Promise<void>(resolve => { release = resolve; });
  const publications: number[] = [];
  let generation = 0;
  const entry = indexEntry("active", 1, "running");
  const session = bindIosActivity({
    source: {
      connection: () => "connected", subscribe: () => () => {},
      threads: async () => [entry], machines: async () => [], timeline: async () => [],
      async thread() {
        generation++;
        await barrier;
        return { summary: entry, run: "run", queued: [], details: null, seq: 1,
          progress: { runId: "run", status: "running", startedAt: 1 } };
      },
    },
    supportsPush: () => false,
    registerPush: async () => "unavailable",
  }, {
    account: "account", deviceId: "device", status: "ready", roster: () => [],
    onChange(listener) { onChange = listener; return () => {}; },
    activityWriters: () => ({ writer: String(generation) }),
    signActivityRegistrationKey: () => { throw new Error("unexpected proof"); },
  }, {
    async publish(snapshot) { publications.push(snapshot.counts.running); },
    async configure() {}, async privacy() {}, async reset() {}, async tokens() { return null; },
    async notificationToken() { return null; },
  }, { registered: false, async setRegistered() {} });
  try {
    session.foreground(true);
    for (let remaining = 20; generation === 0 && remaining > 0; --remaining) await Bun.sleep(20);
    expect(generation).toBe(1);
    onChange();
    release();
    await Bun.sleep(30);
    expect(publications).toEqual([]);
  } finally {
    release();
    session.close();
  }
});

test("push proofs are reused for retries and advanced for any replacement after clearing", () => {
  const issued: number[] = [];
  let now = 1_000;
  const registration = new ActivityRegistration((key, time) => {
    issued.push(time);
    return { key, issued: time, expires: time + 86_400_000, sig: "test-proof" };
  }, () => now);
  const tokens = { key: "A".repeat(43), start: "abba", update: "cdde" };
  const first = registration.replacement(null, tokens);
  expect(registration.replacement(null, tokens)).toBe(first);
  expect(registration.replacement("ee", tokens).notification).toBe("ee");
  expect(registration.replacement("ee", { ...tokens, update: tokens.start }).update).toBeNull();
  expect(registration.replacement(null, null).activity).toBeNull();
  expect(registration.replacement(null, tokens).update).toBe("cdde");
  now += 86_400_000;
  expect(registration.replacement(null, tokens).activity?.issued).toBe(now);
  expect(issued).toEqual([1_000, 1_001, 1_002, 1_003, now]);
});

test("native bridge is iOS-only and tolerates activity token unavailability", async () => {
  expect(iosLiveActivity("macos", () => { throw Error("must remain unloaded"); })).toBeUndefined();
  const ios = iosLiveActivity("ios", () => ({
    async execute() { return { key: "A".repeat(43), start: "bad", update: "deed" }; },
  }));
  expect(await ios?.tokens()).toEqual({ key: "A".repeat(43), start: null, update: "deed" });
});

test("a rejected proof is replaced without waiting for token rotation", () => {
  const key = "A".repeat(43);
  const registration = new ActivityRegistration((key, issued) => ({ key, issued, expires: issued + 86_400_000, sig: "proof" }), () => 100);
  const first = registration.replacement(null, { key, start: "a1" });
  registration.invalidateProof();
  expect(registration.replacement(null, { key, start: "a1" }).activity?.issued).toBe(first.activity!.issued + 1);
});

test("iOS sign-out keeps a registered device until the signed relay clear is acknowledged", async () => {
  let outcome: "registered" | "unavailable" = "unavailable";
  let resets = 0;
  let configurations = 0;
  const stored: boolean[] = [];
  const requests: unknown[] = [];
  const session = bindIosActivity({
    source: {
      connection: () => "offline", subscribe: () => () => {}, threads: async () => [],
      machines: async () => [], timeline: async () => [],
      thread: async () => { throw new Error("unexpected thread"); },
    },
    supportsPush: () => outcome === "registered",
    async registerPush(frame) { requests.push(frame); return outcome; },
  }, {
    account: "account", deviceId: "device", status: "ready", onChange: () => () => {},
    roster: () => [], activityWriters: () => ({}),
    signActivityRegistrationKey: () => { throw new Error("unexpected proof"); },
  }, {
    async configure() { configurations++; }, async publish() {}, async tokens() { return null; },
    async notificationToken() { return null; }, async reset() { resets++; }, async privacy() {},
  }, {
    registered: true, async setRegistered(value) { stored.push(value); },
  });
  try {
    await expect(session.signOut()).rejects.toMatchObject({ code: "push_unregister" });
    expect(resets).toBe(0);
    expect(configurations).toBe(1);
    expect(stored).toEqual([]);
    outcome = "registered";
    await session.signOut();
    expect(resets).toBe(1);
    expect(stored).toEqual([false]);
    expect(requests).toEqual(Array.from({ length: 2 }, () => ({
      v: 0, t: "push_register", notification: null, activity: null, update: null,
    })));
  } finally {
    session.close();
  }
});
