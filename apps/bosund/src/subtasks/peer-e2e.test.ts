import { expect, test } from "bun:test";
import { provenanceHeader, type AdapterConfig, type BosunMode, type RunOutcome, type RuntimeAdapter, type StartRunInput } from "../adapters/types.ts";
import type { AdapterFactory } from "../thread.ts";
import { fixture, until } from "../testing/e2e.ts";
import { MAX_PEER_BATCH_BYTES } from "./index.ts";

interface ControlledTurn {
  thread: string;
  input: StartRunInput;
  provenance: string | null;
  taskMcp: AdapterConfig["taskMcp"];
  finish: (outcome?: Partial<RunOutcome>) => void;
}

function makeScriptedAdapters(options: {
  onStart?: (thread: string, input: StartRunInput, callIndex: number) =>
    Promise<"refused" | "transport_error" | "hold" | "complete"> | "refused" | "transport_error" | "hold" | "complete";
} = {}) {
  const turnsByThread = new Map<string, ControlledTurn[]>();
  const allTurns: ControlledTurn[] = [];
  let seq = 0;

  const openAdapter: AdapterFactory = async (info, config) => {
    const nativeId = `native_${++seq}_${info.thread}`;
    config.sink.nativeThread?.(nativeId);
    let active: string | null = null;
    let closed = false;
    return {
      runtime: info.runtime as RuntimeAdapter["runtime"],
      runtimeGen: config.runtimeGen,
      nativeThreadId: nativeId,
      steerSemantics: "same_turn",
      route: { provider: info.runtime, model: info.model ?? "test/model", mode: info.mode as BosunMode },
      get activeRunId() { return active; },
      get isClosed() { return closed; },
      async startRun(input: StartRunInput) {
        const list = turnsByThread.get(info.thread) ?? [];
        const callIndex = list.length;
        const action = (await options.onStart?.(info.thread, input, callIndex)) ?? "hold";
        if (action === "refused") {
          return { ok: false, code: "runtime_unavailable", failure: { class: "runtime_unavailable", retryable: false, message: "refused by test" } };
        }
        if (action === "transport_error") {
          return { ok: false, code: "runtime_error", failure: { class: "transport_error", retryable: true, message: "transport lost" } };
        }
        active = input.run;
        config.sink.record({
          kind: "user_message", item: input.message.item, run: input.run, ts: Date.now(), status: "completed",
          data: { text: input.message.text, origin: input.message.origin, from: input.message.from, delivery: input.delivery },
        });
        config.sink.record({ kind: "run", item: input.run, run: input.run, ts: Date.now(), status: "running", data: {} });
        let resolveDone!: (outcome: RunOutcome) => void;
        const done = new Promise<RunOutcome>(resolve => { resolveDone = resolve; });
        const turn: ControlledTurn = {
          thread: info.thread,
          input,
          provenance: provenanceHeader(input.message, config.childThread ?? false),
          taskMcp: config.taskMcp,
          finish(override?: Partial<RunOutcome>) {
            const outcome: RunOutcome = { run: input.run, status: "completed", ...override };
            config.sink.record({
              kind: "assistant_message", item: "asst_" + input.run, run: input.run, ts: Date.now(), status: "completed",
              data: { text: `done:${input.run}` },
            });
            config.sink.record({ kind: "run", item: input.run, run: input.run, ts: Date.now(), status: outcome.status, data: {} });
            config.taskMcp?.turnEnded?.(input.run);
            active = null;
            resolveDone(outcome);
          },
        };
        list.push(turn);
        turnsByThread.set(info.thread, list);
        allTurns.push(turn);
        if (action === "complete") queueMicrotask(() => turn.finish());
        return { ok: true, done };
      },
      async close() { closed = true; active = null; },
      async steer() { return { ok: false, code: "stale_run" }; },
      async interrupt() { return { ok: false, code: "stale_run" }; },
      async resolveApproval() { return { ok: false, code: "unknown_request" }; },
      async answer() { return { ok: false, code: "stale_question" }; },
    };
  };

  openAdapter.creationModeCap = () => "full_access";
  openAdapter.permissionModeCap = () => "full_access";
  return { openAdapter, turnsByThread, allTurns };
}

const decode = (reply: { content: { text: string }[] }) => JSON.parse(reply.content[0]!.text);

async function setupLocalPeerBosund(
  clock: { at: number },
  adapters: ReturnType<typeof makeScriptedAdapters>,
) {
  const f = await fixture({ signedRelay: true });
  const res = await f.bosund({
    now: () => clock.at,
    heartbeatMs: 0,
    openAdapter: adapters.openAdapter,
    taskMcp: {
      cap: () => "full_access",
      admit: () => ({ state: "accepted", cap: "full_access" }),
      targets: () => [{
        device: f.machine.device,
        name: "local-machine",
        online: true,
        lastSeen: clock.at,
        runtimes: [{ id: "claude", models: ["test/model"], loggedIn: true, limited: false }],
        projects: [{ id: f.project.id, name: f.project.id }],
        policy: "accept",
        taskOrchestrationV1: true,
      }],
    },
  });
  const parentThread = await f.createThread("claude", { mode: "full_access" });
  expect(await f.client.call({ op: "send", thread: parentThread, text: "Coordinate peers", delivery: "new" }))
    .toMatchObject({ outcome: "accepted" });
  await until(() => (adapters.turnsByThread.get(parentThread)?.length ?? 0) === 1, 3_000, "parent turn");
  const parentTurn = adapters.turnsByThread.get(parentThread)![0]!;
  return { f, ...res, parentThread, parentTurn };
}

test("idle peer wake preserves origin=agent, delivers once via deterministic command id, marks read_at, and lets woken sibling reply", async () => {
  const clock = { at: 1_000_000 };
  const adapters = makeScriptedAdapters();
  const { f, bosund, store, parentThread, parentTurn } = await setupLocalPeerBosund(clock, adapters);
  try {
    // Spawn local peer pair (fe <-> be)
    const spawned = decode(await parentTurn.taskMcp!.call("spawn_tasks", {
      tasks: [
        { target: f.machine.device, project: f.project.id, runtime: "claude", text: "Worker FE", clientKey: "fe", peers: ["be"] },
        { target: f.machine.device, project: f.project.id, runtime: "claude", text: "Worker BE", clientKey: "be", peers: ["fe"] },
      ],
    }, 1, new AbortController().signal));
    expect(spawned.error).toBeUndefined();
    expect(spawned.tasks).toHaveLength(2);
    const feRow = bosund.subtasks.parent(spawned.tasks[0].task)!;
    const beRow = bosund.subtasks.parent(spawned.tasks[1].task)!;

    await until(() =>
      (adapters.turnsByThread.get(feRow.childThread)?.length ?? 0) === 1 &&
      (adapters.turnsByThread.get(beRow.childThread)?.length ?? 0) === 1,
      5_000, "both children running",
    );
    const feTurn1 = adapters.turnsByThread.get(feRow.childThread)![0]!;
    const beTurn1 = adapters.turnsByThread.get(beRow.childThread)![0]!;

    // Complete BE turn 1 so BE becomes idle (done, followups open)
    beTurn1.finish();
    await until(() => bosund.subtasks.parent(beRow.task)?.state === "done", 3_000, "be done");

    // FE sends a peer message to idle BE
    const sent = decode(await feTurn1.taskMcp!.call("send_to_peer", {
      to: beRow.task,
      message: "Need cursor pagination field",
    }, 2, new AbortController().signal));
    expect(sent).toMatchObject({ from: feRow.task, to: beRow.task, status: "woken" });

    // Wait for BE to wake on its follow-up turn
    await until(() => (adapters.turnsByThread.get(beRow.childThread)?.length ?? 0) === 2, 5_000, "be woken turn");
    // Give microtasks/timers a moment to verify ZERO duplicate wake occurs (R4-H2)
    await Bun.sleep(50);
    expect(adapters.turnsByThread.get(beRow.childThread)).toHaveLength(2);

    const beWakeTurn = adapters.turnsByThread.get(beRow.childThread)![1]!;
    // R4-H1: Provenance MUST be origin="agent" from parentThread, NEVER "[from the user via <deviceId>]"!
    expect(beWakeTurn.input.message.origin).toBe("agent");
    expect(beWakeTurn.input.message.from).toBe(parentThread);
    expect(beWakeTurn.provenance).toBe(`[from the parent agent in ${parentThread}]`);
    expect(beWakeTurn.provenance).not.toContain("from the user via");
    expect(beWakeTurn.input.message.text).toContain("Need cursor pagination field");
    const persistedWake = store.items(beRow.childThread, "user_message").at(-1)!;
    expect(persistedWake.data.origin).toBe("agent");
    expect(persistedWake.data.from).toBe(parentThread);

    // R4-H2: Deterministic command ID "cmd_peer_<messageId>" recorded in outbox & command_ledger!
    const expectedCmdId = "cmd_peer_" + sent.id;
    const outboxIds = store.log.db.query<{ id: string }, [string]>(
      "SELECT id FROM ref_task_outbox WHERE attempt = ? AND id LIKE 'cmd_peer_%'",
    ).all(beRow.attempt).map(r => r.id);
    expect(outboxIds).toEqual([expectedCmdId]);

    // R4-H6: Prompt-injected peer message is marked both delivered_at and read_at so read_peer_inbox does not duplicate it
    await until(() => bosund.subtasks.journal.peerMessage(sent.id)?.deliveredAt !== null, 3_000, "peer marked delivered");
    expect(bosund.subtasks.journal.peerMessage(sent.id)?.readAt).toBeNumber();
    expect(bosund.subtasks.journal.countPeerInboxUnread(beRow.task, beRow.attempt)).toBe(0);
    const defaultInbox = decode(await beWakeTurn.taskMcp!.call("read_peer_inbox", {}, 3, new AbortController().signal));
    expect(defaultInbox.messages).toEqual([]);
    const fullInbox = decode(await beWakeTurn.taskMcp!.call("read_peer_inbox", { includeRead: true }, 4, new AbortController().signal));
    expect(fullInbox.messages).toHaveLength(1);
    expect(fullInbox.messages[0]).toMatchObject({ id: sent.id, body: "Need cursor pagination field" });

    // R4-H1: Woken idle BE can cleanly reply to FE via send_to_peer (NOT rejected with closed/stale_attempt)!
    const reply = decode(await beWakeTurn.taskMcp!.call("send_to_peer", {
      to: feRow.task,
      message: "Added nextCursor: string | null",
    }, 5, new AbortController().signal));
    expect(reply).toMatchObject({ from: beRow.task, fromAttempt: beRow.attempt, to: feRow.task, status: "queued" });
    const feInbox = decode(await feTurn1.taskMcp!.call("read_peer_inbox", {}, 6, new AbortController().signal));
    expect(feInbox.messages).toHaveLength(1);
    expect(feInbox.messages[0]).toMatchObject({ id: reply.id, from: beRow.task, body: "Added nextCursor: string | null" });

    // R4-H2: Re-delivering the exact same peer message (simulating retry/crash recovery) is deduplicated by command_ledger!
    const storedMsg = bosund.subtasks.journal.peerMessage(sent.id)!;
    const replayOutcome = await (bosund as unknown as { deliverPeerMessage(r: unknown, m: unknown): Promise<string> })
      .deliverPeerMessage(bosund.subtasks.parent(beRow.task)!, storedMsg);
    expect(replayOutcome).toBe("delivered");
    beWakeTurn.finish();
    await Bun.sleep(50);
    // Still only 2 turns on BE — zero duplicate execution!
    expect(adapters.turnsByThread.get(beRow.childThread)).toHaveLength(2);

    feTurn1.finish();
    parentTurn.finish();
  } finally {
    await f.cleanup();
  }
}, 15_000);

test("pumpTasks deletes dead peer_message effects and backs off without microtask spin on fenced or transient failures", async () => {
  const clock = { at: 2_000_000 };
  const adapters = makeScriptedAdapters();
  const { f, bosund, store, parentThread, parentTurn } = await setupLocalPeerBosund(clock, adapters);
  try {
    const spawned = decode(await parentTurn.taskMcp!.call("spawn_tasks", {
      tasks: [
        { target: f.machine.device, project: f.project.id, runtime: "claude", text: "Worker A", clientKey: "a", peers: ["b"] },
        { target: f.machine.device, project: f.project.id, runtime: "claude", text: "Worker B", clientKey: "b", peers: ["a"] },
      ],
    }, 1, new AbortController().signal));
    const aRow = bosund.subtasks.parent(spawned.tasks[0].task)!;
    const bRow = bosund.subtasks.parent(spawned.tasks[1].task)!;
    await until(() =>
      (adapters.turnsByThread.get(aRow.childThread)?.length ?? 0) === 1 &&
      (adapters.turnsByThread.get(bRow.childThread)?.length ?? 0) === 1,
      5_000, "both children running",
    );
    const aTurn = adapters.turnsByThread.get(aRow.childThread)![0]!;
    const bTurn = adapters.turnsByThread.get(bRow.childThread)![0]!;
    bTurn.finish();
    await until(() => bosund.subtasks.parent(bRow.task)?.state === "done", 3_000, "b done");

    // 1. Dead outbox cleanup: close followups on B, insert undelivered message + peer_message effect -> pumpTasks deletes it!
    bosund.subtasks.terminalResources({ task: bRow.task, attempt: bRow.attempt }, { followupsClosed: true });
    await until(() => bosund.subtasks.parent(bRow.task)?.outcome?.followupsClosed === true, 3_000, "followupsClosed ack");
    bosund.subtasks.journal.insertPeerMessage({
      id: "pmsg_dead_closed", parentThread, fromTask: aRow.task, fromAttempt: aRow.attempt,
      toTask: bRow.task, toAttempt: bRow.attempt, body: "dead", bodyBytes: 4,
      createdAt: clock.at, deliveredAt: null, readAt: null,
    });
    bosund.subtasks.journal.emit({
      kind: "peer_message", messageId: "pmsg_dead_closed", parentThread,
      from: { task: aRow.task, attempt: aRow.attempt }, to: { task: bRow.task, attempt: bRow.attempt },
      childThread: bRow.childThread, wake: true,
    });
    (bosund as unknown as { wakeTasks(): void }).wakeTasks();
    await until(() => !bosund.subtasks.journal.effects().some(({ effect }) =>
      effect.kind === "peer_message" && effect.messageId === "pmsg_dead_closed"), 2_000, "dead effect deleted");

    // 2. Transient delivery failure applies bounded backoff (no microtask spin) and drops at retry cap!
    aTurn.finish();
    await until(() => bosund.subtasks.parent(aRow.task)?.state === "done", 3_000, "a done");
    let deliverCalls = 0;
    const proto = bosund as unknown as {
      deliverPeerMessage: (row: unknown, msg: unknown) => Promise<"delivered" | "permanent" | "retry">;
      pumpTasks: (tasks: unknown) => void;
    };
    proto.deliverPeerMessage = async () => {
      deliverCalls++;
      return "retry";
    };
    bosund.subtasks.journal.insertPeerMessage({
      id: "pmsg_transient", parentThread, fromTask: bRow.task, fromAttempt: bRow.attempt,
      toTask: aRow.task, toAttempt: aRow.attempt, body: "transient", bodyBytes: 9,
      createdAt: clock.at, deliveredAt: null, readAt: null,
    });
    bosund.subtasks.journal.emit({
      kind: "peer_message", messageId: "pmsg_transient", parentThread,
      from: { task: bRow.task, attempt: bRow.attempt }, to: { task: aRow.task, attempt: aRow.attempt },
      childThread: aRow.childThread, wake: true,
    });

    // Pump once -> calls deliverPeerMessage ONCE, schedules backoff, NEVER spins!
    proto.pumpTasks(bosund.subtasks);
    await Bun.sleep(40);
    expect(deliverCalls).toBe(1);
    // Pumping again before backoff expires does NOT re-call deliverPeerMessage
    proto.pumpTasks(bosund.subtasks);
    await Bun.sleep(20);
    expect(deliverCalls).toBe(1);

    // Advance clock through remaining bounded retries until cap drops the effect cleanly
    for (let i = 0; i < 6; i++) {
      clock.at += 60_000;
      proto.pumpTasks(bosund.subtasks);
      await Bun.sleep(10);
    }
    expect(deliverCalls).toBe(6);
    expect(bosund.subtasks.journal.effects().some(({ effect }) =>
      effect.kind === "peer_message" && effect.messageId === "pmsg_transient")).toBe(false);

    // 3. Deletion-fenced child thread drops peer_message permanently on first pump without spinning
    const savedDeliver = Object.getPrototypeOf(bosund).deliverPeerMessage.bind(bosund);
    let fencedCalls = 0;
    proto.deliverPeerMessage = async (row, msg) => {
      fencedCalls++;
      return savedDeliver(row, msg);
    };
    const origDeletionFenced = store.deletionFenced.bind(store);
    store.deletionFenced = (thread: string) => thread === aRow.childThread || origDeletionFenced(thread);
    bosund.subtasks.journal.insertPeerMessage({
      id: "pmsg_fenced", parentThread, fromTask: bRow.task, fromAttempt: bRow.attempt,
      toTask: aRow.task, toAttempt: aRow.attempt, body: "fenced", bodyBytes: 6,
      createdAt: clock.at, deliveredAt: null, readAt: null,
    });
    bosund.subtasks.journal.emit({
      kind: "peer_message", messageId: "pmsg_fenced", parentThread,
      from: { task: bRow.task, attempt: bRow.attempt }, to: { task: aRow.task, attempt: aRow.attempt },
      childThread: aRow.childThread, wake: true,
    });
    proto.pumpTasks(bosund.subtasks);
    await until(() => !bosund.subtasks.journal.effects().some(({ effect }) =>
      effect.kind === "peer_message" && effect.messageId === "pmsg_fenced"), 2_000, "fenced effect dropped");
    await Bun.sleep(30);
    expect(fencedCalls).toBe(1);
    store.deletionFenced = origDeletionFenced;

    parentTurn.finish();
  } finally {
    await f.cleanup();
  }
}, 15_000);

test("observeChildRun chunks > 256 KiB peer follow-ups across turns with read_at and reverts/un-wedges on transport_error", async () => {
  const clock = { at: 3_000_000 };
  let transportFailChild: string | undefined;
  const adapters = makeScriptedAdapters({
    onStart: (thread, _input, callIndex) => {
      if (thread === transportFailChild && callIndex === 1) return "transport_error";
      return "hold";
    },
  });
  const { f, bosund, parentTurn } = await setupLocalPeerBosund(clock, adapters);
  try {
    // 1. Chunked follow-up delivery (> 256 KiB backlog delivered across 2 turns, each <= 256 KiB)
    const spawned = decode(await parentTurn.taskMcp!.call("spawn_tasks", {
      tasks: [
        { target: f.machine.device, project: f.project.id, runtime: "claude", text: "Sender", clientKey: "s", peers: ["r", "fail"] },
        { target: f.machine.device, project: f.project.id, runtime: "claude", text: "Receiver", clientKey: "r", peers: ["s"] },
        { target: f.machine.device, project: f.project.id, runtime: "claude", text: "FailTarget", clientKey: "fail", peers: ["s"] },
      ],
    }, 1, new AbortController().signal));
    const sRow = bosund.subtasks.parent(spawned.tasks[0].task)!;
    const rRow = bosund.subtasks.parent(spawned.tasks[1].task)!;
    const failRow = bosund.subtasks.parent(spawned.tasks[2].task)!;
    transportFailChild = failRow.childThread;

    await until(() =>
      (adapters.turnsByThread.get(sRow.childThread)?.length ?? 0) === 1 &&
      (adapters.turnsByThread.get(rRow.childThread)?.length ?? 0) === 1 &&
      (adapters.turnsByThread.get(failRow.childThread)?.length ?? 0) === 1,
      5_000, "all 3 children started",
    );
    const sTurn = adapters.turnsByThread.get(sRow.childThread)![0]!;
    const rTurn1 = adapters.turnsByThread.get(rRow.childThread)![0]!;
    const failTurn1 = adapters.turnsByThread.get(failRow.childThread)![0]!;

    // Queue 20 x 15 KiB messages (~300 KiB > 256 KiB) for running Receiver
    const payload = "p".repeat(15 * 1024);
    for (let i = 0; i < 20; i++) {
      const sent = decode(await sTurn.taskMcp!.call("send_to_peer", { to: rRow.task, message: payload }, 10 + i, new AbortController().signal));
      expect(sent.status).toBe("queued");
    }
    expect(bosund.subtasks.journal.countPeerInboxUnread(rRow.task, rRow.attempt)).toBe(20);

    // Finish Receiver turn 1 -> triggers chunk 1 follow-up turn (strictly <= 256 KiB)
    rTurn1.finish();
    await until(() => (adapters.turnsByThread.get(rRow.childThread)?.length ?? 0) === 2, 5_000, "receiver chunk 1");
    const rTurn2 = adapters.turnsByThread.get(rRow.childThread)![1]!;
    expect(Buffer.byteLength(rTurn2.input.message.text)).toBeLessThanOrEqual(MAX_PEER_BATCH_BYTES);
    expect(bosund.subtasks.undeliveredPeerMessages({ task: rRow.task, attempt: rRow.attempt }).length).toBeGreaterThan(0);

    // Finish Receiver turn 2 -> triggers chunk 2 follow-up turn delivering remaining messages
    rTurn2.finish();
    await until(() => (adapters.turnsByThread.get(rRow.childThread)?.length ?? 0) === 3, 5_000, "receiver chunk 2");
    const rTurn3 = adapters.turnsByThread.get(rRow.childThread)![2]!;
    expect(Buffer.byteLength(rTurn3.input.message.text)).toBeLessThanOrEqual(MAX_PEER_BATCH_BYTES);
    expect(bosund.subtasks.undeliveredPeerMessages({ task: rRow.task, attempt: rRow.attempt })).toHaveLength(0);
    expect(bosund.subtasks.journal.countPeerInboxUnread(rRow.task, rRow.attempt)).toBe(0);
    rTurn3.finish();
    await until(() => bosund.subtasks.parent(rRow.task)?.state === "done", 3_000, "receiver done");

    // 2. transport_error on peer follow-up does NOT silently lose messages or wedge child in "running"
    const failMsg = decode(await sTurn.taskMcp!.call("send_to_peer", {
      to: failRow.task, message: "must not be lost on transport_error",
    }, 100, new AbortController().signal));
    expect(failMsg.status).toBe("queued");
    failTurn1.finish();
    await until(() => bosund.subtasks.parent(failRow.task)?.state === "failed", 5_000, "fail target un-wedged to failed");
    const preserved = bosund.subtasks.journal.peerMessage(failMsg.id)!;
    expect(preserved.deliveredAt).toBeNull();
    expect(preserved.readAt).toBeNull();

    sTurn.finish();
    parentTurn.finish();
  } finally {
    await f.cleanup();
  }
}, 15_000);
