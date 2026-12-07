// Profile subtasks between daemons while profiles are enforced: the version-2 wire for every dispatch kind, the source
// refusal of a target that does not advertise the profile, the child's header profile, the version-2 user retry and the
// operator fence. The target permits the profile through its policy.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { subtaskKey } from "@bosun/identity";
import { parseRetryActionV2, parseTaskRetry, retryActionDigest, type RecordBody } from "@bosun/protocol";
import { NATIVE_PROFILE_SCHEMA_VERSION } from "../eventlog.ts";
import { NATIVE_PROFILE_ENFORCEMENT, setProfileEnforcement } from "../profiles.ts";
import { fixture, TestClient, until, type Fixture } from "../testing/e2e.ts";
import { childFailure, decodeTool, scriptedTurns, type Turn } from "../testing/task-turns.ts";
import type { Bosund } from "../bosund.ts";
import type { AdapterFactory } from "../thread.ts";
import type { DaemonStore } from "../store.ts";
import { profileSpawnDigest, type Spawn } from "./index.ts";
import type { TaskTarget } from "./tools.ts";

const PROFILE = "dsh_native_default" as const;
let f: Fixture | undefined;
beforeEach(() => { setProfileEnforcement(true); });
afterEach(async () => {
  await f?.cleanup();
  f = undefined;
  setProfileEnforcement(NATIVE_PROFILE_ENFORCEMENT);
});

const version = (store: DaemonStore) => store.log.db.query<{ user_version: number }, []>("PRAGMA user_version").get()!.user_version;
const fences = (store: DaemonStore) => store.log.db.query<{ kind: string; key: string }, []>(
  "SELECT kind, key FROM native_profile_fence ORDER BY kind, key").all();
const outbox = (store: DaemonStore, attempt: string) => store.log.db.query<{ n: number }, [string]>(
  "SELECT COUNT(*) AS n FROM ref_task_outbox WHERE attempt = ?").get(attempt)!.n;

const runtimes = (profiles: boolean) => [
  { id: "claude", models: ["test/model"], loggedIn: true, limited: false },
  { id: "dsh", models: ["dsh-model"], loggedIn: true, limited: false, ...(profiles && { profiles: [PROFILE] }) },
];

function target(device: string, project: string, advertised: "profile" | "missing" | "stale"): TaskTarget {
  return {
    device, name: device, online: true, lastSeen: null, policy: "accept", taskOrchestrationV1: true,
    ...(advertised !== "missing" && { taskProfileChildren: true as const }),
    runtimes: runtimes(advertised === "profile"), projects: [{ id: project, name: project }],
    defaultModels: { claude: "test/model", dsh: "dsh-model" },
  };
}

/** Every `task_spawn` body a daemon received, exactly as signed. */
function receivedSpawns(bosund: Bosund): Record<string, unknown>[] {
  const bodies: Record<string, unknown>[] = [];
  const receive = bosund.subtasks.receiveCommand.bind(bosund.subtasks);
  bosund.subtasks.receiveCommand = (sender, id, body, rejection) => {
    if (body.op === "task_spawn") bodies.push(structuredClone(body));
    return receive(sender, id, body, rejection);
  };
  return bodies;
}

async function parentThread(fx: Fixture, turns: ReturnType<typeof scriptedTurns>) {
  const thread = await fx.createThread("claude", { mode: "full_access" });
  expect(await fx.client.call({ op: "send", thread, text: "Coordinate", delivery: "new" })).toMatchObject({ outcome: "accepted" });
  await until(() => (turns.turns.get(thread)?.length ?? 0) === 1, 3_000, "parent turn");
  return { thread, turn: turns.turns.get(thread)![0]! };
}

/** A DSH spawn under the profile, built as the tools would, with the test's source consent. */
function dshSpawn(fx: Fixture, thread: string, turn: Turn, to: string, project: string, text: string): Omit<Spawn, "notAfter"> {
  const task = "tsk_" + crypto.randomUUID();
  return {
    task, attempt: task + ".a1", parentThread: thread, parentRun: turn.input.run, target: to, project, runtime: "dsh",
    mode: "approval_required", text, refs: [], attachments: [], childKey: subtaskKey({ account: fx.account, target: to }).spawn,
    orchestrationVersion: 1, profile: PROFILE,
  };
}

function spawnWithConsent(bosund: Bosund, fx: Fixture, spawn: Omit<Spawn, "notAfter">, turn: Turn, dependencies: string[] = []) {
  const row = bosund.subtasks.spawn(spawn, "cmd_" + crypto.randomUUID(), {
    runtimeGen: "gen_test", deliveryRun: turn.input.run, dependencies, includeResults: false, callerMode: "full_access",
  }, { client: fx.client.keys.device, digest: profileSpawnDigest(spawn) });
  (bosund as unknown as { wakeTasks(): void }).wakeTasks();
  return row;
}

/** This machine accepts its own DSH subtasks under the profile. */
async function acceptProfile(fx: Fixture, bosund: Bosund) {
  const revision = bosund.subtasks.journal.policyRevision();
  expect(await fx.client.call({ op: "policy_set", source: fx.machine.device, decision: "accept", maxMode: "approval_required",
    projects: "all", runtimes: "all", profiles: [PROFILE], ifRevision: revision })).toMatchObject({ outcome: "accepted" });
}

const card = (fx: Fixture, thread: string, task: string, pred: (card: RecordBody) => boolean, what: string) =>
  fx.client.waitFor(thread, record => record.kind === "task" && record.item === task && pred(record), what, 8_000);

async function turnOf(turns: ReturnType<typeof scriptedTurns>, thread: string, n = 1): Promise<Turn> {
  await until(() => (turns.turns.get(thread)?.length ?? 0) >= n, 8_000, "child turn");
  return turns.turns.get(thread)![n - 1]!;
}

test("with a source authorization a DSH child starts on a second, profile-aware machine under its profile", async () => {
  f = await fixture({ signedRelay: true, activatedAccountKey: true });
  const sourceTurns = scriptedTurns();
  const targetTurns = scriptedTurns();
  const peerProject = { id: "prj_peer", path: join(f.dir, "peer-project") };
  mkdirSync(peerProject.path);
  const headersAtOpen: unknown[] = [];
  const openTarget = targetTurns.openAdapter;
  const remote = await f.bosund({
    machine: f.peer, projects: { resolve: id => id === peerProject.id ? peerProject : undefined, list: () => [peerProject] },
    openAdapter: Object.assign(async (info: Parameters<typeof openTarget>[0], config: Parameters<typeof openTarget>[1]) => {
      headersAtOpen.push(remote.store.item(info.thread, "itm_thread")?.data.profile);
      return openTarget(info, config);
    }, { creationModeCap: openTarget.creationModeCap, permissionModeCap: openTarget.permissionModeCap }) as AdapterFactory,
    taskMcp: { targets: () => [], cap: () => undefined, admit: () => ({ state: "accepted", cap: "full_access" }) },
  });
  const peerClient = new TestClient(f.client.keys, () => f!.relay.port!, f.peer, f.client.list, true);
  await peerClient.connect();
  expect(await peerClient.call({ op: "policy_set", source: f.machine.device, decision: "accept", maxMode: "approval_required",
    projects: "all", runtimes: "all", profiles: [PROFILE], ifRevision: 0 })).toMatchObject({ outcome: "accepted" });
  const wire = receivedSpawns(remote.bosund);
  const source = await f.bosund({ openAdapter: sourceTurns.openAdapter,
    taskMcp: { cap: () => "full_access", targets: () => [target(f!.peer.device, peerProject.id, "profile")] } });
  const { thread, turn } = await parentThread(f, sourceTurns);
  const spawn = dshSpawn(f, thread, turn, f.peer.device, peerProject.id, "Remote profile task");
  const row = spawnWithConsent(source.bosund, f, spawn, turn);
  expect(row).toMatchObject({ state: "requested", profile: PROFILE, orchestrationVersion: 1 });
  expect(fences(source.store)).toEqual([]);

  const running = await card(f, thread, spawn.task, c => c.data.state === "running", "remote profile child running");
  expect(running.data.profile).toBe(PROFILE);
  const childThread = running.data.childThread as string;
  const childTurn = await turnOf(targetTurns, childThread);
  expect(childTurn.runtime).toBe("dsh");
  expect(childTurn.input.message.text).toBe("Remote profile task");
  // The signed body said version 2; the target keeps version 1 with the profile.
  expect(wire).toHaveLength(1);
  expect(wire[0]).toMatchObject({ op: "task_spawn", orchestrationVersion: 2, profile: PROFILE, runtime: "dsh", mode: "approval_required" });
  expect(remote.bosund.subtasks.journal.target(spawn.attempt)).toMatchObject({ orchestrationVersion: 1, profile: PROFILE,
    startHandoff: true, spawn: { orchestrationVersion: 1, profile: PROFILE } });
  // The child header carried its profile from the transaction that created it, before any adapter saw the thread.
  expect(headersAtOpen).toEqual([{ id: PROFILE, runtimeEpoch: 0 }]);
  expect(remote.store.item(childThread, "itm_thread")?.data).toMatchObject({ runtime: "dsh", profile: { id: PROFILE, runtimeEpoch: 0 },
    parent: { thread, task: spawn.task, attempt: spawn.attempt } });
  expect(fences(remote.store)).toEqual([]);
  expect(version(remote.store)).toBe(1);
  childTurn.finish();
  const done = await card(f, thread, spawn.task, c => c.data.state === "done", "remote profile child done");
  expect(done.data).toMatchObject({ profile: PROFILE, target: { machine: f.peer.device, runtime: "dsh" } });
  peerClient.disconnect();
}, 30_000);

test("a same-machine profile spawn is sealed as version 2, and an ineligible target is refused with nothing sent", async () => {
  f = await fixture({ signedRelay: true, activatedAccountKey: true });
  const turns = scriptedTurns();
  let advertised: "profile" | "missing" | "stale" = "profile";
  const daemon = await f.bosund({ openAdapter: turns.openAdapter,
    taskMcp: { cap: () => "full_access", admit: () => ({ state: "accepted", cap: "full_access" }),
      targets: () => [target(f!.machine.device, f!.project.id, advertised)] } });
  const wire = receivedSpawns(daemon.bosund);
  await acceptProfile(f, daemon.bosund);
  const { thread, turn } = await parentThread(f, turns);
  const local = dshSpawn(f, thread, turn, f.machine.device, f.project.id, "Local profile task");
  spawnWithConsent(daemon.bosund, f, local, turn);
  const running = await card(f, thread, local.task, c => c.data.state === "running", "local profile child running");
  (await turnOf(turns, running.data.childThread as string)).finish();
  await card(f, thread, local.task, c => c.data.state === "done", "local profile child done");
  expect(wire.map(body => [body.attempt, body.orchestrationVersion, body.profile])).toEqual([[local.attempt, 2, PROFILE]]);

  // Without the advertisement, or with a stale one that lacks the profile, the source refuses before sealing.
  for (const state of ["missing", "stale"] as const) {
    advertised = state;
    const refused = dshSpawn(f, thread, turn, f.machine.device, f.project.id, "Refused profile task");
    let code: unknown;
    try { spawnWithConsent(daemon.bosund, f, refused, turn); } catch (error) { code = (error as { code?: unknown }).code; }
    expect(code).toBe("unsupported_target");
    expect(daemon.bosund.subtasks.parent(refused.task)).toBeNull();
    expect(outbox(daemon.store, refused.attempt)).toBe(0);
  }

  // A staged attempt whose target stops advertising the profile ends unsupported_target and is never sent.
  advertised = "profile";
  const gate = decodeTool(await turn.taskMcp!.call("spawn_task", { target: f.machine.device, project: f.project.id, runtime: "claude",
    text: "Prerequisite" }, 1, new AbortController().signal));
  const staged = dshSpawn(f, thread, turn, f.machine.device, f.project.id, "Staged profile task");
  spawnWithConsent(daemon.bosund, f, staged, turn, [gate.task]);
  expect(daemon.bosund.subtasks.parent(staged.task)).toMatchObject({ state: "blocked", profile: PROFILE });
  expect(fences(daemon.store)).toEqual([{ kind: "parent", key: staged.attempt }]);
  expect(version(daemon.store)).toBe(NATIVE_PROFILE_SCHEMA_VERSION);
  advertised = "stale";
  const prerequisite = await card(f, thread, gate.task, c => c.data.state === "running", "prerequisite running");
  (await turnOf(turns, prerequisite.data.childThread as string)).finish();
  // The consent given at creation still names the staged spawn, so it is offered for sending, and refused there.
  const ended = await card(f, thread, staged.task, c => c.data.state === "not_started", "staged attempt refused");
  expect(ended.data).toMatchObject({ reason: "unsupported_target", profile: PROFILE });
  expect(outbox(daemon.store, staged.attempt)).toBe(0);
  expect(wire).toHaveLength(2);
  expect(fences(daemon.store)).toEqual([]);
}, 30_000);

test("a DSH user retry signs the version-2 action, refuses a version-1 digest before any change, and is sent as version 2", async () => {
  f = await fixture({ signedRelay: true, activatedAccountKey: true });
  const turns = scriptedTurns();
  const daemon = await f.bosund({ openAdapter: turns.openAdapter,
    taskMcp: { cap: () => "full_access", admit: () => ({ state: "accepted", cap: "full_access" }),
      targets: () => [target(f!.machine.device, f!.project.id, "profile")] } });
  const wire = receivedSpawns(daemon.bosund);
  await acceptProfile(f, daemon.bosund);
  const { bosund, store } = daemon;
  const { thread, turn } = await parentThread(f, turns);
  const first = dshSpawn(f, thread, turn, f.machine.device, f.project.id, "Retried profile task");
  spawnWithConsent(bosund, f, first, turn);
  const running = await card(f, thread, first.task, c => c.data.state === "running", "first attempt running");
  (await turnOf(turns, running.data.childThread as string)).finish({ status: "failed", failure: childFailure });
  const failed = await card(f, thread, first.task, c => c.data.state === "failed" && !!c.data.retry, "retry offered");
  const retry = failed.data.retry as { used: number; limit: number; mode: string; action: Record<string, unknown> };
  const action = parseRetryActionV2(retry.action);
  expect(action).toMatchObject({ v: 2, orchestrationVersion: 2, runtime: "dsh", profile: PROFILE, from: first.attempt });
  // A reader that knows only version 1 drops the retry and keeps the card.
  expect(() => parseTaskRetry(retry)).toThrow();
  const pendingResult = () => store.items(thread, "user_message").find(item => item.data.taskResultAttempt === first.attempt);
  await until(() => pendingResult()?.status === "pending", 3_000, "queued result of the failed attempt");

  // A version-1 digest for this attempt is refused before a retry is spent or the result superseded.
  const { profile: _profile, ...rest } = action;
  const v1 = retryActionDigest({ ...rest, v: 1, orchestrationVersion: 1 });
  const body = { op: "task_retry", thread, task: first.task, attempt: first.attempt, mode: retry.mode, origin: "user" };
  expect(await f.client.call({ ...body, action: v1 })).toMatchObject({ outcome: "rejected", reason: "bind_mismatch" });
  expect(bosund.subtasks.journal.userRetriesUsed(first.task)).toBe(0);
  expect(bosund.subtasks.parent(first.task)).toMatchObject({ attempt: first.attempt, current: true, state: "failed" });
  expect(pendingResult()?.status).toBe("pending");

  // With every slot taken, the signed version-2 retry waits in the queue under both fences.
  const busy: string[] = [];
  for (let i = 0; i < 4; i++) {
    const spawned = decodeTool(await turn.taskMcp!.call("spawn_task", { target: f.machine.device, project: f.project.id,
      runtime: "claude", text: `Busy ${i}` }, i + 1, new AbortController().signal));
    const shown = await card(f, thread, spawned.task, c => c.data.state === "running", "busy child");
    busy.push(shown.data.childThread as string);
  }
  expect(await f.client.call({ ...body, action: retryActionDigest(action) })).toMatchObject({ outcome: "accepted" });
  const second = `${first.task}.a2`;
  expect(bosund.subtasks.parent(first.task)).toMatchObject({ attempt: second, state: "queued", profile: PROFILE, userRetry: { from: first.attempt } });
  expect(bosund.subtasks.journal.userRetry(second)?.spawn).toMatchObject({ orchestrationVersion: 1, profile: PROFILE, mode: "approval_required" });
  expect(bosund.subtasks.journal.profileAuthorization(second)).toMatchObject({ source: "user_retry", profile: PROFILE,
    client: f.client.keys.device });
  expect(bosund.subtasks.journal.userRetriesUsed(first.task)).toBe(1);
  expect(pendingResult()).toMatchObject({ status: "cancelled", data: { reason: "superseded" } });
  expect(fences(store)).toEqual([{ kind: "parent", key: second }]);
  expect(version(store)).toBe(NATIVE_PROFILE_SCHEMA_VERSION);

  // A free slot dequeues it: sent as version 2 with the profile, and the fences go.
  (await turnOf(turns, busy[0]!)).finish();
  const retried = await card(f, thread, first.task, c => c.data.attempt === second && c.data.state === "running", "retried attempt running");
  expect(retried.data).toMatchObject({ profile: PROFILE, supersedes: first.attempt });
  expect(wire.find(sent => sent.attempt === second)).toMatchObject({ orchestrationVersion: 2, profile: PROFILE, mode: "approval_required" });
  expect(fences(store)).toEqual([]);
  expect(version(store)).toBe(1);
  (await turnOf(turns, retried.data.childThread as string)).finish();
  await card(f, thread, first.task, c => c.data.attempt === second && c.data.state === "done", "retried attempt done");
}, 40_000);

test("an operator-disabled profile holds version 8 until a start with it enabled", async () => {
  f = await fixture({ signedRelay: true });
  const first = await f.bosund({ nativeProfiles: false });
  expect(fences(first.store)).toEqual([{ kind: "operator", key: PROFILE }]);
  expect(version(first.store)).toBe(NATIVE_PROFILE_SCHEMA_VERSION);
  await first.bosund.stop();
  first.store.close();
  const second = await f.bosund({ nativeProfiles: [PROFILE] });
  expect(fences(second.store)).toEqual([]);
  expect(version(second.store)).toBe(1);
}, 20_000);
