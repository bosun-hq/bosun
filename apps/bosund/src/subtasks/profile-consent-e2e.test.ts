// Profile subtasks end to end with profiles enforced and the advertisements set by the test: Claude, Codex and DSH
// parents delegate to DSH on a second machine and on their own machine, using standing policy or signed
// accept-once decisions. Each spawn needs a signed source approval naming the profile and delivers one result. Old clients:
// an approval without the profile is refused, a decline still works, and an old target client's request expires.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { parseTaskRequest, type RecordBody } from "@bosun/protocol";
import { NATIVE_PROFILE_ENFORCEMENT, setProfileEnforcement } from "../profiles.ts";
import { fixture, TestClient, until, type Fixture } from "../testing/e2e.ts";
import { decodeTool, scriptedTurns, type Turn } from "../testing/task-turns.ts";
import type { Bosund } from "../bosund.ts";
import type { TaskTarget } from "./tools.ts";
import type { DiscoveryInventory } from "../inventory/discovery.ts";
import type { RuntimeInventory } from "../inventory/types.ts";
import { NATIVE_PROFILE_SCHEMA_VERSION } from "../eventlog.ts";

const PROFILE = "dsh_native_default" as const;
let f: Fixture | undefined;
let peerClient: TestClient | undefined;
beforeEach(() => { setProfileEnforcement(true); });
afterEach(async () => {
  peerClient?.disconnect();
  peerClient = undefined;
  await f?.cleanup();
  f = undefined;
  setProfileEnforcement(NATIVE_PROFILE_ENFORCEMENT);
});

const advertised = { peer: true };
function target(device: string, project: string, profile: boolean): TaskTarget {
  return {
    device, name: device, online: true, lastSeen: null, policy: "accept", taskOrchestrationV1: true,
    ...(profile && { taskProfileChildren: true as const }),
    runtimes: [
      { id: "claude", models: ["test/model"], loggedIn: true, limited: false },
      { id: "dsh", models: ["dsh-model"], loggedIn: true, limited: false, ...(profile && { profiles: [PROFILE] }) },
    ],
    projects: [{ id: project, name: project }], defaultModels: { claude: "test/model", dsh: "dsh-model" },
  };
}

async function machines(fx: Fixture, now?: () => number, afterAdmission?: (daemon: Bosund) => void) {
  const sourceTurns = scriptedTurns();
  const targetTurns = scriptedTurns();
  const peerProject = { id: "prj_peer", path: join(fx.dir, "peer-project") };
  mkdirSync(peerProject.path);
  const remote = await fx.bosund({
    machine: fx.peer, openAdapter: targetTurns.openAdapter, ...(now && { now }),
    projects: { resolve: id => id === peerProject.id ? peerProject : undefined, list: () => [peerProject] },
    taskMcp: { targets: () => [], cap: () => undefined, admit: () => {
      afterAdmission?.(remote.bosund);
      return { state: "accepted", cap: "full_access" };
    } },
  });
  peerClient = new TestClient(fx.client.keys, () => fx.relay.port!, fx.peer, fx.client.list, true);
  await peerClient.connect();
  advertised.peer = true;
  const source = await fx.bosund({ openAdapter: sourceTurns.openAdapter, taskMcp: {
    cap: () => "full_access", admit: () => ({ state: "accepted", cap: "full_access" }),
    targets: () => [target(fx.peer.device, peerProject.id, advertised.peer), target(fx.machine.device, fx.project.id, true)],
  } });
  return { sourceTurns, targetTurns, remote, source, peerProject };
}

async function parent(fx: Fixture, turns: ReturnType<typeof scriptedTurns>, runtime: string) {
  const thread = await fx.createThread(runtime, runtime === "dsh" ? { profile: PROFILE } : { mode: "full_access" });
  expect(await fx.client.call({ op: "send", thread, text: "Coordinate", delivery: "new" })).toMatchObject({ outcome: "accepted" });
  return { thread, turn: await turnOf(turns, thread) };
}

async function turnOf(turns: ReturnType<typeof scriptedTurns>, thread: string, n = 1): Promise<Turn> {
  await until(() => (turns.turns.get(thread)?.length ?? 0) >= n, 8_000, "turn " + n);
  return turns.turns.get(thread)![n - 1]!;
}

const waitingCard = (fx: Fixture, thread: string, after = 0) => fx.client.waitFor(thread, record => record.kind === "approval_request" &&
  record.status === "waiting" && fx.client.items(thread).filter(item => item.kind === "approval_request").length > after,
"spawn approval", 8_000);

const approve = (fx: Fixture, thread: string, card: RecordBody, extra: Record<string, unknown>) => fx.client.call({ op: "approve", thread,
  request: card.data.request, bind: card.data.bind, decision: "approve_once", scope: "once", ...extra });

const taskCard = (fx: Fixture, thread: string, task: string, pred: (card: RecordBody) => boolean, what: string) =>
  fx.client.waitFor(thread, record => record.kind === "task" && record.item === task && pred(record), what, 8_000);

async function acceptProfiles(client: TestClient, bosund: Bosund, source: string) {
  expect(await client.call({ op: "policy_set", source, decision: "accept", maxMode: "approval_required", projects: "all",
    runtimes: "all", profiles: [PROFILE], ifRevision: bosund.subtasks.journal.policyRevision() })).toMatchObject({ outcome: "accepted" });
}

test("verified discovery enables a DSH child only after both clients approve its profile", async () => {
  f = await fixture({ signedRelay: true, activatedAccountKey: true });
  const fx = f;
  const runtimes: RuntimeInventory[] = [{
    id: "dsh", name: "DSH", installed: true, path: null, version: null, login: "logged_in", accounts: [],
    models: [{ id: "dsh-model", label: "DSH", default: true }],
    health: { ok: true, checkedAt: Date.now(), failure: null },
  }, {
    id: "claude", name: "Claude Code", installed: true, path: null, version: null, login: "logged_in", accounts: [],
    health: { ok: true, checkedAt: Date.now(), failure: null },
  }];
  const inventory: DiscoveryInventory = {
    refreshRuntimes: async () => runtimes, inventory: () => runtimes, rateLimits: () => [],
    quotaSink: () => () => {}, accountFor: () => "unknown",
  };
  const sourceTurns = scriptedTurns();
  const targetTurns = scriptedTurns();
  const source = await fx.bosund({ discovery: { name: "Source", inventory }, openAdapter: sourceTurns.openAdapter });
  const project = { id: "prj_profile_target", path: join(fx.dir, "profile-target") };
  mkdirSync(project.path);
  const remote = await fx.bosund({
    machine: fx.peer, discovery: { name: "Target", inventory }, openAdapter: targetTurns.openAdapter,
    projects: { resolve: id => id === project.id ? project : undefined, list: () => [project] },
  });
  peerClient = new TestClient(fx.client.keys, () => fx.relay.port!, fx.peer, fx.client.list, true);
  await peerClient.connect();

  const oldThread = fx.newThread();
  expect(await fx.client.call({ op: "thread_create", ...oldThread, project: fx.project.id, runtime: "dsh" }))
    .toMatchObject({ outcome: "rejected", reason: "unsupported_setting" });
  expect(source.store.thread(oldThread.thread)).toBeNull();
  const { thread, turn } = await parent(fx, sourceTurns, "claude");
  const signal = new AbortController().signal;
  await until(() => source.bosund["targets"]().some(machine => machine.device === fx.peer.device &&
    machine.taskProfileChildren && machine.runtimes.some(runtime => runtime.profiles?.includes(PROFILE))),
  8_000, "verified profile advertisement");
  const listed = decodeTool(await turn.taskMcp!.call("list_targets", {}, 1, signal));
  expect(listed.machines).toContainEqual(expect.objectContaining({ device: fx.peer.device,
    runtimes: expect.arrayContaining([expect.objectContaining({ id: "dsh", profile: PROFILE, userApproval: true })]),
  }));

  const pending = turn.taskMcp!.call("spawn_task", {
    target: fx.peer.device, project: project.id, runtime: "dsh", text: "Run the checks",
  }, 2, signal);
  const approval = await Promise.race([
    waitingCard(fx, thread),
    pending.then(reply => { throw new Error(`Spawn returned before consent: ${JSON.stringify(decodeTool(reply))}`); }),
  ]);
  expect(approval.data.profile).toBe(PROFILE);
  expect((await approve(fx, thread, approval, {})).outcome).toBe("rejected");
  expect(remote.bosund.subtasks.journal.targets()).toHaveLength(0);
  expect((await approve(fx, thread, approval, { profile: PROFILE })).outcome).toBe("accepted");
  const spawned = decodeTool(await pending);
  expect(spawned.error).toBeUndefined();
  const attempt = () => remote.bosund.subtasks.journal.target(spawned.attempt);
  await until(() => !!attempt()?.policyOffer, 8_000, "incoming profile request");
  const offer = attempt()!.policyOffer!;
  expect(offer.data.profile).toBe(PROFILE);
  const decision = { op: "task_decide", task: spawned.task, attempt: spawned.attempt, request: offer.data.request,
    spawnDigest: offer.data.spawnDigest, decision: "accept" };
  expect(await peerClient.call(decision)).toMatchObject({ outcome: "rejected", reason: "invalid" });
  expect(targetTurns.turns.size).toBe(0);
  expect(await peerClient.call({ ...decision, profile: PROFILE })).toMatchObject({ outcome: "accepted", state: "accepted" });
  const running = await taskCard(fx, thread, spawned.task, card => card.data.state === "running", "profile child running");
  const childThread = running.data.childThread as string;
  expect(await peerClient.call({ op: "thread_settings", thread: childThread, model: null }))
    .toMatchObject({ outcome: "rejected", reason: "unsupported_setting" });
  const child = await turnOf(targetTurns, childThread);
  expect(child.runtime).toBe("dsh");
  child.finish();
  await taskCard(fx, thread, spawned.task, card => card.data.state === "done", "profile child complete");
  const results = () => source.store.items(thread, "user_message").filter(item => item.data.taskResultAttempt === spawned.attempt);
  await until(() => results().length === 1, 8_000, "result queued once");
  const result = results()[0]!.item;
  turn.finish();
  const next = await turnOf(sourceTurns, thread, 2);
  expect(next.input.message.item).toBe(result);
  next.finish();
  await until(() => source.store.item(thread, result)?.status === "completed", 8_000, "result delivered");
  expect(sourceTurns.turns.get(thread)).toHaveLength(2);

  await remote.bosund.stop();
  remote.store.close();
  const disabled = await fx.bosund({
    machine: fx.peer, discovery: { name: "Target", inventory }, openAdapter: targetTurns.openAdapter,
    projects: { resolve: id => id === project.id ? project : undefined, list: () => [project] }, nativeProfiles: false,
  });
  expect(disabled.store.log.db.query("PRAGMA user_version").get()).toEqual({ user_version: NATIVE_PROFILE_SCHEMA_VERSION });
  await until(() => source.bosund["targets"]().some(machine => machine.device === fx.peer.device &&
    machine.runtimes.some(runtime => runtime.id === "dsh" && !runtime.profiles?.includes(PROFILE))),
  8_000, "disabled profile withdrawn from discovery");
}, 20_000);

test("Claude, Codex and DSH parents delegate to DSH on a second machine and on their own; each result arrives once", async () => {
  f = await fixture({ signedRelay: true, activatedAccountKey: true });
  const fx = f;
  const { sourceTurns, targetTurns, remote, source, peerProject } = await machines(fx);

  let peerStanding = false;
  for (const runtime of ["claude", "claude", "codex", "dsh"]) {
    for (const where of ["peer", "self"] as const) {
      const { thread, turn } = await parent(fx, sourceTurns, runtime);
      const to = where === "peer" ? fx.peer.device : fx.machine.device;
      const project = where === "peer" ? peerProject.id : fx.project.id;
      const call = turn.taskMcp!.call("spawn_task", { target: to, project, runtime: "dsh", text: `From ${runtime} to ${where}` },
        1, new AbortController().signal);
      const card = await waitingCard(fx, thread);
      // Every caller, including full_access, gets the card; it names the profile in its bound action and beside it.
      expect(card.data).toMatchObject({ tool: "spawn_task", profile: PROFILE,
        action: { name: "spawn_task", input: { runtime: "dsh", profile: PROFILE, mode: "approval_required" } } });
      expect(await approve(fx, thread, card, { profile: PROFILE })).toMatchObject({ outcome: "accepted" });
      const spawned = decodeTool(await call);
      expect(spawned.error).toBeUndefined();
      expect(source.bosund.subtasks.journal.profileAuthorization(spawned.attempt)).toMatchObject({ profile: PROFILE,
        client: fx.client.keys.device, source: "approval" });

      const executing = where === "peer" ? remote : source;
      const executingTurns = where === "peer" ? targetTurns : sourceTurns;
      if (where === "self" || !peerStanding) {
        const decidingClient = where === "peer" ? peerClient! : fx.client;
        // The default policy asks: an old client's decision (no profile) is invalid; the signed accept-once decision runs it.
        await until(() => !!executing.bosund.subtasks.journal.target(spawned.attempt)?.policyOffer, 8_000, "incoming request");
        const offer = executing.bosund.subtasks.journal.target(spawned.attempt)!.policyOffer!;
        expect(offer.data.profile).toBe(PROFILE);
        expect(executing.store.item(executing.bosund.subtasks.journal.target(spawned.attempt)!.childThread!, "itm_thread")).toBeFalsy();
        const decision = { op: "task_decide", task: spawned.task, attempt: spawned.attempt, request: offer.data.request,
          spawnDigest: offer.data.spawnDigest, decision: "accept" };
        expect(await decidingClient.call(decision)).toMatchObject({ outcome: "rejected", reason: "invalid" });
        expect(await decidingClient.call({ ...decision, profile: PROFILE, remember: true })).toMatchObject({ outcome: "rejected", reason: "invalid" });
        expect(await decidingClient.call({ ...decision, profile: PROFILE })).toMatchObject({ outcome: "accepted", state: "accepted" });
      }
      const running = await taskCard(fx, thread, spawned.task, c => c.data.state === "running", `${runtime} to ${where} running`);
      expect(running.data.profile).toBe(PROFILE);
      if (where === "peer" && peerStanding) expect(remote.bosund.subtasks.journal.target(spawned.attempt)?.policyOffer).toBeUndefined();
      const childThread = running.data.childThread as string;
      expect(executing.store.item(childThread, "itm_thread")?.data).toMatchObject({ runtime: "dsh", profile: { id: PROFILE, runtimeEpoch: 0 } });
      (await turnOf(executingTurns, childThread)).finish();
      await taskCard(fx, thread, spawned.task, c => c.data.state === "done", `${runtime} to ${where} done`);

      // The parent's turn ends; the result is delivered once, as the next turn.
      const results = () => source.store.items(thread, "user_message").filter(item => item.data.taskResultAttempt === spawned.attempt);
      await until(() => results().length === 1, 8_000, "queued result");
      const result = results()[0]!.item;
      turn.finish();
      const next = await turnOf(sourceTurns, thread, 2);
      expect(next.input.message.item).toBe(result);
      expect(next.input.message.text).toContain(spawned.task);
      next.finish();
      await until(() => source.store.item(thread, result)?.status === "completed", 8_000, "result delivered");
      await new Promise(resolve => setTimeout(resolve, 50));
      expect(sourceTurns.turns.get(thread)).toHaveLength(2);
      expect(source.store.items(thread, "user_message").filter(item => item.data.taskResultAttempt === spawned.attempt)).toEqual([]);
      if (!peerStanding && where === "peer") {
        await acceptProfiles(peerClient!, remote.bosund, fx.machine.device);
        peerStanding = true;
      }
    }
  }
}, 120_000);

test("a profile gate refusal after target claim ends the attempt before native execution", async () => {
  f = await fixture({ signedRelay: true, activatedAccountKey: true });
  const fx = f;
  const { sourceTurns, targetTurns, remote, peerProject } = await machines(fx, undefined, daemon => {
    daemon["profileMachine"].enabled = () => false;
  });
  await acceptProfiles(peerClient!, remote.bosund, fx.machine.device);
  const { thread, turn } = await parent(fx, sourceTurns, "claude");
  const call = turn.taskMcp!.call("spawn_task", {
    target: fx.peer.device, project: peerProject.id, runtime: "dsh", text: "Never execute",
  }, 1, new AbortController().signal);
  const card = await waitingCard(fx, thread);
  expect(await approve(fx, thread, card, { profile: PROFILE })).toMatchObject({ outcome: "accepted" });
  const spawned = decodeTool(await call);
  await taskCard(fx, thread, spawned.task, c => c.data.state === "not_started", "profile gate refusal");
  expect(remote.bosund.subtasks.journal.target(spawned.attempt)?.outcome).toMatchObject({
    state: "not_started", reason: "runtime_not_allowed",
  });
  expect(targetTurns.turns.size).toBe(0);
});

test("an approval without the profile or with another is refused and changes nothing; a decline needs none", async () => {
  f = await fixture({ signedRelay: true, activatedAccountKey: true });
  const fx = f;
  const { sourceTurns, remote, source, peerProject } = await machines(fx);
  await acceptProfiles(peerClient!, remote.bosund, fx.machine.device);
  const { thread, turn } = await parent(fx, sourceTurns, "claude");
  const spawn = (n: number) => turn.taskMcp!.call("spawn_task", { target: fx.peer.device, project: peerProject.id, runtime: "dsh",
    text: `Attempt ${n}` }, n, new AbortController().signal);

  const call = spawn(1);
  const card = await waitingCard(fx, thread);
  // An old client signs no profile.
  expect(await approve(fx, thread, card, {})).toMatchObject({ outcome: "rejected", reason: "bind_mismatch" });
  expect(await approve(fx, thread, card, { profile: "agy_native_default" })).toMatchObject({ outcome: "rejected", reason: "bind_mismatch" });
  expect(source.bosund.subtasks.journal.parents()).toEqual([]);
  expect(source.store.item(thread, card.item)?.status).toBe("waiting");
  // A decline from the same old client still works.
  expect(await fx.client.call({ op: "approve", thread, request: card.data.request, bind: card.data.bind, decision: "decline",
    scope: "once" })).toMatchObject({ outcome: "accepted" });
  expect(decodeTool(await call)).toEqual({ error: "declined" });

  // The approval and the consent are one transaction: a refusal while committing leaves neither.
  const second = spawn(2);
  const next = await waitingCard(fx, thread, 1);
  advertised.peer = false;
  expect(await approve(fx, thread, next, { profile: PROFILE })).toMatchObject({ outcome: "rejected", reason: "bind_mismatch" });
  expect(decodeTool(await second).error).toBeDefined();
  expect(source.bosund.subtasks.journal.parents()).toEqual([]);
  expect(source.store.item(thread, next.item)).toMatchObject({ status: "cancelled", data: { reason: "superseded" } });
  advertised.peer = true;
  expect(await peerClient!.call({ op: "policy_set", source: fx.machine.device, decision: "reject", maxMode: "approval_required",
    projects: "all", runtimes: "all", profiles: [PROFILE], ifRevision: remote.bosund.subtasks.journal.policyRevision(),
  })).toMatchObject({ outcome: "accepted" });
  const rejected = spawn(3);
  const rejectCard = await waitingCard(fx, thread, 2);
  expect(await approve(fx, thread, rejectCard, { profile: PROFILE })).toMatchObject({ outcome: "accepted" });
  const spawned = decodeTool(await rejected);
  await taskCard(fx, thread, spawned.task, c => c.data.state === "not_started", "target refusal");
  const targetRow = remote.bosund.subtasks.journal.target(spawned.attempt)!;
  expect(targetRow.outcome).toMatchObject({ reason: "policy_rejected" });
  expect(targetRow.policyOffer).toBeUndefined();
  expect(remote.store.item(targetRow.childThread!, "itm_thread")).toBeFalsy();
}, 40_000);

test("an old target client cannot decide a profile request; it expires and the parent settles with the reason", async () => {
  f = await fixture({ signedRelay: true, activatedAccountKey: true });
  const fx = f;
  const clock = { offset: 0 };
  const { sourceTurns, remote, peerProject } = await machines(fx, () => Date.now() + clock.offset);
  const { thread, turn } = await parent(fx, sourceTurns, "claude");
  const call = turn.taskMcp!.call("spawn_task", { target: fx.peer.device, project: peerProject.id, runtime: "dsh", text: "Unanswered" },
    1, new AbortController().signal);
  expect(await approve(fx, thread, await waitingCard(fx, thread), { profile: PROFILE })).toMatchObject({ outcome: "accepted" });
  const spawned = decodeTool(await call);
  await taskCard(fx, thread, spawned.task, c => c.data.state === "pending_policy", "waiting for the target");
  const row = remote.bosund.subtasks.journal.target(spawned.attempt)!;
  // An old client's closed reader drops the request, so it is never shown or decided.
  expect(() => parseTaskRequest(row.policyOffer!)).toThrow();
  clock.offset = 25 * 60 * 60 * 1_000;
  remote.bosund.subtasks.tick();
  (remote.bosund as unknown as { wakeTasks(): void }).wakeTasks();
  const ended = await taskCard(fx, thread, spawned.task, c => c.data.state === "not_started", "expired at the target");
  expect(ended.data).toMatchObject({ reason: "expired", profile: PROFILE });
}, 40_000);

test("a profile child takes the parent's follow-up and submits its structured result", async () => {
  f = await fixture({ signedRelay: true, activatedAccountKey: true });
  const fx = f;
  const { sourceTurns, targetTurns, remote, source, peerProject } = await machines(fx);
  await acceptProfiles(peerClient!, remote.bosund, fx.machine.device);
  const { thread, turn } = await parent(fx, sourceTurns, "claude");
  const call = turn.taskMcp!.call("spawn_task", { target: fx.peer.device, project: peerProject.id, runtime: "dsh",
    text: "Structured profile task", returns: { type: "string" } }, 1, new AbortController().signal);
  expect(await approve(fx, thread, await waitingCard(fx, thread), { profile: PROFILE })).toMatchObject({ outcome: "accepted" });
  const spawned = decodeTool(await call);
  const running = await taskCard(fx, thread, spawned.task, c => c.data.state === "running", "structured child running");
  const childThread = running.data.childThread as string;
  const first = await turnOf(targetTurns, childThread);
  const followUp = decodeTool(await turn.taskMcp!.call("send_to_task", { task: spawned.task, text: "One more detail",
    delivery: "queue" }, 2, new AbortController().signal));
  expect(followUp.error).toBeUndefined();
  first.finish();
  const second = await turnOf(targetTurns, childThread, 2);
  expect(second.input.message.text).toBe("One more detail");
  expect(decodeTool(await second.taskMcp!.call("submit_task_result", { result: "the answer" }, 1, new AbortController().signal)))
    .toEqual({ accepted: true });
  second.finish();
  const done = await taskCard(fx, thread, spawned.task, c => c.data.state === "done", "structured child done");
  expect(done.data).toMatchObject({ profile: PROFILE, resultFormat: "json", result: "the answer" });
  expect(source.bosund.subtasks.parent(spawned.task)).toMatchObject({ state: "done", profile: PROFILE });
}, 40_000);

test("a DSH child created before profiles were enforced keeps its follow-ups under the recorded exception", async () => {
  f = await fixture({ signedRelay: true, activatedAccountKey: true });
  const fx = f;
  setProfileEnforcement(false);
  const turns = scriptedTurns();
  const options = { openAdapter: turns.openAdapter, taskMcp: { cap: () => "full_access" as const,
    admit: () => ({ state: "accepted" as const, cap: "full_access" as const }),
    targets: () => [target(fx.machine.device, fx.project.id, false)] } };
  const before = await fx.bosund(options);
  const { thread, turn } = await parent(fx, turns, "claude");
  const spawned = decodeTool(await turn.taskMcp!.call("spawn_task", { target: fx.machine.device, project: fx.project.id,
    runtime: "dsh", text: "Legacy DSH child" }, 1, new AbortController().signal));
  const running = await taskCard(fx, thread, spawned.task, c => c.data.state === "running", "legacy child running");
  const childThread = running.data.childThread as string;
  expect(before.store.item(childThread, "itm_thread")?.data.profile).toBeUndefined();
  (await turnOf(turns, childThread)).finish();
  await taskCard(fx, thread, spawned.task, c => c.data.state === "done", "legacy child done");
  turn.finish();
  await turnOf(turns, thread, 2).then(next => next.finish());
  await before.bosund.stop();
  before.store.close();

  setProfileEnforcement(true);
  const after = await fx.bosund(options);
  expect(after.store.log.db.query("SELECT thread FROM dsh_legacy_exception WHERE thread = ?").get(childThread)).toEqual({ thread: childThread });
  expect(await fx.client.call({ op: "send", thread, text: "Follow up", delivery: "new" })).toMatchObject({ outcome: "accepted" });
  const resumed = await turnOf(turns, thread, 3);
  const sent = decodeTool(await resumed.taskMcp!.call("send_to_task", { task: spawned.task, text: "One more legacy detail",
    delivery: "queue" }, 1, new AbortController().signal));
  expect(sent.error).toBeUndefined();
  const followUp = await turnOf(turns, childThread, 2);
  expect(followUp.runtime).toBe("dsh");
  expect(followUp.input.message.text).toBe("One more legacy detail");
  followUp.finish();
}, 40_000);
