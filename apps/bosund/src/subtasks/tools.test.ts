import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { createAccount, createDevice } from "@bosun/identity";
import { parseTaskReturnSchema } from "@bosun/protocol";
import { Subtasks, SubtaskJournal, type TaskAck } from "./index.ts";
import { serveTaskMcp, taskSpawnBatchResult, taskSpawnResult } from "./mcp.ts";
import { checkResultSchema } from "./result-schema.ts";
import { TaskTools, taskTools, type TaskCaller, type TaskTarget, type TaskToolsHost } from "./tools.ts";
import { toolResult } from "../secrets/tools.ts";

const { keys: { account } } = createAccount();
const machine = createDevice("machine").device;
const target = createDevice("machine").device;
const peer: TaskTarget = {
  device: target, name: "fixture", online: true, lastSeen: 100,
  runtimes: [{ id: "codex", models: ["test/model"], loggedIn: true, limited: false }],
  projects: [{ id: "project", name: "project" }], policy: "accept",
};
const options = { target, project: "project", runtime: "codex", model: "test/model", text: "synthetic" };
const signal = new AbortController().signal;
const decode = (reply: Awaited<ReturnType<ReturnType<TaskTools["bind"]>>>) => JSON.parse(reply.content[0]!.text);
type ToolCall = (name: string, args: unknown, id?: string | number, abort?: AbortSignal) => Promise<any>;

function fixture(db: Database, mode: TaskCaller["mode"] = "auto", toolTimeoutSec = 180, host: Partial<TaskToolsHost> = {}) {
  const tasks = new Subtasks(machine, new SubtaskJournal(db), undefined, undefined, undefined, { account });
  const cards: Record<string, unknown>[] = [];
  const tools = new TaskTools(tasks, {
    account, targets: () => [peer], cap: () => "auto", authorize: async (_caller, _action, details, commit) => {
      cards.push(details);
      commit();
      return true;
    },
    send: async () => ({ outcome: "queued" }), read: async () => ({ value: "mock" }), preflight: () => {}, wake: () => {},
    ...host,
  });
  function caller(thread: string, lifetime = signal, extra: Partial<TaskCaller> = {}): ToolCall {
    let sequence = 0;
    const bound = tools.bind({ thread, run: "run", runtimeGen: "gen", mode, signal: lifetime, current: () => true,
      toolTimeoutSec, ...extra });
    return async (name, args, id = ++sequence, abort = signal) => decode(await bound(name, args, id, abort));
  }
  function ack(row: { task: string; attempt: string }, state: TaskAck["state"], fields: Partial<TaskAck> = {}) {
    const applied = tasks.observeAck({ device: target, role: "machine" }, { task: row.task, attempt: row.attempt, state, ...fields });
    tools.advance();
    return applied;
  }
  return { tasks, tools, cards, call: caller("parent"), caller, ack };
}

test("requires advertised orchestration, then binds the pinned worktree and exact schema in spawn approval", async () => {
  using db = new Database(":memory:");
  const base = "a".repeat(40);
  const { call, cards } = fixture(db, "auto", 180, {
    targets: () => [{ ...peer, taskOrchestrationV1: true, worktreeWorkspace: true }],
    checkSchema: parseTaskReturnSchema,
    resolveWorktreeBase: async caller => {
      expect(caller.thread).toBe("parent");
      return base;
    },
  });
  expect(await call("spawn_task", { ...options, isolation: "worktree", workspace: "worktree" })).toEqual({ error: "invalid" });
  expect(await call("spawn_task", { ...options, returns: null })).toEqual({ error: "invalid_schema" });
  expect(await call("spawn_task", { ...options, returns: { description: "x".repeat(32_001) } })).toEqual({ error: "too_large" });
  expect(await call("spawn_task", { ...options, isolation: "worktree", returns: false })).toMatchObject({ state: "requested" });
  expect(cards).toEqual([expect.objectContaining({ orchestrationVersion: 1, workspace: "worktree", base, returns: false })]);

  using legacyDb = new Database(":memory:");
  const legacy = fixture(legacyDb);
  expect(await legacy.call("spawn_task", { ...options, returns: true })).toEqual({ error: "unsupported_target" });
  expect(await legacy.call("spawn_task", { ...options, isolation: "worktree" })).toEqual({ error: "unsupported_target" });
  expect(legacy.cards).toEqual([]);
});

test("advertises a valid result schema and rejects shorthand before creating a task or resolving a worktree", async () => {
  using db = new Database(":memory:");
  let baseReads = 0;
  const base = "a".repeat(40);
  const { tasks, call, cards } = fixture(db, "approval_required", 180, {
    targets: () => [{ ...peer, taskOrchestrationV1: true, worktreeWorkspace: true }],
    checkSchema: checkResultSchema,
    resolveWorktreeBase: async () => {
      baseReads++;
      return base;
    },
  });
  const input = { ...options, isolation: "worktree" };
  expect(await call("spawn_task", { ...input, returns: { label: "string" } })).toEqual({ error: "invalid_schema" });
  expect(baseReads).toBe(0);
  expect(cards).toEqual([]);
  expect(tasks.journal.parents()).toEqual([]);

  const returns = {
    type: "object", properties: { label: { type: "string" } }, required: ["label"], additionalProperties: false,
  };
  expect(await call("spawn_task", { ...input, returns })).toMatchObject({ state: "requested" });
  expect(baseReads).toBe(1);
  expect(cards).toEqual([expect.objectContaining({ base, returns })]);
  const field = taskTools.find(tool => tool.name === "spawn_task")?.inputSchema.properties?.returns;
  const description = typeof field === "object" ? field.description : undefined;
  expect(description).toContain(JSON.stringify(returns));
  expect(description).toContain("invalid_schema");
});

test("accepts reporting from a structured read-only child with the native invocation id", async () => {
  using db = new Database(":memory:");
  const submissions: unknown[][] = [];
  const { call, caller, cards } = fixture(db, "read_only", 180, {
    submitResult: (caller, value, id) => {
      submissions.push([caller.thread, caller.run, caller.runtimeGen, value, id]);
      return value === null ? { accepted: true } : { error: "result_invalid", remaining: 2 };
    },
  });
  const legacyChild = caller("legacy-child", signal, { child: true });
  const lifetime = new AbortController();
  const child = caller("structured-child", lifetime.signal, { child: true, resultSchema: { type: "null" } });
  expect(await call("submit_task_result", { result: null })).toEqual({ error: "invalid" });
  expect(await legacyChild("submit_task_result", { result: null })).toEqual({ error: "invalid" });
  expect(await child("submit_task_result", {})).toEqual({ error: "invalid" });
  expect(await child("submit_task_result", { result: null, attempt: "forged" })).toEqual({ error: "invalid" });
  expect(await child("spawn_task", options)).toEqual({ error: "child_spawn_denied" });
  expect(await child("retry_task", { task: "other" })).toEqual({ error: "child_spawn_denied" });
  expect(await child("submit_task_result", { result: false }, "n1")).toEqual({ error: "result_invalid", remaining: 2 });
  expect(await child("submit_task_result", { result: null }, 2)).toEqual({ accepted: true });
  lifetime.abort("turn_ended");
  expect(await child("submit_task_result", { result: null }, 3)).toEqual({ error: "closed" });
  expect(submissions).toEqual([
    ["structured-child", "run", "gen", false, "n1"],
    ["structured-child", "run", "gen", null, 2],
  ]);
  expect(cards).toEqual([]);
});

test("Codex records the bounded queued spawn summary including optional peers and batch tasks", () => {
  const task = "tsk_aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa";
  const peer = "tsk_bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb";
  const result = toolResult(JSON.stringify({ state: "queued", task, attempt: task + ".a1" }));
  expect(taskSpawnResult(result)).toEqual(toolResult(JSON.stringify({ task, attempt: task + ".a1", state: "queued" })));

  const withPeers = toolResult(JSON.stringify({ state: "requested", task, attempt: task + ".a1", peers: [peer] }));
  expect(taskSpawnResult(withPeers)).toEqual(toolResult(JSON.stringify({ task, attempt: task + ".a1", state: "requested", peers: [peer] })));

  // Rejects self-peer, duplicate peers, non-UUID peers, and > 32 peers
  expect(taskSpawnResult(toolResult(JSON.stringify({ state: "requested", task, attempt: task + ".a1", peers: [task] })))).toBeNull();
  expect(taskSpawnResult(toolResult(JSON.stringify({ state: "requested", task, attempt: task + ".a1", peers: [peer, peer] })))).toBeNull();
  expect(taskSpawnResult(toolResult(JSON.stringify({ state: "requested", task, attempt: task + ".a1", peers: ["not-a-uuid"] })))).toBeNull();
  const tooManyPeers = Array.from({ length: 33 }, (_, i) => `tsk_00000000-0000-4000-8000-${String(i).padStart(12, "0")}`);
  expect(taskSpawnResult(toolResult(JSON.stringify({ state: "requested", task, attempt: task + ".a1", peers: tooManyPeers })))).toBeNull();

  // Batch spawn summary reconstruction
  const batchResult = toolResult(JSON.stringify({
    tasks: [
      { task, attempt: task + ".a1", state: "requested", peers: [peer], clientKey: "fe" },
      { task: peer, attempt: peer + ".a1", state: "blocked", clientKey: "be" },
    ],
  }));
  expect(taskSpawnBatchResult(batchResult)).toEqual(toolResult(JSON.stringify({
    tasks: [
      { task, attempt: task + ".a1", state: "requested", peers: [peer], clientKey: "fe" },
      { task: peer, attempt: peer + ".a1", state: "blocked", clientKey: "be" },
    ],
  })));
  expect(taskSpawnBatchResult(toolResult(JSON.stringify({
    tasks: [{ task, attempt: task + ".a1", state: "requested", extra: "bad" }],
  })))).toBeNull();
});

test("tools reject unknown keys and foreign tasks, and dedupe exact mutation requests", async () => {
  using db = new Database(":memory:");
  const { tasks, call, caller } = fixture(db);
  expect(await call("spawn_task", { ...options, thread: "other" })).toEqual({ error: "invalid" });
  const first = await call("spawn_task", options, "same");
  expect(await call("spawn_task", options, "same")).toEqual(first);
  expect(await call("spawn_task", { ...options, text: "edited" }, "same")).toEqual({ error: "invalid" });
  expect(tasks.journal.effects().filter(({ effect }) => effect.kind === "spawn")).toHaveLength(1);
  const other = caller("other");
  expect(await other("task_status", { tasks: [first.task] })).toEqual({ error: "unknown_task" });
  expect(await other("cancel_task", { task: first.task })).toEqual({ error: "unknown_task" });
  expect(await other("spawn_task", { ...options, dependsOn: [first.task] })).toEqual({ error: "dependency_invalid" });
});

test("DAG propagates failure, rearms after a dependency retry and materializes one exact spawn", async () => {
  using db = new Database(":memory:");
  let { tasks, call, ack } = fixture(db);
  const a = await call("spawn_task", options);
  const b = await call("spawn_task", { ...options, dependsOn: [a.task], include: "results" });
  const c = await call("spawn_task", { ...options, dependsOn: [b.task] });
  expect(b).toMatchObject({ state: "blocked" });
  expect(c).toMatchObject({ state: "blocked" });
  expect(ack(b, "accepted")).toBe(false);
  expect(ack(a, "not_started", { reason: "offline" })).toBe(true);
  expect(tasks.parent(b.task)).toMatchObject({ state: "blocked_failed", blockedBy: [a.task] });
  expect(tasks.parent(c.task)).toMatchObject({ state: "blocked_failed", blockedBy: [b.task] });

  // Reconstruct the coordinator from the durable journal and retry only the terminal attempt.
  ({ tasks, call, ack } = fixture(db));
  const next = await call("retry_task", { task: a.task }, "retry");
  expect(await call("retry_task", { task: a.task }, "retry")).toEqual(next);
  expect(next.attempt).toBe(a.task + ".a2");
  expect(tasks.parent(b.task)?.state).toBe("blocked");
  expect(ack(a, "accepted")).toBe(false);
  expect(ack(next, "accepted")).toBe(true);
  expect(ack(next, "running")).toBe(true);
  expect(ack(next, "done", { result: "dependency result" })).toBe(true);
  expect(ack(next, "done", { result: "duplicate" })).toBe(false);
  tasks.tick();
  const spawns = tasks.journal.effects().flatMap(({ effect }) => effect.kind === "spawn" ? [effect.spawn] : []);
  expect(spawns.filter(s => s.task === b.task)).toMatchObject([{
    text: expect.stringContaining("dependency result"),
  }]);
  expect(tasks.parent(b.task)?.dependencyAttempts).toEqual([{ task: a.task, attempt: next.attempt, resultDigest: expect.any(String) }]);
  expect(tasks.parent(c.task)?.state).toBe("blocked");
});

test("wait stays on its captured attempt across retries and observes an abort", async () => {
  using db = new Database(":memory:");
  const { tasks, call, ack } = fixture(db);
  const a = await call("spawn_task", options);
  const waiting = call("task_status", { tasks: [a.task], wait: { until: "all", timeoutSec: 3 } });
  const replacement = await call("retry_task", { task: a.task });
  expect(replacement).toMatchObject({ attempt: a.task + ".a2", state: "blocked" });
  expect(tasks.parent(a.task)).toMatchObject({ supersedes: a.attempt });
  expect(await call("retry_task", { task: a.task })).toEqual({ error: "busy" });
  expect(ack(a, "running")).toBe(false);
  expect(ack(a, "cancelled")).toBe(true);
  expect(await waiting).toMatchObject({ tasks: [{ attempt: a.attempt, state: "cancelled" }] });

  const abort = new AbortController();
  const pending = call("task_status", { tasks: [a.task], wait: { until: "any", timeoutSec: 3 } }, "wait", abort.signal);
  abort.abort();
  expect(await pending).toEqual({ error: "declined" });
  expect(tasks.parent(a.task)?.state).toBe("requested");
});

test("versioned wait crosses intermediate definitive failures and reports the open breaker", async () => {
  using db = new Database(":memory:");
  const { tasks, caller, ack } = fixture(db, "full_access", 180, {
    targets: () => [{ ...peer, taskOrchestrationV1: true }], cap: () => "full_access",
  });
  const lifetime = new AbortController();
  const call = caller("parent", lifetime.signal);
  try {
    const first = await call("spawn_task", options);
    const waiting = call("task_status", { tasks: [first.task], wait: { until: "all", timeoutSec: 2 } });
    const failure = { reason: "runtime_unavailable", startFailure: "native_start_refused" as const };
    for (let attempt = 1; attempt <= 3; attempt++) {
      const active = tasks.parent(first.task)!;
      expect(active).toMatchObject({ attempt: first.task + ".a" + attempt, state: "requested" });
      expect(ack(active, "not_started", failure)).toBe(true);
    }
    expect(await waiting).toMatchObject({ tasks: [{
      state: "failed", attempt: first.task + ".a3", reason: "start_breaker_open",
      breaker: { state: "open", failedStarts: 3 },
    }] });
    expect(await call("retry_task", { task: first.task })).toEqual({ error: "breaker_open" });
  } finally {
    // Closing a native run settles any receipt before its journal is closed.
    lifetime.abort();
  }
});

test("MCP status projects fan-out without exposing a queued child link", async () => {
  using db = new Database(":memory:");
  const { call } = fixture(db, "full_access", 180, {
    targets: () => [{ ...peer, taskOrchestrationV1: true }], cap: () => "full_access",
  });
  const children = await Promise.all(Array.from({ length: 5 }, () => call("spawn_task", options)));
  expect(children.map(({ state }) => state)).toEqual(["requested", "requested", "requested", "requested", "queued"]);
  const queued = children[4];
  expect(await call("task_status", { tasks: [queued.task] })).toMatchObject({ tasks: [{
    task: queued.task, state: "queued", isolation: "shared", thread: null,
    queue: { reason: "fan_out", position: 1, limit: 4 },
    lifecycle: { attemptState: "queued", settled: false, ended: false, destroyed: false },
  }] });
});

test("a cancelled replacement leaves the retiring slot busy across restart until exact proof arrives", async () => {
  using db = new Database(":memory:");
  let { tasks, call, ack } = fixture(db);
  const old = await call("spawn_task", options);
  const replacement = await call("retry_task", { task: old.task });
  expect(replacement).toMatchObject({ state: "blocked", attempt: old.task + ".a2" });
  expect(await call("cancel_task", { task: old.task })).toMatchObject({ state: "cancelled" });

  ({ tasks, call, ack } = fixture(db));
  expect(await call("retry_task", { task: old.task })).toEqual({ error: "busy" });
  expect(tasks.observeAck({ device: machine, role: "machine" }, { ...old, state: "cancelled" })).toBe(false);
  expect(ack(old, "cancelled")).toBe(true);
  expect(tasks.parent(old.task)).toMatchObject({ state: "cancelled", attempt: replacement.attempt });
  expect(tasks.journal.effects().filter(({ effect }) => effect.kind === "spawn")).toHaveLength(1);
  expect(await call("retry_task", { task: old.task })).toMatchObject({ state: "requested", attempt: old.task + ".a3" });
});

test("late dependency approval covers pinned results and overlarge actions never send", async () => {
  using db = new Database(":memory:");
  const { tasks, tools, call, ack, cards } = fixture(db, "approval_required");
  const a = await call("spawn_task", options);
  const b = await call("spawn_task", { ...options, dependsOn: [a.task], include: "results" });
  const huge = await call("spawn_task", { ...options, text: "x".repeat(256 * 1024), dependsOn: [a.task], include: "results" });
  expect(b).toMatchObject({ state: "blocked" });
  expect(cards).toHaveLength(1);
  expect(tasks.journal.effects().filter(({ effect }) => effect.kind === "spawn")).toHaveLength(1);
  ack(a, "accepted");
  ack(a, "running");
  ack(a, "done", { result: "r".repeat(16 * 1024) });
  tools.advance();
  expect(tasks.parent(huge.task)).toMatchObject({ state: "not_started", outcome: { reason: "too_large" } });
  expect(await call("retry_task", { task: huge.task })).toEqual({ error: "invalid" });
  expect(cards).toHaveLength(2);
  const staged = tasks.journal.effects().find(({ effect }) => effect.kind === "spawn" && effect.spawn.task === b.task);
  expect(staged?.effect).toMatchObject({ spawn: { text: cards[1]!.text, attempt: cards[1]!.attempt } });
  expect(cards[1]!.dependencies).toEqual([{ task: a.task, attempt: a.attempt, resultDigest: expect.any(String) }]);
});

test("an ordinary staged task keeps its refusal reason if the target loses orchestration", async () => {
  using db = new Database(":memory:");
  let orchestration = true;
  const { tasks, call, ack } = fixture(db, "approval_required", 180, {
    targets: () => [{ ...peer, ...(orchestration && { taskOrchestrationV1: true }) }],
  });
  const first = await call("spawn_task", options);
  const dependent = await call("spawn_task", { ...options, dependsOn: [first.task] });
  expect(dependent).toMatchObject({ state: "blocked" });
  orchestration = false;
  ack(first, "accepted");
  ack(first, "running");
  ack(first, "done", { result: "done" });
  expect(tasks.parent(dependent.task)).toMatchObject({ state: "not_started", outcome: { reason: "dispatch_preflight_failed" } });
});

test("wait claims one durable result and permits later explicit reads", async () => {
  using db = new Database(":memory:");
  const { tasks, caller, ack } = fixture(db);
  const lifetime = new AbortController();
  const call = caller("parent", lifetime.signal);
  try {
    const a = await call("spawn_task", options);
    ack(a, "accepted");
    ack(a, "running");
    const wait = call("task_status", { tasks: [a.task], wait: { until: "all" } });
    expect(tasks.parent(a.task)?.state).toBe("running");
    expect(ack(a, "done", { result: "single result" })).toBe(true);
    expect(await wait).toMatchObject({ tasks: [{ attempt: a.attempt, state: "done", result: "single result" }] });
    const restored = new SubtaskJournal(db);
    expect(restored.claimResult(restored.current(a.task)!, "native", "other", "gen", "run")).toBe(false);
    expect(await call("task_status", { tasks: [a.task] })).toMatchObject({ tasks: [{ result: "single result", delivered: "uncertain", reread: true }] });
  } finally {
    // Closing a native run settles any receipt before its journal is closed.
    lifetime.abort();
  }
});

test("wait with an unknown runtime deadline returns promptly and preserves usage pauses", async () => {
  using db = new Database(":memory:");
  const { call, ack } = fixture(db, "auto", 0);
  const a = await call("spawn_task", options);
  const input = { tasks: [a.task], wait: { until: "all", timeoutSec: 600 } };
  expect(await call("task_status", input)).toMatchObject({ tasks: [{ state: "requested" }], timedOut: true });
  ack(a, "accepted");
  ack(a, "running");
  expect(ack(a, "paused", { reason: "usage_limit", limit: {
    attempt: a.attempt, pauseId: "pause", account: "account", window: { kind: "five_hour", minutes: 300 },
    resetAt: 200, resumeAt: 205, autoResume: true, postponed: 0,
  } })).toBe(true);
  expect(await call("task_status", input)).toEqual({ tasks: [expect.objectContaining({
    attempt: a.attempt, state: "paused", reason: "usage_limit", resetAt: 200, resumeAt: 205,
  })] });
});

test("HTTP capability is session-scoped, cancellable and fails closed when closed", async () => {
  let invocations = 0;
  const { promise: inCall, resolve: called } = Promise.withResolvers<void>();
  const endpoint = serveTaskMcp(async (_name, _args, _id, signal) => {
    invocations++;
    called();
    if (!signal.aborted) await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
    return toolResult("aborted", true);
  });
  const other = serveTaskMcp(async () => toolResult("other"));
  const rpc = (message: object, headers = endpoint.http.headers) => fetch(endpoint.http.url, {
    method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", ...message }),
  });
  try {
    expect((await rpc({ id: 1, method: "tools/list" }, other.http.headers)).status).toBe(404);
    const list = await rpc({ id: 1, method: "tools/list" }).then(r => r.json());
    expect(list).toMatchObject({ result: { tools: expect.arrayContaining([
      expect.objectContaining({ name: "spawn_task", inputSchema: expect.objectContaining({ type: "object", additionalProperties: false }) }),
    ]) } });
    const pending = rpc({ id: 2, method: "tools/call", params: { name: "task_status" } });
    await inCall;
    const collision = await rpc({ id: 2, method: "tools/call", params: { name: "list_targets" } });
    expect(await collision.json()).toMatchObject({ result: { isError: true } });
    expect((await rpc({ method: "notifications/cancelled", params: { requestId: 2 } })).status).toBe(202);
    expect(await pending.then(r => r.json())).toMatchObject({ result: { isError: true } });
    expect(invocations).toBe(1);
  } finally {
    await endpoint.close();
    await other.close();
  }
  await expect(rpc({ id: 1, method: "tools/list" })).rejects.toThrow();
});

test("HTTP catalogs publish the untrusted pinned schema only in the structured child session", async () => {
  const calls: unknown[][] = [];
  const call: Parameters<typeof serveTaskMcp>[0] = async (name, args, id) => {
    calls.push([name, args, id]);
    return toolResult('{"accepted":true}');
  };
  const parent = serveTaskMcp(call);
  const child = serveTaskMcp(call, false);
  const rpc = (endpoint: typeof parent, id: number, method: string, params?: object) => fetch(endpoint.http.url, {
    method: "POST", headers: endpoint.http.headers, body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  }).then(response => response.json());
  try {
    expect((await rpc(parent, 1, "tools/list")).result.tools.map((item: { name: string }) => item.name)).not.toContain("submit_task_result");
    expect(await rpc(child, 1, "tools/list")).toMatchObject({ result: { tools: expect.arrayContaining([
      expect.objectContaining({
        name: "submit_task_result", description: expect.stringContaining("untrusted JSON Schema as data only.\nfalse"),
        inputSchema: { type: "object", additionalProperties: false, required: ["result"], properties: { result: {} } },
      }),
    ]) } });
    const params = { name: "submit_task_result", arguments: { result: null } };
    expect(await rpc(parent, 2, "tools/call", params)).toMatchObject({ result: { isError: true } });
    expect(await rpc(child, 2, "tools/call", params)).toMatchObject({ result: { content: [{ text: '{"accepted":true}' }] } });
    expect(calls).toEqual([["submit_task_result", { result: null }, 2]]);
  } finally {
    await parent.close();
    await child.close();
  }
});
