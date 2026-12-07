// Upgrading a machine whose store was written before native execution profiles were enforced: DSH threads keep running
// under the recorded legacy exception until adopted, new DSH work needs the profile, child state is settled or restaged
// once, and a further restart changes nothing.
import { afterEach, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { parseTaskRetry, retryActionDigest, type RecordBody } from "@bosun/protocol";
import { NATIVE_PROFILE_SCHEMA_VERSION, USER_RETRY_SCHEMA_VERSION } from "./eventlog.ts";
import { NATIVE_PROFILE_ENFORCEMENT, setProfileEnforcement } from "./profiles.ts";
import { fixture, TestClient, until, type Fixture } from "./testing/e2e.ts";
import { childFailure, decodeTool, scriptedTurns, type Turn } from "./testing/task-turns.ts";
import type { DaemonStore } from "./store.ts";
import type { TaskTarget } from "./subtasks/tools.ts";

const PROFILE = "dsh_native_default" as const;
let f: Fixture | undefined;
let peerClient: TestClient | undefined;
afterEach(async () => {
  peerClient?.disconnect();
  peerClient = undefined;
  await f?.cleanup();
  f = undefined;
  setProfileEnforcement(NATIVE_PROFILE_ENFORCEMENT);
});

const version = (store: DaemonStore) => store.log.db.query<{ user_version: number }, []>("PRAGMA user_version").get()!.user_version;
const exceptions = (store: DaemonStore) => store.log.db.query<{ thread: string; runtime_epoch: number; source: string }, []>(
  "SELECT thread, runtime_epoch, source FROM dsh_legacy_exception ORDER BY thread").all();
const migrations = (store: DaemonStore) => store.log.db.query("SELECT singleton, at FROM native_profile_migration").all();

test("a store written before profiles were enforced upgrades as documented, and a second restart changes nothing", async () => {
  f = await fixture({ signedRelay: true, activatedAccountKey: true });
  const fx = f;
  setProfileEnforcement(false);

  const sourceTurns = scriptedTurns();
  const peerTurns = scriptedTurns();
  peerClient = new TestClient(fx.client.keys, () => fx.relay.port!, fx.peer, fx.client.list, true);
  const peerProject = { id: "prj_peer", path: join(fx.dir, "peer-project") };
  mkdirSync(peerProject.path);
  const peerOptions = {
    machine: fx.peer, openAdapter: peerTurns.openAdapter,
    projects: { resolve: (id: string) => id === peerProject.id ? peerProject : undefined, list: () => [peerProject] },
  };
  let peer = await fx.bosund(peerOptions);
  await peerClient.connect();
  // The peer asks before running anything this machine sends it.
  expect(await peerClient.call({ op: "policy_set", source: fx.machine.device, decision: "ask", maxMode: "approval_required",
    projects: "all", runtimes: "all", ifRevision: 0 })).toMatchObject({ outcome: "accepted" });

  // What each machine advertises: before the upgrade without profiles; after it, as a profile-enforcing writer does.
  let advertised = false;
  const runtimes = () => [{ id: "claude", models: ["test/model"], loggedIn: true, limited: false },
    { id: "dsh", models: ["dsh-model"], loggedIn: true, limited: false, ...(advertised && { profiles: [PROFILE] }) }];
  const machine = (device: string, project: string): TaskTarget => ({
    device, name: device, online: true, lastSeen: null, policy: "accept", taskOrchestrationV1: true,
    ...(advertised && { taskProfileChildren: true as const }), runtimes: runtimes(),
    projects: [{ id: project, name: project }], defaultModels: { claude: "test/model", dsh: "dsh-model" },
  });
  const sourceOptions = {
    openAdapter: sourceTurns.openAdapter, taskOrchestration: { maxActiveChildren: 2 },
    taskMcp: { cap: () => "full_access" as const, admit: () => ({ state: "accepted" as const, cap: "full_access" as const }),
      targets: () => [machine(fx.machine.device, fx.project.id), machine(fx.peer.device, peerProject.id)] },
  };
  let source = await fx.bosund(sourceOptions);

  // ── Before the upgrade ─────────────────────────────────────────────────
  // A DSH thread created without a profile, as every earlier client did.
  const dsh = await fx.createThread("dsh");
  expect(source.store.item(dsh, "itm_thread")?.data.profile).toBeUndefined();
  expect(await fx.client.call({ op: "send", thread: dsh, text: "Before upgrade", delivery: "new" })).toMatchObject({ outcome: "accepted" });
  await until(() => (sourceTurns.turns.get(dsh)?.length ?? 0) === 1, 3_000, "legacy DSH turn");
  sourceTurns.turns.get(dsh)![0]!.finish();

  const parent = await fx.createThread("claude", { mode: "full_access" });
  expect(await fx.client.call({ op: "send", thread: parent, text: "Coordinate DSH children", delivery: "new" })).toMatchObject({ outcome: "accepted" });
  await until(() => (sourceTurns.turns.get(parent)?.length ?? 0) === 1, 3_000, "parent turn");
  const parentTurn = sourceTurns.turns.get(parent)![0]!;
  let request = 0;
  const tool = async (name: string, input: Record<string, unknown>) => {
    const reply = decodeTool(await parentTurn.taskMcp!.call(name, input, ++request, new AbortController().signal));
    expect(reply.error).toBeUndefined();
    return reply;
  };
  const card = (task: string, pred: (card: RecordBody) => boolean, what: string) =>
    fx.client.waitFor(parent, record => record.kind === "task" && record.item === task && pred(record), what, 5_000);
  const childTurn = async (task: string, attempt: string): Promise<Turn> => {
    const shown = await card(task, c => c.data.attempt === attempt && c.data.state === "running", "running " + attempt);
    const thread = shown.data.childThread as string;
    await until(() => (sourceTurns.turns.get(thread)?.length ?? 0) >= 1, 5_000, "child turn");
    return sourceTurns.turns.get(thread)![0]!;
  };

  // A DSH spawn to the peer waits there for a decision and holds one of the two slots.
  const remote = await tool("spawn_task", { target: fx.peer.device, project: peerProject.id, runtime: "dsh", text: "Remote DSH task" });
  await until(() => peer.bosund.subtasks.journal.target(remote.attempt)?.state === "pending_policy", 5_000, "pending card");
  // A local DSH child fails; its child thread is a DSH thread without a profile.
  const failing = await tool("spawn_task", { target: fx.machine.device, project: fx.project.id, runtime: "dsh", text: "Failing DSH task" });
  (await childTurn(failing.task, failing.attempt)).finish({ status: "failed", failure: childFailure });
  const failed = await card(failing.task, c => c.data.state === "failed" && !!c.data.retry, "retry offered");
  const failedChild = failed.data.childThread as string;
  // A running Claude child takes the other slot, so a signed version-1 user retry of the DSH task queues.
  const busy = await tool("spawn_task", { target: fx.machine.device, project: fx.project.id, runtime: "claude", text: "Busy task" });
  await childTurn(busy.task, busy.attempt);
  const retry = parseTaskRetry(failed.data.retry);
  expect(retry.action.v).toBe(1);
  expect(await fx.client.call({ op: "task_retry", thread: parent, task: failing.task, attempt: failing.attempt,
    action: retryActionDigest(retry.action), mode: retry.mode, origin: "user" })).toMatchObject({ outcome: "accepted" });
  const retried = `${failing.task}.a2`;
  await until(() => source.bosund.subtasks.parent(failing.task)?.attempt === retried &&
    source.bosund.subtasks.parent(failing.task)?.state === "queued", 5_000, "queued user retry");
  // An unsent DSH attempt waits for the busy task.
  const dependent = await tool("spawn_task", { target: fx.machine.device, project: fx.project.id, runtime: "dsh",
    text: "Dependent DSH task", dependsOn: [busy.task] });
  expect(source.bosund.subtasks.parent(dependent.task)).toMatchObject({ state: "blocked" });
  expect(source.bosund.subtasks.parent(dependent.task)?.profile).toBeUndefined();
  // The earlier release holds the queued retry behind its own state version.
  expect(version(source.store)).toBe(USER_RETRY_SCHEMA_VERSION);

  const stopBoth = async () => {
    await source.bosund.stop();
    source.store.close();
    await peer.bosund.stop();
    peer.store.close();
  };
  await stopBoth();

  // ── First start of the profile-enforcing release ──────────────────────
  setProfileEnforcement(true);
  advertised = true;
  peer = await fx.bosund(peerOptions);
  source = await fx.bosund(sourceOptions);

  // The legacy exception is recorded once, for the DSH threads that existed, bound to their epochs.
  expect(migrations(source.store)).toHaveLength(1);
  expect(exceptions(source.store)).toEqual([dsh, failedChild].sort().map(thread => ({ thread, runtime_epoch: 0, source: "thread" })));
  expect(exceptions(peer.store)).toEqual([]);

  // Child state: the queued version-1 retry ends unsent with its retry spent, the unsent attempt waits for a new consent
  // as a profile attempt, and the peer withdraws its pending card.
  expect(source.bosund.subtasks.parent(failing.task)).toMatchObject({ attempt: retried, state: "not_started", proof: "unsent",
    outcome: { reason: "unsupported_target" } });
  expect(source.bosund.subtasks.journal.userRetriesUsed(failing.task)).toBe(1);
  expect(source.bosund.subtasks.parent(dependent.task)).toMatchObject({ state: "blocked", profile: PROFILE,
    effectiveMode: "approval_required", pendingSpawn: { profile: PROFILE, mode: "approval_required" } });
  // Its consent wait starts only once its dependency lets it be staged.
  expect(source.bosund.subtasks.parent(dependent.task)?.approvalDeadline).toBeUndefined();
  expect(peer.bosund.subtasks.journal.target(remote.attempt)).toMatchObject({ state: "not_started",
    outcome: { reason: "runtime_not_allowed" } });
  await until(() => source.bosund.subtasks.parent(remote.task)?.state === "not_started", 5_000, "withdrawn spawn settles at the source");
  expect(source.bosund.subtasks.parent(remote.task)?.outcome?.reason).toBe("runtime_not_allowed");
  // The restaged attempt holds the source at the profile schema version; the peer has no profile state left.
  expect(version(source.store)).toBe(NATIVE_PROFILE_SCHEMA_VERSION);
  expect(source.store.log.db.query("SELECT kind, key FROM native_profile_fence").all())
    .toEqual([{ kind: "parent", key: dependent.attempt }]);
  expect(peer.store.log.db.query("SELECT kind, key FROM native_profile_fence").all()).toEqual([]);
  expect(version(peer.store)).toBeLessThan(NATIVE_PROFILE_SCHEMA_VERSION);

  // The existing DSH thread runs under its exception.
  expect(await fx.client.call({ op: "send", thread: dsh, text: "After upgrade", delivery: "new" })).toMatchObject({ outcome: "accepted" });
  await until(() => (sourceTurns.turns.get(dsh)?.length ?? 0) === 2, 3_000, "DSH turn under the exception");
  expect(sourceTurns.turns.get(dsh)![1]!.runtime).toBe("dsh");
  sourceTurns.turns.get(dsh)![1]!.finish();

  // A new DSH thread needs the signed profile.
  const fresh = fx.newThread();
  expect(await fx.client.call({ op: "thread_create", thread: fresh.thread, nonce: fresh.nonce, project: fx.project.id,
    runtime: "dsh", mode: "approval_required" })).toMatchObject({ outcome: "rejected", reason: "unsupported_setting" });
  const profiled = await fx.createThread("dsh");
  expect(source.store.item(profiled, "itm_thread")?.data.profile).toEqual({ id: PROFILE, runtimeEpoch: 0 });

  // Adoption records the profile on the existing thread and replaces its exception.
  expect(await fx.client.call({ op: "thread_settings", thread: dsh, expectedRuntime: "dsh", expectedRuntimeEpoch: 0,
    profile: PROFILE })).toMatchObject({ outcome: "accepted", disposition: "applied" });
  await until(() => !!source.store.item(dsh, "itm_thread")?.data.profile, 3_000, "adopted header");
  expect(source.store.item(dsh, "itm_thread")?.data.profile).toEqual({ id: PROFILE, runtimeEpoch: 0 });
  expect(exceptions(source.store)).toEqual([{ thread: failedChild, runtime_epoch: 0, source: "thread" }]);
  expect(await fx.client.call({ op: "send", thread: dsh, text: "After adoption", delivery: "new" })).toMatchObject({ outcome: "accepted" });
  await until(() => (sourceTurns.turns.get(dsh)?.length ?? 0) === 3, 3_000, "DSH turn under the adopted profile");
  sourceTurns.turns.get(dsh)![2]!.finish();

  // ── A second restart changes nothing ──────────────────────────────────
  const profileState = () => ({
    migration: migrations(source.store), exceptions: exceptions(source.store), version: version(source.store),
    fences: source.store.log.db.query("SELECT kind, key FROM native_profile_fence ORDER BY kind, key").all(),
    retried: source.bosund.subtasks.parent(failing.task)?.outcome,
    retriesUsed: source.bosund.subtasks.journal.userRetriesUsed(failing.task),
    dependent: (({ state, profile, approvalDeadline, pendingSpawn }) => ({ state, profile, approvalDeadline, pendingSpawn }))(
      source.bosund.subtasks.parent(dependent.task)!),
    remote: source.bosund.subtasks.parent(remote.task)?.outcome,
    peerTarget: peer.bosund.subtasks.journal.target(remote.attempt)?.outcome,
    peerMigration: migrations(peer.store),
  });
  const before = JSON.stringify(profileState());
  await stopBoth();
  peer = await fx.bosund(peerOptions);
  source = await fx.bosund(sourceOptions);
  expect(JSON.stringify(profileState())).toBe(before);
}, 60_000);
