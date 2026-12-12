// The owner and the gate of a cancelled paused attempt (protocol §5.7), between two daemons: the cancel is journaled
// at once, its acknowledgement waits until every continue is proven finished or unable to run, and one completing step
// then cancels the pause and releases it.
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { THREAD_DELETE, type ThreadDeleteCommand } from "@bosun/identity";
import { commandDigest } from "@bosun/protocol";
import { ClaudeAdapter } from "./adapters/claude/adapter.ts";
import { fakeQueryFn, sdk } from "./adapters/claude/fake-query.ts";
import { until } from "./testing/e2e.ts";
import { ThreadDeletionWriter } from "./thread-deletion.ts";
import { pausedChild, type PausedChild } from "./testing/stop-proof.ts";

// Two daemons and a relay each; slow machines need more than the default.
setDefaultTimeout(30_000);
let t: PausedChild;
afterEach(async () => { await t?.cleanup(); });

const rows = () => t.target.store.log.db.query<{ run: string; delivery: string; settled: string | null; closed_at: number | null }, []>(
  "SELECT run, delivery, settled, closed_at FROM runtime_submission ORDER BY created_at, run").all();
const stopEffects = () => t.target.bosund.subtasks.journal.effects(500).filter(({ effect }) => effect.kind === "cancel_limit");
/** The periodic look, repeated until `done`: the stop is driven by it and by events. */
async function periods(done: () => boolean) {
  for (let i = 0; i < 40 && !done(); i++) {
    t.clock.period();
    await Bun.sleep(25);
  }
  expect(done()).toBe(true);
}
const reboot = async () => {
  t.child.boot = "boot-2";
  await periods(() => !t.target.bosund.subtasks.journal.stopRequested(t.attempt) && rows().every(row => row.closed_at !== null));
};
const cancelled = async () => {
  await t.released();
  expect(t.limit().status).toBe("cancelled");
  expect(t.limit().data).toMatchObject({ autoResume: false, resumeAt: null });
  expect(t.target.store.limitRuntime(t.childThread)).toBeNull();
  expect(rows().filter(row => row.closed_at === null)).toEqual([]);
  expect(stopEffects()).toEqual([]);
};

test("a cancel with no continue is complete at once", async () => {
  t = await pausedChild();
  expect(await t.cancel()).toMatchObject({ outcome: "accepted" });
  await cancelled();
  expect(t.child.starts).toHaveLength(0);
});

test("the cancel is recorded while a start is in flight, and a refused start releases it", async () => {
  t = await pausedChild();
  t.child.next = "hang";
  await t.autoResume();
  await until(() => !!t.child.release, 3000, "start in flight");
  expect(rows()).toMatchObject([{ delivery: "pending", settled: null, closed_at: null }]);
  await t.cancel();
  expect(await t.held()).toBe(true);
  // An in-flight start is never classified as unwritten.
  await periods(() => true);
  expect(rows()).toMatchObject([{ settled: null, closed_at: null }]);
  // The cancel is durable before the final gate, so the runtime writes nothing.
  t.child.release!("accept");
  await cancelled();
  expect(rows()).toMatchObject([{ delivery: "refused", settled: "refused" }]);
});

test("a confirmed continue that was live at the cancel is interrupted and released by its native end", async () => {
  t = await pausedChild();
  t.child.next = "accept";
  t.child.interruptEnds = false;
  expect(await t.resume()).toMatchObject({ outcome: "accepted", disposition: "dispatched" });
  // The continue was confirmed before the cancel: the attempt runs again and takes the running path.
  await until(() => t.row()?.state === "running", 3000, "running again");
  await t.cancel();
  expect(await t.held()).toBe(true);
  t.child.finish!("interrupted");
  await t.released();
  expect(rows()).toMatchObject([{ delivery: "accepted", settled: "native_end" }]);
  expect(rows()[0]!.closed_at).not.toBeNull();
});

test("a continue that ended before the cancel keeps done, and its row holds nothing", async () => {
  t = await pausedChild();
  t.child.next = "complete";
  await t.resume();
  await t.released("done");
  expect(rows()).toMatchObject([{ delivery: "accepted", settled: "native_end" }]);
  expect(rows()[0]!.closed_at).not.toBeNull();
  await t.cancel();
  expect(t.parent.bosund.subtasks.parent(t.task)?.state).toBe("done");
});

test("(A) a continue that hit the limit again leaves a newer pause, which the cancel ends", async () => {
  t = await pausedChild();
  const first = t.limit().data.pauseId;
  t.child.next = "limited";
  await t.resume();
  await until(() => t.limit().data.pauseId !== first && t.limit().status === "waiting", 3000, "newer pause");
  await until(() => t.row()?.state === "paused", 3000, "paused again");
  await t.cancel();
  await cancelled();
  expect(t.limit().data.pauseId).not.toBe(first);
  t.clock.jumpTo(t.clock.now() + 12 * 3_600_000);
  await Bun.sleep(100);
  expect(t.child.starts).toHaveLength(1);
});

test("(B) an unknown delivery holds the cancel until native history reports that turn finished", async () => {
  t = await pausedChild();
  t.child.next = "unknown";
  expect(await t.resume()).toMatchObject({ outcome: "indeterminate", reason: "delivery_unknown" });
  await t.cancel();
  expect(await t.held()).toBe(true);
  await periods(() => true);
  expect(await t.held()).toBe(true);
  // Closing the adapter, a timeout or a restart proves nothing; the runtime's record of the exact turn does.
  t.child.history.add(t.child.starts[0]!.message.item);
  await periods(() => !t.target.bosund.subtasks.journal.stopRequested(t.attempt));
  await t.released();
  expect(rows()).toMatchObject([{ settled: "native_end" }]);
  expect(t.child.starts).toHaveLength(1);
});

test("(B) an unknown delivery with no native end waits for a reboot, through duplicate cancels", async () => {
  t = await pausedChild();
  t.child.next = "unknown";
  await t.resume();
  await t.cancel();
  expect(await t.held()).toBe(true);
  // held() observes the durable cancel. Closing the adapter is a subsequent
  // asynchronous effect and is not itself proof that the turn ended.
  await until(() => t.child.closes > 0, 3000, "cancel closes the adapter");
  expect(t.child.closes).toBeGreaterThan(0);
  // A repeated cancel is held behind the same stop.
  await t.cancel();
  expect(await t.held()).toBe(true);
  expect(rows()).toMatchObject([{ delivery: "unknown", settled: null, closed_at: null }]);
  await reboot();
  await cancelled();
  expect(rows()).toMatchObject([{ settled: "rebooted" }]);
});

test("(B) on a shared server the live turn is left to end by itself and releases on its own report", async () => {
  t = await pausedChild();
  t.child.shared = true;
  t.child.next = "accept";
  t.child.interruptEnds = false;
  await t.resume();
  await until(() => t.row()?.state === "running", 3000, "running again");
  await t.cancel();
  await until(() => t.child.interrupts.length > 0, 3000, "interrupted");
  expect(await t.held()).toBe(true);
  expect(t.child.closes).toBe(0);
  t.child.finish!("interrupted");
  await t.released();
});

test("(D) a manual retry that replaced an unknown continue leaves both turns to be proven", async () => {
  t = await pausedChild();
  t.child.next = "unknown";
  await t.resume();
  t.child.next = "limited";
  await t.resume();
  expect(t.child.starts).toHaveLength(2);
  await until(() => t.row()?.state === "paused" && t.limit().status === "waiting", 3000, "newer pause");
  await t.cancel();
  expect(await t.held()).toBe(true);
  // The second turn ended before the cancel, so its row closed then; the first is still open.
  expect(rows()).toMatchObject([{ delivery: "unknown", settled: null, closed_at: null }, { delivery: "accepted", settled: "native_end" }]);
  expect(rows()[1]!.closed_at).not.toBeNull();
  await reboot();
  await cancelled();
});

test("(E) a running attempt's done waits for an earlier continue that is not proven finished", async () => {
  t = await pausedChild();
  t.child.next = "unknown";
  await t.resume();
  t.child.next = "complete";
  await t.resume();
  await until(() => t.row()?.state === "done", 3000, "child done");
  await Bun.sleep(150);
  expect(t.parent.bosund.subtasks.parent(t.task)?.state).not.toBe("done");
  t.child.boot = "boot-2";
  await periods(() => rows().every(row => row.closed_at !== null));
  await t.released("done");
});

test("a cancel committed during the probe leaves nothing to reserve", async () => {
  t = await pausedChild();
  const probe = Promise.withResolvers<void>();
  t.child.probeGate = probe.promise;
  await t.autoResume();
  await Bun.sleep(50);
  await t.cancel();
  await until(() => t.row()?.state === "cancelled", 3000, "cancel journaled");
  expect(await t.held()).toBe(true);
  probe.resolve();
  await cancelled();
  expect(rows()).toEqual([]);
  expect(t.child.starts).toHaveLength(0);
});

test("queued follow-ups of the attempt are cancelled inside the completing step", async () => {
  t = await pausedChild();
  const runtime = t.target.bosund.threads.get(t.childThread)!;
  runtime.writer.write({
    item: "itm_followup", kind: "user_message", status: "pending", ts: t.clock.now(),
    data: { text: "later", origin: "agent", from: t.thread, delivery: "queue", queue: { position: 1 }, clientTaskAttempt: t.attempt },
  });
  await t.cancel();
  await cancelled();
  expect(t.target.store.item(t.childThread, "itm_followup")?.status).toBe("cancelled");
  expect(t.target.bosund.subtasks.dispatchOpen(t.attempt)).toBe(false);
});

test("the stop holds while a follow-up of the attempt is being dispatched, and a later one writes nothing", async () => {
  t = await pausedChild();
  const runtime = t.target.bosund.threads.get(t.childThread)!;
  const followup = (dispatch?: { state: string }) => ({
    item: "itm_followup", kind: "user_message" as const, status: "pending" as const, ts: t.clock.now(),
    data: { text: "later", origin: "agent", from: t.thread, delivery: "queue", queue: { position: 1 },
      clientTaskAttempt: t.attempt, ...(dispatch && { dispatch }) },
  });
  runtime.writer.write(followup({ state: "dispatching" }));
  await t.cancel();
  expect(await t.held()).toBe(true);
  await periods(() => true);
  expect(t.limit().status).toBe("waiting");
  // Nothing of the attempt reaches a runtime while the cancel is recorded.
  const result = await runtime.startPeerFollowUp({ item: "itm_peer", text: "more", origin: "agent", from: t.thread },
    () => true, () => {});
  expect(result).toMatchObject({ refused: true });
  expect(t.target.store.item(t.childThread, "itm_peer")?.status).toBe("cancelled");
  runtime.writer.write(followup());
  await periods(() => !t.target.bosund.subtasks.journal.stopRequested(t.attempt));
  await cancelled();
});

test("Claude's rate-limit rejection without a result leaves an accepted submission open", async () => {
  const account = "acct_fixture";
  let starts = 0;
  t = await pausedChild({
    runtime: "claude",
    openAdapter: async (_info, config) => {
      const { fn } = fakeQueryFn(async q => {
        const continuing = starts++ > 0;
        // Only the local launcher runs. The fake SDK supplies every message.
        const receiver = continuing ? q.options.spawnClaudeCodeProcess!({
          command: "/bin/sleep", args: ["5"], cwd: config.cwd, env: {}, signal: new AbortController().signal,
        }) : undefined;
        try {
          await q.nextInput();
          q.emit(sdk.rateLimit("rejected", Math.floor(config.now!() / 1000) + 3600));
          if (!continuing) q.emit(sdk.result({ isError: true }));
        } finally {
          receiver?.kill("SIGTERM");
        }
      });
      const adapter = new ClaudeAdapter({ ...config, account, query: fn, resume: "sess_1" });
      return Object.assign(adapter, { checkLimit: async () => ({ account, quota: { state: "available" as const } }) });
    },
  });
  expect(await t.resume()).toMatchObject({ outcome: "accepted" });
  await until(() => t.limit().run !== t.pauseRun && t.limit().status === "waiting", 3000, "second Claude pause");
  expect(rows()).toMatchObject([{ delivery: "accepted", settled: null, closed_at: null }]);
  await t.cancel();
  expect(await t.held()).toBe(true);
  await reboot();
  await cancelled();
});

test("an unknown queued follow-up keeps the cancel held after a verified reboot", async () => {
  t = await pausedChild();
  t.child.next = "unknown";
  expect(await t.resume()).toMatchObject({ outcome: "indeterminate", reason: "delivery_unknown" });
  const runtime = t.target.bosund.threads.get(t.childThread)!;
  runtime.writer.write({
    item: "itm_followup", kind: "user_message", status: "pending", ts: t.clock.now(),
    data: { text: "later", origin: "agent", from: t.thread, delivery: "queue", queue: { position: 1 },
      clientTaskAttempt: t.attempt, dispatch: { state: "unknown" } },
  });
  await t.cancel();
  expect(await t.held()).toBe(true);
  t.child.boot = "boot-2";
  await periods(() => rows().some(row => row.settled === "rebooted"));
  expect(await t.held()).toBe(true);
  expect(t.target.bosund.subtasks.journal.stopRequested(t.attempt)).toBe(true);
  expect(t.target.store.item(t.childThread, "itm_followup")).toMatchObject({
    status: "pending", data: { dispatch: { state: "unknown" } },
  });
});

test("a missing worktree settles through the owner, closes no row and keeps the acknowledgement held", async () => {
  t = await pausedChild();
  t.child.next = "unknown";
  await t.resume();
  const runtime = t.target.bosund.threads.get(t.childThread)!;
  await runtime.settleMissingWorktree(() => { t.target.bosund.subtasks.loseWorkspace({ task: t.task, attempt: t.attempt }, t.childThread); });
  expect(t.limit().status).toBe("cancelled");
  expect(rows()).toMatchObject([{ settled: null, closed_at: null }]);
  await Bun.sleep(150);
  expect(t.parent.bosund.subtasks.parent(t.task)?.state).not.toBe("cancelled");
  t.child.boot = "boot-2";
  await periods(() => rows().every(row => row.closed_at !== null));
  await t.released();
});

test("one waiting stop does not hold up the daemon's other work", async () => {
  t = await pausedChild();
  t.child.next = "unknown";
  await t.resume();
  await t.cancel();
  expect(await t.held()).toBe(true);
  const other = await t.tool("spawn_task", {
    target: t.fx.peer.device, project: t.fx.project.id, runtime: "codex", text: "hit limit",
  }) as { attempt: string };
  await until(() => t.target.bosund.subtasks.journal.target(other.attempt)?.state === "pending_policy", 3000, "other task offered");
  await t.tool("cancel_task", { task: other.attempt.split(".")[0]! });
  await until(() => t.parent.bosund.subtasks.journal.parent(other.attempt)?.state === "cancelled", 3000, "other cancel done");
  expect(await t.held()).toBe(true);
});

test("the parent agent's own cancel takes the same stop", async () => {
  t = await pausedChild();
  t.child.next = "unknown";
  await t.resume();
  await t.tool("cancel_task", { task: t.task });
  expect(await t.held()).toBe(true);
  await reboot();
  await cancelled();
});

/** The daemon's own admission of a deletion of the child thread: its checks run inside the admission's transaction. */
function deleteChild() {
  const { bosund, store, identity } = t.target;
  const request: ThreadDeleteCommand = { op: THREAD_DELETE, thread: t.childThread, expiresAt: Date.now() + 60_000, ckpt: identity.list.checkpoint() };
  new ThreadDeletionWriter(store, identity, Date.now).admit(request, commandDigest(request), {
    graph: () => [],
    inspect: thread => (bosund as unknown as { inspectDeletion(id: string): { nonce: string; sources: string[] } }).inspectDeletion(thread),
    reauthorize: () => {},
  }, () => {});
}

test("deleting the child is busy while its stop or a turn of it is open, and the rows go with the thread afterwards", async () => {
  t = await pausedChild();
  t.child.next = "unknown";
  await t.resume();
  await t.cancel();
  expect(await t.held()).toBe(true);
  expect(t.target.store.deletionBusy(t.childThread)).toBe(true);
  expect(deleteChild).toThrow(expect.objectContaining({ code: "busy" }));
  await reboot();
  await cancelled();
  await until(() => !t.target.store.deletionBusy(t.childThread), 3000, "thread idle");
  await periods(() => {
    try { deleteChild(); return true; } catch { return false; }
  });
  expect(t.target.store.deletionFenced(t.childThread)).toBe(true);
});

test("an open row keeps a finished child thread from being deleted", async () => {
  t = await pausedChild();
  t.child.next = "unknown";
  await t.resume();
  t.child.next = "complete";
  await t.resume();
  await until(() => t.row()?.state === "done", 3000, "child done");
  await Bun.sleep(100);
  expect(deleteChild).toThrow(expect.objectContaining({ code: "busy" }));
  expect(t.target.store.deletionFenced(t.childThread)).toBe(false);
});

test("a reservation that finds the thread fenced for deletion writes nothing", async () => {
  t = await pausedChild();
  const probe = Promise.withResolvers<void>();
  t.child.probeGate = probe.promise;
  await t.autoResume();
  await Bun.sleep(50);
  const { db } = t.target.store.log;
  t.target.store.atomic(() => {
    db.run("INSERT INTO thread_delete_journal (account, writer, root, request_digest) VALUES ('a', 'w', ?, 'd')", [t.childThread]);
    db.run("INSERT INTO thread_delete_fence (thread, root, ordinal, nonce, epoch, seq, hash) VALUES (?, ?, 0, 'n', 1, 1, 'h')",
      [t.childThread, t.childThread]);
  });
  probe.resolve();
  await Bun.sleep(150);
  expect(rows()).toEqual([]);
  expect(t.child.starts).toHaveLength(0);
  expect(t.target.store.limitRuntime(t.childThread)?.handoff).toBeUndefined();
});

test("a redelivered cancel for an attempt whose records are gone says nothing until its obligation settles", async () => {
  t = await pausedChild();
  const id = { task: "tsk_gone", attempt: "tsk_gone.a1" };
  const sender = { device: t.fx.machine.device, role: "machine" as const };
  // What an earlier release leaves behind after deleting the child thread and its target row.
  t.target.store.durable(() => t.target.store.submissions.insert({
    run: "legacy:thr_gone:run_x", thread: "thr_gone", attempt: id.attempt, purpose: "legacy", runtime: "codex",
    boot: t.child.boot, createdAt: 1,
  }));
  const redeliver = () => {
    const tasks = t.target.bosund.subtasks;
    tasks.journal.atomic(() => (tasks as unknown as { receiveCancel(from: typeof sender, attempt: typeof id): void })
      .receiveCancel(sender, id));
  };
  const acks = () => t.target.bosund.subtasks.journal.effects(500)
    .filter(({ effect }) => effect.kind === "ack" && effect.ack.attempt === id.attempt);
  redeliver();
  expect(acks()).toEqual([]);
  await t.restart();
  redeliver();
  expect(acks()).toEqual([]);
  t.child.boot = "boot-2";
  await t.restart();
  await until(() => t.target.store.submissions.open({ attempt: id.attempt }).length === 0, 3000, "detached obligation settled");
  expect(t.target.store.submissions.get("legacy:thr_gone:run_x")).toMatchObject({ settled: "rebooted" });
  redeliver();
  expect(acks().length).toBeGreaterThan(0);
});

test("mixed versions: the held acknowledgement is the existing task_ack, and no successor starts while it is held", async () => {
  t = await pausedChild();
  t.child.next = "unknown";
  await t.resume();
  await t.cancel();
  expect(await t.held()).toBe(true);
  // An older parent reads exactly what it always has: no new field.
  const held = t.target.bosund.subtasks.journal.effects(500)
    .flatMap(({ effect }) => effect.kind === "ack" && effect.ack.attempt === t.attempt ? [effect.ack] : [])
    .filter(ack => ack.state === "cancelled");
  expect(held).toEqual([{ task: t.task, attempt: t.attempt, state: "cancelled" }]);
  // An agent's retry meanwhile may stage a new attempt, but it starts only after the old one has ended.
  await t.tool("retry_task", { task: t.task, runtime: "codex" }).catch(() => {});
  await Bun.sleep(200);
  expect(t.target.bosund.subtasks.journal.target(t.task + ".a2")).toBeNull();
  await reboot();
  await t.released().catch(() => {});
  expect(t.parent.bosund.subtasks.journal.parent(t.attempt)?.state).toBe("cancelled");
});
