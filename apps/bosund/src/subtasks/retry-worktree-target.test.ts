// The target of an exact start (protocol §§8.4.1, 8.8): what it admits as spawn version 3, what a build without that
// version answers, and when the local fence `retry_exact_base` is held for a received attempt.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { b64u, commandDigest } from "@bosun/protocol";
import { SqliteEventLog } from "../eventlog.ts";
import { presentFences } from "../local-fences.ts";
import { NATIVE_PROFILE_ENFORCEMENT, setProfileEnforcement } from "../profiles.ts";
import { watchFenceBoundary } from "../testing/fence-boundary.ts";
import { SubtaskJournal, Subtasks, type Effect, type TaskAck } from "./index.ts";

const PROFILE = "dsh_native_default" as const;
const parent = { role: "machine", device: "dev_parent" } as const;
const child = { role: "machine", device: "dev_child" } as const;
const client = { role: "client", device: "dev_client" } as const;
const DAY = 24 * 60 * 60 * 1_000;
const BASE = "0123456789abcdef0123456789abcdef01234567";

watchFenceBoundary();

const PRE_FEATURE_SOURCE = process.env.BOSUN_PRE_FEATURE_SOURCE;
async function olderRelease(): Promise<typeof current> {
  const load = (file: string) => import(join(PRE_FEATURE_SOURCE!, "apps/bosund/src", file));
  return { SqliteEventLog: (await load("eventlog.ts")).SqliteEventLog,
    SubtaskJournal: (await load("subtasks/journal.ts")).SubtaskJournal,
    Subtasks: (await load("subtasks/index.ts")).Subtasks };
}

const clock = { at: 1 };
const policyContext = {
  activeMachine: () => true,
  activeClient: (device: string) => device === client.device,
  projectDirectory: (project: string) => project === "prj_test" ? "/fixture" : undefined,
  supportedRuntime: (runtime: string) => runtime === "codex" || runtime === "dsh",
  runtimeCap: () => undefined,
  profileEnabled: () => true,
};

let dir: string;
let open: Database[] = [];
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "bosun-exact-target-"));
  clock.at = 1;
  setProfileEnforcement(true);
});
afterEach(() => {
  for (const db of open) db.close();
  open = [];
  setProfileEnforcement(NATIVE_PROFILE_ENFORCEMENT);
  rmSync(dir, { recursive: true, force: true });
});

const current = { SqliteEventLog, SubtaskJournal, Subtasks };

function coordinator(name = "target", release = current) {
  const { db } = new release.SqliteEventLog(join(dir, name + ".db"));
  open.push(db);
  const tasks = new release.Subtasks(child.device, new release.SubtaskJournal(db), () => clock.at, policyContext);
  // The default rule asks about every spawn; these tests accept unless they set another rule.
  policy(tasks, { maxMode: "auto" });
  return Object.assign(tasks, { fences: () => presentFences(db).map(row => row.name) });
}

/** The signed wire body of an exact spawn. */
function wire(task: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    task, attempt: `${task}.a2`, parentThread: "thr_parent", parentRun: "run_parent", target: child.device,
    runtime: "codex", project: "prj_test", mode: "approval_required", text: "Synthetic retried task", refs: [], attachments: [],
    childKey: { thread: `thr_${task}`, nonce: b64u(new Uint8Array(16).fill(1)), key: "k1", secret: b64u(new Uint8Array(32).fill(1)) },
    workspace: "worktree", base: BASE, orchestrationVersion: 3, notAfter: DAY, ...extra,
  };
}

let commandSeq = 0;
const deliver = (target: Subtasks, body: Record<string, unknown>) =>
  target.receiveCommand(parent, `cmd_spawn_${++commandSeq}`, { op: "task_spawn", ...body });
const result = (outcome: ReturnType<Subtasks["receiveCommand"]>) => outcome.kind === "final" ? outcome.result : undefined;
const effects = <T extends Effect["kind"]>(target: Subtasks, kind: T) => target.journal.effects(500).map(({ effect }) => effect)
  .filter((effect): effect is Extract<Effect, { kind: T }> => effect.kind === kind);
const acks = (target: Subtasks): TaskAck[] => effects(target, "ack").map(effect => effect.ack);

function policy(target: Subtasks, rule: Record<string, unknown>) {
  expect(result(target.receiveCommand(client, `cmd_policy_${++commandSeq}`, {
    op: "policy_set", source: "default", decision: "accept", maxMode: "approval_required", projects: "all", runtimes: "all",
    ifRevision: target.journal.policyRevision(), ...rule,
  }))).toMatchObject({ outcome: "accepted" });
}

function decide(target: Subtasks, attempt: string, decision: "accept" | "decline" = "accept") {
  const row = target.journal.target(attempt)!;
  const offer = row.policyOffer!.data;
  return result(target.receiveCommand(client, `cmd_decide_${++commandSeq}`, {
    op: "task_decide", task: row.task, attempt, request: offer.request, spawnDigest: offer.spawnDigest, decision,
    ...(offer.profile && { profile: offer.profile }),
  }));
}

function claim(target: Subtasks) {
  const token = target.connect();
  target.mailboxEnd(token);
  const start = target.claimStart(token)!;
  return { token, start };
}

describe("admission of spawn version 3", () => {
  for (const mode of ["read_only", "approval_required", "auto_edit", "full_access"]) {
    test(`is stored in version-1 form with the requirement and answers its replay (${mode})`, () => {
      const target = coordinator();
      const body = wire("tsk_exact", { mode });
      expect(result(deliver(target, body))).toMatchObject({ outcome: "accepted", disposition: "queued" });
      const row = target.journal.target("tsk_exact.a2")!;
      expect(row).toMatchObject({ state: "requested", exactStart: true, orchestrationVersion: 1,
        spawn: { orchestrationVersion: 1, exactStart: true, base: BASE, workspace: "worktree" },
        spawnDigest: commandDigest({ op: "task_spawn", ...body }) });
      expect(result(deliver(target, body))).toMatchObject({ outcome: "accepted" });
      expect(target.journal.targets()).toHaveLength(1);
    });
  }

  test("takes both object id widths", () => {
    const target = coordinator();
    expect(result(deliver(target, wire("tsk_long", { base: "a".repeat(64) })))).toMatchObject({ outcome: "accepted" });
    expect(target.journal.target("tsk_long.a2")).toMatchObject({ state: "requested", exactStart: true });
  });

  const refused: [string, Record<string, unknown>][] = [
    ["a shared workspace", { workspace: "shared", base: undefined }],
    ["no workspace", { workspace: undefined, base: undefined }],
    ["no base", { base: undefined }],
    ["an uppercase base", { base: BASE.toUpperCase() }],
    ["an abbreviated base", { base: BASE.slice(0, 12) }],
    ["a symbolic base", { base: "main" }],
    ["a body naming exactStart", { exactStart: true }],
    ["a version-1 body naming exactStart", { orchestrationVersion: 1, exactStart: true }],
    ["a profile that is not the runtime's", { profile: PROFILE }],
  ];
  for (const [name, change] of refused) {
    test(`records invalid_schema for ${name}`, () => {
      const target = coordinator();
      const body = JSON.parse(JSON.stringify(wire("tsk_bad", change)));
      expect(result(deliver(target, body))).toMatchObject({ outcome: "accepted", disposition: "applied" });
      const row = target.journal.target("tsk_bad.a2")!;
      expect(row).toMatchObject({ state: "not_started", orchestrationVersion: 1, outcome: { reason: "invalid_schema" } });
      expect(row.exactStart).toBeUndefined();
      expect(acks(target)).toEqual([{ task: "tsk_bad", attempt: "tsk_bad.a2", state: "not_started", reason: "invalid_schema" }]);
      expect(target.fences()).toEqual([]);
    });
  }

  test("a body naming exactStart is refused with the profile switch off too", () => {
    setProfileEnforcement(false);
    const target = coordinator();
    expect(result(deliver(target, wire("tsk_off", { orchestrationVersion: 1, exactStart: true }))))
      .toMatchObject({ outcome: "accepted" });
    const row = target.journal.target("tsk_off.a2")!;
    expect(row).toMatchObject({ state: "not_started", outcome: { reason: "invalid_schema" } });
    expect(row.exactStart).toBeUndefined();
  });
});

describe("a profiled exact spawn", () => {
  const dsh = (extra: Record<string, unknown> = {}) => wire("tsk_dsh", { runtime: "dsh", profile: PROFILE, ...extra });

  test("is admitted for its runtime's profile, and an ask needs the accept-once bound to that exact spawn", () => {
    const target = coordinator();
    policy(target, { decision: "ask", profiles: [PROFILE] });
    const body = dsh();
    deliver(target, body);
    const row = target.journal.target("tsk_dsh.a2")!;
    expect(row).toMatchObject({ state: "pending_policy", profile: PROFILE, exactStart: true });
    expect(decide(target, "tsk_dsh.a2")).toMatchObject({ outcome: "accepted" });
    expect(target.journal.target("tsk_dsh.a2")!.policyApproval).toMatchObject({ profile: PROFILE, spawnDigest: row.spawnDigest });
    const { token, start } = claim(target);
    expect(start.spawn).toMatchObject({ exactStart: true, profile: PROFILE });
    expect(target.beginStart(token, start)).toBe(true);
  });

  for (const [name, change, reason] of [
    ["no profile", { profile: undefined }, "runtime_not_allowed"],
    ["a profile that is not the runtime's", { runtime: "codex" }, "invalid_schema"],
    ["a mode other than approval_required", { mode: "full_access" }, "runtime_not_allowed"],
  ] as const) {
    test(`ends not_started with ${reason} for ${name}`, () => {
      const target = coordinator();
      policy(target, { maxMode: "auto", profiles: [PROFILE] });
      deliver(target, JSON.parse(JSON.stringify(dsh(change))));
      expect(target.journal.target("tsk_dsh.a2")).toMatchObject({ state: "not_started", outcome: { reason } });
    });
  }
});

// The older target is this checkout with the profile switch off, which reads a version-3 body as `4168ac8` does: the
// legacy mode list at outer validation, then `invalid_schema` from the orchestration parser. With
// BOSUN_PRE_FEATURE_SOURCE=/path/to/that/checkout (dependencies installed) the same rows also run on that release's code.
const olderTargets: [string, () => Promise<Subtasks>][] = [
  ["simulated", async () => { setProfileEnforcement(false); return coordinator("old"); }],
  ...(PRE_FEATURE_SOURCE ? [["the older release's own code",
    async () => coordinator("old", await olderRelease())] as [string, () => Promise<Subtasks>]] : []),
];

for (const [build, old] of olderTargets) describe(`a target that does not accept version 3 (${build})`, () => {
  const modes = ["approval_required", "auto_edit"] as const;
  const rejectedInvalid = { outcome: "rejected", reason: "invalid" };

  test("a first admission is acknowledged invalid_schema, or rejected invalid in a mode it does not parse", async () => {
    for (const mode of modes) {
      const target = await old();
      const task = `tsk_first_${mode}`;
      const answer = result(deliver(target, wire(task, { mode })));
      if (mode === "approval_required") {
        expect(acks(target).filter(ack => ack.task === task)).toEqual([{ task, attempt: `${task}.a2`, state: "not_started",
          reason: "invalid_schema" }]);
      } else {
        expect(answer).toMatchObject(rejectedInvalid);
        expect(target.journal.target(`${task}.a2`)).toBeNull();
      }
    }
  });

  test("an expired spawn is acknowledged expired, or rejected invalid", async () => {
    clock.at = 2 * DAY;
    for (const mode of modes) {
      const target = await old();
      const task = `tsk_expired_${mode}`;
      const answer = result(deliver(target, wire(task, { mode })));
      if (mode === "approval_required") {
        expect(acks(target).filter(ack => ack.task === task)).toMatchObject([{ state: "not_started", reason: "expired" }]);
      } else expect(answer).toMatchObject(rejectedInvalid);
    }
  });

  test("a cancelled attempt gets a cancelled acknowledgement and rejected cancelled, or rejected invalid", async () => {
    for (const mode of modes) {
      const target = await old();
      const task = `tsk_gone_${mode}`;
      const attempt = `${task}.a2`;
      target.receiveCommand(parent, `cmd_cancel_${mode}`, { op: "task_cancel", task, attempt, reason: "cancelled" });
      const before = acks(target).length;
      const answer = result(deliver(target, wire(task, { mode })));
      if (mode === "approval_required") {
        expect(answer).toMatchObject({ outcome: "rejected", reason: "cancelled" });
        expect(acks(target).slice(before)).toEqual([{ task, attempt, state: "cancelled" }]);
      } else {
        expect(answer).toMatchObject(rejectedInvalid);
        expect(acks(target)).toHaveLength(before);
      }
      expect(target.journal.target(attempt)).toBeNull();
    }
  });

  test("a stored attempt answers its saved outcome, or rejected invalid with the row left as it is", async () => {
    const target = await old();
    const body = wire("tsk_stored");
    deliver(target, body);
    const row = structuredClone(target.journal.target("tsk_stored.a2"));
    expect(result(deliver(target, body))).toMatchObject({ outcome: "accepted" });
    expect(acks(target).at(-1)).toEqual(row!.outcome!);
    const before = acks(target).length;
    expect(result(deliver(target, wire("tsk_stored", { mode: "auto_edit" })))).toMatchObject(rejectedInvalid);
    expect(target.journal.target("tsk_stored.a2")).toEqual(row);
    expect(acks(target)).toHaveLength(before);
  });
});


// Only a release that enforces profiles and has no version 3 shows this, and a simulation cannot be both.
test.skipIf(!PRE_FEATURE_SOURCE)("a profile-enforcing release without version 3 acknowledges a profiled exact spawn invalid_schema", async () => {
  const target = coordinator("old", await olderRelease());
  policy(target, { maxMode: "auto", profiles: [PROFILE] });
  deliver(target, wire("tsk_dsh", { runtime: "dsh", profile: PROFILE }));
  expect(acks(target)).toEqual([{ task: "tsk_dsh", attempt: "tsk_dsh.a2", state: "not_started", reason: "invalid_schema" }]);
  expect(target.journal.target("tsk_dsh.a2")!.profile).toBeUndefined();
  const token = target.connect();
  target.mailboxEnd(token);
  expect(target.claimStart(token)).toBeNull();
});

describe("the target fence", () => {
  const held = ["retry_exact_base"];

  test("holds from receipt, through a claim, and is released by the start handoff in the same transaction", () => {
    const target = coordinator();
    deliver(target, wire("tsk_run"));
    expect(target.fences()).toEqual(held);
    const { token, start } = claim(target);
    expect(target.journal.target("tsk_run.a2")).toMatchObject({ state: "accepted", startHandoff: false });
    expect(target.fences()).toEqual(held);
    expect(target.beginStart(token, start)).toBe(true);
    expect(target.fences()).toEqual([]);
    expect(target.journal.target("tsk_run.a2")).toMatchObject({ exactStart: true, startHandoff: true });
  });

  test("holds while a card waits for a decision, and a decline releases it", () => {
    const target = coordinator();
    policy(target, { decision: "ask" });
    deliver(target, wire("tsk_ask"));
    expect(target.journal.target("tsk_ask.a2")).toMatchObject({ state: "pending_policy" });
    expect(target.fences()).toEqual(held);
    expect(decide(target, "tsk_ask.a2", "decline")).toMatchObject({ outcome: "accepted" });
    expect(target.fences()).toEqual([]);
    expect(target.journal.target("tsk_ask.a2")!.spawn).toBeUndefined();
    expect(target.journal.target("tsk_ask.a2")!.exactStart).toBe(true);
  });

  for (const mode of ["read_only", "approval_required", "auto_edit", "full_access"]) {
    test(`a cancellation or a failed launch releases it (${mode})`, () => {
      const target = coordinator();
      deliver(target, wire("tsk_cancelled", { mode }));
      expect(target.fences()).toEqual(held);
      target.receiveCommand(parent, "cmd_cancel", { op: "task_cancel", task: "tsk_cancelled", attempt: "tsk_cancelled.a2",
        reason: "cancelled" });
      expect(target.journal.target("tsk_cancelled.a2")).toMatchObject({ state: "cancelled" });
      expect(target.fences()).toEqual([]);

      deliver(target, wire("tsk_failed", { mode }));
      const { start } = claim(target);
      expect(target.fences()).toEqual(held);
      expect(target.runtimeState(start, { ...start.id, state: "not_started", reason: "conflict" })).toBe(true);
      expect(target.fences()).toEqual([]);
    });
  }

  test("an ordinary spawn never sets it", () => {
    const target = coordinator();
    deliver(target, wire("tsk_plain", { orchestrationVersion: 1 }));
    expect(target.journal.target("tsk_plain.a2")).toMatchObject({ state: "requested" });
    expect(target.fences()).toEqual([]);
  });
});
