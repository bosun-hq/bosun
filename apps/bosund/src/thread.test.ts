import { expect, test } from "bun:test";
import { createAccount, createDevice } from "@bosun/identity";
import {
  NativeSessionMissing, provenanceHeader, type AdapterConfig, type CommandResult, type StartRunInput, type VerifiedAnswer,
} from "./adapters/types.ts";
import { SqliteEventLog } from "./eventlog.ts";
import type { IdentityProvider } from "./identity.ts";
import { DaemonStore } from "./store.ts";
import { SubtaskJournal, Subtasks } from "./subtasks/index.ts";
import { TaskTools, type TaskCaller, type TaskTarget } from "./subtasks/tools.ts";
import { ThreadRuntime, type AdapterFactory, type CommandContext } from "./thread.ts";
import { ThreadWriter } from "./writer.ts";

function makeRuntime({ now }: { now: () => number }) {
  const store = new DaemonStore(new SqliteEventLog(":memory:"));
  const machine = createDevice("machine");
  const threadKey = { id: "k1", key: crypto.getRandomValues(new Uint8Array(32)) };
  const identity = { machine, threadKey: () => threadKey } as unknown as IdentityProvider;
  const thread = "thr_thread_test";
  store.createThread({
    thread, runtime: "claude", project: "prj_test", cwd: "/tmp/fixture", model: "claude-test", mode: "full_access",
  }, now());
  const writer = new ThreadWriter(thread, store, identity, () => {});
  writer.write({
    kind: "thread", item: "itm_thread", ts: now(), status: "completed",
    data: { runtime: "claude", model: "claude-test", mode: "full_access", runtimeEpoch: 0 },
  });

  const logs: string[] = [];
  const starts: { runtime: string; native: string; input: StartRunInput }[] = [];
  let openSeq = 0;
  let failMissingResume: string | undefined;
  let emitToolImageOnNextRun = false;
  const answered: VerifiedAnswer[] = [];
  let answerResult: CommandResult = { ok: false, code: "stale_question" };

  const openAdapter: AdapterFactory = async (info, config: AdapterConfig) => {
    const runtime = info.runtime as "claude" | "codex" | "dsh";
    const native = config.resume ?? `${runtime}-sess-${++openSeq}`;
    if (config.resume && config.resume === failMissingResume) throw new NativeSessionMissing();
    config.sink.nativeThread?.(native);
    let active: string | null = null;
    return {
      runtime,
      runtimeGen: config.runtimeGen,
      nativeThreadId: native,
      steerSemantics: "same_turn",
      route: { provider: runtime, model: config.model ?? info.model, mode: "full_access" },
      get activeRunId() { return active; },
      activeAccount: async () => "acct_local",
      nativeStateKey: "state_local",
      estimateInputTokens: text => Math.ceil(text.length / 4),
      startRun: async input => {
        starts.push({ runtime, native, input });
        const ts = config.now!();
        active = input.run;
        config.sink.record({
          kind: "user_message", item: input.message.item, run: input.run, ts, status: "completed",
          data: {
            text: input.message.text, from: input.message.from, origin: input.message.origin, delivery: input.delivery,
            ...(input.message.attachments && { attachments: input.message.attachments }),
          },
        });
        if (runtime === "claude") config.sink.nativeMessageAccepted?.(input.run, input.message.item);
        config.sink.record({ kind: "run", item: input.run, run: input.run, ts, status: "running", data: { trigger: input.trigger } });
        if (emitToolImageOnNextRun) {
          emitToolImageOnNextRun = false;
          config.sink.record({
            kind: "tool_call", item: input.run + "_tool", run: input.run, ts, status: "completed",
            data: {
              name: "render_preview",
              output: {
                content: [{
                  type: "image",
                  mimeType: "image/png",
                  data: Buffer.from("SENSITIVE_INLINE_BASE64_SCREENSHOT_PAYLOAD").toString("base64"),
                }],
              },
            },
          });
        }
        config.sink.record({
          kind: "assistant_message", item: input.run + "_reply", run: input.run, ts, status: "completed",
          data: { text: "Reply to " + input.message.text },
        });
        config.sink.record({ kind: "run", item: input.run, run: input.run, ts, status: "completed", data: { trigger: input.trigger } });
        active = null;
        return { ok: true, done: Promise.resolve({ run: input.run, status: "completed" }) };
      },
      async close() { active = null; },
      async steer() { return { ok: false, code: "stale_run" }; },
      async interrupt() { return { ok: false, code: "stale_run" }; },
      async resolveApproval() { return { ok: false, code: "unknown_request" }; },
      async answer(input) { answered.push(input); return answerResult; },
    };
  };

  const runtime = new ThreadRuntime(store.thread(thread)!, writer, {
    store,
    secrets: () => null,
    openAdapter,
    frame: () => {},
    log: line => logs.push(line),
    now,
    canDispatch: () => true,
    canDispatchTaskInput: () => true,
    heartbeatMs: 0,
  });

  const ctx = (id: string): CommandContext => ({
    id, from: "dev_client", to: machine.device, persist: () => {},
  });

  return {
    store, writer, runtime, logs, starts, thread, ctx, answered,
    setAnswerResult: (result: CommandResult) => { answerResult = result; },
    setMissingResume: (native?: string) => { failMissingResume = native; },
    setEmitToolImage: (enabled: boolean) => { emitToolImageOnNextRun = enabled; },
  };
}

test("ThreadRuntime tracks nativeSession.lastActiveAt, exposes warm/cold TTL diagnostics, and logs cold rebuild reasons without plaintext", async () => {
  const clock = { at: 1_000_000 };
  const t = makeRuntime({ now: () => clock.at });
  try {
    // Initially no session -> cold (new_session)
    expect(t.runtime.promptCacheDiagnostics("claude")).toMatchObject({
      runtime: "claude", status: "cold", coldReason: "new_session", lastActiveAt: null, reusedSession: false,
    });

    // Run turn 1 on Claude -> lastActiveAt updated and cache is warm
    await t.runtime.apply({ op: "send", thread: t.thread, text: "SECRET_USER_PROMPT_ALPHA", delivery: "new" }, t.ctx("cmd_1"));
    const claudeSession = t.store.nativeSession(t.thread, "claude")!;
    expect(claudeSession.lastActiveAt).toBe(1_000_000);
    expect(claudeSession.lastSuccessAt).toBe(1_000_000);
    expect(t.runtime.promptCacheDiagnostics("claude")).toEqual({
      runtime: "claude",
      status: "warm",
      ttlMs: 300_000,
      lastActiveAt: 1_000_000,
      idleMs: 0,
      remainingTtlMs: 300_000,
      reusedSession: true,
    });

    // Advance 2 minutes -> still warm
    clock.at += 120_000;
    expect(t.runtime.promptCacheDiagnostics("claude")).toMatchObject({
      status: "warm", idleMs: 120_000, remainingTtlMs: 180_000,
    });

    // Switch to Codex, send a turn with a redacted attachment + base64 tool image
    await t.runtime.configureRuntime("codex", "codex-test");
    t.setEmitToolImage(true);
    clock.at += 60_000; // now at +3m
    await t.runtime.apply({
      op: "send", thread: t.thread, text: "Inspect attached diagram", delivery: "new",
    }, t.ctx("cmd_2"));
    // Write a completed attachment message to exercise attachment delta handoff without needing blob download spool
    t.writer.write({
      kind: "user_message", item: "itm_att_turn", run: "run_att", ts: clock.at, status: "completed",
      data: {
        text: "Follow-up screenshot",
        attachments: [{
          id: "att_shot", name: "/Users/alice/private/shot.png", mime: "image/png", size: 4_096,
          blob: "blb_shot1", fileKey: "fk_secret_do_not_leak",
        }],
      },
    });

    // Advance past Claude's 5-minute TTL (+6m since last Claude activity) -> Claude cache is now cold (ttl_expired)
    clock.at = 1_000_000 + 360_000;
    expect(t.runtime.promptCacheDiagnostics("claude")).toMatchObject({
      runtime: "claude", status: "cold", coldReason: "ttl_expired", idleMs: 360_000, remainingTtlMs: 0,
    });

    // Return to Claude -> resumes original session with attachment-preserving delta & logs ttl_expired without plaintext
    await t.runtime.configureRuntime("claude", "claude-test");
    await t.runtime.apply({ op: "send", thread: t.thread, text: "Continue after switch", delivery: "new" }, t.ctx("cmd_3"));

    const resumed = t.starts.at(-1)!;
    expect(resumed.native).toBe(claudeSession.native);
    expect(resumed.input.recoveredContext).toContain("[attachment: shot.png, image/png, 4096B, blob=blb_shot1]");
    expect(resumed.input.recoveredContext).toContain("Tool finished: render_preview [attachment: unnamed, image/png,");
    expect(resumed.input.recoveredContext).not.toContain("/Users/alice/private");
    expect(resumed.input.recoveredContext).not.toContain("fk_secret_do_not_leak");
    expect(resumed.input.recoveredContext).not.toContain("SENSITIVE_INLINE_BASE64");
    expect(t.store.nativeSession(t.thread, "claude")?.lastActiveAt).toBe(clock.at);
    expect(t.runtime.promptCacheDiagnostics("claude").status).toBe("warm");

    // Verify local diagnostic logs contain cache-cold reason & bytes, and NEVER leak plaintext or secrets!
    const joinedLogs = t.logs.join("\n");
    expect(joinedLogs).toContain("cache=cold");
    expect(joinedLogs).toContain("ttl_expired");
    expect(joinedLogs).toContain("context recovery");
    expect(joinedLogs).not.toContain("SECRET_USER_PROMPT_ALPHA");
    expect(joinedLogs).not.toContain("fk_secret_do_not_leak");
    expect(joinedLogs).not.toContain("shot.png");
    expect(joinedLogs).not.toContain("/Users/alice");

    // Simulate missing native session recovery -> logs session_replaced cleanly
    t.setMissingResume(claudeSession.native);
    await t.runtime.closeIdleWorkspaceAdapter();
    clock.at += 10_000;
    await t.runtime.apply({ op: "send", thread: t.thread, text: "Trigger session replacement", delivery: "new" }, t.ctx("cmd_4"));
    expect(t.logs.some(line => line.includes("context recovery") && line.includes("reason=session_replaced") && line.includes("replacement=resume_failed"))).toBe(true);

    // Backwards clock skew on a warm session reports status="unknown" instead of falsely warm
    clock.at -= 60_000;
    expect(t.runtime.promptCacheDiagnostics("claude")).toMatchObject({
      runtime: "claude", status: "unknown", idleMs: null, remainingTtlMs: null, reusedSession: true,
    });
    clock.at += 60_000;

    // Manual session_restart opens a fresh 0-turn session without setting lastActiveAt -> cold (new_session), NOT warm!
    t.setMissingResume(undefined);
    await t.runtime.apply({ op: "session_restart", thread: t.thread }, t.ctx("cmd_restart"));
    const restarted = t.store.nativeSession(t.thread, "claude")!;
    expect(restarted.turns).toBe(0);
    expect(restarted.lastActiveAt).toBeUndefined();
    expect(restarted.lastSuccessAt).toBeUndefined();
    expect(t.runtime.promptCacheDiagnostics("claude")).toEqual({
      runtime: "claude",
      status: "cold",
      ttlMs: 300_000,
      lastActiveAt: null,
      idleMs: null,
      remainingTtlMs: 0,
      reusedSession: false,
      coldReason: "new_session",
    });
  } finally {
    await t.runtime.close();
    t.store.close();
  }
});

test("ThreadRuntime.applyTaskSend decouples attempt fencing from sender provenance so agent wakes never spoof origin=user", async () => {
  const clock = { at: 2_000_000 };
  const t = makeRuntime({ now: () => clock.at });
  try {
    // Machine-originated task_send with attemptFence (e.g. idle done v1 child wake) MUST persist origin="agent"
    const res = await t.runtime.applyTaskSend(
      { text: "wake peer payload", delivery: "queue" },
      t.ctx("cmd_peer_wake_1"),
      { parent: "thr_parent_1", origin: "agent", followUp: false, attemptFence: "tsk_child.a1" },
    );
    expect(res).toMatchObject({ outcome: "accepted", disposition: "queued" });
    while (t.starts.length < 1) await Bun.sleep(2);
    const started = t.starts.at(-1)!;
    expect(started.input.message.origin).toBe("agent");
    expect(started.input.message.from).toBe("thr_parent_1");
    expect(provenanceHeader(started.input.message, true)).toBe("[from the parent agent in thr_parent_1]");
    const persisted = t.store.items(t.thread, "user_message").at(-1)!;
    expect(persisted.data.origin).toBe("agent");
    expect(persisted.data.from).toBe("thr_parent_1");

    // Client-originated task_send persists origin="user" with client device ID
    await t.runtime.applyTaskSend(
      { text: "user follow-up", delivery: "queue" },
      t.ctx("cmd_client_wake_1"),
      { parent: "thr_parent_1", origin: "user", followUp: false, attemptFence: "tsk_child.a1" },
    );
    while (t.starts.length < 2) await Bun.sleep(2);
    const clientStarted = t.starts.at(-1)!;
    expect(clientStarted.input.message.origin).toBe("user");
    expect(clientStarted.input.message.from).toBe("dev_client");
    expect(provenanceHeader(clientStarted.input.message, true)).toBe("[from the user via dev_client]");
  } finally {
    await t.runtime.close();
    t.store.close();
  }
});

test("ThreadRuntime attaches child task/attempt identity onto TaskCaller for peer mailbox fencing", async () => {
  const { keys: { account } } = createAccount();
  const machine = createDevice("machine");
  const target = machine;
  const store = new DaemonStore(new SqliteEventLog(":memory:"));
  try {
    const journal = new SubtaskJournal(store.log.db);
    const subtasks = new Subtasks(machine.device, journal, () => 1000, undefined, undefined, { account });
    const targetInfo: TaskTarget = {
      device: target.device, name: "target", online: true, lastSeen: 100,
      runtimes: [{ id: "claude", models: ["m"], loggedIn: true, limited: false }],
      projects: [{ id: "prj_1", name: "prj_1" }], policy: "accept",
      taskOrchestrationV1: true,
    };
    const tools = new TaskTools(subtasks, {
      account, targets: () => [targetInfo], cap: () => "full_access",
      authorize: async (_c, _a, _d, commit) => { commit(); return true; },
      send: async () => ({ outcome: "queued" }), read: async () => ({}), preflight: () => {}, wake: () => {},
    });
    const parentBound = tools.bind({
      thread: "thr_parent", run: "run_p", runtimeGen: "gen_p", mode: "full_access",
      signal: new AbortController().signal, current: () => true, toolTimeoutSec: 180,
    });
    const batch = JSON.parse((await parentBound("spawn_tasks", {
      tasks: [
        { target: target.device, project: "prj_1", runtime: "claude", text: "Worker A", clientKey: "a", peers: ["b"] },
        { target: target.device, project: "prj_1", runtime: "claude", text: "Worker B", clientKey: "b", peers: ["a"] },
      ],
    }, 1, new AbortController().signal)).content[0]!.text);
    const rowA = subtasks.parent(batch.tasks[0].task)!;
    const rowB = subtasks.parent(batch.tasks[1].task)!;
    subtasks.observeAck({ device: target.device, role: "machine" }, { task: rowA.task, attempt: rowA.attempt, state: "accepted" });
    subtasks.observeAck({ device: target.device, role: "machine" }, { task: rowA.task, attempt: rowA.attempt, state: "running" });
    subtasks.observeAck({ device: target.device, role: "machine" }, { task: rowB.task, attempt: rowB.attempt, state: "accepted" });
    subtasks.observeAck({ device: target.device, role: "machine" }, { task: rowB.task, attempt: rowB.attempt, state: "running" });

    // Create child ThreadRuntime for Worker A with header.data.parent pointing to rowA
    const threadKey = { id: "k1", key: crypto.getRandomValues(new Uint8Array(32)) };
    const identity = { machine, threadKey: () => threadKey } as unknown as IdentityProvider;
    store.createThread({
      thread: rowA.childThread, runtime: "claude", project: "prj_1", cwd: "/tmp/fixture", model: "m", mode: "full_access",
    }, 1000);
    const writerA = new ThreadWriter(rowA.childThread, store, identity, () => {});
    writerA.write({
      kind: "thread", item: "itm_thread", ts: 1000, status: "completed",
      data: {
        runtime: "claude", model: "m", mode: "full_access",
        parent: { thread: "thr_parent", task: rowA.task, attempt: rowA.attempt, run: "run_p" },
      },
    });

    let capturedTaskMcp: AdapterConfig["taskMcp"];
    let peerSendReply: unknown;
    const openAdapter: AdapterFactory = async (info, config) => {
      capturedTaskMcp = config.taskMcp;
      config.sink.nativeThread?.("claude-child-a");
      let active: string | null = null;
      return {
        runtime: "claude", runtimeGen: config.runtimeGen, nativeThreadId: "claude-child-a",
        steerSemantics: "same_turn", route: { provider: "claude", model: "m", mode: "full_access" },
        get activeRunId() { return active; },
        startRun: async input => {
          active = input.run;
          const reply = await capturedTaskMcp!.call("send_to_peer", { to: rowB.task, message: "hello from child A" }, 1, new AbortController().signal);
          peerSendReply = JSON.parse(reply.content[0]!.text);
          active = null;
          return { ok: true, done: Promise.resolve({ run: input.run, status: "completed" }) };
        },
        async close() { active = null; },
        async steer() { return { ok: false, code: "stale_run" }; },
        async interrupt() { return { ok: false, code: "stale_run" }; },
        async resolveApproval() { return { ok: false, code: "unknown_request" }; },
        async answer() { return { ok: false, code: "stale_question" }; },
      };
    };

    const childRuntime = new ThreadRuntime(store.thread(rowA.childThread)!, writerA, {
      store, secrets: () => null, taskTools: tools, openAdapter, frame: () => {}, log: () => {},
      now: () => 1000, canDispatch: () => true, heartbeatMs: 0,
    });
    try {
      await childRuntime.startTask(
        { item: "itm_start", text: "Worker A", origin: "agent", from: "thr_parent" },
        () => true,
        () => {},
      );
      expect(peerSendReply).toMatchObject({ from: rowA.task, fromAttempt: rowA.attempt, to: rowB.task, status: "queued" });
      expect(journal.peerInbox(rowB.task, rowB.attempt)).toMatchObject([{ fromTask: rowA.task, body: "hello from child A" }]);
    } finally {
      await childRuntime.close();
    }
  } finally {
    store.close();
  }
});

test("a decline reaches the adapter only for a card that offers it, and a refused answer leaves the card waiting", async () => {
  const t = makeRuntime({ now: () => 1000 });
  try {
    await t.runtime.apply({ op: "send", thread: t.thread, text: "ask", delivery: "new" }, t.ctx("cmd_1"));
    const card = (item: string, extra: Record<string, unknown>) => t.writer.write({
      kind: "question", item, ts: 1000, status: "waiting",
      data: { request: `qst_${item}`, questions: [{ id: "q1", prompt: "Which?" }], answer: null, bind: "bnd", runtimeGen: "gen", ...extra },
    });
    card("itm_plain", {});
    card("itm_declinable", { declinable: true });
    const answer = (item: string, id: string, decline?: true) => t.runtime.apply({
      op: "answer", thread: t.thread, item, request: `qst_${item}`, bind: "bnd", answer: {}, origin: "user",
      ...(decline && { decline }),
    }, t.ctx(id));
    t.setAnswerResult({ ok: true });

    await expect(answer("itm_plain", "cmd_2", true)).rejects.toMatchObject({ code: "invalid_answer" });
    expect(t.answered).toEqual([]);
    expect(await answer("itm_declinable", "cmd_3", true)).toMatchObject({ outcome: "accepted" });
    expect(t.answered.at(-1)).toMatchObject({ item: "itm_declinable", decline: true, by: "dev_client" });
    await answer("itm_plain", "cmd_4");
    expect(t.answered.at(-1)).not.toHaveProperty("decline");

    t.setAnswerResult({ ok: false, code: "invalid_answer", message: "no answer (q1)" });
    await expect(answer("itm_declinable", "cmd_5")).rejects.toMatchObject({ code: "invalid_answer" });
    expect(t.store.item(t.thread, "itm_declinable")?.status).toBe("waiting");
  } finally {
    await t.runtime.close();
    t.store.close();
  }
});

function makeSlowColdStartRuntime(options: { failOpen?: boolean } = {}) {
  const store = new DaemonStore(new SqliteEventLog(":memory:"));
  const machine = createDevice("machine");
  const threadKey = { id: "k1", key: crypto.getRandomValues(new Uint8Array(32)) };
  const identity = { machine, threadKey: () => threadKey } as unknown as IdentityProvider;
  const thread = "thr_cold_queue";
  let nowValue = 10_000;
  const now = () => ++nowValue;
  store.createThread({
    thread, runtime: "claude", project: "prj_test", cwd: "/tmp/fixture", model: "claude-test", mode: "full_access",
  }, now());
  const writer = new ThreadWriter(thread, store, identity, () => {});
  writer.write({
    kind: "thread", item: "itm_thread", ts: now(), status: "completed",
    data: { runtime: "claude", model: "claude-test", mode: "full_access", runtimeEpoch: 0 },
  });

  let releaseOpen!: () => void;
  const openGate = new Promise<void>(resolve => { releaseOpen = resolve; });
  let openCalls = 0;
  const delivered: string[] = [];

  const openAdapter: AdapterFactory = async (info, config: AdapterConfig) => {
    openCalls++;
    await openGate;
    if (options.failOpen) throw new Error("cold start failed");
    const native = `claude-cold-${openCalls}`;
    config.sink.nativeThread?.(native);
    let active: string | null = null;
    return {
      runtime: "claude",
      runtimeGen: config.runtimeGen,
      nativeThreadId: native,
      steerSemantics: "same_turn",
      route: { provider: info.runtime, model: config.model ?? info.model, mode: "full_access" },
      get activeRunId() { return active; },
      activeAccount: async () => "acct_local",
      nativeStateKey: "state_local",
      estimateInputTokens: text => Math.ceil(text.length / 4),
      startRun: async input => {
        delivered.push(input.message.text);
        const ts = config.now!();
        active = input.run;
        config.sink.record({
          kind: "user_message", item: input.message.item, run: input.run, ts, status: "completed",
          data: { text: input.message.text, from: input.message.from, origin: input.message.origin, delivery: input.delivery },
        });
        config.sink.nativeMessageAccepted?.(input.run, input.message.item);
        config.sink.record({ kind: "run", item: input.run, run: input.run, ts, status: "running", data: { trigger: input.trigger } });
        config.sink.record({ kind: "assistant_message", item: `${input.run}_reply`, run: input.run, ts, status: "completed", data: { text: "ok" } });
        config.sink.record({ kind: "run", item: input.run, run: input.run, ts, status: "completed", data: { trigger: input.trigger } });
        active = null;
        return { ok: true, done: Promise.resolve({ run: input.run, status: "completed" }) };
      },
      async close() { active = null; },
      async steer() { return { ok: false, code: "stale_run" }; },
      async interrupt() { return { ok: false, code: "stale_run" }; },
      async resolveApproval() { return { ok: false, code: "unknown_request" }; },
      async answer() { return { ok: false, code: "stale_question" }; },
    };
  };

  const runtime = new ThreadRuntime(store.thread(thread)!, writer, {
    store,
    secrets: () => null,
    openAdapter,
    frame: () => {},
    log: () => {},
    now,
    canDispatch: () => true,
    heartbeatMs: 0,
  });

  const ctx = (id: string): CommandContext => ({
    id, from: "dev_client", to: machine.device, persist: () => {},
  });

  return { store, runtime, thread, ctx, releaseOpen, delivered, openCalls: () => openCalls };
}

test("rapid delivery:queue sends persist immediately during cold-start open and dispatch in FIFO order", async () => {
  const t = makeSlowColdStartRuntime();
  try {
    const start = performance.now();
    const results = [];
    for (let i = 1; i <= 5; i++) {
      results.push(await t.runtime.apply(
        { op: "send", thread: t.thread, text: `queued-${i}`, delivery: "queue" },
        t.ctx(`cmd_q_${i}`),
      ));
    }
    const elapsed = performance.now() - start;

    // Every queued send must persist immediately without waiting for cold-start ensureAdapter().
    expect(elapsed).toBeLessThan(100);
    for (const res of results) {
      expect(res).toMatchObject({ outcome: "accepted", disposition: "queued" });
    }
    // Re-entrancy guard in dispatchNext() ensures only a single cold-start open is triggered.
    await Bun.sleep(10);
    expect(t.openCalls()).toBe(1);

    // Releasing the cold-start adapter dispatches all 5 messages strictly FIFO.
    t.releaseOpen();
    for (let i = 0; i < 200 && t.delivered.length < 5; i++) await Bun.sleep(5);
    expect(t.delivered).toEqual(["queued-1", "queued-2", "queued-3", "queued-4", "queued-5"]);
  } finally {
    t.releaseOpen();
    await t.runtime.close();
    t.store.close();
  }
});

test("queue_edit (cancel, text, promote) works smoothly during cold-start and advances to item 2 when item 1 is cancelled", async () => {
  const t = makeSlowColdStartRuntime();
  try {
    const q1 = await t.runtime.apply({ op: "send", thread: t.thread, text: "first", delivery: "queue" }, t.ctx("cmd_1"));
    const q2 = await t.runtime.apply({ op: "send", thread: t.thread, text: "second", delivery: "queue" }, t.ctx("cmd_2"));
    await Bun.sleep(10);
    expect(t.openCalls()).toBe(1);

    // Edit q2, cancel q1, and verify promote fails fast with stale_run — all while cold-start is still blocked!
    const editStart = performance.now();
    expect(await t.runtime.apply(
      { op: "queue_edit", thread: t.thread, queuedItem: q2.item!, action: "text", text: "second-edited" },
      t.ctx("cmd_edit"),
    )).toMatchObject({ outcome: "accepted", disposition: "applied" });
    expect(await t.runtime.apply(
      { op: "queue_edit", thread: t.thread, queuedItem: q1.item!, action: "cancel" },
      t.ctx("cmd_cancel"),
    )).toMatchObject({ outcome: "accepted", disposition: "applied" });
    await expect(t.runtime.apply(
      { op: "queue_edit", thread: t.thread, queuedItem: q2.item!, action: "promote", expectedRun: "run_none" },
      t.ctx("cmd_promote"),
    )).rejects.toMatchObject({ code: "stale_run" });
    expect(performance.now() - editStart).toBeLessThan(100);

    // Once cold-start finishes, q1 stays cancelled and q2 (edited) dispatches automatically without getting stranded!
    t.releaseOpen();
    for (let i = 0; i < 200 && t.delivered.length < 1; i++) await Bun.sleep(5);
    expect(t.delivered).toEqual(["second-edited"]);
    expect(t.store.item(t.thread, q1.item!)?.status).toBe("cancelled");
  } finally {
    t.releaseOpen();
    await t.runtime.close();
    t.store.close();
  }
});

test("cold-start open failure refuses the head queued item only once even when multiple items were queued", async () => {
  const t = makeSlowColdStartRuntime({ failOpen: true });
  try {
    const q1 = await t.runtime.apply({ op: "send", thread: t.thread, text: "first", delivery: "queue" }, t.ctx("cmd_f1"));
    await t.runtime.apply({ op: "send", thread: t.thread, text: "second", delivery: "queue" }, t.ctx("cmd_f2"));
    await t.runtime.apply({ op: "send", thread: t.thread, text: "third", delivery: "queue" }, t.ctx("cmd_f3"));
    await Bun.sleep(10);
    expect(t.openCalls()).toBe(1);

    t.releaseOpen();
    for (let i = 0; i < 200; i++) {
      const head = t.store.item(t.thread, q1.item!);
      if ((head?.data.dispatch as { state?: string } | undefined)?.state === "refused") break;
      await Bun.sleep(5);
    }
    await Bun.sleep(20);
    expect(t.openCalls()).toBe(1);
    expect(t.store.item(t.thread, q1.item!)).toMatchObject({
      status: "pending",
      data: { dispatch: { state: "refused", reason: "runtime_unavailable" } },
    });
    // Only 1 header + 3 queued pending writes + 1 refusal write = 5 records total (no duplicate refusals).
    expect(t.store.log.head(t.thread)?.seq).toBe(5);
  } finally {
    t.releaseOpen();
    await t.runtime.close();
    t.store.close();
  }
});
