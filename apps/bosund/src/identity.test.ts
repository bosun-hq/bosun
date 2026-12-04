// MachineIdentity: bosund's persistence around @bosun/identity (#108): machine key file, device list, thread keys,
// grant outbox, and the fork freeze across restarts (#123 N2).
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync } from "node:fs"; // no Bun-native temp dir helper
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import {
  accountKey, addEntry, buildCommand, createAccount, createDevice, createRecoveryReplacement, type DeviceEntry, DeviceList, deviceSigner, genesisEntry,
  joinRequest, Keyring, openGrant, openThreadRecord, parseGrant, recoveryRotateEntry, threadIdOf,
} from "@bosun/identity";
import { b64u, buildRecord, genesisHash, ProtocolError } from "@bosun/protocol";
import { bosunPaths } from "./config.ts";
import { loadMachineKey, MachineIdentity, machineKeyPath, pinAccount, pinnedAccount } from "./identity.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), "bosun-id-"));
  dirs.push(d);
  return d;
};
const code = (fn: () => unknown) => {
  try { fn(); } catch (e) { return e instanceof ProtocolError ? e.code : String(e); }
  return "ok";
};
const json = <T>(v: T): T => JSON.parse(JSON.stringify(v));

/** An account with one client and this machine, as the client sees it. */
function account() {
  const { keys } = createAccount();
  const phone = createDevice("client");
  const machine = createDevice("machine");
  const list = new DeviceList(keys.account);
  const entries: DeviceEntry[] = [];
  const add = (e: DeviceEntry) => { list.append(json(e)); entries.push(e); };
  add(genesisEntry(keys, joinRequest(phone, keys.account), 1));
  add(accountKey({ list, author: phone, at: 2 }).entry);
  add(addEntry(list, deviceSigner(phone), joinRequest(machine, keys.account), 3));
  return { keys, phone, machine, list, entries };
}

test("the machine key is created once, mode 0600, and reloaded unchanged", async () => {
  const paths = bosunPaths(join(tmp(), "home"));
  const a = await loadMachineKey(paths);
  expect(a.role).toBe("machine");
  expect(statSync(machineKeyPath(paths)).mode & 0o777).toBe(0o600);
  expect((await loadMachineKey(paths)).device).toBe(a.device);
});

test("the account is pinned once", () => {
  const db = new Database(join(tmp(), "state.db"));
  const acc = createAccount().keys.account;
  expect(pinnedAccount(db)).toBeNull();
  pinAccount(db, acc);
  expect(pinnedAccount(db)).toBe(acc);
  expect(() => pinAccount(db, createAccount().keys.account)).toThrow(/already pinned/);
  expect(code(() => pinAccount(db, "acc_nope"))).toBe("invalid");
  db.close();
});

test("list, thread keys and grants survive a restart; grants open for the client and records verify", () => {
  const a = account();
  const path = join(tmp(), "state.db");
  let db = new Database(path);
  let id = new MachineIdentity(a.machine, a.keys.account, db);
  expect(id.extendList(json(a.entries))).toBe(3);
  expect(id.extendList(json(a.entries))).toBe(0); // already held
  const nonce = b64u(new Uint8Array(16).fill(1));
  const thread = threadIdOf({ account: a.keys.account, writer: a.machine.device, nonce });
  expect(id.threadIdFor(nonce)).toBe(thread);
  expect(code(() => id.createThreadKey(threadIdOf({ account: a.keys.account, writer: a.phone.device, nonce }), nonce))).toBe("bad_thread_id");
  const grants = id.createThreadKey(thread, nonce);
  expect(grants.map((g) => g.to).sort()).toEqual([a.keys.account, a.machine.device, a.phone.device].sort());
  expect(id.pendingGrants()).toHaveLength(3);
  id.markGrantStored(thread, "k1", a.phone.device);
  db.close();

  db = new Database(path);
  id = new MachineIdentity(a.machine, a.keys.account, db);
  expect(id.list.head).toEqual(a.list.head);
  expect(id.pendingGrants()).toHaveLength(2);
  const key = id.threadKey(thread);
  // The client opens its grant and verifies a record the machine wrote with the restored key.
  const grant = openGrant(json(grants.find((g) => g.to === a.phone.device)), { list: a.list, reader: a.phone });
  const ring = new Keyring(thread);
  ring.add(grant);
  const { envelope } = buildRecord({
    thread, epoch: 0, seq: 1, prev: genesisHash(), threadKey: key,
    writer: { deviceId: a.machine.device, signingSeed: a.machine.sign.seed },
    body: { item: "itm_thread", kind: "thread", ts: 1, status: "completed", data: {} },
  });
  expect(openThreadRecord(json(envelope), { list: a.list, keyring: ring }).envelope.seq).toBe(1);
  expect(() => new MachineIdentity(a.machine, createAccount().keys.account, db)).toThrow(/pinned/);
  db.close();
});

test("#123 N2: a fork freeze is persisted and restored after a restart", () => {
  const a = account();
  const path = join(tmp(), "state.db");
  let db = new Database(path);
  let id = new MachineIdentity(a.machine, a.keys.account, db);
  const laptop = createDevice("client");
  const real = DeviceList.verify(json(a.entries), { account: a.keys.account });
  const added = addEntry(real, deviceSigner(a.phone), joinRequest(laptop, a.keys.account), 4);
  real.append(json(added));
  id.extendList(json([...a.entries, added]));
  // The phone was shown another entry 4 (signed by itself): its checkpoint disagrees with ours at seq 4.
  const forked = DeviceList.verify(json(a.entries), { account: a.keys.account });
  forked.append(json(addEntry(forked, deviceSigner(a.phone), joinRequest(createDevice("client"), a.keys.account), 4)));
  const approve = { op: "approve", thread: "t", request: "r", decision: "approve_once", bind: "b", scope: "once" };
  expect(code(() => id.openCommand(buildCommand({ list: forked, from: a.phone, to: a.machine.device, id: "cmd_1", body: approve })))).toBe("fork");
  expect(id.list.frozen).toBe(true);
  db.close();

  db = new Database(path);
  id = new MachineIdentity(a.machine, a.keys.account, db);
  expect(id.list.frozen).toBe(true);
  expect(id.list.forkEvidence).toEqual(json(forked.checkpoint()));
  // Still refused with an honest checkpoint, and no new thread keys while frozen.
  expect(code(() => id.openCommand(buildCommand({ list: real, from: a.phone, to: a.machine.device, id: "cmd_2", body: approve })))).toBe("fork");
  const nonce = b64u(new Uint8Array(16).fill(2));
  expect(code(() => id.createThreadKey(id.threadIdFor(nonce), nonce))).toBe("fork");
  // Non-sensitive commands still open.
  expect(id.openCommand(buildCommand({ list: real, from: a.phone, to: a.machine.device, id: "cmd_3", body: { op: "interrupt" } })).body.op).toBe("interrupt");
  db.close();
});

test("pending escrow is re-sealed after recovery rotation while acknowledged historical grants stay settled", () => {
  const a = account();
  const db = new Database(":memory:");
  const replacement = createRecoveryReplacement(a.keys.account);
  try {
    const identity = new MachineIdentity(a.machine, a.keys.account, db);
    identity.extendList(a.entries);
    const firstNonce = b64u(new Uint8Array(16).fill(1));
    const secondNonce = b64u(new Uint8Array(16).fill(2));
    const stored = identity.threadIdFor(firstNonce), pending = identity.threadIdFor(secondNonce);
    identity.createThreadKey(stored, firstNonce);
    const previous = identity.createThreadKey(pending, secondNonce).find(grant => grant.to === a.keys.account)!;
    expect(previous.recoveryGeneration).toBeUndefined();
    identity.markGrantStored(stored, "k1", a.keys.account);
    const entry = recoveryRotateEntry(identity.list, { current: a.keys, replacement: replacement.keys, author: a.phone, at: 4 });
    identity.extendList([entry]);
    expect(identity.pendingGrant(stored, "k1", a.keys.account)).toBeUndefined();
    const wire = identity.pendingGrant(pending, "k1", a.keys.account)!;
    const resealed = parseGrant(JSON.parse(wire));
    expect(resealed.recoveryGeneration).toBe(1);
    expect(resealed.commit).toBe(previous.commit);
    const updated = openGrant(resealed, { list: identity.list, reader: replacement.keys });
    try { expect(updated.commit).toBe(previous.commit); }
    finally { updated.secret.fill(0); }
    const restarted = new MachineIdentity(a.machine, a.keys.account, db);
    expect(restarted.pendingGrants().some(grant => grant === wire)).toBeTrue();
  } finally {
    replacement.keys.root.seed.fill(0);
    replacement.keys.rbox.secretKey.fill(0);
    db.close();
  }
});

test("a rolled-back thread key is readable during the transaction and does not poison a retry", () => {
  const a = account();
  const db = new Database(":memory:");
  try {
    const identity = new MachineIdentity(a.machine, a.keys.account, db);
    identity.extendList(json(a.entries));
    const nonce = b64u(new Uint8Array(16).fill(3));
    const thread = identity.threadIdFor(nonce);
    expect(() => db.transaction(() => {
      identity.createThreadKey(thread, nonce);
      expect(identity.threadKey(thread).id).toBe("k1");
      throw new Error("header write failed");
    })()).toThrow("header write failed");
    expect(identity.pendingGrants()).toHaveLength(0);
    expect(code(() => identity.threadKey(thread))).toBe("missing_key");
    identity.createThreadKey(thread, nonce);
    expect(identity.threadKey(thread).id).toBe("k1");
  } finally {
    db.close();
  }
});

test("a verified conflicting relay entry freezes the durable device list", () => {
  const a = account();
  const path = join(tmp(), "state.db");
  const db = new Database(path);
  const identity = new MachineIdentity(a.machine, a.keys.account, db);
  identity.extendList(json(a.entries));
  const first = addEntry(a.list, deviceSigner(a.phone), joinRequest(createDevice("client"), a.keys.account), 4);
  const second = addEntry(a.list, deviceSigner(a.phone), joinRequest(createDevice("client"), a.keys.account), 5);
  expect(identity.extendList([first])).toBe(1);
  expect(identity.extendList([first])).toBe(0);
  expect(code(() => identity.extendList([second]))).toBe("fork");
  db.close();
  const reopened = new Database(path);
  try {
    expect(new MachineIdentity(a.machine, a.keys.account, reopened).list.frozen).toBe(true);
  } finally {
    reopened.close();
  }
});
