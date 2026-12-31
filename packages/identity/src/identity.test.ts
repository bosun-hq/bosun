import { describe, expect, test } from "bun:test";
import { canonicalBytes, sealBox, xchacha20poly1305Seal } from "@bosun/crypto";
import { b64u, buildFrame, buildRecord, FRAME_FRESHNESS_MS, FRAME_FUTURE_MS, FrameSender, fromB64u, genesisHash, openRecord, ProtocolError, RUNTIME_BILLING_SET, type FrameBody, type FramePayload, type RecordBody, type RecordEnvelope } from "@bosun/protocol";
import {
  acceptChildKey, accountIdOf, accountKey, accountSigner, addEntry, buildCommand, buildDiscovery, buildGrant, commitThreadKey, cutoffFor,
  committedAccountKey, createAccount, createDevice, deviceIdOf, deviceSigner, DeviceList, exportDevice, genesisEntry,
  grantThreadKey, importDevice, joinRequest, keyActiveEntry, keyCommit, keyEntry, Keyring, newKey, openCommand,
  openDiscovery, openGrant, openThreadFrame, openThreadHistory, openThreadRecord, parseRecoveryCode, Reachability, recordContext, recoveryCodeOf, restoreAccount,
  revokeEntry, subtaskKey, threadIdOf, threadKey, type CommittedKey, type DeviceEntry, type DeviceIdentity, type GrantEnvelope,
} from "./index.ts";
import { account, ACCOUNT_KEY, ACTIVE, AT, ENTROPY, fixtureEntries, mac, mini, mutate, phone, rng, vm } from "./fixture.ts";
import { testFrameReplayStore } from "./frame-replay.fixture.ts";
import { randomBytes, sign, without } from "./wire.ts";

const code = (fn: () => unknown): string => {
  try { fn(); } catch (e) { if (e instanceof ProtocolError) return e.code; throw e; }
  throw new Error("expected a ProtocolError");
};
const json = <T>(v: T): T => JSON.parse(JSON.stringify(v));
const body = (item: string): RecordBody => ({ item, kind: "assistant_message", ts: 1, status: "completed", data: { text: `secret ${item}` } });
const grantFor = (grants: GrantEnvelope[], to: string) => grants.find((g) => g.to === to)!;

/** Fixture list before the phone's revocation: phone, mac (clients), mini, vm (machines), account k1 committed. */
function activeList() {
  return DeviceList.verify(fixtureEntries().entries.slice(0, ACTIVE), { account: account.account });
}

/** A thread written by `writer` with `n` records under its k1; returns the thread, its committed key, grants and records. */
function thread(list: DeviceList, writer: DeviceIdentity, n = 3) {
  const t = threadKey({ list, writer });
  const records: RecordEnvelope[] = [];
  const hashes: Uint8Array[] = [];
  let prev = genesisHash();
  for (let seq = 1; seq <= n; seq++) {
    const r = buildRecord({ thread: t.thread.thread, epoch: 0, seq, prev, body: body(`i${seq}`), threadKey: { id: t.key.key, key: t.key.secret }, writer: { deviceId: writer.device, signingSeed: writer.sign.seed } });
    records.push(json(r.envelope));
    hashes.push(r.hash);
    prev = r.hash;
  }
  return { ...t, records, hashes, prev };
}
const ringOf = (scope: string, ...keys: Parameters<Keyring["add"]>[0][]) => { const k = new Keyring(scope); for (const x of keys) k.add(x); return k; };

describe("account and device identity (BOS-201)", () => {
  test("recovery code round trip, typo detection and lenient parsing", () => {
    const text = recoveryCodeOf(ENTROPY);
    expect(text).toMatch(/^([0-9A-HJKMNP-TV-Z]{4}-){7}[0-9A-HJKMNP-TV-Z]{4}$/);
    expect(parseRecoveryCode(text)).toEqual(ENTROPY);
    expect(parseRecoveryCode(` ${text.toLowerCase().replace(/-/g, " ")} `)).toEqual(ENTROPY);
    expect(parseRecoveryCode(text.replace(/1/g, "l").replace(/0/g, "o"))).toEqual(ENTROPY);
    const plain = text.replace(/-/g, "");
    for (let i = 0; i < plain.length; i++) {
      const c = plain[i] === "A" ? "B" : "A";
      expect(code(() => parseRecoveryCode(plain.slice(0, i) + c + plain.slice(i + 1)))).toBe("bad_recovery_code");
    }
    expect(code(() => parseRecoveryCode(plain.slice(1)))).toBe("bad_recovery_code");
    expect(code(() => parseRecoveryCode(`${plain.slice(1)}U`))).toBe("bad_recovery_code");
  });

  test("restoreAccount re-derives the same account keys", () => {
    const { recoveryCode, keys } = createAccount();
    const restored = restoreAccount(recoveryCode);
    expect(restored.account).toBe(keys.account);
    expect(restored.root.publicKey).toEqual(keys.root.publicKey);
    expect(restored.rbox.publicKey).toEqual(keys.rbox.publicKey);
    expect(restored.account).toBe(accountIdOf(restored.root.publicKey));
  });

  test("device ids, roles and secure-store export", () => {
    const d = createDevice("machine");
    expect(d.device).toBe(deviceIdOf(d.sign.publicKey));
    expect(d.device).toMatch(/^dev_[a-z2-7]{26}$/);
    expect(importDevice(json(exportDevice(d)))).toEqual(d);
    expect(() => importDevice({ ...exportDevice(d), device: mini.device })).toThrow(ProtocolError);
    expect(() => createDevice("admin" as "client")).toThrow();
  });
});

describe("signed device list (BOS-203)", () => {
  test("signed account activation is monotonic and publication pauses across intervening revocations", () => {
    const list = activeList();
    const signer = deviceSigner(mac);
    const activate = (key: string) => keyActiveEntry(list, signer, key, AT);
    const commitNext = () => list.append(accountKey({ list, author: mac, at: AT }).entry);
    expect(list.accountKeyForPublication()).toBeUndefined();
    expect(list.accountKeyForPublication(true)).toBe("k1");
    expect(code(() => list.append(activate("k2")))).toBe("unknown_key");
    expect(code(() => list.append({ ...activate("k1"), key: "k2" }))).toBe("bad_signature");
    expect(code(() => list.append({ ...activate("k1"), commit: keyCommit(ACCOUNT_KEY.secret) }))).toBe("invalid");
    expect(code(() => list.append(keyActiveEntry(list, deviceSigner(mini), "k1", AT)))).toBe("not_client");
    list.append(activate("k1"));
    expect(code(() => list.append(activate("k1")))).toBe("key_conflict");
    list.append(revokeEntry(list, signer, phone.device, AT));
    expect(list.activeAccountKey).toBe("k1");
    expect(list.accountKeyPublicationSuspended).toBe(true);
    expect(list.accountKeyForPublication(true)).toBeUndefined();
    commitNext();
    list.append(revokeEntry(list, signer, vm.device, AT));
    expect(code(() => list.append(activate("k2")))).toBe("superseded");
    commitNext();
    commitNext();
    expect(code(() => list.append(activate("k3")))).toBe("superseded");
    list.append(activate("k4"));
    expect(code(() => list.append(activate("k1")))).toBe("superseded");
    const fetched = DeviceList.verify(json(list.entries), { account: list.account });
    expect(fetched.activeAccountKey).toBe("k4");
    expect(fetched.accountKeyPublicationSuspended).toBe(false);
    expect(fetched.accountKeyForPublication()).toBe("k4");
  });

  test("a verified list knows roles, revocations, account keys and the account escrow", () => {
    const list = DeviceList.verify(json(fixtureEntries().entries), { account: account.account });
    expect(list.head?.seq).toBe(6);
    expect(list.active("client").map((d) => d.device)).toEqual([mac.device]);
    expect(list.active("machine").map((d) => d.device).sort()).toEqual([mini.device, vm.device].sort());
    expect(list.get(phone.device)?.revokedSeq).toBe(6);
    expect(list.accountKeys.rbox).toEqual(account.rbox.publicKey);
    expect(list.accountKeyCommit("k1")).toBe(keyCommit(ACCOUNT_KEY.secret));
    expect(list.writer(mini.device).publicKey).toEqual(mini.sign.publicKey);
    expect(code(() => list.writer(mac.device))).toBe("not_machine");
    expect(code(() => list.approver(phone.device))).toBe("revoked_device");
    expect(code(() => list.approver(mini.device))).toBe("not_client");
    expect(list.approver(mac.device).device).toBe(mac.device);
  });

  test("a device forged by the relay is rejected", () => {
    const list = activeList();
    const relayKey = createDevice("client");
    const forged = createDevice("machine");
    const byStranger = addEntry(list, deviceSigner(relayKey), joinRequest(forged, account.account), AT + 9);
    expect(code(() => list.append(byStranger))).toBe("unknown_author");
    expect(code(() => list.append({ ...byStranger, author: mac.device }))).toBe("bad_signature");
    expect(code(() => list.append({ ...byStranger, author: account.account }))).toBe("bad_signature");
    const served = json(list.entries) as DeviceEntry[];
    const spliced = [...served.slice(0, 2), { ...byStranger, seq: 3, prev: served[2]!.prev }, ...served.slice(2)];
    expect(code(() => DeviceList.verify(spliced, { account: account.account }))).toBe("unknown_author");
    const fake = createAccount().keys;
    expect(code(() => DeviceList.verify([genesisEntry(fake, joinRequest(relayKey, fake.account), AT)], { account: account.account }))).toBe("wrong_account");
    expect(list.isActive(forged.device)).toBe(false);
  });

  test("machines can never add, revoke or commit account keys; revoked clients neither", () => {
    const list = activeList();
    const newClient = createDevice("client");
    expect(code(() => list.append(addEntry(list, deviceSigner(mini), joinRequest(newClient, account.account), AT)))).toBe("not_client");
    expect(code(() => list.append(revokeEntry(list, deviceSigner(vm), mac.device, AT)))).toBe("not_client");
    expect(code(() => list.append(keyEntry(list, deviceSigner(vm), "k2", keyCommit(newKey(account.account).secret), AT)))).toBe("not_client");
    list.append(revokeEntry(list, deviceSigner(mac), phone.device, AT));
    expect(code(() => list.append(addEntry(list, deviceSigner(phone), joinRequest(newClient, account.account), AT)))).toBe("revoked_author");
    list.append(addEntry(list, accountSigner(account), joinRequest(newClient, account.account), AT));
    expect(list.approver(newClient.device).device).toBe(newClient.device);
  });

  test("proof of possession, duplicates, cutoff rules and genesis rules", () => {
    const list = activeList();
    const d = createDevice("machine");
    expect(code(() => list.append(addEntry(list, deviceSigner(mac), joinRequest(d, createAccount().keys.account), AT)))).toBe("bad_proof");
    const swappedBox = { ...joinRequest(d, account.account), box: b64u(mini.box.publicKey) };
    expect(code(() => list.append(addEntry(list, deviceSigner(mac), swappedBox, AT)))).toBe("bad_proof");
    expect(code(() => list.append(addEntry(list, deviceSigner(mac), joinRequest(mini, account.account), AT)))).toBe("duplicate_device");
    const item = { thread: "thr_x", epoch: 0, seq: 1, hash: b64u(new Uint8Array(32)), keys: [{ key: "k1", commit: b64u(new Uint8Array(32)), fromEpoch: 0 }] };
    expect(code(() => list.append(revokeEntry(list, deviceSigner(mac), phone.device, AT, [item])))).toBe("invalid");
    list.append(revokeEntry(list, deviceSigner(mac), vm.device, AT, [item]));
    expect(list.cutoff(vm.device, "thr_x")).toEqual(item);
    expect(code(() => list.append(addEntry(list, deviceSigner(mac), joinRequest(vm, account.account), AT)))).toBe("duplicate_device");
    expect(code(() => list.append(revokeEntry(list, deviceSigner(mac), vm.device, AT)))).toBe("revoked_device");
    expect(() => genesisEntry(account, joinRequest(mini, account.account), AT)).toThrow(/client/);
    expect(code(() => new DeviceList(account.account).append(json(fixtureEntries().entries[1])))).toBe("seq_conflict");
  });

  test("rollback and fork are detected against the verified head", () => {
    const { entries } = fixtureEntries();
    const full = DeviceList.verify(entries, { account: account.account });
    const trusted = full.head!;
    expect(code(() => DeviceList.verify(entries.slice(0, ACTIVE), { account: account.account, trusted }))).toBe("rollback");
    const five = DeviceList.verify(entries.slice(0, ACTIVE), { account: account.account });
    expect(code(() => full.checkRemoteHead(five.head))).toBe("rollback");
    const other = DeviceList.verify(entries.slice(0, ACTIVE), { account: account.account });
    other.append(revokeEntry(other, deviceSigner(mac), vm.device, AT + 5));
    expect(code(() => full.checkRemoteHead(other.head))).toBe("fork");
    expect(code(() => DeviceList.verify(other.entries, { account: account.account, trusted }))).toBe("fork");
    expect(five.checkRemoteHead(full.head)).toBe(true);
    five.extend(full.entriesAfter(ACTIVE));
    expect(five.head).toEqual(full.head);
    expect(full.checkRemoteHead({ seq: trusted.seq, hash: b64u(trusted.hash) })).toBe(false);
  });

  test("property: any single-field tampering of any entry is rejected", () => {
    const { entries } = fixtureEntries();
    const r = rng(0xb05);
    for (let i = 0; i < 400; i++) {
      const tampered = json(entries) as unknown as Record<string, unknown>[];
      const at = r.int(entries.length);
      tampered[at] = mutate(tampered[at]!, r);
      expect(() => DeviceList.verify(tampered, { account: account.account })).toThrow(ProtocolError);
    }
  });

  test("property: dropping, duplicating or reordering entries is rejected", () => {
    const { entries } = fixtureEntries();
    const r = rng(0x5eed);
    for (let i = 0; i < 200; i++) {
      const xs = json(entries) as unknown[];
      const a = r.int(xs.length);
      let b = r.int(xs.length);
      if (b === a) b = (a + 1) % xs.length;
      switch (r.int(3)) {
        case 0: if (a === xs.length - 1) continue; xs.splice(a, 1); break; // dropping the tail is a rollback, tested above
        case 1: xs.splice(a, 0, xs[b]); break;
        default: [xs[a], xs[b]] = [xs[b], xs[a]];
      }
      expect(() => DeviceList.verify(xs, { account: account.account })).toThrow(ProtocolError);
    }
  });
});

describe("device-list checkpoints and fork pausing (review 4, P2-2, P2-3)", () => {
  const approve = { op: "approve", thread: "thr_1", request: "apr_1", decision: "approve_once", bind: "x", scope: "once" };
  const { entries } = fixtureEntries();
  const verified = (n = entries.length) => DeviceList.verify(entries.slice(0, n), { account: account.account });

  test("a peer ahead makes the op wait for the missing signed entries, then it applies", async () => {
    const ahead = verified(); // the mac has seen the phone's revocation
    const behind = verified(ACTIVE); // the mini has not
    const cmd = buildCommand({ list: ahead, from: mac, to: mini.device, id: "cmd_1", body: approve });
    expect(code(() => openCommand(cmd, { list: behind, me: mini }))).toBe("list_behind");
    await behind.reconcile(ahead.checkpoint(), async (after) => json(ahead.entriesAfter(after)));
    expect(openCommand(cmd, { list: behind, me: mini }).body.decision).toBe("approve_once");
    // Withheld entries pause the op without freezing.
    const l2 = verified(ACTIVE);
    await expect(l2.reconcile(ahead.checkpoint(), async () => [])).rejects.toMatchObject({ code: "list_behind" });
    expect(l2.frozen).toBe(false);
  });

  test("P2-2: garbage or repeated entries from the relay pause the operation but never freeze the list", async () => {
    const real = verified();
    const ckpt = real.checkpoint();
    const garbage = [
      { ...json(entries[ACTIVE]!), sig: b64u(new Uint8Array(64).fill(7)) }, // bad signature
      { ...json(entries[ACTIVE]!), extra: 1 }, // unknown field
      json(addEntry(real, deviceSigner(createDevice("client")), joinRequest(createDevice("machine"), account.account), AT)), // signed by a stranger
      "not an entry",
    ];
    for (const g of garbage) {
      const l = verified(ACTIVE);
      await expect(l.reconcile(ckpt, async () => [g])).rejects.toMatchObject({ code: "list_behind" });
      expect(l.frozen).toBe(false);
      await l.reconcile(ckpt, async (after) => json(real.entriesAfter(after))); // a later honest page still works
      expect(l.head).toEqual(real.head);
    }
    // An overlapping page that repeats entries we hold is fine.
    const l = verified(ACTIVE - 1);
    await l.reconcile(ckpt, async () => json(real.entries.slice(ACTIVE - 3)));
    expect(l.head).toEqual(real.head);
    expect(l.frozen).toBe(false);
  });

  test("a validly signed conflicting view freezes every sensitive operation, in and out, until a trusted recovery", async () => {
    const real = verified();
    // The relay showed the mini a different entry 6 (vm revoked instead of the phone), signed by the mac.
    const forked = verified(ACTIVE);
    forked.append(revokeEntry(forked, deviceSigner(mac), vm.device, AT + 5));
    const cmd = buildCommand({ list: real, from: mac, to: mini.device, id: "cmd_2", body: approve });
    expect(code(() => openCommand(cmd, { list: forked, me: mini }))).toBe("fork");
    expect(forked.frozen).toBe(true);
    // Incoming: approvals, grants, spawns stay paused, even with a matching checkpoint.
    const okCmd = buildCommand({ list: verified(ACTIVE), from: mac, to: mini.device, id: "cmd_3", body: approve });
    expect(code(() => openCommand(okCmd, { list: forked, me: mini }))).toBe("fork");
    const t = thread(verified(ACTIVE), mini, 0);
    expect(code(() => openGrant(grantFor(t.grants, mac.device), { list: forked, reader: mac }))).toBe("fork");
    // Outgoing (P2-3): sensitive commands, grants, thread keys and account keys are not built.
    expect(code(() => buildCommand({ list: forked, from: mini, to: vm.device, id: "cmd_4", body: { op: "task_spawn" } }))).toBe("fork");
    expect(code(() => buildGrant(t.key, { id: vm.device, box: vm.box.publicKey }, mini, forked))).toBe("fork");
    expect(code(() => threadKey({ list: forked, writer: mini }))).toBe("fork");
    expect(code(() => grantThreadKey({ material: newKey(t.thread.thread, { key: "k2", fromEpoch: 1 }), thread: t.thread, list: forked, writer: mini }))).toBe("fork");
    expect(code(() => accountKey({ list: forked, author: mac, at: AT }))).toBe("fork");
    // Non-sensitive traffic still flows.
    expect(openCommand(buildCommand({ list: forked, from: mac, to: mini.device, id: "cmd_5", body: { op: "interrupt" } }), { list: forked, me: mini }).body.op).toBe("interrupt");
    // A validly signed entry at a seq we hold, but different, also freezes during reconcile.
    const l3 = verified(); // holds the real entry 6; the peer is at 7
    const ahead = verified();
    ahead.append(addEntry(ahead, deviceSigner(mac), joinRequest(createDevice("client"), account.account), AT + 6));
    await expect(l3.reconcile(ahead.checkpoint(), async () => json(forked.entriesAfter(ACTIVE)))).rejects.toMatchObject({ code: "fork" });
    expect(l3.frozen).toBe(true);
    // Recovery: a new list verified from a trusted source (here the inviter's checkpoint) replaces the frozen one.
    const recovered = DeviceList.verify(real.entries, { account: account.account, trusted: real.checkpoint() });
    expect(openCommand(cmd, { list: recovered, me: mini }).body.op).toBe("approve");
  });

  test("sensitive commands without a checkpoint are refused; pairing pins the inviter's checkpoint", () => {
    const list = activeList();
    const raw = buildCommand({ list, from: mac, to: mini.device, id: "cmd_6", body: approve });
    expect(openCommand(raw, { list, me: mini }).body.ckpt).toEqual(json(list.checkpoint()));
    const inviter = list.checkpoint();
    const relayServed = DeviceList.verify(entries.slice(0, ACTIVE - 1), { account: account.account });
    expect(code(() => DeviceList.verify(relayServed.entries, { account: account.account, trusted: inviter }))).toBe("rollback");
    expect(DeviceList.verify(list.entries, { account: account.account, trusted: inviter }).head?.seq).toBe(ACTIVE);
    expect(code(() => list.acceptCheckpoint(undefined))).toBe("missing_checkpoint");
    expect(code(() => list.acceptCheckpoint({ ...list.checkpoint(), extra: 1 }))).toBe("missing_checkpoint");
  });
});

describe("records, approvals and commands use the list", () => {
  test("task reopen and client cancellation require signed client authority and a verified checkpoint", () => {
    const list = activeList();
    const behind = activeList();
    list.append(addEntry(list, deviceSigner(mac), joinRequest(createDevice("client"), account.account), AT + 1));
    const attempt = { task: "tsk_1", attempt: "tsk_1.a1" };
    const user = { ...attempt, thread: "thr_parent", origin: "user" };
    const cancel = { op: "task_cancel", ...user };
    const reopen = { op: "task_reopen", ...user, chain: "chain_1" };
    const merge = { op: "task_integrate", ...user, action: "merge", head: "a".repeat(40), target: "refs/heads/main" };
    const stages = { op: "task_stages_set", thread: "thr_parent", level: "auto", origin: "user" };
    const machine = { op: "task_cancel", ...attempt, reason: "requested" };
    const build = (from: DeviceIdentity, body: { op: string }) =>
      buildCommand({ list, from, to: mini.device, id: "cmd_1", body });
    for (const body of [cancel, reopen, merge, stages]) {
      expect(openCommand(build(mac, body), { list, me: mini }).body).toMatchObject(body);
      expect(code(() => openCommand(build(vm, body), { list, me: mini }))).toBe("not_client");
      expect(code(() => openCommand(build(mac, body), { list: behind, me: mini }))).toBe("list_behind");
    }
    expect(openCommand(build(vm, machine), { list, me: mini }).body).toMatchObject(machine);
    expect(code(() => openCommand(build(mac, machine), { list, me: mini }))).toBe("invalid");
  });

  test("permission commands require an active client and a verified device-list checkpoint", () => {
    const list = activeList();
    for (const op of ["permission_mode_set", "permission_rule_list", "permission_rule_edit", "permission_rule_revoke"]) {
      const byClient = buildCommand({ list, from: mac, to: mini.device, id: `cmd_client_${op}`, body: { op } });
      const byMachine = buildCommand({ list, from: vm, to: mini.device, id: `cmd_machine_${op}`, body: { op } });
      expect(openCommand(byClient, { list, me: mini }).body.ckpt).toEqual(json(list.checkpoint()));
      expect(code(() => openCommand(byMachine, { list, me: mini }))).toBe("not_client");
    }
  });

  test("attaching a worktree and listing a project's worktrees require a signed client and a verified checkpoint", () => {
    const list = activeList();
    const behind = activeList();
    list.append(addEntry(list, deviceSigner(mac), joinRequest(createDevice("client"), account.account), AT + 1));
    const attach = { op: "thread_create", thread: "thr_1", project: "prj_1", workspace: "attach", worktree: "thr_owner" };
    for (const body of [attach, { op: "project_workspaces", project: "prj_1" }]) {
      const build = (from: DeviceIdentity) => buildCommand({ list, from, to: mini.device, id: "cmd_1", body });
      expect(openCommand(build(mac), { list, me: mini }).body).toMatchObject(body);
      expect(code(() => openCommand(build(vm), { list, me: mini }))).toBe("not_client");
      expect(code(() => openCommand(build(mac), { list: behind, me: mini }))).toBe("list_behind");
      const byClient = build(mac);
      expect(code(() => openCommand({ ...byClient, sig: b64u(new Uint8Array(64)) }, { list, me: mini }))).toBe("bad_signature");
    }
    // Any other creation keeps its rules.
    const shared = buildCommand({ list, from: vm, to: mini.device, id: "cmd_2", body: { ...attach, workspace: "worktree" } });
    expect(openCommand(shared, { list, me: mini }).body.workspace).toBe("worktree");
  });

  test("runtime billing changes require a signed client and a checkpoint", () => {
    const list = activeList();
    const body = { op: RUNTIME_BILLING_SET, runtime: "claude", mode: "api_key", ifRevision: 0, expiresAt: AT + 60_000 };
    const byClient = buildCommand({ list, from: mac, to: mini.device, id: "cmd_billing_client", body });
    const byMachine = buildCommand({ list, from: vm, to: mini.device, id: "cmd_billing_machine", body });
    expect(openCommand(byClient, { list, me: mini }).body).toEqual({ ...body, ckpt: list.checkpoint() });
    expect(code(() => openCommand(byMachine, { list, me: mini }))).toBe("not_client");

    const header = without(byClient, "ct", "sig");
    const ct = sealBox(mini.box.publicKey, canonicalBytes(body));
    const missingCheckpoint = { ...header, ct: b64u(ct), sig: b64u(sign(mac.sign.seed, header, ct)) };
    expect(code(() => openCommand(missingCheckpoint, { list, me: mini }))).toBe("missing_checkpoint");
  });

  test("recordContext / openThreadRecord: the writer is the thread's key authority and an active machine", () => {
    const list = activeList();
    const t = thread(list, mini, 1);
    const ring = ringOf(t.thread.thread, openGrant(grantFor(t.grants, mac.device), { list, reader: mac }));
    expect(ring.writer).toBe(mini.device);
    expect(openRecord(t.records[0], recordContext(list, ring, mini.device)).supported).toBe(true);
    expect(openThreadRecord(t.records[0], { list, keyring: ring }).supported).toBe(true);
    expect(code(() => recordContext(list, ring, vm.device))).toBe("wrong_writer");
    expect(code(() => recordContext(list, new Keyring("thr_x"), mac.device))).toBe("not_machine");
    // A record re-signed by another machine is refused.
    const byVm = buildRecord({ thread: t.thread.thread, epoch: 0, seq: 1, prev: genesisHash(), body: body("x"), threadKey: { id: "k1", key: t.key.secret }, writer: { deviceId: vm.device, signingSeed: vm.sign.seed } });
    expect(code(() => openThreadRecord(json(byVm.envelope), { list, keyring: ring }))).toBe("wrong_writer");
  });

  test("approvals only from active clients; signatures and recipients are checked", () => {
    const list = activeList();
    const approve = { op: "approve", thread: "thr_1", request: "apr_1", decision: "approve_once", bind: "x", scope: "once" };
    const ok = buildCommand({ list, from: mac, to: mini.device, id: "cmd_1", body: approve });
    expect(openCommand(json(ok), { list, me: mini }).body).toMatchObject(approve);
    expect(code(() => openCommand(buildCommand({ list, from: vm, to: mini.device, id: "cmd_2", body: approve }), { list, me: mini }))).toBe("not_client");
    for (const op of ["secret_provide", "secret_decline", "secret_delete"]) {
      expect(code(() => openCommand(buildCommand({ list, from: vm, to: mini.device, id: `cmd_${op}`, body: { op } }), { list, me: mini }))).toBe("not_client");
      expect(openCommand(buildCommand({ list, from: mac, to: mini.device, id: `cmd_c_${op}`, body: { op } }), { list, me: mini }).body.op).toBe(op);
    }
    expect(openCommand(buildCommand({ list, from: vm, to: mini.device, id: "cmd_3", body: { op: "task_spawn", task: "tsk_1" } }), { list, me: mini }).body.op).toBe("task_spawn");
    const answer = buildCommand({ list, from: phone, to: mini.device, id: "cmd_4", body: { op: "answer", answer: "prod" } });
    list.append(revokeEntry(list, deviceSigner(mac), phone.device, AT));
    expect(code(() => openCommand(answer, { list, me: mini }))).toBe("revoked_device");
    const stranger = createDevice("client");
    expect(code(() => openCommand({ ...ok, from: stranger.device }, { list, me: mini }))).toBe("unknown_device");
    expect(code(() => openCommand({ ...ok, id: "cmd_9" }, { list, me: mini }))).toBe("bad_signature");
    expect(code(() => openCommand(ok, { list, me: vm }))).toBe("wrong_recipient");
  });
});

describe("thread and subtask keys (BOS-204)", () => {
  test("thread ids pin the writer; k1 goes to every active client, the writer and the escrow, and to nobody else", () => {
    const list = activeList();
    const t = thread(list, mini, 0);
    expect(threadIdOf(t.thread)).toBe(t.thread.thread);
    expect(t.thread.thread).toMatch(/^thr_[a-z2-7]{26}$/);
    expect(t.grants.map((g) => g.to).sort()).toEqual([phone.device, mac.device, mini.device, account.account].sort());
    for (const reader of [phone, mac, mini]) {
      expect(openGrant(json(grantFor(t.grants, reader.device)), { list, reader })).toMatchObject({ scope: t.thread.thread, key: "k1", fromEpoch: 0, sealer: mini.device, commit: t.key.commit });
    }
    expect(openGrant(json(grantFor(t.grants, account.account)), { list, reader: account }).key).toBe("k1");
  });

  test("acceptance: a machine without the key cannot decrypt thread records", () => {
    const list = activeList();
    const t = thread(list, mini);
    expect(t.grants.find((g) => g.to === vm.device)).toBeUndefined();
    expect(code(() => openThreadRecord(t.records[0], { list, keyring: new Keyring(t.thread.thread) }))).toBe("missing_key");
    const forMac = json(grantFor(t.grants, mac.device));
    expect(code(() => openGrant(forMac, { list, reader: vm }))).toBe("wrong_recipient");
    expect(code(() => openGrant({ ...forMac, to: vm.device }, { list, reader: vm }))).toBe("bad_signature");
    // Guessing a key fails authentication.
    const guess = new Keyring(t.thread.thread);
    guess.add(newKey(t.thread.thread));
    expect(code(() => openRecord(t.records[0], recordContext(list, guess, mini.device)))).toBe("decrypt_failed");
  });

  test("review 2: a machine unrelated to the thread cannot install a key on it", () => {
    const list = activeList();
    const t = thread(list, mini, 1);
    const bogus = newKey(t.thread.thread);
    // vm signs a commitment claiming to be the writer: the thread id pins mini.
    const claimed = { ...bogus, account: account.account, commit: keyCommit(bogus.secret), authority: { writer: vm.device, tnonce: t.thread.nonce, ksig: b64u(new Uint8Array(64)) } } as CommittedKey;
    expect(code(() => openGrant(buildGrant(claimed, { id: mac.device, box: mac.box.publicKey }, vm, list), { list, reader: mac }))).toBe("bad_thread_id");
    expect(() => commitThreadKey(bogus, t.thread, vm)).toThrow(/writer/);
    // vm copies mini's real commitment but seals a different secret: the recipient sees it does not match.
    const forged = buildGrant({ ...t.key, secret: bogus.secret }, { id: mac.device, box: mac.box.publicKey }, vm, list);
    expect(code(() => openGrant(forged, { list, reader: mac }))).toBe("key_conflict");
    // vm forges mini's commitment signature for its own key.
    const fakeSig = buildGrant({ ...committedAccountKey(account.account, bogus), authority: t.key.authority! }, { id: mac.device, box: mac.box.publicKey }, vm, list);
    expect(code(() => openGrant(fakeSig, { list, reader: mac }))).toBe("bad_signature");
    // A client re-granting the real key is fine; re-granting anything else is not.
    expect(openGrant(buildGrant(t.key, { id: vm.device, box: vm.box.publicKey }, mac, list), { list, reader: vm }).commit).toBe(t.key.commit);
    // A writer that equivocates (two different k1) is caught by the keyring: the first commitment stays.
    const ring = ringOf(t.thread.thread, openGrant(grantFor(t.grants, mac.device), { list, reader: mac }));
    const second = grantThreadKey({ material: newKey(t.thread.thread), thread: t.thread, list, writer: mini });
    expect(code(() => ring.add(openGrant(grantFor(second.grants, mac.device), { list, reader: mac })))).toBe("key_conflict");
    expect(openThreadRecord(t.records[0], { list, keyring: ring }).supported).toBe(true);
  });

  test("review 2: account keys are committed in the device list; concurrent creators are ordered by it", () => {
    const list = activeList();
    expect(openGrant(buildGrant(committedAccountKey(account.account, ACCOUNT_KEY), { id: vm.device, box: vm.box.publicKey }, mac, list), { list, reader: vm }).key).toBe("k1");
    // Two clients prepare k2 at the same time; the list admits only the first entry.
    const a = accountKey({ list, author: mac, at: AT });
    const b = accountKey({ list, author: phone, at: AT });
    list.append(a.entry);
    expect(code(() => list.append(b.entry))).toBe("seq_conflict");
    expect(openGrant(grantFor(a.grants, vm.device), { list, reader: vm }).commit).toBe(keyCommit(a.material.secret));
    expect(code(() => openGrant(grantFor(b.grants, vm.device), { list, reader: vm }))).toBe("key_conflict");
    // A grant of an account key that no entry committed is refused; machines cannot create account keys.
    expect(code(() => openGrant(buildGrant(committedAccountKey(account.account, newKey(account.account, { key: "k3" })), { id: vm.device, box: vm.box.publicKey }, mac, list), { list, reader: vm }))).toBe("unknown_key");
    expect(code(() => accountKey({ list, author: mini, at: AT }))).toBe("not_client");
  });

  test("property: any single-field tampering of a grant is rejected", () => {
    const list = activeList();
    const t = thread(list, mini, 0);
    const g = json(grantFor(t.grants, mac.device)) as unknown as Record<string, unknown>;
    const r = rng(0x6a);
    for (let i = 0; i < 300; i++) expect(() => openGrant(mutate(g, r), { list, reader: mac })).toThrow(ProtocolError);
  });

  test("subtask: the target gets only the child key and becomes its authority; clients then read the child", () => {
    const list = activeList();
    const parent = thread(list, mini, 1);
    const sub = subtaskKey({ account: account.account, target: vm.device });
    expect(sub.material.secret).not.toEqual(parent.key.secret);
    // task_spawn carries `childKey` only to the target; it checks that the child is its own thread.
    const spawn = buildCommand({ list, from: mini, to: vm.device, id: "cmd_s", body: { op: "task_spawn", task: "tsk_1", childKey: sub.spawn } });
    const opened = openCommand(spawn, { list, me: vm });
    const { thread: child, material } = acceptChildKey(opened.body.childKey, { account: account.account, device: vm.device });
    expect(code(() => acceptChildKey(opened.body.childKey, { account: account.account, device: mini.device }))).toBe("bad_thread_id");
    // On accepting, the target commits and grants the child key: clients and the escrow, not the parent machine.
    const granted = grantThreadKey({ material, thread: child, list, writer: vm });
    expect(granted.grants.map((g) => g.to).sort()).toEqual([phone.device, mac.device, vm.device, account.account].sort());
    const r = buildRecord({ thread: child.thread, epoch: 0, seq: 1, prev: genesisHash(), body: body("c1"), threadKey: { id: "k1", key: material.secret }, writer: { deviceId: vm.device, signingSeed: vm.sign.seed } });
    const macRing = ringOf(child.thread, openGrant(grantFor(granted.grants, mac.device), { list, reader: mac }));
    expect(openThreadRecord(json(r.envelope), { list, keyring: macRing }).supported).toBe(true);
    // The parent machine cannot commit keys for the child; the target cannot read the parent.
    expect(() => commitThreadKey(newKey(child.thread), child, mini)).toThrow(/writer/);
    const misuse = new Keyring(parent.thread.thread);
    misuse.add({ ...material, scope: parent.thread.thread });
    expect(code(() => openRecord(parent.records[0], recordContext(list, misuse, mini.device)))).toBe("decrypt_failed");
  });

  test("rotation hooks: a new key starts at an epoch and supersedes the old one there", () => {
    const list = activeList();
    const t = thread(list, mini, 0);
    const ring = ringOf(t.thread.thread, t.key);
    const k2 = ring.rotate(3);
    expect(k2).toMatchObject({ key: "k2", fromEpoch: 3 });
    expect(ring.forRecord("k1", 2)).toEqual(t.key.secret);
    expect(ring.forRecord("k1", 3)).toBeUndefined();
    expect(ring.forRecord("k2", 2)).toBeUndefined();
    expect(ring.forRecord("k2", 4)).toEqual(k2.secret);
    expect(ring.frameKey(2)?.key).toBe("k1");
    expect(ring.frameKey(3)?.key).toBe("k2");
    expect(() => ring.rotate(3)).toThrow(ProtocolError);
    const old = buildRecord({ thread: t.thread.thread, epoch: 3, seq: 1, prev: genesisHash(), body: body("late"), threadKey: { id: "k1", key: t.key.secret }, writer: { deviceId: mini.device, signingSeed: mini.sign.seed } });
    expect(code(() => openThreadRecord(json(old.envelope), { list, keyring: ring }))).toBe("missing_key");
    const rotated = grantThreadKey({ material: k2, thread: t.thread, list, writer: mini });
    expect(openGrant(grantFor(rotated.grants, mac.device), { list, reader: mac })).toMatchObject({ key: "k2", fromEpoch: 3 });
  });
});

describe("review 1 / P1-1: revocation keeps escrow and history recoverable, anchored at an authenticated cutoff", () => {
  /** The phone sealed account k1 to the escrow; mini wrote a thread with 3 records. Then both are lost. */
  function setup() {
    const list = activeList();
    const escrowAccount = buildGrant(committedAccountKey(account.account, ACCOUNT_KEY), { id: account.account, box: account.rbox.publicKey }, phone, list);
    const t = thread(list, mini, 3);
    const cutoff = cutoffFor(ringOf(t.thread.thread, t.key), { epoch: 0, seq: 3, hash: t.prev });
    return { list, escrowAccount, t, cutoff };
  }
  const forge = (t: ReturnType<typeof thread>, seq: number, prev: Uint8Array, text: string, epoch = 0, key = t.key) =>
    json(buildRecord({ thread: t.thread.thread, epoch, seq, prev, body: body(text), threadKey: { id: key.key, key: key.secret }, writer: { deviceId: mini.device, signingSeed: mini.sign.seed } }).envelope);

  test("the cutoff commits to every kept key exactly", () => {
    const { t, cutoff } = setup();
    expect(cutoff).toEqual({ thread: t.thread.thread, epoch: 0, seq: 3, hash: b64u(t.prev), keys: [{ key: "k1", commit: t.key.commit, fromEpoch: 0 }] });
  });

  test("after revoking the grant author and the writer, the escrow still opens and the anchored history reads", () => {
    const { list, escrowAccount, t, cutoff } = setup();
    list.append(revokeEntry(list, accountSigner(account), phone.device, AT));
    list.append(revokeEntry(list, accountSigner(account), mini.device, AT, [cutoff]));
    expect(openGrant(escrowAccount, { list, reader: account }).secret).toEqual(ACCOUNT_KEY.secret);
    const k = openGrant(grantFor(t.grants, account.account), { list, reader: account });
    const ring = ringOf(t.thread.thread, k);
    expect(openThreadHistory(t.records, { list, keyring: ring }).map((o) => o.supported && o.body.item)).toEqual(["i1", "i2", "i3"]);
    // Any suffix that ends at the cutoff is anchored too.
    expect(openThreadHistory(t.records.slice(1), { list, keyring: ring })).toHaveLength(2);
    // A single record of a revoked writer is never judged on its own.
    expect(code(() => openThreadRecord(t.records[0], { list, keyring: ring }))).toBe("unanchored");
    const fresh = createDevice("client");
    list.append(addEntry(list, accountSigner(account), joinRequest(fresh, account.account), AT));
    expect(openGrant(buildGrant(k, { id: fresh.device, box: fresh.box.publicKey }, fresh, list), { list, reader: fresh }).commit).toBe(k.commit);
  });

  test("P1-1: a forged record below the cutoff (seq 2) after revocation is rejected", () => {
    const { list, t, cutoff } = setup();
    list.append(revokeEntry(list, deviceSigner(mac), mini.device, AT, [cutoff]));
    const ring = ringOf(t.thread.thread, openGrant(grantFor(t.grants, mac.device), { list, reader: mac }));
    // The thief re-signs seq 2 with other content, chained to the real seq 1.
    const forged2 = forge(t, 2, fromB64u(t.records[1]!.prev), "FORGED after revocation");
    expect(code(() => openThreadRecord(forged2, { list, keyring: ring }))).toBe("unanchored");
    // With the real seq 3 after it, the chain breaks; with a forged seq 3 too, the cutoff hash does not match.
    expect(code(() => openThreadHistory([t.records[0], forged2, t.records[2]], { list, keyring: ring }))).toBe("chain_break");
    const forgedHead = buildRecord({ thread: t.thread.thread, epoch: 0, seq: 2, prev: fromB64u(t.records[1]!.prev), body: body("FORGED"), threadKey: { id: "k1", key: t.key.secret }, writer: { deviceId: mini.device, signingSeed: mini.sign.seed } });
    const forged3 = forge(t, 3, forgedHead.hash, "FORGED 3");
    expect(code(() => openThreadHistory([t.records[0], json(forgedHead.envelope), forged3], { list, keyring: ring }))).toBe("fork");
    // A relay that withholds the cutoff record: the range does not reach the anchor.
    expect(code(() => openThreadHistory([t.records[0], forged2], { list, keyring: ring }))).toBe("unanchored");
    // Records past the cutoff, or in a later epoch, are refused.
    expect(code(() => openThreadHistory([...t.records, forge(t, 4, t.prev, "late")], { list, keyring: ring }))).toBe("unanchored");
    expect(code(() => openThreadHistory([...t.records, forge(t, 1, t.prev, "e1", 1)], { list, keyring: ring }))).toBe("unanchored");
    expect(code(() => openThreadHistory([t.records[0], t.records[2]], { list, keyring: ring }))).toBe("chain_break");
  });

  test("P1-1: a re-committed k1 from the revoked writer is rejected by a fresh client and by the escrow reader", () => {
    const { list, t, cutoff } = setup();
    // Before the revocation reaches the list, the thief prepares another k1 for the same thread, signed and sealed by
    // the (soon revoked) mini, for a fresh client and for the escrow.
    const fresh = createDevice("client");
    list.append(addEntry(list, deviceSigner(mac), joinRequest(fresh, account.account), AT));
    const evil = grantThreadKey({ material: newKey(t.thread.thread), thread: t.thread, list, writer: mini });
    list.append(revokeEntry(list, deviceSigner(mac), mini.device, AT, [cutoff]));
    expect(code(() => openGrant(grantFor(evil.grants, fresh.device), { list, reader: fresh }))).toBe("revoked_device");
    expect(code(() => openGrant(grantFor(evil.grants, account.account), { list, reader: account }))).toBe("revoked_device");
    // Same id and secret but another start epoch is refused too; the real k1 still opens.
    const shifted = commitThreadKey({ ...t.key, fromEpoch: 1 }, t.thread, mini);
    expect(code(() => openGrant(buildGrant(shifted, { id: fresh.device, box: fresh.box.publicKey }, mac, list), { list, reader: fresh }))).toBe("revoked_device");
    expect(openGrant(grantFor(t.grants, account.account), { list, reader: account }).commit).toBe(t.key.commit);
  });

  test("a revoked writer's other threads, later keys, or a missing cutoff are refused", () => {
    const { list, t, cutoff } = setup();
    const otherThread = thread(list, mini, 1); // not in the cutoff
    list.append(revokeEntry(list, deviceSigner(mac), mini.device, AT, [cutoff]));
    const k2 = grantThreadKey({ material: newKey(t.thread.thread, { key: "k2", fromEpoch: 1 }), thread: t.thread, list: activeList(), writer: mini });
    expect(code(() => openGrant(grantFor(k2.grants, mac.device), { list, reader: mac }))).toBe("revoked_device");
    expect(code(() => openGrant(grantFor(otherThread.grants, mac.device), { list, reader: mac }))).toBe("revoked_device");
    const l2 = activeList();
    const t2 = thread(l2, mini, 1);
    l2.append(revokeEntry(l2, deviceSigner(mac), mini.device, AT));
    expect(code(() => openGrant(grantFor(t2.grants, mac.device), { list: l2, reader: mac }))).toBe("revoked_device");
    expect(code(() => openThreadHistory(t2.records, { list: l2, keyring: ringOf(t2.thread.thread, t2.key) }))).toBe("revoked_device");
  });
});

describe("P2-4 / P2-5: signed frames and closed sealed bodies", () => {
  test("frames are signed: only the writer streams, only clients type as themselves", async () => {
    const list = activeList();
    // A subtask: the parent (mini) knows the child key, the target (vm) writes the child.
    const sub = subtaskKey({ account: account.account, target: vm.device });
    const child = acceptChildKey(json(sub.spawn), { account: account.account, device: vm.device });
    const granted = grantThreadKey({ material: child.material, thread: child.thread, list, writer: vm });
    const keyring = ringOf(child.thread.thread, openGrant(grantFor(granted.grants, mac.device), { list, reader: mac }));
    const sender = new FrameSender(() => AT);
    const frame = (author: DeviceIdentity, body: FramePayload, key = child.material) => sender.build({
      thread: child.thread.thread, body, key: { id: key.key, key: key.secret },
      author: { deviceId: author.device, signingSeed: author.sign.seed },
    });
    const accepted: number[] = [];
    const open = (envelope: unknown, appliedEpoch = 0, appliedKey = "k1", ring = keyring) => openThreadFrame(envelope, {
      list, keyring: ring, appliedEpoch, appliedKey, now: () => AT, acceptFrame: ({ n }) => { accepted.push(n); return "accepted"; },
    });
    const denied = (envelope: unknown, code: string) => expect(open(envelope)).rejects.toMatchObject({ code });
    expect((await open(frame(vm, { kind: "delta", text: "hi" }))).body.text).toBe("hi");
    await denied(frame(mini, { kind: "delta" }), "wrong_writer");
    await denied(frame(mac, { kind: "heartbeat" }), "wrong_writer");
    expect((await open(frame(mac, { kind: "typing", device: mac.device }))).body.kind).toBe("typing");
    await denied(frame(mac, { kind: "typing", device: phone.device }), "wrong_author");
    await denied(frame(mac, { kind: "typing" }), "wrong_author");
    await denied(frame(mini, { kind: "typing", device: mini.device }), "not_client");
    await denied(frame(createDevice("machine"), { kind: "delta" }), "unknown_device");

    const signed = frame(vm, { kind: "delta" });
    await denied({ ...signed, author: mini.device }, "bad_signature");
    const { sig: _s, ...unsigned } = signed;
    await denied(unsigned, "invalid");
    expect(accepted).toEqual([0, 1]);

    const k2 = keyring.rotate(1);
    expect((await open(signed)).envelope.key).toBe("k1");
    const rotated = frame(vm, { kind: "delta" }, k2);
    await denied(rotated, "missing_key");
    await expect(open(signed, 1, "k2")).rejects.toMatchObject({ code: "missing_key" });
    // A restart that has only fetched k1 cannot match the already applied k2 snapshot.
    const oldKeys = ringOf(child.thread.thread, granted.key);
    await expect(open(signed, 1, "k2", oldKeys)).rejects.toMatchObject({ code: "missing_key" });
    expect((await open(rotated, 1, "k2")).envelope.key).toBe("k2");
    list.append(revokeEntry(list, deviceSigner(mac), vm.device, AT));
    await expect(open(rotated, 1, "k2")).rejects.toMatchObject({ code: "revoked_device" });
  });

  test("signed timestamps and boot counters are required and checked before the replay state can advance", async () => {
    const list = activeList();
    const { thread: descriptor, key } = threadKey({ list, writer: mini });
    const thread = descriptor.thread;
    const keyring = ringOf(thread, key);
    const boot = b64u(new Uint8Array(16));
    const acceptFrame = testFrameReplayStore();
    let now = AT;
    const open = (raw: unknown) => openThreadFrame(raw, {
      list, keyring, appliedEpoch: 0, appliedKey: key.key, now: () => now, acceptFrame,
    });
    const make = (fields: Record<string, unknown>) => buildFrame({
      thread, body: { kind: "heartbeat", ...fields } as FrameBody,
      author: { deviceId: mini.device, signingSeed: mini.sign.seed }, key: { id: key.key, key: key.secret },
    });
    const frame = (n: number, at: number, bootId = boot) => make({ at, fctr: { boot: bootId, n } });
    for (const bad of [{}, { at: AT, fctr: { boot: "not-valid", n: 2 } }, { at: 0.5, fctr: { boot, n: 2 } },
      { at: AT, fctr: { boot, n: Number.MAX_SAFE_INTEGER + 1 } }, { at: AT, fctr: { boot, n: -1 } },
      { at: AT, fctr: { boot, n: 2, extra: true } }]) {
      await expect(open(make(bad))).rejects.toMatchObject({ code: "invalid" });
    }
    await expect(open(frame(100, AT + FRAME_FUTURE_MS + 1))).rejects.toMatchObject({ code: "stale_frame" });
    await expect(open(frame(100, AT - FRAME_FRESHNESS_MS - 1))).rejects.toMatchObject({ code: "stale_frame" });
    const future = frame(1, AT + FRAME_FUTURE_MS);
    await open(future);
    now = AT + FRAME_FUTURE_MS + FRAME_FRESHNESS_MS;
    await expect(open(future)).rejects.toMatchObject({ code: "replay" });
    await expect(open(frame(0, now))).rejects.toMatchObject({ code: "replay" });
    await open(frame(2, now - FRAME_FRESHNESS_MS));
    const otherBoot = b64u(new Uint8Array(16).fill(1));
    await open(frame(0, now, otherBoot));
    now++;
    await expect(open(future)).rejects.toMatchObject({ code: "stale_frame" });
    now = AT;
    await expect(open(future)).rejects.toMatchObject({ code: "stale_frame" });
  });

  test("a sender signs nondecreasing timestamps within each boot across a wall clock rollback", async () => {
    const list = activeList();
    const { thread, key } = threadKey({ list, writer: mini });
    const acceptFrame = testFrameReplayStore();
    let wall = AT;
    const sender = new FrameSender(() => wall);
    const send = (source: FrameSender) => source.build({
      thread: thread.thread, body: { kind: "heartbeat" }, key: { id: key.key, key: key.secret },
      author: { deviceId: mini.device, signingSeed: mini.sign.seed },
    });
    const open = (frame: unknown) => openThreadFrame(frame, {
      list, keyring: ringOf(thread.thread, key), appliedEpoch: 0, appliedKey: key.key, now: () => AT, acceptFrame,
    });
    const { body: first } = await open(send(sender));
    wall--;
    const { body: rolledBack } = await open(send(sender));
    expect(rolledBack).toMatchObject({ at: AT, fctr: { boot: first.fctr.boot, n: 1 } });
    const { body: restarted } = await open(send(new FrameSender(() => wall)));
    expect(restarted).toMatchObject({ at: wall, fctr: { n: 0 } });
    expect(restarted.fctr.boot).not.toBe(first.fctr.boot);
    wall = AT + 1;
    const { body: advanced } = await open(send(sender));
    expect(advanced).toMatchObject({ at: wall, fctr: { boot: first.fctr.boot, n: 2 } });
  });

  test("P2-5: sealed grant bodies and childKey are closed", () => {
    const list = activeList();
    const t = thread(list, mini, 0);
    // A grant whose sealed body carries an extra field, otherwise valid and correctly signed.
    const header = without(grantFor(t.grants, mac.device), "ct", "sig");
    const ct = sealBox(mac.box.publicKey, canonicalBytes({ account: account.account, scope: t.thread.thread, key: "k1", secret: b64u(t.key.secret), ckpt: list.checkpoint(), note: "x" }));
    const extra = { ...header, ct: b64u(ct), sig: b64u(sign(mini.sign.seed, header, ct)) };
    expect(code(() => openGrant(extra, { list, reader: mac }))).toBe("invalid");
    const sub = subtaskKey({ account: account.account, target: vm.device });
    expect(code(() => acceptChildKey({ ...json(sub.spawn), parentKey: "x" }, { account: account.account, device: vm.device }))).toBe("invalid");
    expect(code(() => acceptChildKey({ thread: sub.spawn.thread, nonce: sub.spawn.nonce, key: "k1" }, { account: account.account, device: vm.device }))).toBe("invalid");
  });
});

describe("discovery and reachability", () => {
  test("only a machine's signed and encrypted literal true advertises checkout refusal details", () => {
    const list = activeList();
    const accountKeys = ringOf(account.account, ACCOUNT_KEY);
    const open = (author: DeviceIdentity, value?: unknown) => {
      const envelope = buildDiscovery({ account: account.account, author, seq: 1, accountKey: ACCOUNT_KEY,
        inventory: { name: "fixture", at: AT, ...(value === undefined ? {} : { prCheckoutRefusalDetails: value as true }) } });
      expect(envelope).not.toHaveProperty("prCheckoutRefusalDetails");
      return openDiscovery(envelope, { list, accountKeys }).inventory.prCheckoutRefusalDetails;
    };
    expect(open(mini, true)).toBe(true);
    expect(open(mini)).toBeUndefined();
    expect(open(mini, false)).toBeUndefined();
    expect(open(mini, "true")).toBeUndefined();
    expect(open(mac, true)).toBeUndefined();
  });

  test("only a machine's signed and encrypted literal true advertises task orchestration V1", () => {
    const list = activeList();
    const ring = ringOf(account.account, ACCOUNT_KEY);
    const open = (author: DeviceIdentity, capability: unknown) => {
      const envelope = buildDiscovery({ account: account.account, author, seq: 1, accountKey: ACCOUNT_KEY,
        inventory: { name: "fixture", at: AT, taskOrchestrationV1: capability as true } });
      expect(envelope).not.toHaveProperty("taskOrchestrationV1");
      return openDiscovery(envelope, { list, accountKeys: ring }).inventory.taskOrchestrationV1;
    };
    expect(open(mini, true)).toBe(true);
    expect(open(mini, "true")).toBeUndefined();
    expect(open(mac, true)).toBeUndefined();
  });

  test("only a machine advertises its switch for development ports and the reset of a peer's task rule", () => {
    const list = activeList();
    const ring = ringOf(account.account, ACCOUNT_KEY);
    const open = (author: DeviceIdentity, developmentPorts: unknown, taskPolicyPeerReset: unknown = true) => {
      const envelope = buildDiscovery({ account: account.account, author, seq: 1, accountKey: ACCOUNT_KEY,
        inventory: { name: "fixture", at: AT, developmentPorts: developmentPorts as { enabled: boolean }, taskPolicyPeerReset: taskPolicyPeerReset as true } });
      const { inventory } = openDiscovery(envelope, { list, accountKeys: ring });
      return [inventory.developmentPorts, inventory.taskPolicyPeerReset];
    };
    expect(open(mini, { enabled: false })).toEqual([{ enabled: false }, true]);
    expect(open(mini, { enabled: true, locked: true })).toEqual([{ enabled: true, locked: true }, true]);
    expect(open(mini, { enabled: "yes" }, 1)).toEqual([undefined, undefined]);
    expect(open(mac, { enabled: true })).toEqual([undefined, undefined]);
  });

  test("only a machine says what it does with its own tasks, in a known word", () => {
    const list = activeList();
    const ring = ringOf(account.account, ACCOUNT_KEY);
    const open = (author: DeviceIdentity, ownTaskDecision: unknown) => {
      const envelope = buildDiscovery({ account: account.account, author, seq: 1, accountKey: ACCOUNT_KEY,
        inventory: { name: "fixture", at: AT, ownTaskDecision: ownTaskDecision as "ask" } });
      return openDiscovery(envelope, { list, accountKeys: ring }).inventory.ownTaskDecision;
    };
    expect([open(mini, "accept"), open(mini, "ask"), open(mini, "maybe"), open(mac, "ask")]).toEqual(["accept", "ask", undefined, undefined]);
  });

  test("attaching a worktree is advertised only as a literal true beside worktree creation", () => {
    const list = activeList();
    const ring = ringOf(account.account, ACCOUNT_KEY);
    const open = (capability: unknown, worktrees: unknown) => {
      const envelope = buildDiscovery({ account: account.account, author: mini, seq: 1, accountKey: ACCOUNT_KEY,
        inventory: { name: "fixture", at: AT, ...(worktrees === undefined ? {} : { worktreeWorkspace: worktrees }),
          ...(capability === undefined ? {} : { workspaceAttach: capability as true }) } });
      expect(envelope).not.toHaveProperty("workspaceAttach");
      return openDiscovery(envelope, { list, accountKeys: ring }).inventory.workspaceAttach;
    };
    expect(open(true, true)).toBe(true);
    for (const [capability, worktrees] of [[true, undefined], [true, false], [true, "true"], ["true", true], [1, true], [false, true], [undefined, true]]) {
      expect(open(capability, worktrees)).toBeUndefined();
    }
  });

  test("only a machine's signed and encrypted literal true advertises user task retry", () => {
    const list = activeList();
    const ring = ringOf(account.account, ACCOUNT_KEY);
    const open = (author: DeviceIdentity, capability: unknown) => {
      const envelope = buildDiscovery({ account: account.account, author, seq: 1, accountKey: ACCOUNT_KEY,
        inventory: { name: "fixture", at: AT, taskUserRetry: capability as true } });
      expect(envelope).not.toHaveProperty("taskUserRetry");
      return openDiscovery(envelope, { list, accountKeys: ring }).inventory.taskUserRetry;
    };
    expect(open(mini, true)).toBe(true);
    expect(open(mini, "true")).toBeUndefined();
    expect(open(mini, 1)).toBeUndefined();
    expect(open(mac, true)).toBeUndefined();
  });

  test("only a machine's signed and encrypted literal true advertises sendNotAfter", () => {
    const list = activeList();
    const ring = ringOf(account.account, ACCOUNT_KEY);
    const open = (author: DeviceIdentity, capability: unknown) => {
      const envelope = buildDiscovery({ account: account.account, author, seq: 1, accountKey: ACCOUNT_KEY,
        inventory: { name: "fixture", at: AT, sendNotAfter: capability as true } });
      expect(envelope).not.toHaveProperty("sendNotAfter");
      return openDiscovery(envelope, { list, accountKeys: ring }).inventory.sendNotAfter;
    };
    expect(open(mini, true)).toBe(true);
    expect(open(mini, false)).toBeUndefined();
    expect(open(mini, "true")).toBeUndefined();
    expect(open(mac, true)).toBeUndefined();
  });

  test("encrypted inventory: verified, decrypted under a committed account key, never rolled back", () => {
    const list = activeList();
    const ring = ringOf(account.account, ACCOUNT_KEY);
    const inv = { name: "Mac mini", at: AT, runtimes: [{ id: "claude", version: "2.1", loggedIn: true }] };
    const d1 = buildDiscovery({ account: account.account, author: mini, seq: 1, accountKey: ACCOUNT_KEY, inventory: inv });
    const d2 = buildDiscovery({ account: account.account, author: mini, seq: 2, accountKey: ACCOUNT_KEY, inventory: { ...inv, at: AT + 1 } });
    expect(openDiscovery(json(d1), { list, accountKeys: ring }).inventory).toEqual(inv);
    expect(openDiscovery(json(d2), { list, accountKeys: ring, lastSeq: 1 }).envelope.seq).toBe(2);
    expect(code(() => openDiscovery(json(d1), { list, accountKeys: ring, lastSeq: 2 }))).toBe("rollback");
    expect(code(() => openDiscovery({ ...d1, seq: 5 }, { list, accountKeys: ring }))).toBe("bad_signature");
    expect(code(() => openDiscovery(json(d1), { list, accountKeys: new Keyring(account.account) }))).toBe("missing_key");
    const rogue = newKey(account.account, { key: "k2" });
    expect(code(() => openDiscovery(buildDiscovery({ account: account.account, author: mini, seq: 3, accountKey: rogue, inventory: inv }), { list, accountKeys: ringOf(account.account, rogue) }))).toBe("unknown_key");
    const outsider = createDevice("machine");
    expect(code(() => openDiscovery(buildDiscovery({ account: account.account, author: outsider, seq: 1, accountKey: ACCOUNT_KEY, inventory: inv }), { list, accountKeys: ring }))).toBe("unknown_device");
    list.append(revokeEntry(list, deviceSigner(mac), mini.device, AT));
    expect(code(() => openDiscovery(json(d2), { list, accountKeys: ring }))).toBe("revoked_device");
  });

  test("billing inventory belongs to active machines and drops ambiguous fields independently", () => {
    const list = activeList();
    const accountKeys = ringOf(account.account, ACCOUNT_KEY);
    const unrelated = { name: 'Fixture "runtimeBilling"', at: AT, projects: [{ id: "prj_fixture", runtimeBilling: { v: 2 } }] };
    const claude = { mode: "subscription", revision: 0, apiKeyAvailable: false } as const;
    const codex = { mode: "api_key", revision: 4, apiKeyAvailable: true } as const;
    const inventory = { ...unrelated, runtimeBilling: { v: 1 as const, claude, codex } };
    const machine = buildDiscovery({ account: account.account, author: mini, seq: 1, accountKey: ACCOUNT_KEY, inventory });
    const client = buildDiscovery({ account: account.account, author: mac, seq: 1, accountKey: ACCOUNT_KEY, inventory });
    expect(openDiscovery(machine, { list, accountKeys }).inventory).toEqual(inventory);
    expect(openDiscovery(client, { list, accountKeys }).inventory).toEqual(unrelated);

    const openRaw = (members: string) => {
      const text = `${JSON.stringify(unrelated).slice(0, -1)}, ${members} }`;
      const nonce = randomBytes(24);
      const header = { ...without(machine, "ct", "sig"), nonce: b64u(nonce) };
      const ct = xchacha20poly1305Seal(ACCOUNT_KEY.secret, nonce, new TextEncoder().encode(text), canonicalBytes(header));
      const envelope = { ...header, ct: b64u(ct), sig: b64u(sign(mini.sign.seed, header, ct)) };
      return openDiscovery(envelope, { list, accountKeys }).inventory;
    };
    const claudeJson = JSON.stringify(claude);
    const codexJson = JSON.stringify(codex);
    expect(openRaw(`"runtimeBilling": { "v": 1, "futureRuntime": { "claude": { "mode": "api_key" } }, "cl\\u0061ude": ${claudeJson}, "codex": ${codexJson} }`)).toEqual(inventory);
    expect(openRaw(`"runtimeBilling": { "v": 2, "\\u0076": 1, "claude": ${claudeJson} }`)).toEqual(unrelated);
    expect(openRaw(`"runtimeBilling": null, "runtime\\u0042illing": { "v": 1, "claude": ${claudeJson} }`)).toEqual(unrelated);
    expect(openRaw(`"runtimeBilling": { "v": 1, "claude": null, "cl\\u0061ude": ${claudeJson}, "codex": ${codexJson} }`)).toEqual({ ...unrelated, runtimeBilling: { v: 1, codex } });
    expect(openRaw(`"runtimeBilling": { "v": 1, "claude": ${claudeJson}, "codex": { "revisi\\u006fn": 0, ${codexJson.slice(1)} }`)).toEqual({ ...unrelated, runtimeBilling: { v: 1, claude } });
    list.append(revokeEntry(list, deviceSigner(mac), mini.device, AT));
    expect(code(() => openDiscovery(machine, { list, accountKeys }))).toBe("revoked_device");
  });

  test("reachability is tracked per direction", () => {
    const r = new Reachability();
    r.presence(mini.device, true, 10);
    r.inbound(mini.device, 20);
    r.outbound(mini.device, 15);
    r.inbound(mini.device, 5);
    expect(r.status(mini.device)).toEqual({ online: true, lastSeen: 10, lastInbound: 20, lastOutbound: 15 });
    expect(r.status(vm.device)).toEqual({ online: null, lastSeen: null, lastInbound: null, lastOutbound: null });
  });
});

describe("acceptance: restore from the recovery code on a fresh device (BOS-201)", () => {
  test("phone and writer lost; a fresh client restores the account, revokes both and reads the old thread", () => {
    const { recoveryCode, keys } = createAccount();
    const phone1 = createDevice("client");
    const mini1 = createDevice("machine");
    const relayList: unknown[] = [];
    const relayGrants: GrantEnvelope[] = [];
    let l = new DeviceList(keys.account);
    const publish = (e: unknown) => { l.append(json(e)); relayList.push(json(e)); };
    publish(genesisEntry(keys, joinRequest(phone1, keys.account), AT));
    const acct = accountKey({ list: l, author: phone1, at: AT + 1 });
    publish(acct.entry);
    publish(addEntry(l, deviceSigner(phone1), joinRequest(mini1, keys.account), AT + 2));
    relayGrants.push(json(grantFor(acct.grants, keys.account))); // sealed by the phone, before the mini existed
    const t = thread(l, mini1, 2);
    relayGrants.push(...json(t.grants));

    const restored = restoreAccount(recoveryCode.toLowerCase());
    const fresh = createDevice("client");
    l = DeviceList.verify(relayList, { account: restored.account });
    publish(addEntry(l, accountSigner(restored), joinRequest(fresh, restored.account), AT + 3));
    // The fresh client checks the thread history it can see, then revokes the lost phone and the lost writer with that cutoff.
    publish(revokeEntry(l, deviceSigner(fresh), phone1.device, AT + 4));
    publish(revokeEntry(l, deviceSigner(fresh), mini1.device, AT + 5, [cutoffFor(ringOf(t.thread.thread, t.key), { epoch: 0, seq: 2, hash: t.prev })]));
    const seen = DeviceList.verify(relayList, { account: keys.account });
    expect(seen.approver(fresh.device).device).toBe(fresh.device);
    expect(seen.isActive(phone1.device) || seen.isActive(mini1.device)).toBe(false);

    const escrowed = relayGrants.filter((g) => g.to === restored.account);
    expect(escrowed).toHaveLength(2);
    const keysBack = escrowed.map((g) => openGrant(g, { list: seen, reader: restored }));
    const accountRing = ringOf(restored.account, keysBack.find((k) => k.scope === restored.account)!);
    expect(accountRing.get("k1")?.secret).toEqual(acct.material.secret);
    const tk = keysBack.find((k) => k.scope === t.thread.thread)!;
    const ring = ringOf(t.thread.thread, openGrant(json(buildGrant(tk, { id: fresh.device, box: fresh.box.publicKey }, fresh, seen)), { list: seen, reader: fresh }));
    const opened = openThreadHistory(t.records, { list: seen, keyring: ring }).map((o) => o.supported && o.body.data.text);
    expect(opened).toEqual(["secret i1", "secret i2"]);
    expect(code(() => DeviceList.verify(relayList, { account: createAccount().keys.account }))).toBe("wrong_account");
  });
});
