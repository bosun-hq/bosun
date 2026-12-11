// One parent writer in a temporary state.db, with a fake destination host, for the tests of reassign, give-up and pending
// retirement (protocol §§8.1b, 8.2, 8.8). Commands are really signed and opened; nothing runs and nothing is sent.
// Test-only.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addEntry, buildCommand, createAccount, createDevice, DeviceList, deviceSigner, genesisEntry, joinRequest,
  openCommand, subtaskKey, type DeviceIdentity } from "@bosun/identity";
import type { DeviceList as Revocations } from "@bosun/identity";
import { commandDigest, reassignAction, retryActionDigest, type CommandEnvelope, type LimitState, type RecordBody,
  type ReassignDestination, type ResultReason } from "@bosun/protocol";
import { SqliteEventLog } from "../eventlog.ts";
import { presentFences } from "../local-fences.ts";
import { TaskRefGrants } from "../refs/task-grants.ts";
import { DaemonStore } from "../store.ts";
import type { CarryRead, CarryRecord } from "../subtasks/carry.ts";
import { type ParentAttempt, type SealedSpawn, type Spawn, Subtasks, SubtaskJournal, type UserRetryHost } from "../subtasks/index.ts";
import type { TaskTarget } from "../subtasks/tools.ts";

export const PARENT_THREAD = "thr_parent";
export const DELEGATION = { runtimeGen: "parent_generation", deliveryRun: "run_parent", dependencies: [],
  includeResults: false, callerMode: "full_access" } as const;

export interface PausedParentOptions {
  maxActiveChildren?: number;
  queueLimit?: number;
}

export function pausedParent(options: PausedParentOptions = {}) {
  const dir = mkdtempSync(join(tmpdir(), "bosun-paused-parent-"));
  const store = new DaemonStore(new SqliteEventLog(join(dir, "state.db")));
  const { keys } = createAccount();
  const client = createDevice("client");
  const second = createDevice("client");
  const machine = createDevice("machine");
  const target = createDevice("machine");
  const third = createDevice("machine");
  const list = new DeviceList(keys.account);
  list.append(genesisEntry(keys, joinRequest(client, keys.account), 1));
  for (const device of [second, machine, target, third]) {
    list.append(addEntry(list, deviceSigner(client), joinRequest(device, keys.account), 2));
  }
  const machines = [machine.device, target.device, third.device];
  const clock = { at: 1_000 };
  const revoked = new Map<string, number>();
  const staged: { spawn: Spawn; id: string }[] = [];
  const sealed: SealedSpawn[] = [];
  const cancelled: string[] = [];
  const abandoned: string[] = [];
  // The sealed outbox and the relay-receipt mark the daemon keeps, which the local fence reads.
  new TaskRefGrants(store);
  const grants = () => new TaskRefGrants(store);
  const env = {
    parentMode: "full_access" as string | undefined,
    child: false,
    allowChildSpawn: false,
    ready: true,
    cap: "full_access" as "approval_required" | "auto" | "full_access" | "read_only" | null,
    seal: undefined as ((spawn: Spawn) => ResultReason | undefined) | undefined,
    withdrawal: (_row: ParentAttempt) => "busy" as "busy" | (() => void),
    fenced: (_thread: string) => false,
    pauseActions: true,
    unknownPolicyAdmitted: false,
  };
  const published = (device: string, name: string): TaskTarget => ({
    device, name, online: true, lastSeen: null, policy: "accept", taskOrchestrationV1: true, pauseActions: true,
    runtimes: [
      { id: "codex", models: ["gpt-a", "gpt-b"], loggedIn: true, limited: false },
      { id: "claude", models: ["opus-a"], loggedIn: true, limited: false },
    ],
    projects: [{ id: "prj_test", name: "Project" }], defaultModels: { codex: "gpt-a", claude: "opus-a" },
  });
  const targets: TaskTarget[] = [published(machine.device, "Parent"), published(target.device, "Target"),
    published(third.device, "Third")];
  const host: UserRetryHost = {
    targets: () => targets, cap: () => env.cap, get unknownPolicyAdmitted() { return env.unknownPolicyAdmitted; },
    parentMode: () => env.parentMode, childThread: () => env.child, allowChildSpawn: () => env.allowChildSpawn,
    runtimeGen: () => "generation_now",
    sealSpawn: (spawn, id) => {
      const reason = env.seal?.(spawn);
      if (reason) return { reason };
      const entry = { spawn: structuredClone(spawn), envelope: { id, to: spawn.target } as unknown as CommandEnvelope, at: clock.at };
      sealed.push(entry);
      return entry;
    },
    withdrawal: row => env.withdrawal(row),
    dequeueReady: () => env.ready,
    pauseActions: () => env.pauseActions,
  };
  const policy = { activeMachine: (device: string) => machines.includes(device),
    activeClient: (device: string) => device === client.device || device === second.device,
    projectDirectory: () => "/fixture", supportedRuntime: () => true };
  const coordinator = () => new Subtasks(machine.device, new SubtaskJournal(store.log.db), () => clock.at, policy, {
    stage: (spawn, id) => {
      staged.push({ spawn: structuredClone(spawn), id });
      store.log.db.query("INSERT OR IGNORE INTO ref_task_outbox (id, task, attempt, envelope, not_after) VALUES (?, ?, ?, '{}', ?)")
        .run(id, spawn.task, spawn.attempt, spawn.notAfter);
    },
    cancel: row => { cancelled.push(row.attempt); },
    abandon: row => { abandoned.push(row.attempt); },
    received: row => { grants().markQueued(row.spawnCommand); },
    revalidate: () => true,
    retry: host,
  }, { account: keys.account, deletionFenced: thread => env.fenced(thread), revokedSeq: device => revoked.get(device),
    ...options });
  const p = coordinator();
  const from = (device: string) => ({ role: "machine", device }) as const;

  const spawn = (task: string, extra: Partial<Spawn> = {}, attempt = 1, onto = extra.target ?? target.device):
    Omit<Spawn, "notAfter"> => ({
    task, attempt: `${task}.a${attempt}`, parentThread: PARENT_THREAD, parentRun: "run_parent", target: onto,
    runtime: "codex", project: "prj_test", mode: "auto_edit", text: "Synthetic paused fixture", refs: [], attachments: [],
    childKey: subtaskKey({ account: keys.account, target: onto }).spawn, orchestrationVersion: 1, ...extra,
  });
  /** A running attempt on its target. */
  const running = (task: string, extra: Partial<Spawn> = {}) => {
    const sent = spawn(task, extra);
    const row = p.spawn(sent, `cmd_${task}`, DELEGATION);
    // As the host that stages a spawn does: the child's key stays for reading its history.
    store.atomic(() => p.journal.saveHeartbeatKey(row.attempt, sent.childKey, 1));
    const id = { task: row.task, attempt: row.attempt };
    expect(p.observeAck(from(row.target), { ...id, state: "accepted" }), "accepted");
    expect(p.observeAck(from(row.target), { ...id, state: "running", run: `run_${task}` }), "running");
    return p.journal.parent(row.attempt)!;
  };
  const limit = (change: Partial<LimitState> = {}): LimitState => ({
    pauseId: "pause_1", account: "acct_fixture", window: { kind: "five_hour", bucket: "codex" }, resetAt: null,
    autoResume: false, resumeAt: null, postponed: 0, ...change,
  });
  /** An attempt paused at a usage limit. */
  const paused = (task: string, extra: Partial<Spawn> = {}, change: Partial<LimitState> = {}) => {
    const row = running(task, extra);
    expect(p.observeAck(from(row.target), { task: row.task, attempt: row.attempt, state: "paused", reason: "usage_limit",
      run: `run_${task}`, limit: limit({ attempt: row.attempt, ...change }) }), "paused");
    return p.journal.parent(row.attempt)!;
  };

  let commands = 0;
  const command = (body: Record<string, unknown> & { op: string }, change: { id?: string; as?: DeviceIdentity;
    carried?: CarryRead } = {}) => {
    const id = change.id ?? `cmd_c${++commands}`;
    const sender = change.as ?? client;
    const opened = openCommand(buildCommand({ list, from: sender, to: machine.device, id, body }), { list, me: machine });
    const receipt = p.receiveCommand(opened.sender, opened.envelope.id, opened.body, undefined, change.carried);
    if (receipt.kind === "drop") return { outcome: "dropped" } as const;
    return receipt.result;
  };

  const second_ = (to: Partial<ReassignDestination> = {}): ReassignDestination =>
    ({ target: third.device, project: "prj_test", runtime: "codex", ...to });
  /** The digest a client signs for a destination, from the card's own offer. */
  const actionFor = (row: ParentAttempt, to: ReassignDestination) => {
    const offer = p.reassignCard(row);
    const model = targets.find(entry => entry.device === to.target)?.defaultModels?.[to.runtime];
    const action = offer && reassignAction(offer.action, to, model);
    return action ? retryActionDigest(action) : "A".repeat(43);
  };
  /** The signed reassign of one attempt, as the client sends it. */
  const reassignBody = (row: ParentAttempt, change: Record<string, unknown> = {}, to = second_()) => ({
    op: "task_retry", thread: row.parentThread, task: row.task, attempt: row.attempt, action: actionFor(row, to),
    mode: "full_access", origin: "user", to, ...change,
  });
  const reassign = (row: ParentAttempt, change: Record<string, unknown> = {},
    options: { id?: string; as?: DeviceIdentity; carried?: CarryRead; to?: ReassignDestination } = {}) =>
    command(reassignBody(row, change, options.to ?? second_()), options);
  const giveUp = (row: { task: string; attempt: string; target: string }, change: Record<string, unknown> = {},
    options: { id?: string; as?: DeviceIdentity } = {}) => command({
    op: "task_cancel", thread: PARENT_THREAD, task: row.task, attempt: row.attempt, origin: "user",
    abandon: { target: row.target }, ...change,
  }, options);
  /** The signed device list revokes a machine. */
  const revoke = (device = target.device, seq = 1) => {
    revoked.set(device, seq);
    p.applyRevocations({ get: (id: string) => id === device ? { revokedSeq: seq } : undefined } as unknown as Revocations);
  };

  /** The verified records of a paused child thread, as the history reader yields them. */
  const history = (row: ParentAttempt, change: { pauseId?: string; extra?: Omit<RecordBody, "ts">[]; text?: string } = {}) => {
    let seq = 0;
    const record = (body: Omit<RecordBody, "ts">): CarryRecord => {
      seq++;
      return { epoch: 0, seq, hash: commandDigest({ row: row.attempt, seq, body }), body: { ts: seq, ...body } as RecordBody };
    };
    return [
      record({ item: "itm_thread", kind: "thread", status: "completed",
        data: { machine: row.target, parent: { thread: row.parentThread, task: row.task, attempt: row.attempt } } }),
      record({ item: "msg_1", kind: "user_message", run: "run_child", status: "completed",
        data: { text: change.text ?? "Fix the bug" } }),
      record({ item: "itm_limit", kind: "limit", run: "run_child", status: "waiting",
        data: { pauseId: change.pauseId ?? "pause_1" } }),
      ...(change.extra ?? []).map(record),
    ];
  };
  const boundaryOf = (records: CarryRecord[], index = 2) =>
    ({ epoch: records[index]!.epoch, seq: records[index]!.seq, hash: records[index]!.hash });

  const db = store.log.db;
  const rows = (table: string) => {
    try { return db.query(`SELECT * FROM ${table}`).all(); } catch { return null; }
  };
  /** Everything a refusal must leave unchanged, byte for byte. */
  const state = () => JSON.stringify({
    parents: rows("subtask_parent"), counters: rows("subtask_task_counter"), retries: rows("subtask_user_retry"),
    retryFence: rows("subtask_user_retry_fence"), reassigns: rows("subtask_reassign"), claims: rows("subtask_result_claim"),
    effects: rows("subtask_effect"), fences: presentFences(db).map(fence => fence.name), staged: staged.length,
    version: db.query("PRAGMA user_version").get(),
  });
  const effects = () => p.journal.effects(500).map(({ effect }) => effect);
  /** Forget the effects so far, as a host that has run them. */
  const drain = () => { for (const { id } of p.journal.effects(500)) p.journal.finishEffect(id); };
  const cleanup = () => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  };

  return { dir, store, grants, p, coordinator, keys, list, client, second, machine, target, third, clock, revoked, staged, sealed,
    cancelled, abandoned, env, targets, from, spawn, running, paused, limit, command, reassign, reassignBody, actionFor,
    to: second_, giveUp, revoke, history, boundaryOf, state, effects, drain, cleanup };
}

export type PausedParent = ReturnType<typeof pausedParent>;

function expect(ok: boolean, what: string): void {
  if (!ok) throw new Error(`fixture: ${what} was refused`);
}
