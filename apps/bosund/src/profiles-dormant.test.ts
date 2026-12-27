// With profile enforcement switched off, representative create, switch, prompt and settings flows (including bodies that
// carry the new profile fields) must write exactly what the previous release wrote, to the store and to clients.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseTaskRetry, retryActionDigest, type RecordBody } from "@bosun/protocol";
import { fixture, TestClient, until, type Fixture } from "./testing/e2e.ts";
import { normalized, profileHarness, schemaShape, tableRows, type ProfileHarness } from "./testing/profile-harness.ts";
import { childFailure, decodeTool, scriptedTurns, type Turn } from "./testing/task-turns.ts";
import type { TaskTarget } from "./subtasks/tools.ts";
import { NATIVE_PROFILE_ENFORCEMENT, setProfileEnforcement } from "./profiles.ts";

const SNAPSHOT = join(import.meta.dir, "testing", "profile-dormant.snapshot.json");
const CHILD_SNAPSHOT = join(import.meta.dir, "testing", "profile-dormant-children.snapshot.json");

let h: ProfileHarness | undefined;
beforeEach(() => setProfileEnforcement(false));
afterEach(async () => {
  await h?.fx.cleanup();
  h = undefined;
  setProfileEnforcement(NATIVE_PROFILE_ENFORCEMENT);
});

async function flows() {
  h = await profileHarness();
  const { fx, native } = h;
  const daemon = await h.start();
  const client = fx.client;
  const results: unknown[] = [];
  const call = async (label: string, body: Record<string, unknown>, opts?: { id?: string }) => {
    const result = await client.call(body, opts);
    const { id: _id, ...rest } = result as unknown as Record<string, unknown>;
    results.push({ label, result: rest });
    return result;
  };

  const dsh = fx.newThread();
  const codex = fx.newThread();
  const profiled = fx.newThread();
  const scratch = fx.newThread();
  const dshCreate = { op: "thread_create", thread: dsh.thread, nonce: dsh.nonce, project: fx.project.id, runtime: "dsh" };
  await call("create dsh", dshCreate, { id: "create-dsh" });
  await call("create codex", { op: "thread_create", thread: codex.thread, nonce: codex.nonce, project: fx.project.id, runtime: "codex", model: "model-one" });
  await call("create dsh with profile", { op: "thread_create", thread: profiled.thread, nonce: profiled.nonce, project: fx.project.id,
    runtime: "dsh", mode: "approval_required", profile: "dsh_native_default" });
  await call("scratch create with profile", { op: "thread_create", thread: scratch.thread, nonce: scratch.nonce, project: null,
    runtime: "dsh", profile: "dsh_native_default" });
  await call("create replay", dshCreate, { id: "create-dsh" });
  await call("create replay with profile", { ...dshCreate, profile: "dsh_native_default" });
  await fx.follow(dsh.thread);
  await fx.follow(codex.thread);
  await fx.follow(profiled.thread);

  await call("prompt dsh", { op: "send", thread: dsh.thread, text: "First prompt", delivery: "new" });
  await call("prompt profiled", { op: "send", thread: profiled.thread, text: "Profiled prompt", delivery: "new" });
  await call("settings dsh", { op: "thread_settings", thread: dsh.thread, model: "dsh-other" });
  await call("settings reset", { op: "thread_settings", thread: dsh.thread, model: null });
  await call("settings with expected runtime", { op: "thread_settings", thread: dsh.thread, model: "dsh-model", expectedRuntime: "dsh" });
  await call("adoption shape", { op: "thread_settings", thread: dsh.thread, expectedRuntime: "dsh", expectedRuntimeEpoch: 0, profile: "dsh_native_default" });
  await call("switch with profile toward codex", { op: "thread_runtime_switch", thread: dsh.thread, runtime: "codex", expectedRuntimeEpoch: 0, profile: "dsh_native_default" });
  await call("switch dsh to codex", { op: "thread_runtime_switch", thread: dsh.thread, runtime: "codex", expectedRuntimeEpoch: 0 });
  await call("switch back with profile", { op: "thread_runtime_switch", thread: dsh.thread, runtime: "dsh", expectedRuntimeEpoch: 1, profile: "dsh_native_default" });
  await call("switch back to dsh", { op: "thread_runtime_switch", thread: dsh.thread, runtime: "dsh", expectedRuntimeEpoch: 1 });
  await call("prompt after switch", { op: "send", thread: dsh.thread, text: "Second prompt", delivery: "new" });
  await call("switch codex to dsh", { op: "thread_runtime_switch", thread: codex.thread, runtime: "dsh", expectedRuntimeEpoch: 0 });
  await call("prompt switched codex", { op: "send", thread: codex.thread, text: "Codex now DSH", delivery: "new" });

  const db = daemon.store.log.db;
  const threads = [dsh.thread, codex.thread, profiled.thread];
  const stored = (thread: string) => db.query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM records WHERE thread = ?").get(thread)!.n;
  const settled = (thread: string) => {
    const running = db.query("SELECT 1 FROM items WHERE thread = ? AND kind = 'run' AND status = 'running'").get(thread);
    const uplink = db.query<{ n: number }, [string]>("SELECT uplink_seq AS n FROM thread_state WHERE thread = ?").get(thread)!.n;
    return !running && uplink === stored(thread) && client.bodies(thread).length === stored(thread);
  };
  await until(() => threads.every(settled), 5000, "settled threads");
  const fixed = Object.fromEntries([
    [dsh.thread, "<thread dsh>"], [codex.thread, "<thread codex>"], [profiled.thread, "<thread profiled>"],
    [scratch.thread, "<thread scratch>"], [dsh.nonce, "<nonce dsh>"], [codex.nonce, "<nonce codex>"],
    [profiled.nonce, "<nonce profiled>"], [scratch.nonce, "<nonce scratch>"], [fx.dir, "<dir>"],
    [fx.machine.device, "<machine>"], [client.keys.device, "<client>"],
  ]);
  const snapshot = normalized({
    results,
    wire: threads.map(thread => client.bodies(thread).map(({ kind, status, data }) => ({ kind, status, data }))),
    store: tableRows(db, ["thread_state", "thread_settings", "thread_creation_modes", "thread_prepare", "native_sessions", "runtime_handoff"]),
    items: threads.map(thread => db.query<{ kind: string; body: string }, [string]>(
      "SELECT kind, body FROM items WHERE thread = ? ORDER BY epoch, seq").all(thread).map(row => ({ kind: row.kind, body: JSON.parse(row.body) }))),
    opens: native.opens.map(o => ({ runtime: o.runtime, model: o.config.model, resume: o.config.resume ?? null })),
    starts: native.starts.map(s => ({ text: s.input.message.text, settings: s.input.settings })),
    schema: schemaShape(db),
  }, fixed);
  return snapshot;
}

test("a digest with a queue ID prefix keeps its hash identity and does not renumber queue IDs", () => {
  const hash = "q_" + "A".repeat(41);
  expect(normalized([{ hash }, { action: hash }, { hash: "B".repeat(42) + "A" }, { id: "q_abcdef12" }])).toEqual([
    { hash: "<opaque1>" }, { action: "<opaque1>" }, { hash: "<opaque2>" }, { id: "<q1>" },
  ]);
});

test("profile-free and profile-carrying flows match the previous release byte for byte", async () => {
  const snapshot = JSON.stringify(await flows(), null, 2) + "\n";
  if (process.env.BOSUN_UPDATE_SNAPSHOT === "1") writeFileSync(SNAPSHOT, snapshot);
  expect(snapshot).toBe(readFileSync(SNAPSHOT, "utf8"));
});

/** Keys whose values depend on timing rather than on what a flow wrote. */
const VOLATILE = new Set(["since", "lastHeartbeat", "lastRemoteHeartbeat", "heartbeatBoots", "cancelSentAt", "requestedAt"]);
const stable = (value: unknown): unknown => Array.isArray(value) ? value.map(stable)
  : value && typeof value === "object" ? Object.fromEntries(Object.entries(value).filter(([key]) => !VOLATILE.has(key))
    .map(([key, entry]) => [key, stable(entry)])) : value;

async function childFlows(f: Fixture) {
  const parentTurns = scriptedTurns();
  const peerTurns = scriptedTurns();
  const peerClient = new TestClient(f.client.keys, () => f.relay.port!, f.peer, f.client.list, true);
  const peerProject = { id: "prj_peer", path: join(f.dir, "peer-project") };
  mkdirSync(peerProject.path);
  const peer = await f.bosund({
    machine: f.peer, openAdapter: peerTurns.openAdapter,
    projects: { resolve: id => id === peerProject.id ? peerProject : undefined, list: () => [peerProject] },
    taskMcp: { targets: () => [], cap: () => undefined, admit: () => ({ state: "accepted", cap: "full_access" }) },
  });
  await peerClient.connect();
  expect(await peerClient.call({ op: "policy_set", source: f.machine.device, decision: "accept", maxMode: "approval_required",
    projects: "all", runtimes: "all", ifRevision: 0 })).toMatchObject({ outcome: "accepted" });
  const runtimes = [{ id: "claude", models: ["test/model"], loggedIn: true, limited: false },
    { id: "dsh", models: ["dsh-model"], loggedIn: true, limited: false }];
  const local: TaskTarget = {
    device: f.machine.device, name: "Local", online: true, lastSeen: null, policy: "accept", taskOrchestrationV1: true,
    runtimes, projects: [{ id: f.project.id, name: "Local" }], defaultModels: { claude: "test/model", dsh: "dsh-model" },
  };
  const remote: TaskTarget = {
    device: f.peer.device, name: "Peer", online: true, lastSeen: null, policy: "accept", taskOrchestrationV1: true,
    runtimes, projects: [{ id: peerProject.id, name: "Peer" }], defaultModels: { claude: "test/model", dsh: "dsh-model" },
  };
  const source = await f.bosund({ openAdapter: parentTurns.openAdapter,
    taskMcp: { cap: () => "full_access", admit: () => ({ state: "accepted", cap: "full_access" }), targets: () => [local, remote] } });
  const thread = await f.createThread("claude", { mode: "full_access" });
  expect(await f.client.call({ op: "send", thread, text: "Coordinate DSH children", delivery: "new" })).toMatchObject({ outcome: "accepted" });
  await until(() => (parentTurns.turns.get(thread)?.length ?? 0) === 1, 3_000, "parent turn");
  const parentTurn = parentTurns.turns.get(thread)![0]!;
  let request = 0;
  const tool = async (name: string, input: Record<string, unknown>) => {
    const reply = decodeTool(await parentTurn.taskMcp!.call(name, input, ++request, new AbortController().signal));
    expect(reply.error).toBeUndefined();
    return reply;
  };
  const card = (task: string, pred: (card: RecordBody) => boolean, what: string) =>
    f.client.waitFor(thread, record => record.kind === "task" && record.item === task && pred(record), what, 5_000);
  const turnOf = async (turns: Map<string, Turn[]>, childThread: string, n = 1) => {
    await until(() => (turns.get(childThread)?.length ?? 0) >= n, 5_000, "child turn");
    return turns.get(childThread)![n - 1]!;
  };
  const running = async (task: string, attempt: string, turns = parentTurns.turns) => {
    const shown = await card(task, c => c.data.attempt === attempt && c.data.state === "running", "running " + attempt);
    return turnOf(turns, shown.data.childThread as string);
  };

  // A local DSH child fails, and a dependent waits for it.
  const first = await tool("spawn_task", { target: f.machine.device, project: f.project.id, runtime: "dsh", text: "Local DSH task" });
  const dependent = await tool("spawn_task", { target: f.machine.device, project: f.project.id, runtime: "dsh",
    text: "Dependent DSH task", dependsOn: [first.task], include: "results" });
  (await running(first.task, first.attempt)).finish({ status: "failed", failure: childFailure });
  const failed = await card(first.task, c => c.data.state === "failed" && !!c.data.retry, "retry offered");
  await card(dependent.task, c => c.data.state === "blocked_failed", "dependent blocked");

  // A signed user retry runs the same DSH task again, and the dependent follows it.
  const retry = parseTaskRetry(failed.data.retry);
  expect(await f.client.call({ op: "task_retry", thread, task: first.task, attempt: first.attempt,
    action: retryActionDigest(retry.action), mode: retry.mode, origin: "user" })).toMatchObject({ outcome: "accepted" });
  (await running(first.task, `${first.task}.a2`)).finish();
  await card(first.task, c => c.data.state === "done", "retried done");
  (await running(dependent.task, dependent.attempt)).finish();
  await card(dependent.task, c => c.data.state === "done", "dependent done");

  // The agent's own retry of a failed DSH child.
  const third = await tool("spawn_task", { target: f.machine.device, project: f.project.id, runtime: "dsh", text: "Retried DSH task" });
  (await running(third.task, third.attempt)).finish({ status: "failed", failure: childFailure });
  await card(third.task, c => c.data.state === "failed", "third failed");
  await tool("retry_task", { task: third.task });
  (await running(third.task, `${third.task}.a2`)).finish();
  await card(third.task, c => c.data.state === "done", "agent retry done");

  // A DSH child on a second machine.
  const remoteTask = await tool("spawn_task", { target: f.peer.device, project: peerProject.id, runtime: "dsh", text: "Remote DSH task" });
  (await running(remoteTask.task, remoteTask.attempt, peerTurns.turns)).finish();
  await card(remoteTask.task, c => c.data.state === "done", "remote done");

  const tasks = [first.task, dependent.task, third.task, remoteTask.task];
  const sourceDb = source.store.log.db;
  const peerDb = peer.store.log.db;
  const children = (db: typeof sourceDb, store: typeof source.store) =>
    db.query<{ thread: string }, []>("SELECT thread FROM thread_state ORDER BY rowid").all()
      .map(({ thread: child }) => store.item(child, "itm_thread")?.data).filter(data => data?.parent);
  const fixed = Object.fromEntries([
    ...tasks.map((task, i) => [task, `<task${i + 1}>`]), [thread, "<parent>"], [f.dir, "<dir>"],
    [f.machine.device, "<machine>"], [f.peer.device, "<peer>"], [f.client.keys.device, "<client>"],
  ]);
  const snapshot = normalized(stable({
    parents: source.bosund.subtasks.journal.parents(),
    localTargets: source.bosund.subtasks.journal.targets(),
    peerTargets: peer.bosund.subtasks.journal.targets(),
    userRetries: tableRows(sourceDb, ["subtask_user_retry", "subtask_task_counter"]),
    cards: tasks.map(task => source.store.item(thread, task)?.data),
    retryOffered: failed.data.retry,
    localChildren: children(sourceDb, source.store),
    peerChildren: children(peerDb, peer.store),
    childStarts: [...parentTurns.turns.values(), ...peerTurns.turns.values()].flat().filter(turn => turn.thread !== thread)
      .map(turn => ({ runtime: turn.runtime, text: turn.input.message.text })),
    sourceSchema: schemaShape(sourceDb),
    peerSchema: schemaShape(peerDb),
  }), fixed);
  peerClient.disconnect();
  return snapshot;
}

test("child task flows (local, dependent, user retry, agent retry, second machine) match the previous release", async () => {
  const f = await fixture({ signedRelay: true, activatedAccountKey: true });
  try {
    const snapshot = JSON.stringify(await childFlows(f), null, 2) + "\n";
    if (process.env.BOSUN_UPDATE_SNAPSHOT === "1") writeFileSync(CHILD_SNAPSHOT, snapshot);
    expect(snapshot).toBe(readFileSync(CHILD_SNAPSHOT, "utf8"));
  } finally {
    await f.cleanup();
  }
}, 60_000);
