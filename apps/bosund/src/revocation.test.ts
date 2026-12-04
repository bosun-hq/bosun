import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  addEntry, createAccount, createDevice, deviceSigner, genesisEntry, joinRequest,
  Keyring, newThread, openGrant, openThreadHistory, revokeEntry, subtaskKey, cutoffFor,
} from "@bosun/identity";
import { b64u, type RecordBody } from "@bosun/protocol";
import { SqliteEventLog } from "./eventlog.ts";
import { MachineIdentity } from "./identity.ts";
import { TaskRefGrants } from "./refs/task-grants.ts";
import { DaemonStore } from "./store.ts";
import { SubtaskJournal, Subtasks } from "./subtasks/index.ts";
import { envelopeHash, ThreadWriter, Uplink } from "./writer.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "bosun-revocation-"));
  dirs.push(dir);
  const { keys: { account, ...accountSecrets } } = createAccount();
  const owner = createDevice("client"), removed = createDevice("client");
  const parent = createDevice("machine"), writer = createDevice("machine");
  const load = () => {
    const store = new DaemonStore(new SqliteEventLog(join(dir, "state.db")));
    return { store, identity: new MachineIdentity(writer, account, store.log.db) };
  };
  const first = load();
  first.identity.extendList([genesisEntry({ account, ...accountSecrets }, joinRequest(owner, account), 1)]);
  for (const device of [removed, parent, writer]) {
    first.identity.extendList([addEntry(first.identity.list, deviceSigner(owner), joinRequest(device, account), 2)]);
  }
  const revoke = (identity: MachineIdentity, device: string, cutoff: Parameters<typeof revokeEntry>[4] = []) =>
    identity.extendList([revokeEntry(identity.list, deviceSigner(owner), device, 3, cutoff)]);
  return { ...first, load, account, owner, removed, parent, writer, revoke };
}

const header: RecordBody = { item: "itm_thread", kind: "thread", status: "completed", ts: 1, data: {} };
const message: RecordBody = { item: "itm_message", kind: "assistant_message", status: "completed", ts: 2, data: { text: "synthetic" } };

function threadOf(t: ReturnType<typeof fixture>, descriptor = newThread(t.account, t.writer.device)): ThreadWriter {
  t.store.createThread({ thread: descriptor.thread, runtime: "fake", project: "", cwd: "/", model: null, mode: "read_only" }, 1);
  return new ThreadWriter(descriptor.thread, t.store, t.identity, () => {});
}

test("client revocation journals grants and a carry checkpoint across restarts", () => {
  const t = fixture();
  const descriptor = newThread(t.account, t.writer.device);
  let writer = threadOf(t, descriptor);
  const grants = t.identity.createThreadKey(writer.thread, descriptor.nonce);
  const old = openGrant(grants.find(g => g.to === t.removed.device), { list: t.identity.list, reader: t.removed });
  const first = writer.write(header);
  t.store.setUplink(writer.thread, first.epoch, first.seq);

  t.revoke(t.identity, t.removed.device);
  expect(() => writer.write(message)).toThrow("thread key rotation is pending");
  expect(t.identity.pendingGrants()).toEqual([]);
  expect(t.identity.canPublishRecord(writer.thread, "k1")).toBe(false);
  expect(writer.rotate(3)).toBe(false);
  const staged = t.identity.prepareRotation(writer.thread, 1)!;
  expect(staged.key.id).toBe("k2");
  expect(t.identity.keyForRecord(writer.thread, "k2", 1)).toBeUndefined();
  const pending = t.identity.pendingGrants();
  t.store.close();

  let { store, identity } = t.load();
  try {
    writer = new ThreadWriter(descriptor.thread, store, identity, () => {});
    expect(identity.pendingGrants()).toEqual(pending);
    expect(identity.prepareRotation(writer.thread, 1)?.key).toEqual(staged.key);
    const rotatedGrants = pending.map(text => JSON.parse(text));
    expect(rotatedGrants.map(g => g.to).sort()).toEqual([t.account, t.owner.device, t.writer.device].sort());
    for (const g of rotatedGrants) identity.markGrantStored(g.scope, g.key, g.to);
    expect(writer.rotate(3)).toBe(true);
    const next = store.lastEnvelope(writer.thread)!;
    expect(next).toMatchObject({ key: "k2", epoch: 1, seq: 1, prev: b64u(envelopeHash(first)) });
    expect(identity.canPublishRecord(writer.thread, "k2")).toBe(true);
    expect(() => writer.write(message)).toThrow("thread key rotation is pending");
    store.close();

    ({ store, identity } = t.load());
    writer = new ThreadWriter(descriptor.thread, store, identity, () => {});
    expect(writer.rotate(4)).toBe(false);
    expect(() => writer.write(message)).toThrow("thread key rotation is pending");
    expect(store.lastEnvelope(writer.thread)).toEqual(next);
    store.setUplink(writer.thread, next.epoch, next.seq);
    expect(writer.rotate(4)).toBe(true);
    expect(writer.write(message)).toMatchObject({ key: "k2", epoch: 1, seq: 2 });
    expect(identity.canPublishRecord(writer.thread, "k1")).toBe(false);

    const surviving = new Keyring(writer.thread);
    surviving.add(openGrant(grants.find(g => g.to === t.owner.device), { list: identity.list, reader: t.owner }));
    surviving.add(openGrant(rotatedGrants.find(g => g.to === t.owner.device), { list: identity.list, reader: t.owner }));
    const history = openThreadHistory([first, next, store.lastEnvelope(writer.thread)], { list: identity.list, keyring: surviving });
    expect(history[1]).toMatchObject({ body: { kind: "snapshot", data: {
      fromEpoch: 0, upToSeq: 1, headHash: next.prev, items: 1, state: { carry: true }, meta: { inline: [] },
    } } });
    const revoked = new Keyring(writer.thread);
    revoked.add(old);
    expect(() => openThreadHistory([first, next], { list: identity.list, keyring: revoked })).toThrow();
  } finally {
    store.close();
  }
});

test("an uplink ACK must identify the exact in-flight rotation checkpoint", async () => {
  const t = fixture();
  try {
    const descriptor = newThread(t.account, t.writer.device);
    const writer = threadOf(t, descriptor);
    t.identity.createThreadKey(writer.thread, descriptor.nonce);
    writer.write(header);
    t.store.setUplink(writer.thread, 0, 1);
    t.revoke(t.identity, t.removed.device);
    writer.rotate(3);
    for (const raw of t.identity.pendingGrants()) {
      const g = JSON.parse(raw);
      t.identity.markGrantStored(g.scope, g.key, g.to);
    }
    expect(writer.rotate(3)).toBe(true);
    const uplink = new Uplink(t.store, { connected: true, sendText: () => true, reset: () => {} }, () => {}, 100);
    uplink.kick(writer.thread);
    expect(uplink.sent).toBe(1);
    uplink.onResponse({ v: 0, t: "appended" });
    uplink.onResponse({ v: 0, t: "appended", thread: writer.thread, epoch: 0, seq: 1 });
    await Bun.sleep(0);
    expect(writer.rotate(3)).toBe(false);
    expect(t.identity.canWriteThread(writer.thread)).toBe(false);
    uplink.onResponse({ v: 0, t: "appended", thread: writer.thread, epoch: 1, seq: 1 });
    await uplink.flush(100);
    expect(writer.rotate(3)).toBe(true);
    expect(t.identity.canWriteThread(writer.thread)).toBe(true);
  } finally {
    t.store.close();
  }
});

test("an unsent old tail stays local and cannot be bypassed to open the next epoch", async () => {
  const t = fixture();
  try {
    const descriptor = newThread(t.account, t.writer.device);
    const writer = threadOf(t, descriptor);
    t.identity.createThreadKey(writer.thread, descriptor.nonce);
    writer.write(header);
    t.revoke(t.identity, t.removed.device);
    const uplink = new Uplink(t.store, {
      connected: true, sendText: () => { throw new Error("old key leaked"); }, reset: () => {},
      canAppend: ({ thread, key }) => t.identity.canPublishRecord(thread, key),
    }, () => {});
    uplink.onSession();
    await uplink.flush(50);
    expect(uplink.sent).toBe(0);
    expect(writer.rotate(3)).toBe(false);
    expect(t.store.lastEnvelope(writer.thread)).toMatchObject({ epoch: 0, seq: 1 });
  } finally {
    t.store.close();
  }
});

test("a second client revocation retires a candidate already granted under the same next epoch", () => {
  const t = fixture();
  try {
    const other = createDevice("client");
    t.identity.extendList([addEntry(t.identity.list, deviceSigner(t.owner), joinRequest(other, t.account), 2)]);
    const descriptor = newThread(t.account, t.writer.device);
    const writer = threadOf(t, descriptor);
    t.identity.createThreadKey(writer.thread, descriptor.nonce);
    writer.write(header);
    t.store.setUplink(writer.thread, 0, 1);
    t.revoke(t.identity, t.removed.device);
    expect(writer.rotate(3)).toBe(false);
    const delivered = t.identity.pendingGrants().map(text => JSON.parse(text)).find(g => g.to === other.device);
    expect(delivered.key).toBe("k2");
    t.identity.markGrantStored(delivered.scope, delivered.key, delivered.to);
    t.revoke(t.identity, other.device);
    expect(writer.rotate(4)).toBe(false);
    expect(t.store.lastEnvelope(writer.thread)).toMatchObject({ epoch: 0 });
    const replacement = t.identity.pendingGrants().map(text => JSON.parse(text));
    expect(replacement).toHaveLength(3);
    for (const g of replacement) {
      expect(g.key).toBe("k3");
      expect(g.to).not.toBe(other.device);
      t.identity.markGrantStored(g.scope, g.key, g.to);
    }
    expect(writer.rotate(4)).toBe(true);
    expect(t.store.lastEnvelope(writer.thread)).toMatchObject({ epoch: 1, seq: 1, key: "k3" });
  } finally {
    t.store.close();
  }
});

test("a second revocation waits for proof of an in-flight checkpoint before using the next epoch", () => {
  const t = fixture();
  try {
    const other = createDevice("client");
    t.identity.extendList([addEntry(t.identity.list, deviceSigner(t.owner), joinRequest(other, t.account), 2)]);
    const descriptor = newThread(t.account, t.writer.device);
    const writer = threadOf(t, descriptor);
    t.identity.createThreadKey(writer.thread, descriptor.nonce);
    writer.write(header);
    t.store.setUplink(writer.thread, 0, 1);
    t.revoke(t.identity, t.removed.device);
    writer.rotate(3);
    for (const raw of t.identity.pendingGrants()) {
      const grant = JSON.parse(raw);
      t.identity.markGrantStored(grant.scope, grant.key, grant.to);
    }
    expect(writer.rotate(3)).toBe(true);
    const inFlight = t.store.lastEnvelope(writer.thread)!;

    t.revoke(t.identity, other.device);
    expect(t.identity.canPublishRecord(writer.thread, inFlight.key)).toBe(false);
    expect(writer.rotate(4)).toBe(false);
    expect(t.store.lastEnvelope(writer.thread)).toEqual(inFlight);
    expect(t.identity.pendingGrants()).toEqual([]);

    t.store.setUplink(writer.thread, inFlight.epoch, inFlight.seq);
    expect(writer.rotate(4)).toBe(false);
    for (const raw of t.identity.pendingGrants()) {
      const grant = JSON.parse(raw);
      expect(grant).toMatchObject({ key: "k3", fromEpoch: 2 });
      t.identity.markGrantStored(grant.scope, grant.key, grant.to);
    }
    expect(writer.rotate(4)).toBe(true);
    expect(t.store.lastEnvelope(writer.thread)).toMatchObject({ epoch: 2, seq: 1, key: "k3", prev: b64u(envelopeHash(inFlight)) });
    expect(() => writer.write(message)).toThrow("thread key rotation is pending");
  } finally {
    t.store.close();
  }
});

test("a machine revocation affects its child bootstrap keys and fails outstanding attempts to that machine", () => {
  const t = fixture();
  try {
    const top = newThread(t.account, t.writer.device);
    t.identity.createThreadKey(top.thread, top.nonce);
    const child = subtaskKey({ account: t.account, target: t.writer.device });
    t.identity.createChildKey(child.spawn, t.parent.device);
    const childGrant = t.identity.pendingGrants().map(text => JSON.parse(text)).find(g => g.scope === child.thread.thread);
    expect(childGrant.key).toBe("k1");

    const body = { op: "task_spawn", task: "tsk_a", attempt: "tsk_a.1", notAfter: 100 } as const;
    const outbound = t.identity.buildCommand(t.parent.device, "cmd_1", body);
    const refs = new TaskRefGrants(t.store);
    refs.record(top.thread, outbound, body, [], 1);
    const tasks = new Subtasks(t.writer.device, new SubtaskJournal(t.store.log.db), () => 10);
    const reverseChild = subtaskKey({ account: t.account, target: t.parent.device });
    tasks.spawn({ task: body.task, attempt: body.attempt, target: t.parent.device, parentThread: top.thread,
      parentRun: "run_a", childKey: reverseChild.spawn, runtime: "fake", project: "prj_test", mode: "read_only",
      text: "synthetic", refs: [], attachments: [] }, "cmd_spawn2");

    t.revoke(t.identity, t.parent.device);
    expect(t.identity.canWriteThread(top.thread)).toBe(true);
    expect(t.identity.canWriteThread(child.thread.thread)).toBe(false);
    refs.applyRevocations(t.identity.list);
    tasks.applyRevocations(t.identity.list);
    tasks.applyRevocations(t.identity.list);
    expect(refs.unsent(2)).toEqual([]);
    expect(refs.revokedAttempts()).toEqual([{ task: body.task, attempt: body.attempt, target: t.parent.device, parent: top.thread }]);
    expect(tasks.parent(body.task)).toMatchObject({ state: "failed", outcome: { reason: "target_revoked" } });
    expect(tasks.journal.effects().map(({ effect }) => effect.kind)).toEqual(["card"]);
  } finally {
    t.store.close();
  }
});

test("a legacy child key is suspended when its authenticated parent is restored after revocation", () => {
  const t = fixture();
  const child = subtaskKey({ account: t.account, target: t.writer.device });
  t.identity.createChildKey(child.spawn, t.parent.device);
  t.store.log.db.query("INSERT INTO thread_key_checkpoint VALUES (?, 'k1', ?)").run(child.thread.thread, t.identity.list.head!.seq);
  t.store.log.db.query("DELETE FROM writer_key_origin WHERE thread = ?").run(child.thread.thread);
  t.revoke(t.identity, t.parent.device);
  t.store.close();

  const { store, identity } = t.load();
  try {
    expect(identity.canWriteThread(child.thread.thread)).toBe(true);
    identity.restoreChildKeyParents([{ thread: child.thread.thread, parent: t.parent.device }]);
    expect(identity.canWriteThread(child.thread.thread)).toBe(false);
    expect(identity.canPublishRecord(child.thread.thread, "k1")).toBe(false);
  } finally {
    store.close();
  }
});

test("revoking a blocked attempt's target cannot revive its staged spawn", () => {
  const t = fixture();
  try {
    const tasks = new Subtasks(t.writer.device, new SubtaskJournal(t.store.log.db), () => 10);
    const common = { parentThread: "thr_parent", parentRun: "run_a", runtime: "fake", project: "prj_test",
      mode: "read_only" as const, text: "synthetic", refs: [], attachments: [] };
    const a = tasks.spawn({ ...common, task: "tsk_a", attempt: "tsk_a.1", target: t.writer.device,
      childKey: subtaskKey({ account: t.account, target: t.writer.device }).spawn }, "cmd_a");
    const b = tasks.spawn({ ...common, task: "tsk_b", attempt: "tsk_b.1", target: t.parent.device,
      childKey: subtaskKey({ account: t.account, target: t.parent.device }).spawn }, "cmd_b",
    { runtimeGen: "gen_a", deliveryRun: "run_a", dependencies: [a.task], includeResults: false });
    expect(b.state).toBe("blocked");

    t.revoke(t.identity, t.parent.device);
    tasks.applyRevocations(t.identity.list);
    for (const state of ["accepted", "running", "done"] as const) {
      expect(tasks.observeAck({ device: t.writer.device, role: "machine" },
        { task: a.task, attempt: a.attempt, state, ...(state === "done" && { result: "done" }) })).toBe(true);
    }
    tasks.tick();
    expect(tasks.parent(b.task)).toMatchObject({ state: "failed", outcome: { reason: "target_revoked" } });
    expect(tasks.parent(b.task)?.staged).toBeUndefined();
  } finally {
    t.store.close();
  }
});

test("a writer revoked by the signed list cannot produce commands, grants, frames or new records", () => {
  const t = fixture();
  try {
    const descriptor = newThread(t.account, t.writer.device);
    const writer = threadOf(t, descriptor);
    const grants = t.identity.createThreadKey(writer.thread, descriptor.nonce);
    const first = writer.write(header);
    const ring = new Keyring(writer.thread);
    ring.add(openGrant(grants.find(g => g.to === t.owner.device), { list: t.identity.list, reader: t.owner }));
    t.revoke(t.identity, t.writer.device, [cutoffFor(ring, { epoch: 0, seq: 1, hash: envelopeHash(first) })]);
    expect(t.identity.canWriteThread(writer.thread)).toBe(false);
    expect(t.identity.canPublishRecord(writer.thread, "k1")).toBe(false);
    expect(t.identity.pendingGrants()).toEqual([]);
    expect(t.identity.prepareRotation(writer.thread, 1)).toBeNull();
    expect(() => t.identity.buildCommand(t.owner.device, "cmd_after", { op: "command_result" })).toThrow();
    expect(() => writer.write(message)).toThrow();
    expect(openThreadHistory([first], { list: t.identity.list, keyring: ring })).toHaveLength(1);
  } finally {
    t.store.close();
  }
});
