// The source's consent to profile subtasks through the task tools: the profile resolved from the runtime on every path,
// the card raised for every caller, the consent recorded with the approval, batches, dependents, retries, automatic
// retries waiting for a live turn, and ceilings.
import { afterEach, beforeEach, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAccount, createDevice } from "@bosun/identity";
import { SqliteEventLog } from "../eventlog.ts";
import { ownedTransaction } from "../local-fences.ts";
import { NATIVE_PROFILE_ENFORCEMENT, setProfileEnforcement } from "../profiles.ts";
import { SubtaskJournal, Subtasks, type TaskAck } from "./index.ts";
import { TaskTools, type TaskCaller, type TaskTarget, type TaskToolsHost } from "./tools.ts";

const PROFILE = "dsh_native_default" as const;
const DAY = 24 * 60 * 60 * 1_000;
const { keys: { account } } = createAccount();
const machine = createDevice("machine").device;
const target = createDevice("machine").device;
const approver = "dev_client";
const clock = { at: 1 };

const advertised = { profile: true, cap: "auto" as string, policy: "accept" as TaskTarget["policy"], hasProject: true };
const peer = (): TaskTarget => ({
  device: target, name: "fixture", online: true, lastSeen: 100, policy: advertised.policy, taskOrchestrationV1: true,
  ...(advertised.profile && { taskProfileChildren: true as const }),
  runtimes: [
    { id: "codex", models: ["test/model"], loggedIn: true, limited: false },
    { id: "dsh", models: [], loggedIn: true, limited: false, ...(advertised.profile && { profiles: [PROFILE] }) },
    { id: "agy", models: [], loggedIn: true, limited: false },
  ],
  projects: advertised.hasProject ? [{ id: "project", name: "project" }] : [],
});
const dsh = { target, project: "project", runtime: "dsh", text: "Synthetic DSH task" };
const codex = { target, project: "project", runtime: "codex", text: "Synthetic codex task" };

let dir: string;
let open: Database[] = [];
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "bosun-profile-source-"));
  clock.at = 1;
  advertised.profile = true;
  advertised.cap = "auto";
  advertised.policy = "accept";
  advertised.hasProject = true;
  setProfileEnforcement(true);
});
afterEach(() => {
  for (const db of open) db.close();
  open = [];
  setProfileEnforcement(NATIVE_PROFILE_ENFORCEMENT);
  rmSync(dir, { recursive: true, force: true });
});

type Card = { action: string; details: Record<string, unknown>; caller: TaskCaller; settle(answer: "approve" | "decline" | "full_access"): void };
type Call = (name: string, args: unknown) => Promise<any>;

/**
 * Task tools over a real journal. A card waits for `settle`: "approve" commits it as a client's approval, "decline" refuses
 * it, and an aborted caller withdraws it.
 */
function fixture(name = "source", options: ConstructorParameters<typeof Subtasks>[5] = {}) {
  const { db } = new SqliteEventLog(join(dir, name + ".db"));
  open.push(db);
  const tasks = new Subtasks(machine, new SubtaskJournal(db), () => clock.at, undefined, undefined, { account, ...options });
  const cards: Card[] = [];
  const commits: (string | undefined)[] = [];
  const host: TaskToolsHost = {
    account, targets: () => [peer()], cap: () => advertised.cap as never,
    authorize: (caller, action, details, commit) => new Promise(resolve => {
      const card: Card = { action, details, caller, settle: answer => {
        if (answer === "decline") return resolve(false);
        const device = answer === "approve" ? approver : undefined;
        try {
          commits.push(device);
          // The daemon commits an approval in an owned transaction, as the fence guards require.
          ownedTransaction(db, () => commit(device));
          resolve(true);
        } catch {
          resolve(false);
        }
      } };
      caller.signal.addEventListener("abort", () => resolve(false), { once: true });
      cards.push(card);
    }),
    send: async () => ({ outcome: "queued" }), read: async () => ({}), preflight: () => {},
    // As the daemon's task pump does: every wake offers what is staged to the live turns.
    wake: () => queueMicrotask(() => tools.advance()),
  };
  const tools: TaskTools = new TaskTools(tasks, host);
  function caller(mode: TaskCaller["mode"], thread = "thr_parent", lifetime = new AbortController()) {
    let sequence = 0;
    const bound = tools.bind({ thread, run: "run_parent", runtimeGen: "gen", mode, signal: lifetime.signal, current: () => !lifetime.signal.aborted,
      toolTimeoutSec: 180 });
    const call: Call = async (tool, args) => JSON.parse((await bound(tool, args, ++sequence, new AbortController().signal)).content[0]!.text);
    return { call, end: () => lifetime.abort("turn_ended") };
  }
  const ack = (row: { task: string; attempt: string }, state: TaskAck["state"], fields: Partial<TaskAck> = {}) => {
    tasks.observeAck({ device: target, role: "machine" }, { task: row.task, attempt: row.attempt, state, ...fields });
    tools.advance();
  };
  const finish = (row: { task: string; attempt: string }) => {
    ack(row, "accepted");
    ack(row, "running", { run: "run_child" });
    ack(row, "done", { result: "done" });
  };
  return { db, tasks, tools, cards, commits, caller, ack, finish };
}

const tick = () => new Promise(resolve => setTimeout(resolve, 0));
async function nextCard(cards: Card[], count: number): Promise<Card> {
  for (let i = 0; i < 100 && cards.length < count; i++) await tick();
  expect(cards.length).toBe(count);
  return cards[count - 1]!;
}

test("a profile spawn always raises a card, also for full_access, and the approval records the consent with the attempt", async () => {
  const { tasks, cards, caller } = fixture();
  const { call } = caller("full_access");
  // An ordinary spawn by a full_access caller needs no card, as before.
  expect(await call("spawn_task", codex)).toMatchObject({ state: "requested" });
  expect(cards).toHaveLength(0);

  const pending = call("spawn_task", { ...dsh, mode: "full_access" });
  const card = await nextCard(cards, 1);
  // The agent named no profile; the tools resolved it from the runtime, narrowed the mode, and bound both in the card.
  expect(card).toMatchObject({ action: "spawn_task", details: { runtime: "dsh", profile: PROFILE, mode: "approval_required",
    orchestrationVersion: 1 } });
  expect(tasks.journal.parents().filter(row => row.profile)).toEqual([]);
  card.settle("approve");
  const spawned = await pending;
  expect(spawned).toMatchObject({ state: "requested" });
  expect(tasks.parent(spawned.task)).toMatchObject({ profile: PROFILE, effectiveMode: "approval_required" });
  expect(tasks.journal.profileAuthorization(spawned.attempt)).toMatchObject({ profile: PROFILE, client: approver, source: "approval" });
});

test("a declined or withdrawn card creates nothing", async () => {
  const { tasks, cards, caller } = fixture();
  const { call, end } = caller("approval_required");
  const declined = call("spawn_task", dsh);
  const card = await nextCard(cards, 1);
  expect(card.details.profile).toBe(PROFILE);
  card.settle("decline");
  expect(await declined).toEqual({ error: "declined" });
  const withdrawn = call("spawn_task", dsh);
  await nextCard(cards, 2);
  end();
  expect(await withdrawn).toEqual({ error: "declined" });
  expect(tasks.journal.parents()).toEqual([]);
});

test("the target must advertise profile subtasks and the profile before any card; a runtime with no subtask profile is refused", async () => {
  const { tasks, cards, caller } = fixture();
  const { call } = caller("full_access");
  advertised.profile = false;
  expect(await call("spawn_task", dsh)).toEqual({ error: "unsupported_target" });
  advertised.profile = true;
  expect(await call("spawn_task", { ...dsh, runtime: "agy" })).toEqual({ error: "unsupported_target" });
  expect(cards).toHaveLength(0);
  // Eligibility is checked again when the card is approved.
  const pending = call("spawn_task", dsh);
  const card = await nextCard(cards, 1);
  advertised.profile = false;
  card.settle("approve");
  expect(await pending).toEqual({ error: "declined" });
  expect(tasks.journal.parents()).toEqual([]);
});

test("ceilings: read_only callers stay refused, a stricter ceiling refuses, a wider one narrows to approval_required", async () => {
  const { cards, caller } = fixture();
  expect(await caller("read_only").call("spawn_task", dsh)).toEqual({ error: "read_only" });
  const { call } = caller("approval_required");
  expect(await call("spawn_task", { ...dsh, mode: "read_only" })).toEqual({ error: "unsupported_target" });
  advertised.cap = "read_only";
  expect(await call("spawn_task", dsh)).toEqual({ error: "unsupported_target" });
  expect(await call("spawn_tasks", { tasks: [dsh] })).toEqual({ error: "unsupported_target" });
  expect(cards).toHaveLength(0);
  advertised.cap = "full_access";
  const pending = caller("auto").call("spawn_task", { ...dsh, mode: "auto" });
  const card = await nextCard(cards, 1);
  expect(card.details.mode).toBe("approval_required");
  card.settle("approve");
  expect(await pending).toMatchObject({ state: "requested" });
});

test("a mixed batch has one card naming its profile, consent for its roots, and a fresh card for a profile dependent", async () => {
  const { tasks, cards, caller, finish } = fixture();
  const { call } = caller("full_access");
  expect(await call("spawn_tasks", { tasks: [dsh, { ...dsh, runtime: "agy" }] })).toEqual({ error: "invalid" });
  expect(cards).toHaveLength(0);

  const pending = call("spawn_tasks", { tasks: [
    { ...codex, clientKey: "first" },
    { ...dsh, clientKey: "root" },
    { ...dsh, text: "Dependent DSH task", clientKey: "after", dependsOn: ["first"] },
  ] });
  const card = await nextCard(cards, 1);
  expect(card.action).toBe("spawn_tasks");
  expect(card.details.profile).toBe(PROFILE);
  expect((card.details.tasks as Record<string, unknown>[]).map(entry => entry.profile)).toEqual([undefined, PROFILE, PROFILE]);
  card.settle("approve");
  const { tasks: created } = await pending;
  const [first, root, after] = created as { task: string; attempt: string; state: string }[];
  expect(root).toMatchObject({ state: "requested" });
  expect(tasks.journal.profileAuthorization(root!.attempt)).toMatchObject({ client: approver });
  expect(after).toMatchObject({ state: "blocked" });
  expect(tasks.journal.profileAuthorization(after!.attempt)).toBeNull();

  finish(first!);
  const dependentCard = await nextCard(cards, 2);
  expect(dependentCard).toMatchObject({ action: "spawn_task", details: { profile: PROFILE, attempt: after!.attempt } });
  dependentCard.settle("approve");
  await tick();
  expect(tasks.parent(after!.task)).toMatchObject({ state: "requested" });
  expect(tasks.journal.profileAuthorization(after!.attempt)).toMatchObject({ client: approver });
});

test("a dependent profile spawn is staged without a card and gets one at dispatch; a declined dispatch card ends it", async () => {
  const { tasks, cards, caller, finish } = fixture();
  const { call } = caller("full_access");
  const first = await call("spawn_task", codex);
  const second = await call("spawn_task", codex);
  const one = await call("spawn_task", { ...dsh, dependsOn: [first.task] });
  const two = await call("spawn_task", { ...dsh, text: "Second dependent", dependsOn: [second.task] });
  expect(cards).toHaveLength(0);
  expect(tasks.parent(one.task)).toMatchObject({ state: "blocked", profile: PROFILE });
  finish(first);
  (await nextCard(cards, 1)).settle("approve");
  await tick();
  expect(tasks.parent(one.task)).toMatchObject({ state: "requested" });
  finish(second);
  (await nextCard(cards, 2)).settle("decline");
  await tick();
  expect(tasks.parent(two.task)).toMatchObject({ state: "not_started", outcome: { reason: "declined" } });
});

test("retry_task resolves the profile again and records consent in the transaction that retires the old attempt", async () => {
  const { tasks, cards, caller, ack } = fixture();
  const { call } = caller("full_access");
  const pending = call("spawn_task", dsh);
  (await nextCard(cards, 1)).settle("approve");
  const spawned = await pending;
  ack(spawned, "accepted");
  ack(spawned, "running", { run: "run_child" });
  ack(spawned, "failed", { failure: { class: "provider_error", retryable: false, message: "synthetic" } });

  // To a runtime without a profile the inherited profile is dropped and a full_access caller needs no card.
  // To DSH again: a card, and until it is approved the failed attempt stays current.
  const retry = call("retry_task", { task: spawned.task });
  const card = await nextCard(cards, 2);
  expect(card).toMatchObject({ action: "retry_task", details: { profile: PROFILE, attempt: `${spawned.task}.a2` } });
  expect(tasks.parent(spawned.task)).toMatchObject({ attempt: spawned.attempt, current: true, state: "failed" });
  card.settle("approve");
  expect(await retry).toMatchObject({ attempt: `${spawned.task}.a2`, state: "requested" });
  expect(tasks.journal.profileAuthorization(`${spawned.task}.a2`)).toMatchObject({ client: approver });
  const second = { task: spawned.task, attempt: `${spawned.task}.a2` };
  ack(second, "accepted");
  ack(second, "running", { run: "run_child" });
  ack(second, "failed", { failure: { class: "provider_error", retryable: false, message: "x" } });
  expect(await call("retry_task", { task: spawned.task, runtime: "codex" })).toMatchObject({ state: "requested" });
  expect(cards).toHaveLength(2);
  expect(tasks.parent(spawned.task)!.profile).toBeUndefined();
  expect(tasks.parent(spawned.task)!.delegation!.input.profile).toBeUndefined();
});

test("retry_task of a running attempt and of a dependent: consent comes before the old attempt is retired", async () => {
  const { tasks, cards, caller, ack, finish } = fixture();
  const { call } = caller("full_access");
  const gate = await call("spawn_task", codex);
  const dependent = await call("spawn_task", { ...dsh, dependsOn: [gate.task] });
  finish(gate);
  (await nextCard(cards, 1)).settle("approve");
  await tick();
  ack(dependent, "accepted");
  ack(dependent, "running", { run: "run_child" });

  // Retire branch: the running attempt is retired only in the approval's transaction.
  const retire = call("retry_task", { task: dependent.task });
  const card = await nextCard(cards, 2);
  expect(card.details).toMatchObject({ action: "retire", retiring: dependent.attempt, profile: PROFILE });
  expect(tasks.parent(dependent.task)).toMatchObject({ attempt: dependent.attempt, current: true, state: "running" });
  card.settle("decline");
  expect(await retire).toEqual({ error: "declined" });
  expect(tasks.parent(dependent.task)).toMatchObject({ attempt: dependent.attempt, current: true, state: "running" });

  // Dependent branch: an ended attempt with dependencies also asks first, and the failed attempt stays current until then.
  ack(dependent, "failed", { failure: { class: "provider_error", retryable: false, message: "x" } });
  const again = call("retry_task", { task: dependent.task });
  const dependentCard = await nextCard(cards, 3);
  expect(dependentCard.details).toMatchObject({ profile: PROFILE, dependencies: [gate.task] });
  expect(tasks.parent(dependent.task)).toMatchObject({ attempt: dependent.attempt, current: true, state: "failed" });
  dependentCard.settle("approve");
  const retried = await again;
  expect(retried).toMatchObject({ attempt: `${dependent.task}.a2` });
  // Its consent names the staged spawn, so it is sent without a second card.
  await tick();
  expect(tasks.parent(dependent.task)).toMatchObject({ attempt: `${dependent.task}.a2`, state: "requested" });
  expect(cards).toHaveLength(3);
});

test("an automatic retry waits for a live turn's card without a slot or a queue place, then is offered again or expires", async () => {
  const { tasks, cards, caller, ack } = fixture("automatic", { maxActiveChildren: 1 });
  const first = caller("full_access");
  const pending = first.call("spawn_task", dsh);
  (await nextCard(cards, 1)).settle("approve");
  const spawned = await pending;
  first.end();
  // The start failed: the automatic retry is staged and waits for a new consent, with no live turn to ask.
  ack(spawned, "not_started", { reason: "runtime_unavailable", startFailure: "native_start_refused" });
  const retry = tasks.parent(spawned.task)!;
  expect(retry).toMatchObject({ attempt: `${spawned.task}.a2`, automaticRetry: true, state: "blocked", profile: PROFILE,
    approvalDeadline: clock.at + DAY });
  expect(retry.blockedBy).toBeUndefined();
  expect(retry.queueApproved).toBeUndefined();
  tasks.advanceAutomaticRetries();
  expect(cards).toHaveLength(1);
  // It holds neither the only slot nor the parent's queue: another child is sent at once.
  const second = caller("full_access");
  const other = await second.call("spawn_task", codex);
  expect(other).toMatchObject({ state: "requested" });
  // The live turn is offered the card; ending the turn withdraws it, and the next live turn offers it again.
  const offered = await nextCard(cards, 2);
  expect(offered.details).toMatchObject({ attempt: retry.attempt, profile: PROFILE });
  second.end();
  await tick();
  expect(tasks.parent(spawned.task)).toMatchObject({ attempt: retry.attempt, state: "blocked" });
  const third = caller("full_access");
  await third.call("task_status", { tasks: [spawned.task] });
  const again = await nextCard(cards, 3);
  expect(again.details.attempt).toBe(retry.attempt);
  third.end();
  await tick();

  // At its fixed deadline it ends unsent, releasing its dependents and reporting a result.
  clock.at += DAY;
  tasks.tick();
  expect(tasks.parent(spawned.task)).toMatchObject({ state: "not_started", proof: "unsent", outcome: { reason: "expired" } });
  expect(tasks.journal.effects(500).some(({ effect }) => effect.kind === "result" && effect.id.attempt === retry.attempt)).toBe(true);
});

test("a restart between the approval and sealing sends the queued attempt with the consent it recorded", async () => {
  const { db, tasks, cards, caller, finish } = fixture("restart", { maxActiveChildren: 1 });
  const { call } = caller("full_access");
  const busy = await call("spawn_task", codex);
  const pending = call("spawn_task", dsh);
  (await nextCard(cards, 1)).settle("approve");
  const queued = await pending;
  expect(queued).toMatchObject({ state: "queued" });
  expect(tasks.journal.profileAuthorization(queued.attempt)).toMatchObject({ client: approver });
  const restarted = new Subtasks(machine, new SubtaskJournal(db), () => clock.at, undefined, undefined, { account, maxActiveChildren: 1 });
  for (const state of ["accepted", "running", "done"] as const) {
    restarted.observeAck({ device: target, role: "machine" }, { task: busy.task, attempt: busy.attempt, state,
      ...(state === "running" && { run: "run_child" }), ...(state === "done" && { result: "done" }) });
  }
  restarted.advanceQueue();
  expect(restarted.parent(queued.task)).toMatchObject({ state: "requested" });
  void finish;
});

test("list_targets shows a profile runtime only where it can be delegated to, naming its profile and the user's approval", async () => {
  const { caller } = fixture();
  const { call } = caller("full_access");
  const listed = await call("list_targets", {});
  expect(listed.machines).toHaveLength(1);
  const [entry] = listed.machines;
  expect(entry.taskProfileChildren).toBeUndefined();
  expect(entry.runtimes).toEqual([
    { id: "codex", models: ["test/model"], loggedIn: true, limited: false },
    { id: "dsh", models: [], loggedIn: true, limited: false, profile: PROFILE, userApproval: true },
  ]);
  // A target that does not advertise profile subtasks and the profile has no DSH entry, and agy never appears.
  advertised.profile = false;
  const hidden = await call("list_targets", {});
  expect(hidden.machines[0].runtimes.map((runtime: { id: string }) => runtime.id)).toEqual(["codex"]);
  advertised.profile = true;
  advertised.cap = "read_only";
  expect((await call("list_targets", {})).machines[0].runtimes).toEqual(hidden.machines[0].runtimes);
  advertised.cap = "auto";
  for (const policy of ["reject", "unknown"] as const) {
    advertised.policy = policy;
    expect((await call("list_targets", {})).machines[0].runtimes).toEqual(hidden.machines[0].runtimes);
  }
  advertised.policy = "ask";
  advertised.hasProject = false;
  expect((await call("list_targets", {})).machines[0].runtimes).toEqual(hidden.machines[0].runtimes);
});

test("Antigravity appears in list_targets and spawns with signed agy_native_default consent when advertised", async () => {
  const { tasks, cards, caller } = fixture("agy-source");
  // Enable agy_native_default on the target's agy runtime row
  const agyTarget: TaskTarget = {
    ...peer(),
    runtimes: [
      { id: "codex", models: ["test/model"], loggedIn: true, limited: false },
      { id: "agy", models: ["gemini-4-neon"], loggedIn: true, limited: false, profiles: ["agy_native_default"] },
      { id: "cursor", models: [], loggedIn: true, limited: false, profiles: ["cursor_native_default"] },
    ],
  };
  const tools = new TaskTools(tasks, {
    account, targets: () => [agyTarget], cap: () => "full_access",
    authorize: (c, action, details, commit) => new Promise(resolve => {
      cards.push({ action, details, caller: c, settle: answer => {
        if (answer === "decline") return resolve(false);
        commit(approver);
        resolve(true);
      } });
    }),
    send: async () => ({ outcome: "queued" }), read: async () => ({}), preflight: () => {}, wake: () => {},
  });
  let seq = 0;
  const bound = tools.bind({ thread: "thr_parent", run: "run_parent", runtimeGen: "gen", mode: "full_access",
    signal: new AbortController().signal, current: () => true, toolTimeoutSec: 180 });
  const call: Call = async (tool, args) => JSON.parse((await bound(tool, args, ++seq, new AbortController().signal)).content[0]!.text);

  const listed = await call("list_targets", {});
  expect(listed.machines[0].runtimes).toEqual([
    { id: "codex", models: ["test/model"], loggedIn: true, limited: false },
    { id: "agy", models: ["gemini-4-neon"], loggedIn: true, limited: false, profile: "agy_native_default", userApproval: true },
  ]);
  // Non-child profile runtime (cursor) is still rejected
  expect(await call("spawn_task", { target, project: "project", runtime: "cursor", text: "Nope" })).toEqual({ error: "unsupported_target" });

  // Antigravity spawns under agy_native_default in approval_required with signed client consent
  const pending = call("spawn_task", { target, project: "project", runtime: "agy", mode: "full_access", text: "Run on Antigravity" });
  const card = await nextCard(cards, 1);
  expect(card).toMatchObject({ action: "spawn_task", details: { runtime: "agy", profile: "agy_native_default", mode: "approval_required", orchestrationVersion: 1 } });
  card.settle("approve");
  const spawned = await pending;
  expect(spawned).toMatchObject({ state: "requested" });
  expect(tasks.parent(spawned.task)).toMatchObject({ profile: "agy_native_default", effectiveMode: "approval_required" });
  expect(tasks.journal.profileAuthorization(spawned.attempt)).toMatchObject({ profile: "agy_native_default", client: approver, source: "approval" });
  void caller;
});

test("a late signed dispatch rolls back approval but still settles expired", async () => {
  const { tasks, cards, caller, finish } = fixture("late");
  const { call } = caller("full_access");
  const dependency = await call("spawn_task", codex);
  const child = await call("spawn_task", { ...dsh, dependsOn: [dependency.task] });
  finish(dependency);
  const card = await nextCard(cards, 1);
  clock.at = tasks.parent(child.task)!.approvalDeadline!;
  card.settle("approve");
  await tick();
  expect(tasks.parent(child.task)).toMatchObject({ state: "not_started", outcome: { reason: "expired" } });
});
