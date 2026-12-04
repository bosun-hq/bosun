import { expect, spyOn, test } from "bun:test";
import { ClientIdentity, type FetchDeviceList } from "../../apps/client/src/identity/index.ts";
import { createFakeClientIdentity, fakeIdentityStores } from "../../apps/client/src/identity/fake.ts";
import {
  addEntry, buildCommand, createAccount, createDevice, DeviceList, deviceSigner, joinRequest,
  openCommand, revokeEntry, threadKey,
} from "@bosun/identity";
import { b64u, buildRecord, FrameSender, genesisHash } from "@bosun/protocol";

test("development join pins the account and creates and loads keys through the secure store", async () => {
  const stores = fakeIdentityStores();
  const writes: string[] = [];
  const set = stores.secureStore.set;
  stores.secureStore.set = async (slot, value) => {
    writes.push(slot);
    await set(slot, value);
  };
  const { keys } = createAccount();
  const options = { ...stores, devJoin: { enabled: true, account: keys.account } };
  const [client, simultaneous] = await Promise.all([ClientIdentity.load(options), ClientIdentity.load(options)]);
  expect(simultaneous).toBe(client);
  const proof = client.devJoinRequest();
  expect(proof).toMatchObject({ device: client.deviceId, role: "client" });
  expect(writes).toEqual(["device-encryption-key", "device-signing-key"]);
  const storedBefore = await stores.localStore.getSetting(null, "device-identity-v0");
  for (const slot of ["device-encryption-key", "device-signing-key"] as const) {
    expect(storedBefore).not.toContain(await stores.secureStore.get(slot));
  }

  const reopened = await ClientIdentity.load(stores);
  expect(reopened.account).toBe(keys.account);
  expect(() => reopened.devJoinRequest()).toThrow(expect.objectContaining({ code: "dev_join_disabled" }));
  expect((await ClientIdentity.load(options)).devJoinRequest()).toEqual(proof);
  expect(writes).toHaveLength(2);
  await expect(ClientIdentity.load({ ...stores, devJoin: { enabled: true, account: createAccount().keys.account } }))
    .rejects.toMatchObject({ code: "wrong_account" });
});

test("development join requires opt-in and refuses a production runtime before creating keys", async () => {
  const stores = fakeIdentityStores();
  const { keys } = createAccount();
  await expect(ClientIdentity.load({ ...stores, devJoin: { enabled: false, account: keys.account } }))
    .rejects.toMatchObject({ code: "dev_join_disabled" });
  const previous = process.env.NODE_ENV;
  try {
    process.env.NODE_ENV = "production";
    await expect(ClientIdentity.load({ ...stores, devJoin: { enabled: true, account: keys.account } }))
      .rejects.toMatchObject({ code: "dev_join_disabled" });
  } finally {
    if (previous === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previous;
  }
  expect(await stores.secureStore.get("device-signing-key")).toBeNull();
  expect(await stores.secureStore.get("device-encryption-key")).toBeNull();
});

test("an interrupted first write is retryable and a pinned identity cannot silently replace lost keys", async () => {
  const stores = fakeIdentityStores();
  const set = stores.secureStore.set;
  stores.secureStore.set = async (slot, value) => {
    if (slot === "device-signing-key") throw new Error("credential store locked");
    await set(slot, value);
  };
  const options = { ...stores, devJoin: { enabled: true, account: createAccount().keys.account } };
  await expect(ClientIdentity.load(options)).rejects.toThrow("credential store locked");
  const box = await stores.secureStore.get("device-encryption-key");
  expect(box).not.toBeNull();

  stores.secureStore.set = set;
  await ClientIdentity.load(options);
  expect(await stores.secureStore.get("device-encryption-key")).toBe(box);
  const get = stores.secureStore.get;
  stores.secureStore.get = (slot) => slot === "device-encryption-key" ? Promise.resolve(null) : get(slot);
  await expect(ClientIdentity.load(stores)).rejects.toMatchObject({ code: "missing_device_key" });
});

test("list sync verifies and durably advances the checkpoint used to seal a signed command", async () => {
  const { client, inviter, machine, list, fetch, stores } = await createFakeClientIdentity();
  const checkpoint = client.checkpoint();
  expect(checkpoint).toEqual(list.checkpoint());
  const reloaded = await ClientIdentity.load(stores);
  expect(reloaded.checkpoint()).toEqual(checkpoint);
  expect(reloaded.status).toBe("list_behind");
  const entry = addEntry(list, deviceSigner(inviter), joinRequest(createDevice("machine"), client.account), 4);
  list.append(entry);
  await reloaded.syncDeviceList(async (account, after) => {
    expect(account).toBe(client.account);
    expect(after).toBe(checkpoint!.seq - 1);
    return fetch(account, after);
  });
  const signed = reloaded.signCommand(machine.device, "approve-1", { op: "approve", ckpt: "overridden" });
  expect(openCommand(signed, { list, me: machine }).body.ckpt).toEqual(list.checkpoint());

  const revocation = revokeEntry(list, deviceSigner(inviter), client.deviceId, 5);
  list.append(revocation);
  await expect(reloaded.applyDeviceEntry(revocation)).rejects.toMatchObject({ code: "revoked_device" });
  expect(reloaded.status).toBe("list_behind");
  expect((await ClientIdentity.load(stores)).checkpoint()).toEqual(list.checkpoint());
});

test("rollback and a forged relay head pause without freezing; a signed fork survives restart", async () => {
  const { client, inviter, machine, list, fetch, stores } = await createFakeClientIdentity();
  const before = client.checkpoint();
  const truncate = DeviceList.verify(list.entriesAfter(0).slice(0, 2), { account: client.account });
  await expect(client.syncDeviceList(async () => ({ entries: [], head: truncate.checkpoint() })))
    .rejects.toMatchObject({ code: "rollback" });
  await expect(client.syncDeviceList(async () => ({
    entries: [],
    head: { seq: before!.seq, hash: b64u(new Uint8Array(32)) },
  }))).rejects.toMatchObject({ code: "fork" });
  expect(client.status).toBe("list_behind");
  expect(client.checkpoint()).toEqual(before);
  await client.syncDeviceList(fetch);

  const conflict = addEntry(truncate, deviceSigner(inviter), joinRequest(createDevice("client"), client.account), 3);
  await expect(client.applyDeviceEntry({ ...conflict, sig: b64u(new Uint8Array(64)) }))
    .rejects.toMatchObject({ code: "seq_conflict" });
  expect(client.status).toBe("list_behind");
  truncate.append(conflict);
  await expect(client.syncDeviceList(async () => ({ entries: [conflict], head: truncate.checkpoint() })))
    .rejects.toMatchObject({ code: "fork" });

  const reloaded = await ClientIdentity.load(stores);
  expect(reloaded.status).toBe("fork");
  expect(reloaded.checkpoint()).toEqual(before);
  expect(() => reloaded.signCommand(machine.device, "approve-2", { op: "approve" })).toThrow(
    expect.objectContaining({ code: "fork" }),
  );
  await expect(reloaded.syncDeviceList(fetch)).rejects.toMatchObject({ code: "fork" });
});

test("a failed checkpoint commit keeps signing paused and the last saved checkpoint visible", async () => {
  const { client, inviter, machine, list, fetch, stores } = await createFakeClientIdentity();
  const before = client.checkpoint();
  const next = addEntry(list, deviceSigner(inviter), joinRequest(createDevice("machine"), client.account), 4);
  list.append(next);
  const set = stores.localStore.setSetting;
  stores.localStore.setSetting = async () => { throw new Error("disk unavailable"); };
  await expect(client.applyDeviceEntry(next)).rejects.toThrow("disk unavailable");
  expect(client.status).toBe("list_behind");
  expect(client.checkpoint()).toEqual(before);
  expect(() => client.signCommand(machine.device, "approve-3", { op: "approve" }))
    .toThrow(expect.objectContaining({ code: "list_behind" }));

  stores.localStore.setSetting = set;
  await client.syncDeviceList(fetch);
  expect(client.status).toBe("ready");
  expect((await ClientIdentity.load(stores)).checkpoint()).toEqual(list.checkpoint());
});

test("an authenticated ahead checkpoint pauses the peer message until the missing signed entries arrive", async () => {
  const { client, inviter, machine, list, fetch } = await createFakeClientIdentity();
  list.append(addEntry(list, deviceSigner(inviter), joinRequest(createDevice("client"), client.account), 4));
  const result = buildCommand({
    list, from: machine, to: client.deviceId, id: "result-1", body: { op: "command_result" },
  });
  await expect(client.openCommand(result)).rejects.toMatchObject({ code: "list_behind" });
  expect(client.status).toBe("list_behind");
  await client.syncDeviceList(fetch);
  expect((await client.openCommand(result)).body.ckpt).toEqual(list.checkpoint());
});

test("an unreachable peer checkpoint gets one sync and cannot pause the client across restart", async () => {
  const { client, machine, list, fetch, stores } = await createFakeClientIdentity();
  const claimed = DeviceList.verify(list.entries, { account: client.account });
  const unreachable = { ...list.checkpoint(), seq: 999 };
  claimed.checkpoint = () => unreachable;
  const result = buildCommand({
    list: claimed, from: machine, to: client.deviceId, id: "unreachable-result", body: { op: "command_result" },
  });
  const stored = await stores.localStore.getSetting(null, "device-identity-v0");
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    await expect(client.openCommand(result)).rejects.toMatchObject({ code: "list_behind" });
    expect(client.status).toBe("list_behind");
    expect(await stores.localStore.getSetting(null, "device-identity-v0")).toBe(stored);
    await client.syncDeviceList(fetch);
    await expect(client.openCommand(result)).rejects.toMatchObject({ code: "list_behind" });
    expect(client.status).toBe("ready");
    expect(warn.mock.calls).toEqual([["Bosun device list sync did not reach a peer checkpoint"]]);
  } finally {
    warn.mockRestore();
  }

  // A snapshot from the old implementation can contain an unreachable required checkpoint.
  await stores.localStore.setSetting(null, "device-identity-v0",
    JSON.stringify({ ...JSON.parse(String(stored)), required: unreachable }));
  const restarted = await ClientIdentity.load(stores);
  await restarted.syncDeviceList(fetch);
  expect(restarted.status).toBe("ready");
  expect(restarted.checkpoint()).toEqual(list.checkpoint());
  expect(restarted.signCommand(machine.device, "approve-after-restart", { op: "approve" }).from).toBe(client.deviceId);
  expect(await stores.localStore.getSetting(null, "device-identity-v0")).toBe(stored);
});

test("a signed peer checkpoint freezes the list even with no conflicting relay entry", async () => {
  const { client, inviter, machine, list, stores } = await createFakeClientIdentity();
  const branch = DeviceList.verify(list.entries, { account: client.account });
  branch.append(addEntry(branch, deviceSigner(inviter), joinRequest(createDevice("client"), client.account), 4));
  const result = buildCommand({
    list: branch, from: machine, to: client.deviceId, id: "forked-result", body: { op: "command_result" },
  });
  const otherEntry = addEntry(list, deviceSigner(inviter), joinRequest(createDevice("client"), client.account), 4);
  await client.applyDeviceEntry(otherEntry);
  await expect(client.openCommand(result)).rejects.toMatchObject({ code: "fork" });
  expect((await ClientIdentity.load(stores)).status).toBe("fork");
});

test("an in-flight sync cannot enable signing after its relay session disconnects", async () => {
  const { client, fetch } = await createFakeClientIdentity();
  let start!: () => void;
  const started = new Promise<void>((resolve) => { start = resolve; });
  let finish!: (result: Awaited<ReturnType<FetchDeviceList>>) => void;
  const sync = client.syncDeviceList(async () => {
    start();
    return new Promise((resolve) => { finish = resolve; });
  });
  await started;
  client.pause();
  finish(await fetch(client.account, 0));
  await expect(sync).rejects.toMatchObject({ code: "list_behind" });
  expect(client.status).toBe("list_behind");
  await client.syncDeviceList(fetch);
  expect(client.status).toBe("ready");
});

test("only a verified grant enables authenticated records, history and frames", async () => {
  const { client, machine, list, stores, fetch } = await createFakeClientIdentity();
  const { thread, key, grants } = threadKey({ list, writer: machine });
  const threadKeyValue = { id: key.key, key: key.secret };
  const authority = { deviceId: machine.device, signingSeed: machine.sign.seed };
  const record = buildRecord({
    thread: thread.thread, epoch: 0, seq: 1, prev: genesisHash(),
    body: { item: "item", kind: "assistant_message", status: "completed", ts: 1, data: { text: "record" } },
    threadKey: threadKeyValue, writer: authority,
  }).envelope;
  const frame = new FrameSender().build({
    thread: thread.thread, body: { kind: "delta", text: "frame" }, key: threadKeyValue, author: authority,
  });
  expect(() => client.openRecord(thread.thread, record)).toThrow(expect.objectContaining({ code: "missing_key" }));
  await client.acceptGrant(grants.find((grant) => grant.to === client.deviceId));
  expect(client.openRecord(thread.thread, record)).toMatchObject({ supported: true, body: { item: "item" } });
  expect(client.openHistory(thread.thread, [record])).toHaveLength(1);
  await expect(client.openFrame(thread.thread, { ...frame, sig: b64u(new Uint8Array(64)) }, 0, key.key))
    .rejects.toMatchObject({ code: "bad_signature" });
  const accept = stores.localStore.acceptFrame;
  stores.localStore.acceptFrame = async () => { throw new Error("storage unavailable"); };
  await expect(client.openFrame(thread.thread, frame, 0, key.key)).rejects.toThrow("storage unavailable");
  stores.localStore.acceptFrame = accept;
  expect((await client.openFrame(thread.thread, frame, 0, key.key)).body.text).toBe("frame");
  const restarted = await ClientIdentity.load(stores);
  await restarted.syncDeviceList(fetch);
  await restarted.acceptGrant(grants.find((grant) => grant.to === restarted.deviceId));
  await expect(restarted.openFrame(thread.thread, frame, 0, key.key)).rejects.toMatchObject({ code: "replay" });
});

test("project_remove and thread_delete are signed only for a machine, carry the checkpoint, and never while the device list is frozen", async () => {
  const { client, inviter, machine, list, stores } = await createFakeClientIdentity();
  const bodies = [
    { op: "thread_delete", thread: "thr_abcdefghijklmnopqrstuvwxyz", expiresAt: 1_800_000_000_000 },
    { op: "project_remove", project: "prj_proj1", expiresAt: 1_800_000_000_000 },
  ];
  for (const body of bodies) {
    const signed = client.signCommand(machine.device, `remove-${body.op}`, body);
    const opened = openCommand(signed, { list, me: machine });
    expect(opened.body).toMatchObject(body);
    expect(opened.body.ckpt).toEqual(list.checkpoint());
    expect(() => client.signCommand(inviter.device, "remove-other", body)).toThrow(expect.objectContaining({ code: "not_target" }));
  }
  const truncate = DeviceList.verify(list.entriesAfter(0).slice(0, 2), { account: client.account });
  const conflict = addEntry(truncate, deviceSigner(inviter), joinRequest(createDevice("client"), client.account), 3);
  truncate.append(conflict);
  await expect(client.syncDeviceList(async () => ({ entries: [conflict], head: truncate.checkpoint() })))
    .rejects.toMatchObject({ code: "fork" });
  const frozen = await ClientIdentity.load(stores);
  expect(frozen.status).toBe("fork");
  for (const body of bodies) {
    expect(() => frozen.signCommand(machine.device, "remove-frozen", body)).toThrow(expect.objectContaining({ code: "fork" }));
  }
});

test("scratch commands are signed only for a machine, and never while the device list is frozen", async () => {
  const { client, inviter, machine, list, stores } = await createFakeClientIdentity();
  const remove = { op: "scratch_remove", thread: "thr_scratch", expiresAt: 1_800_000_000_000 };
  const signed = client.signCommand(machine.device, "scratch-1", remove);
  expect(openCommand(signed, { list, me: machine }).body).toMatchObject(remove);
  expect(client.signCommand(machine.device, "scratch-2", { op: "scratch_list" }).to).toBe(machine.device);
  // Another client is not a scratch writer.
  for (const body of [remove, { op: "scratch_list" }]) {
    expect(() => client.signCommand(inviter.device, "scratch-3", body)).toThrow(expect.objectContaining({ code: "not_target" }));
  }

  // A signed fork freezes the list: the real signing path then refuses the destructive command.
  const truncate = DeviceList.verify(list.entriesAfter(0).slice(0, 2), { account: client.account });
  const conflict = addEntry(truncate, deviceSigner(inviter), joinRequest(createDevice("client"), client.account), 3);
  truncate.append(conflict);
  await expect(client.syncDeviceList(async () => ({ entries: [conflict], head: truncate.checkpoint() })))
    .rejects.toMatchObject({ code: "fork" });
  const frozen = await ClientIdentity.load(stores);
  expect(frozen.status).toBe("fork");
  for (const body of [remove, { op: "scratch_list" }]) {
    expect(() => frozen.signCommand(machine.device, "scratch-4", body)).toThrow(expect.objectContaining({ code: "fork" }));
  }
});

test("verifiedCommandRevocation and requireCommandRecipient distinguish recipient revocation, self revocation, and retirement", async () => {
  const { client, inviter, machine, list } = await createFakeClientIdentity();
  expect(client.verifiedCommandRevocation(machine.device)).toBeUndefined();
  expect(() => client.requireCommandRecipient(machine.device)).not.toThrow();

  const revokeRecipient = revokeEntry(list, deviceSigner(inviter), machine.device, 10);
  list.append(revokeRecipient);
  await client.applyDeviceEntry(revokeRecipient);
  expect(client.verifiedCommandRevocation(machine.device)).toBe("recipient_revoked");
  expect(() => client.requireCommandRecipient(machine.device)).toThrow(expect.objectContaining({ code: "recipient_revoked" }));

  const revokeSelf = revokeEntry(list, deviceSigner(inviter), client.deviceId, 11);
  list.append(revokeSelf);
  await expect(client.applyDeviceEntry(revokeSelf)).rejects.toMatchObject({ code: "revoked_device" });
  expect(client.verifiedCommandRevocation(machine.device)).toBe("sender_revoked");
  expect(() => client.requireCommandRecipient(machine.device)).toThrow(expect.objectContaining({ code: "sender_revoked" }));

  const fresh = await createFakeClientIdentity();
  await fresh.client.retire();
  expect(fresh.client.verifiedCommandRevocation(fresh.machine.device)).toBe("sender_revoked");
  expect(() => fresh.client.requireCommandRecipient(fresh.machine.device)).toThrow(expect.objectContaining({ code: "sender_revoked" }));
});
