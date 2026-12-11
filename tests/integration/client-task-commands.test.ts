// Signed `task_cancel` (client form, §8.1a), `task_reopen` and `task_retry` (§8.8) through the real CommandClient with a fake relay connection,
// and the invocation-time checks of SignedCommandDataSource. The writer's answers are built with the fixture keys, so the replies
// are authenticated like a real writer's.
import { describe, expect, test } from "bun:test";
import { buildCommand, DeviceList, openCommand, parseCheckpoint } from "@bosun/identity";
import { commandDigest, ProtocolError, retryActionDigest, type CommandEnvelope, type RecordBody, type RetryAction } from "@bosun/protocol";
import { CommandClient, type CommandConnection, type CommandIdentity } from "../../apps/client/src/commands/client.ts";
import { SignedCommandDataSource } from "../../apps/client/src/commands/data-source.ts";
import { resultCommandId } from "../../apps/client/src/commands/result.ts";
import { account, ACTIVE, fixtureEntries, mini, phone } from "../../packages/identity/src/fixture.ts";
import type { Machine } from "../../apps/client/src/data/types.ts";
import { taskCommandMessage, type TaskCommandOutcome } from "../../apps/client/src/data/subtask-actions.ts";

const THREAD = "thr_abcdefghijklmnopqrstuvwxyz";
const TASK = "tsk_3";
const A1 = "tsk_3.a1";
const A2 = "tsk_3.a2";

function fixture(options: { signError?: string; refuse?: boolean; timeoutMs?: number } = {}) {
  const list = DeviceList.verify(fixtureEntries().entries.slice(0, ACTIVE), { account: account.account });
  const identity: CommandIdentity = {
    account: account.account,
    signCommand: (to, id, body) => {
      if (options.signError) throw new ProtocolError(options.signError, "cannot sign");
      list.approver(phone.device);
      return buildCommand({ list, from: phone, to, id, body });
    },
    openCommand: async raw => {
      const command = openCommand(raw, { list, me: phone });
      list.acceptCheckpoint(command.body.ckpt);
      return command;
    },
    recordContext: () => ({ list }),
  };
  const sent: CommandEnvelope[] = [];
  const connection: CommandConnection = { send: envelope => { if (options.refuse) return false; sent.push(envelope); return true; } };
  const client = new CommandClient(identity, connection, options.timeoutMs ?? 5_000);
  const reply = (command: CommandEnvelope, body: Record<string, unknown>) => buildCommand({
    list, from: mini, to: phone.device, id: resultCommandId(command),
    body: { op: "command_result", replyTo: command.id, at: 1, ...body },
  });
  async function nextSent(index: number) {
    for (let n = 0; n < 80 && !sent[index]; n++) await Promise.resolve();
    const envelope = sent[index];
    if (!envelope) throw new Error("Expected a signed command");
    const { body: { ckpt, ...body }, sender } = openCommand(envelope, { me: mini, list });
    expect(sender.device).toBe(phone.device);
    // Both forms are sensitive: the sealed body carries the sender's verified device-list checkpoint (§11.2).
    expect(parseCheckpoint(ckpt)).toEqual(list.checkpoint());
    return { envelope, body };
  }
  async function answer(index: number, body: Record<string, unknown>) {
    const command = await nextSent(index);
    expect(await client.receiveResult(reply(command.envelope, body))).toBe("handled");
    return command;
  }
  return { client, sent, nextSent, answer, reply };
}

const applied = { outcome: "accepted", disposition: "applied" };

describe("task_cancel (client form)", () => {
  test("signs exactly the thread, task, exact attempt and origin user, with the checkpoint", async () => {
    const f = fixture();
    const pending = f.client.taskCancel(mini.device, THREAD, TASK, A1);
    const { body } = await f.answer(0, { ...applied, thread: THREAD });
    expect(body).toEqual({ op: "task_cancel", thread: THREAD, task: TASK, attempt: A1, origin: "user" });
    expect(Object.keys(body).sort()).toEqual(["attempt", "op", "origin", "task", "thread"]);
    expect(await pending).toEqual({ kind: "applied" });
  });

  test("a retry for a1 is still a cancel for a1: it can never name the replacement attempt", async () => {
    const f = fixture();
    const first = f.client.taskCancel(mini.device, THREAD, TASK, A1);
    const one = await f.answer(0, { outcome: "indeterminate", reason: "delivery_unknown", thread: THREAD });
    expect(await first).toEqual({ kind: "unknown" });
    const second = f.client.taskCancel(mini.device, THREAD, TASK, A1);
    const two = await f.answer(1, { ...applied, thread: THREAD });
    expect(await second).toEqual({ kind: "applied" });
    expect(two.envelope.id).not.toBe(one.envelope.id);
    expect(one.body.attempt).toBe(A1);
    expect(two.body.attempt).toBe(A1);
    expect(two.body.attempt).not.toBe(A2);
  });

  test("never signs an attempt of another task, a path, or an empty id", async () => {
    const f = fixture();
    for (const [thread, task, attempt] of [
      [THREAD, TASK, "tsk_4.a1"], [THREAD, TASK, TASK], [THREAD, TASK, `${TASK}.`], [THREAD, "", A1], [THREAD, TASK, ""], ["", TASK, A1],
      ["/var/x", TASK, A1], [THREAD, "../tsk_3", "../tsk_3.a1"], [THREAD, "tsk 3", "tsk 3.a1"],
    ] as const) {
      expect(await f.client.taskCancel(mini.device, thread, task, attempt)).toEqual({ kind: "not_sent" });
    }
    expect(f.sent).toHaveLength(0);
  });

  test.each([
    ["stale_attempt", { kind: "stale" }],
    ["closed", { kind: "closed" }],
    ["invalid", { kind: "invalid" }],
    ["unknown_thread", { kind: "unknown_thread" }],
    ["not_target", { kind: "not_target" }],
    ["unsupported_op", { kind: "unsupported" }],
    ["busy", { kind: "busy" }],
    ["internal_error", { kind: "failed" }],
    ["not_client", { kind: "refused" }],
    ["fork", { kind: "refused" }],
    ["missing_checkpoint", { kind: "refused" }],
    ["wrong_account", { kind: "refused" }],
    // A code this client does not know maps to internal_error, never to success.
    ["something_new", { kind: "failed" }],
  ] as const)("a %s rejection maps to %p", async (reason, outcome) => {
    const f = fixture();
    const pending = f.client.taskCancel(mini.device, THREAD, TASK, A1);
    await f.answer(0, { outcome: "rejected", reason });
    expect(await pending).toEqual(outcome);
  });

  test.each([
    ["an indeterminate delivery_unknown with the thread", { outcome: "indeterminate", reason: "delivery_unknown", thread: THREAD }],
    ["an indeterminate delivery_unknown without it", { outcome: "indeterminate", reason: "delivery_unknown" }],
    ["an indeterminate result with another reason", { outcome: "indeterminate", reason: "busy", thread: THREAD }],
    ["an indeterminate result for another thread", { outcome: "indeterminate", reason: "delivery_unknown", thread: "thr_other" }],
    ["an applied result for another thread", { ...applied, thread: "thr_other" }],
    ["an applied result with no thread", applied],
    ["an applied result with an extra field", { ...applied, thread: THREAD, attempt: A1 }],
    ["a rejection carrying the thread", { outcome: "rejected", reason: "closed", thread: THREAD }],
    ["an accepted result that is only queued", { outcome: "accepted", disposition: "queued", thread: THREAD }],
    ["an accepted result that is only dispatched", { outcome: "accepted", disposition: "dispatched", thread: THREAD }],
  ])("%s is uncertain: never success", async (_name, body) => {
    const f = fixture();
    const pending = f.client.taskCancel(mini.device, THREAD, TASK, A1);
    const command = await f.nextSent(0);
    await f.client.receiveResult(f.reply(command.envelope, body));
    expect(await pending).toEqual({ kind: "unknown" });
  });

  test("a reply that never comes is unknown, not failed and not success", async () => {
    const f = fixture({ timeoutMs: 20 });
    expect(await f.client.taskCancel(mini.device, THREAD, TASK, A1)).toEqual({ kind: "unknown" });
    expect(f.sent).toHaveLength(1);
  });

  test("a signer that cannot sign sends nothing: a fork pauses, a lagging list waits, anything else is not sent", async () => {
    for (const [signError, kind] of [["fork", "paused"], ["list_behind", "behind"], ["needs_recovery", "not_sent"]] as const) {
      const f = fixture({ signError });
      expect(await f.client.taskCancel(mini.device, THREAD, TASK, A1)).toEqual({ kind });
      expect(f.sent).toHaveLength(0);
    }
  });

  test("a relay that refuses the envelope: it never left", async () => {
    const f = fixture({ refuse: true });
    expect(await f.client.taskCancel(mini.device, THREAD, TASK, A1)).toEqual({ kind: "not_sent" });
  });
});

describe("task_reopen", () => {
  test("signs the exact attempt and the breaker chain, with the checkpoint", async () => {
    const f = fixture();
    const pending = f.client.taskReopen(mini.device, THREAD, TASK, A1, "chain_1");
    const { body } = await f.answer(0, { ...applied, thread: THREAD });
    expect(body).toEqual({ op: "task_reopen", thread: THREAD, task: TASK, attempt: A1, chain: "chain_1", origin: "user" });
    expect(await pending).toEqual({ kind: "applied" });
  });

  test("needs a chain and an attempt of the task", async () => {
    const f = fixture();
    expect(await f.client.taskReopen(mini.device, THREAD, TASK, A1, "")).toEqual({ kind: "not_sent" });
    expect(await f.client.taskReopen(mini.device, THREAD, TASK, "tsk_9.a1", "chain_1")).toEqual({ kind: "not_sent" });
    expect(f.sent).toHaveLength(0);
  });

  test.each([
    ["stale_attempt", { kind: "stale" }],
    ["breaker_not_open", { kind: "not_open" }],
    ["busy", { kind: "busy" }],
    ["not_target", { kind: "not_target" }],
    ["unknown_thread", { kind: "unknown_thread" }],
    ["not_client", { kind: "refused" }],
  ] as const)("a %s rejection maps to %p", async (reason, outcome) => {
    const f = fixture();
    const pending = f.client.taskReopen(mini.device, THREAD, TASK, A1, "chain_1");
    await f.answer(0, { outcome: "rejected", reason });
    expect(await pending).toEqual(outcome);
  });
});

const RETRY_TEXT = "Run the unit tests and report failures.";
const retryAction: RetryAction = {
  v: 1, orchestrationVersion: 1, thread: THREAD, task: TASK, from: A1, target: "dev_vm", project: "prj_pay", runtime: "codex",
  model: "gpt-5.4", modelSource: "sent", workspace: "shared", base: null, returns: null, text: commandDigest(RETRY_TEXT),
  attachments: [], refs: [], dependencies: [], peers: [], includeResults: false,
};
const RETRY_DIGEST = retryActionDigest(retryAction);

describe("task_retry", () => {
  test("signs the exact ended attempt, the action digest and the mode, with the checkpoint", async () => {
    const f = fixture();
    const pending = f.client.taskRetry(mini.device, THREAD, TASK, A1, RETRY_DIGEST, "auto_edit");
    const { body } = await f.answer(0, { ...applied, thread: THREAD });
    expect(body).toEqual({ op: "task_retry", thread: THREAD, task: TASK, attempt: A1, action: RETRY_DIGEST, mode: "auto_edit", origin: "user" });
    expect(await pending).toEqual({ kind: "applied" });
  });

  test("every press is a new command id: the writer replays a saved answer for a repeated one", async () => {
    const f = fixture();
    const first = f.client.taskRetry(mini.device, THREAD, TASK, A1, RETRY_DIGEST, "auto_edit");
    const one = await f.answer(0, { outcome: "indeterminate", reason: "delivery_unknown", thread: THREAD });
    expect(await first).toEqual({ kind: "unknown" });
    const second = f.client.taskRetry(mini.device, THREAD, TASK, A1, RETRY_DIGEST, "auto_edit");
    const two = await f.answer(1, { outcome: "rejected", reason: "stale_attempt" });
    expect(await second).toEqual({ kind: "stale" });
    expect(two.envelope.id).not.toBe(one.envelope.id);
  });

  test("never signs a malformed binding", async () => {
    const f = fixture();
    expect(await f.client.taskRetry(mini.device, THREAD, TASK, "tsk_4.a1", RETRY_DIGEST, "auto_edit")).toEqual({ kind: "not_sent" });
    expect(await f.client.taskRetry(mini.device, THREAD, TASK, A1, "short", "auto_edit")).toEqual({ kind: "not_sent" });
    expect(await f.client.taskRetry(mini.device, THREAD, TASK, A1, RETRY_DIGEST, "auto" as never)).toEqual({ kind: "not_sent" });
    expect(f.sent).toHaveLength(0);
  });

  test.each([
    ["retry_limit", { kind: "retry_limit" }],
    ["queue_full", { kind: "queue_full" }],
    ["breaker_open", { kind: "breaker_open" }],
    ["read_only", { kind: "read_only" }],
    ["child_spawn_denied", { kind: "child_spawn_denied" }],
    ["unknown_target", { kind: "unknown_target" }],
    ["policy_rejected", { kind: "policy_rejected" }],
    ["runtime_unavailable", { kind: "runtime_unavailable" }],
    ["unsupported_target", { kind: "unsupported_target" }],
    ["unknown_project", { kind: "unknown_project" }],
    ["too_large", { kind: "too_large" }],
    ["read_only_thread", { kind: "read_only_thread" }],
    ["internal_error", { kind: "internal_error" }],
    ["bind_mismatch", { kind: "changed" }],
    ["stale_attempt", { kind: "stale" }],
    ["closed", { kind: "closed" }],
    ["busy", { kind: "busy" }],
    ["not_client", { kind: "refused" }],
    // A code this client does not know maps to internal_error, never to success.
    ["something_new", { kind: "internal_error" }],
  ] as const)("a %s rejection maps to %p", async (reason, outcome) => {
    const f = fixture();
    const pending = f.client.taskRetry(mini.device, THREAD, TASK, A1, RETRY_DIGEST, "auto_edit");
    await f.answer(0, { outcome: "rejected", reason });
    expect(await pending).toEqual(outcome);
  });

  test("an applied answer for another thread is uncertain, never success", async () => {
    const f = fixture();
    const pending = f.client.taskRetry(mini.device, THREAD, TASK, A1, RETRY_DIGEST, "auto_edit");
    const command = await f.nextSent(0);
    await f.client.receiveResult(f.reply(command.envelope, { ...applied, thread: "thr_other" }));
    expect(await pending).toEqual({ kind: "unknown" });
  });
});

// --- SignedCommandDataSource ---------------------------------------------------------------------------------------------

const WRITER = "dev_writer";

function record(overrides: Record<string, unknown> = {}, task = TASK, attempt = A1): RecordBody {
  return {
    item: task, kind: "task", run: "run_1", ts: 1, status: "running",
    data: { task, attempt, target: { machine: "dev_vm", runtime: "codex", project: "prj_pay" }, title: "Fix it", state: "running", ...overrides },
  };
}

function source(options: {
  machine?: Partial<Machine> | null; connection?: "connected" | "offline"; revoked?: boolean; imported?: boolean; task?: RecordBody | undefined; unknownThread?: boolean;
  /** The limit snapshot's paused attempts, keyed by task item. */
  paused?: Record<string, { thread: string; attempt: string }>; cancelOutcome?: TaskCommandOutcome;
} = {}) {
  const sent: unknown[][] = [];
  const machine: Machine | null = options.machine === null ? null
    : { id: WRITER, name: "Mini", online: true, lastSeen: "", taskOrchestrationV1: true, ...options.machine };
  const task = "task" in options ? options.task : record();
  const services = {
    limits: { snapshot: () => ({ accounts: [], threads: {}, attempts: options.paused ?? {}, bindings: {} }) },
    connection: () => options.connection ?? "connected",
    machines: async () => machine ? [machine] : [],
    thread: async (id: string) => {
      if (options.unknownThread) throw new Error("unknown");
      return { summary: { id, location: { machineId: WRITER }, ...(options.revoked && { writerRevoked: true as const }) } };
    },
  };
  const records = {
    record: async (_thread: string, item: string) => item === "itm_thread"
      ? { item, kind: "thread", status: "completed", ts: 1, data: { machine: WRITER, ...(options.imported && { importedFrom: { source: "t3" } }) } } as RecordBody
      : task,
  };
  const client = {
    taskCancel: async (...args: unknown[]) => { sent.push(["cancel", ...args]); return options.cancelOutcome ?? { kind: "applied" as const }; },
    taskReopen: async (...args: unknown[]) => { sent.push(["reopen", ...args]); return { kind: "applied" as const }; },
    taskRetry: async (...args: unknown[]) => { sent.push(["retry", ...args]); return { kind: "applied" as const }; },
  };
  const data = new SignedCommandDataSource(services as never, records as never, client as never);
  return { data, sent };
}

const breakerOpen = { state: "failed", reason: "start_breaker_open", breaker: { chain: "chain_1", failedStarts: 3, state: "open" } };

describe("invocation-time checks", () => {
  test("a capable, reachable writer and the exact current attempt produce one cancel to the parent's writer", async () => {
    const f = source();
    expect(await f.data.subtaskCommands.cancel(THREAD, { item: TASK, task: TASK, attempt: A1 })).toEqual({ kind: "applied" });
    expect(f.sent).toEqual([["cancel", WRITER, THREAD, TASK, A1]]);
  });

  test("a queued or blocked task and a stalled one can be cancelled; a final one cannot", async () => {
    for (const [data, signed] of [
      [{ state: "queued", queue: { reason: "fan_out", position: 1, limit: 4 } }, true], [{ state: "blocked" }, true], [{ state: "blocked_failed" }, true],
      [{ state: "not_delivered" }, true], [{ state: "stalled" }, true],
      [{ state: "done" }, false], [{ state: "cancelling" }, false], [{ state: "failed" }, false], [{ state: "cancelled" }, false],
      [{ state: "waiting_approval" }, false], [{ state: "brand_new" }, false],
    ] as const) {
      const f = source({ task: record(data as never) });
      expect(await f.data.subtaskCommands.cancel(THREAD, { item: TASK, task: TASK, attempt: A1 })).toEqual(signed ? { kind: "applied" } : { kind: "stale" });
      expect(f.sent).toHaveLength(signed ? 1 : 0);
    }
  });

  test("a card for a1 never signs once the record holds a2: a late cancel cannot stop the replacement", async () => {
    const f = source({ task: record({}, TASK, A2) });
    expect(await f.data.subtaskCommands.cancel(THREAD, { item: TASK, task: TASK, attempt: A1 })).toEqual({ kind: "stale" });
    expect(await f.data.subtaskCommands.reopen(THREAD, { item: TASK, task: TASK, attempt: A1, chain: "chain_1" })).toEqual({ kind: "stale" });
    expect(f.sent).toEqual([]);
  });

  test("a record of another task, or none, is stale", async () => {
    expect(await source({ task: record({}, "tsk_other", "tsk_other.a1") }).data.subtaskCommands.cancel(THREAD, { item: TASK, task: TASK, attempt: A1 })).toEqual({ kind: "stale" });
    expect(await source({ task: undefined }).data.subtaskCommands.cancel(THREAD, { item: TASK, task: TASK, attempt: A1 })).toEqual({ kind: "stale" });
  });

  test("reopen needs the exact failed attempt with an open breaker and the same chain", async () => {
    const ok = source({ task: record(breakerOpen) });
    expect(await ok.data.subtaskCommands.reopen(THREAD, { item: TASK, task: TASK, attempt: A1, chain: "chain_1" })).toEqual({ kind: "applied" });
    expect(ok.sent).toEqual([["reopen", WRITER, THREAD, TASK, A1, "chain_1"]]);
    for (const [name, task, chain] of [
      ["another chain was shown", record(breakerOpen), "chain_0"],
      ["the breaker is now another chain", record({ ...breakerOpen, breaker: { chain: "chain_2", failedStarts: 3, state: "open" } }), "chain_1"],
      ["the breaker is closed", record({ state: "failed", breaker: { chain: "chain_1", failedStarts: 1, state: "closed" } }), "chain_1"],
      ["no breaker", record({ state: "failed" }), "chain_1"],
      ["the task is running again", record({ state: "running" }), "chain_1"],
    ] as const) {
      const f = source({ task });
      expect(await f.data.subtaskCommands.reopen(THREAD, { item: TASK, task: TASK, attempt: A1, chain }), name).toEqual({ kind: "stale" });
      expect(f.sent, name).toEqual([]);
    }
  });

  test.each([
    ["the writer does not advertise taskOrchestrationV1", { machine: { taskOrchestrationV1: undefined } }, { kind: "unsupported" }],
    ["the machine is not listed", { machine: null }, { kind: "unsupported" }],
    ["the connection is not live", { connection: "offline" }, { kind: "not_sent" }],
    ["the writer is offline", { machine: { online: false } }, { kind: "offline" }],
    ["the writer was revoked", { revoked: true }, { kind: "failed" }],
    ["the thread is imported history", { imported: true }, { kind: "failed" }],
    ["the thread is not known", { unknownThread: true }, { kind: "failed" }],
  ] as const)("%s: nothing is signed", async (_name, options, outcome) => {
    const f = source(options as never);
    expect(await f.data.subtaskCommands.cancel(THREAD, { item: TASK, task: TASK, attempt: A1 })).toEqual(outcome);
    expect(f.sent).toEqual([]);
  });

  test("presence not known yet is not offline", async () => {
    const f = source({ machine: { online: false, presenceUnknown: true } });
    expect(await f.data.subtaskCommands.cancel(THREAD, { item: TASK, task: TASK, attempt: A1 })).toEqual({ kind: "applied" });
  });
});

describe("cancel of a paused attempt from the limit card", () => {
  const paused = () => record({ state: "paused", reason: "usage_limit" });
  const pausedHere = { [TASK]: { thread: THREAD, attempt: A1 } };
  const cancel = (f: ReturnType<typeof source>) => f.data.limits.cancelAttempt(THREAD, TASK);

  test("signs one client task_cancel for the exact paused attempt to the parent's writer", async () => {
    const f = source({ task: paused(), paused: pausedHere });
    expect(f.data.limits.canCancelAttempt).toBeFalsy();
    expect(f.data.limits.canReassign).toBeFalsy();
    await cancel(f);
    expect(f.sent).toEqual([["cancel", WRITER, THREAD, TASK, A1]]);
  });

  test("a refusal from the writer is thrown in the card's words", async () => {
    for (const kind of ["closed", "busy", "stale", "unknown", "refused"] as const) {
      const f = source({ task: paused(), paused: pausedHere, cancelOutcome: { kind } });
      await expect(cancel(f)).rejects.toThrow(taskCommandMessage("cancel", kind));
      expect(f.sent).toHaveLength(1);
    }
  });

  test("an attempt that is no longer paused, or a pause of another thread or attempt, is stale and signs nothing", async () => {
    for (const [name, options] of [
      ["the record moved on to running", { task: record({ state: "running" }), paused: pausedHere }],
      ["the record holds a2", { task: record({ state: "paused", reason: "usage_limit" }, TASK, A2), paused: pausedHere }],
      ["no pause in the snapshot", { task: paused(), paused: {} }],
      ["a pause of another thread", { task: paused(), paused: { [TASK]: { thread: "thr_other", attempt: A1 } } }],
      ["no task record", { task: undefined, paused: pausedHere }],
    ] as const) {
      const f = source(options as never);
      await expect(cancel(f), name).rejects.toThrow(taskCommandMessage("cancel", "stale"));
      expect(f.sent, name).toEqual([]);
    }
  });

  test.each([
    ["the writer does not advertise taskOrchestrationV1", { machine: { taskOrchestrationV1: undefined } }, "unsupported"],
    ["the connection is not live", { connection: "offline" }, "not_sent"],
    ["the writer is offline", { machine: { online: false } }, "offline"],
    ["the thread is imported history", { imported: true }, "failed"],
  ] as const)("%s: nothing is signed", async (_name, options, kind) => {
    const f = source({ ...options, task: paused(), paused: pausedHere } as never);
    await expect(cancel(f)).rejects.toThrow(taskCommandMessage("cancel", kind));
    expect(f.sent).toEqual([]);
  });

  test("the board's cancel for a paused card signs the same command", async () => {
    const f = source({ task: paused() });
    expect(await f.data.subtaskCommands.cancel(THREAD, { item: TASK, task: TASK, attempt: A1 })).toEqual({ kind: "applied" });
    expect(f.sent).toEqual([["cancel", WRITER, THREAD, TASK, A1]]);
  });
});

describe("invocation-time checks of task_retry", () => {
  const offer = { used: 1, limit: 3, mode: "auto_edit", action: retryAction };
  const ended = (overrides: Record<string, unknown> = {}) => record({
    state: "failed", title: RETRY_TEXT, contextSent: { text: RETRY_TEXT, refs: [], attachments: [], parentHistory: false }, retry: offer, ...overrides,
  });
  const binding = { item: TASK, task: TASK, attempt: A1, action: RETRY_DIGEST, mode: "auto_edit" as const };
  const capable = { taskUserRetry: true as const };

  test("the offer the person confirmed is signed once to the parent's writer", async () => {
    const f = source({ machine: capable, task: ended() });
    expect(await f.data.subtaskCommands.retry(THREAD, binding)).toEqual({ kind: "applied" });
    expect(f.sent).toEqual([["retry", WRITER, THREAD, TASK, A1, RETRY_DIGEST, "auto_edit"]]);
  });

  test.each([
    ["the offer has another action now", ended({ retry: { ...offer, action: { ...retryAction, model: "gpt-5.5" } } }), { kind: "changed" }],
    ["the offer has another mode now", ended({ retry: { ...offer, mode: "read_only" } }), { kind: "changed" }],
    ["the offer is gone", ended({ retry: undefined }), { kind: "changed" }],
    ["the offer's text digest does not match the card", ended({ contextSent: { text: "other", refs: [], attachments: [], parentHistory: false } }), { kind: "changed" }],
    ["the record holds the next attempt", record({ state: "running" }, TASK, A2), { kind: "stale" }],
    ["the task is running again", ended({ state: "running" }), { kind: "stale" }],
    ["the task is done", ended({ state: "done" }), { kind: "stale" }],
    ["the breaker is open", ended({ breaker: { chain: "chain_1", failedStarts: 3, state: "open" } }), { kind: "stale" }],
  ] as const)("%s: nothing is signed", async (_name, task, outcome) => {
    const f = source({ machine: capable, task });
    expect(await f.data.subtaskCommands.retry(THREAD, binding)).toEqual(outcome);
    expect(f.sent).toEqual([]);
  });

  test.each([
    ["the writer does not advertise taskUserRetry", { machine: {} }, { kind: "unsupported" }],
    ["the connection is not live", { machine: capable, connection: "offline" }, { kind: "not_sent" }],
    ["the writer is offline", { machine: { ...capable, online: false } }, { kind: "offline" }],
    ["the writer was revoked", { machine: capable, revoked: true }, { kind: "failed" }],
    ["the thread is imported history", { machine: capable, imported: true }, { kind: "read_only_thread" }],
  ] as const)("%s: nothing is signed", async (_name, options, outcome) => {
    const f = source({ ...options, task: ended() } as never);
    expect(await f.data.subtaskCommands.retry(THREAD, binding)).toEqual(outcome);
    expect(f.sent).toEqual([]);
  });
});
