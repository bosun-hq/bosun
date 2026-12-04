import { expect, test } from "bun:test";
import type { RunProgress } from "../../apps/client/src/data/progress";
import type { ThreadIndexEntry, ThreadSnapshot } from "../../apps/client/src/data/types";
import { bindAndroidActivity, readAndroidActivity, setAndroidActivityPreferences } from "../../apps/client/src/notify/android-activity";

function entry(id: string, extra: Partial<ThreadIndexEntry> = {}): ThreadIndexEntry {
  return { id, title: id, seq: 1, updatedAt: 1, badge: "running", messageCount: 0, waiting: [], subtasks: [],
    location: { machineId: "machine", runtime: "Codex", project: "", path: "", model: "", branch: "", mode: "" }, ...extra };
}

function snapshot(summary: ThreadIndexEntry, progress: Partial<RunProgress> = {}): ThreadSnapshot {
  return { summary, run: "run", progress: { runId: "run", startedAt: 1, status: "running", ...progress }, queued: [], details: null, seq: 1 };
}

test("Android activity bounds the rows, keeping verified totals and review links", async () => {
  const active = Array.from({ length: 8 }, (_, i) => snapshot(entry(`turn-${i}`, { updatedAt: i })));
  const approval = snapshot(entry("review:1", { title: "\u202e\u0001" + "任".repeat(30), badge: "waiting_approval" }), {
    status: "waiting", waitingFor: "approval",
  });
  const candidates = [
    ...active, approval,
    snapshot(entry("revoked", { writerRevoked: true })),
    snapshot(entry("child", { parentThreadId: "turn-0" })),
    snapshot(entry("different-run"), { runId: "different" }),
    snapshot(entry("terminal"), { status: "completed", endedAt: 2 }),
  ];
  const result = await readAndroidActivity({
    threads: async () => [...candidates.map(({ summary, seq }) => ({ ...summary, seq })), entry("turn-0")],
    thread: async id => candidates.find(({ summary }) => summary.id === id)!,
  }, 300_000);
  expect(result).toMatchObject({ running: 8, waiting: 1, approvals: 1, expiresAt: 300_000, partial: true });
  expect(result.rows).toHaveLength(8);
  expect(result.rows[0]).toEqual({ state: "approval", link: "bosun://thread/review%3A1", title: "任".repeat(26) });
  expect(result.rows[1]?.link).toBe("bosun://thread/turn-7");
});

test("reset drains a snapshot read and prevents publication after sign-out", async () => {
  const started = Promise.withResolvers<void>();
  const resolved = Promise.withResolvers<ThreadSnapshot>();
  const commands: string[] = [];
  const summary = entry("waiting");
  setAndroidActivityPreferences({ enabled: true, showContent: false });
  const close = bindAndroidActivity({
    connection: () => "connected", subscribe: () => () => {}, threads: async () => [summary],
    async thread() { started.resolve(); return resolved.promise; },
  }, { account: "account", status: "ready", activityWriters: () => ({}), onChange: () => () => {} }, async command => {
    commands.push(command.command);
    return 1;
  });
  try {
    await started.promise;
    const clearing = close();
    resolved.resolve(snapshot(summary));
    await clearing;
    expect(commands).toEqual(["start", "clear"]);
  } finally {
    await close();
    setAndroidActivityPreferences({ enabled: false, showContent: false });
  }
});
