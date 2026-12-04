import { expect, test } from "bun:test";
import {
  accountKey, addEntry, createAccount, createDevice, DeviceList, deviceSigner, genesisEntry, joinRequest, keyActiveEntry,
  openCommand, openGrant, revokeEntry, verifyGrant, type DeviceEntry, type GrantEnvelope,
} from "@bosun/identity";
import { ProtocolError } from "@bosun/protocol";
import { DeviceRemoval, type DeviceRemovalOptions } from "../../apps/client/src/enrollment/device-removal";

import { provisioningRelay } from "../../apps/client/src/enrollment/provisioning-relay";
import { testAccountAuth } from "../../apps/account/src/access-fixture";
import { startRelay } from "../../apps/account/src/server";

function fixture() {
  const { keys } = createAccount();
  const client = createDevice("client");
  const peer = createDevice("client");
  const survivor = createDevice("client");
  const machine = createDevice("machine");
  const account = keys.account;
  const list = new DeviceList(account);
  const signer = deviceSigner(client);
  list.append(genesisEntry(keys, joinRequest(client, account), 1));
  for (const device of [peer, machine]) list.append(addEntry(list, signer, joinRequest(device, account), 2));
  const first = accountKey({ list, author: client, at: 3 });
  list.append(first.entry);
  list.append(keyActiveEntry(list, signer, "k1", 4));
  first.material.secret.fill(0);
  const local = DeviceList.verify(list.entries, { account });
  const storage = new Map<string, string>();
  const grants = new Map<string, GrantEnvelope>();
  let beforeAppend = (_entry: DeviceEntry) => {};
  let afterAppend = (_entry: DeviceEntry) => {};
  const options: DeviceRemovalOptions = {
    account, device: client, now: () => 100,
    trustedList: () => local,
    observe: async entry => { local.appendFromRelay(entry); },
    cutoff: async (_writer, sign) => sign([]),
    vault: {
      async get(slot) { return storage.get(slot) ?? null; },
      async set(slot, value) { storage.set(slot, value); },
      async delete(slot) { storage.delete(slot); },
    },
    async connect() {
      return {
        close() {},
        async devices() { return { entries: [...list.entries], head: list.checkpoint() }; },
        async append(entry) {
          expect(storage.size).toBe(1);
          beforeAppend(entry);
          list.append(entry, { checkKeyActivation(key) {
            for (const to of [account, ...list.active().map(device => device.device)]) {
              expect([...grants.values()].some(grant => grant.to === to && grant.key === key)).toBe(true);
            }
          } });
          afterAppend(entry);
        },
        async grant(grant) {
          verifyGrant(list, grant, { activeSealer: true });
          expect(grant.to === account || list.isActive(grant.to)).toBe(true);
          grants.set(`${grant.key}/${grant.to}/${grant.author}`, grant);
        },
        async grants() { return [...grants.values()].filter(grant => grant.to === client.device); },
      };
    },
  };
  return {
    account, client, peer, survivor, machine, list, local, options, grants, storage,
    beforeAppend: (callback: typeof beforeAppend) => { beforeAppend = callback; },
    onAppend: (callback: typeof afterAppend) => { afterAppend = callback; },
  };
}

test("lost revoke and key append responses resume from the signed list and the secure journal", async () => {
  const f = fixture();
  const target = { account: f.account, device: f.peer.device };
  f.onAppend(entry => { if (entry.op === "revoke") throw new Error("Lost revoke response"); });
  await expect(new DeviceRemoval(f.options).remove(target)).rejects.toThrow("Lost revoke response");
  expect(f.list.isActive(f.peer.device)).toBe(false);
  expect(f.list.accountKeyForPublication()).toBeUndefined();

  f.onAppend(entry => { if (entry.op === "key") throw new Error("Lost key response"); });
  await expect(new DeviceRemoval(f.options).resume()).rejects.toThrow("Lost key response");
  const commit = f.list.accountKeyCommit("k2");
  expect(commit).toBeDefined();
  expect(f.list.accountKeyForPublication()).toBeUndefined();

  f.onAppend(() => {});
  expect(await new DeviceRemoval(f.options).resume()).toEqual({ revokedSeq: 6, rotation: "complete" });
  expect(f.list.accountKeyCommit("k2")).toBe(commit);
  expect(f.local.accountKeyForPublication()).toBe("k2");
  expect(f.storage.size).toBe(0);
  expect([...f.grants.values()].some(grant => grant.to === f.peer.device)).toBe(false);
  const grant = [...f.grants.values()].find(grant => grant.to === f.machine.device)!;
  const material = openGrant(grant, { list: f.list, reader: f.machine });
  expect(material.commit).toBe(commit!);
  material.secret.fill(0);
});

test("a lost revoke response retries on a fresh socket without a live-list event", async () => {
  const f = fixture();
  const originalConnect = f.options.connect;
  let connections = 0;
  f.options.connect = signal => {
    connections++;
    return originalConnect(signal);
  };
  f.onAppend(entry => {
    if (entry.op === "revoke") throw new Error("Lost revoke response");
  });
  const removal = new DeviceRemoval(f.options);
  try {
    await expect(removal.remove({ account: f.account, device: f.peer.device })).rejects.toThrow("Lost revoke response");
    const deadline = AbortSignal.timeout(3_000);
    while (f.list.accountKeyForPublication() !== "k2") {
      deadline.throwIfAborted();
      await Bun.sleep(10);
    }
    expect(connections).toBe(2);
  } finally { await removal.close(); }
});

test("a later revocation abandons the pending key and resumes from the newest obligation", async () => {
  const f = fixture();
  f.onAppend(entry => {
    if (entry.op !== "key" || entry.key !== "k2") return;
    f.list.append(revokeEntry(f.list, deviceSigner(f.client), f.machine.device, 101));
  });
  const result = await new DeviceRemoval(f.options).remove({ account: f.account, device: f.peer.device });
  expect(result).toEqual({ revokedSeq: 6, rotation: "complete" });
  expect(f.list.accountKeyForPublication()).toBe("k3");
  expect([...f.grants.values()].every(grant => grant.key === "k3")).toBe(true);
});

test("an unrepresentable machine cutoff is rejected before the append or journal", async () => {
  const f = fixture();
  f.options.cutoff = async (_writer, sign) => sign([{ thread: "unavailable", epoch: 1, seq: 1, hash: "", keys: [] }]);
  await expect(new DeviceRemoval(f.options).remove({ account: f.account, device: f.machine.device }))
    .rejects.toMatchObject(new ProtocolError("cutoff_unrepresentable", "The verified history does not fit in the device removal cutoff"));
  expect(f.list.isActive(f.machine.device)).toBe(true);
  expect(f.storage.size).toBe(0);
});

test("a competing commitment is adopted through its verified grant", async () => {
  const f = fixture();
  f.list.append(addEntry(f.list, deviceSigner(f.client), joinRequest(f.survivor, f.account), 5));
  let winner: string | undefined;
  f.beforeAppend(entry => {
    if (entry.op !== "key" || winner) return;
    const competing = accountKey({ list: f.list, author: f.survivor, at: 100 });
    f.list.append(competing.entry);
    winner = competing.entry.commit;
    for (const grant of competing.grants) f.grants.set(`${grant.key}/${grant.to}/${grant.author}`, grant);
    competing.material.secret.fill(0);
    throw new ProtocolError("seq_conflict", "Concurrent key commitment");
  });
  expect(await new DeviceRemoval(f.options).remove({ account: f.account, device: f.peer.device }))
    .toEqual({ revokedSeq: 7, rotation: "complete" });
  expect(winner).toBeDefined();
  expect(f.list.currentAccountKey).toBe("k2");
  expect(f.list.accountKeyCommit("k2")).toBe(winner);
  expect(f.local.accountKeyForPublication()).toBe("k2");
});

test("a valid but shorter list cannot authorize an append", async () => {
  const f = fixture();
  const connector = f.options.connect;
  f.options.connect = async signal => {
    const socket = await connector(signal);
    const shorter = DeviceList.verify(f.list.entries.slice(0, -1), { account: f.account });
    return { ...socket, devices: async () => ({ entries: shorter.entries, head: shorter.checkpoint() }) };
  };
  await expect(new DeviceRemoval(f.options).remove({ account: f.account, device: f.peer.device }))
    .rejects.toMatchObject({ code: "list_behind" });
  expect(f.list.isActive(f.peer.device)).toBe(true);
  expect(f.storage.size).toBe(0);
});

test("authenticated relay closes the removed client's connection and activates the new account key", async () => {
  const f = fixture();
  const auth = testAccountAuth("open");
  const relay = startRelay({ dbPath: ":memory:", accountAuth: auth.options, pageSize: 1 });
  const abort = new AbortController();
  try {
    const network = provisioningRelay(`ws://127.0.0.1:${relay.port}/ws`, (url, options) => {
      const headers = new Headers(options?.headers);
      if (headers.has("Origin")) headers.set("Origin", auth.options.origin);
      return fetch(url, { ...options, headers });
    });
    const email = "removal@example.test";
    await network.sendCode(email, abort.signal);
    const session = await network.signIn(email, auth.sent.get(email)!, abort.signal);
    await session.bind(JSON.stringify(f.list.entries[0]), f.account, abort.signal);
    session.close();

    const author = await network.connect(f.account, f.client, abort.signal);
    await author.append(f.list.entries[1]!);
    await author.append(f.list.entries[2]!);
    const bootstrap = DeviceList.verify(f.list.entries.slice(0, 3), { account: f.account });
    const initial = accountKey({ list: bootstrap, author: f.client, at: 3 });
    await author.append(initial.entry);
    bootstrap.append(initial.entry);
    for (const grant of initial.grants) await author.grant(grant);
    initial.material.secret.fill(0);
    const activation = keyActiveEntry(bootstrap, deviceSigner(f.client), "k1", 4);
    await author.append(activation);
    bootstrap.append(activation);
    author.close();

    const removed = await network.connect(f.account, f.peer, abort.signal);
    const service = new DeviceRemoval({
      ...f.options,
      trustedList: () => bootstrap,
      observe: async entry => { bootstrap.appendFromRelay(entry); },
      connect: signal => network.connect(f.account, f.client, signal),
    });
    expect(await service.remove({ account: f.account, device: f.peer.device })).toEqual({ revokedSeq: 6, rotation: "complete" });
    expect(bootstrap.accountKeyForPublication()).toBe("k2");
    await expect(removed.grants()).rejects.toThrow();
    await expect(network.connect(f.account, f.peer, abort.signal)).rejects.toThrow();

    const reader = await network.connect(f.account, f.machine, abort.signal);
    const materials = (await reader.grants()).map(grant => openGrant(grant, { list: bootstrap, reader: f.machine }));
    expect(materials.map(material => material.key)).toEqual(["k1", "k2"]);
    for (const material of materials) material.secret.fill(0);
  } finally {
    abort.abort();
    await relay.stop();
  }
});

test("an unavailable winning key is left pending until the abandonment threshold", async () => {
  const f = fixture();
  f.list.append(addEntry(f.list, deviceSigner(f.client), joinRequest(f.survivor, f.account), 5));
  f.beforeAppend(entry => {
    if (entry.op !== "key" || entry.key !== "k2") return;
    const competing = accountKey({ list: f.list, author: f.survivor, at: 100 });
    f.list.append(competing.entry);
    competing.material.secret.fill(0);
    throw new ProtocolError("seq_conflict", "Concurrent key commitment");
  });
  const controller = new DeviceRemoval(f.options);
  const result = await controller.remove({ account: f.account, device: f.peer.device });
  await controller.close();
  expect(result).toEqual({ revokedSeq: 7, rotation: "pending" });
  expect(f.list.currentAccountKey).toBe("k2");
  expect(f.list.accountKeyForPublication()).toBeUndefined();

  f.options.now = () => 100 + 10 * 60 * 1000;
  expect(await new DeviceRemoval(f.options).resume()).toEqual({ revokedSeq: 7, rotation: "complete" });
  expect(f.list.accountKeyForPublication()).toBe("k3");
});

test("self-removal verifies membership but leaves rotation to an active client", async () => {
  const f = fixture();
  const result = await new DeviceRemoval(f.options).remove({ account: f.account, device: f.client.device });
  expect(result).toEqual({ revokedSeq: 6, rotation: "pending" });
  expect(f.local.isActive(f.client.device)).toBe(false);
  expect(f.list.currentAccountKey).toBe("k1");
  expect(f.grants.size).toBe(0);
});

test("machine removal signs a local, expiring intent before publishing the revoke", async () => {
  const f = fixture();
  f.beforeAppend(entry => {
    if (entry.op !== "revoke") return;
    const journal = JSON.parse([...f.storage.values()][0]!);
    const { body, envelope, sender } = openCommand(journal.machineIntent.envelope, { list: f.local, me: f.client });
    expect(sender.device).toBe(f.client.device);
    expect(envelope.to).toBe(f.client.device);
    expect(body).toEqual({ op: "machine_remove", machine: f.machine.device, expiresAt: 300_100, ckpt: f.local.checkpoint() });
  });
  const removal = new DeviceRemoval(f.options);
  await expect(removal.removeMachine(f.peer.device)).rejects.toMatchObject({ code: "not_target" });
  expect(await removal.removeMachine(f.machine.device)).toEqual({ kind: "revoked", revokedSeq: 6, rotation: "complete" });
  expect(f.local.isActive(f.machine.device)).toBe(false);
  expect(f.storage.size).toBe(0);
  await removal.close();
});

test("a lost machine revoke receipt reconciles after the signed deadline without appending another revoke", async () => {
  const f = fixture();
  let now = 100;
  f.options.now = () => now;
  f.onAppend(entry => { if (entry.op === "revoke") throw new Error("Lost revoke response"); });
  const removal = new DeviceRemoval(f.options);
  expect(await removal.removeMachine(f.machine.device)).toEqual({ kind: "pending" });
  now += 300_001;
  expect(await removal.resume()).toEqual({ revokedSeq: 6, rotation: "complete" });
  expect(f.list.entries.filter(entry => entry.op === "revoke")).toHaveLength(1);
  await removal.close();
});

test("a machine removal that expires during cutoff construction does not issue a revoke", async () => {
  const f = fixture();
  let now = 100;
  f.options.now = () => now;
  f.options.cutoff = async (_writer, sign) => {
    now += 300_001;
    return sign([]);
  };
  const removal = new DeviceRemoval(f.options);
  await expect(removal.removeMachine(f.machine.device)).rejects.toMatchObject({ code: "expired" });
  expect(f.list.isActive(f.machine.device)).toBe(true);
  expect(f.list.entries.filter(entry => entry.op === "revoke")).toHaveLength(0);
  await removal.close();
});
