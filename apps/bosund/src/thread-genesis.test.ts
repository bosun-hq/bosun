import { expect, spyOn, test } from "bun:test";
import type { RelayMessage } from "./relay-client.ts";
import { fixture, until } from "./testing/e2e.ts";
import { ThreadWriter } from "./writer.ts";

test("thread_create recovers from a lost self-grant ACK using the same durable intent and grant", async () => {
  const f = await fixture({ signedRelay: true });
  try {
    const first = await f.bosund();
    const { thread, nonce } = f.newThread();
    const create = { op: "thread_create", thread, nonce, project: f.project.id, runtime: "fake", mode: "approval_required" };
    const from = f.client.keys.device;
    const me = f.machine.device;
    const id = "cmd_grant_ack_lost";

    // Keep the real signed relay and drop only the ACK at the daemon transport boundary.
    const receiver = first.bosund as unknown as { onMessage(msg: RelayMessage): void };
    const receive = receiver.onMessage.bind(receiver);
    const dropped: RelayMessage[] = [];
    const faults = spyOn(receiver, "onMessage").mockImplementation(msg => {
      if (msg.t === "granted" && msg.scope === thread && msg.to === me) dropped.push(msg);
      else receive(msg);
    });
    await f.client.command(create, { id });
    await until(() => dropped.length === 1, 3000, "self-grant accepted with ACK lost");
    expect(dropped[0]).toMatchObject({ key: "k1", duplicate: false });
    const prepared = first.store.preparedThread(thread);
    expect(prepared).toMatchObject({ thread, nonce, project: f.project.id, runtime: "fake", mode: "approval_required" });
    const selfGrant = first.identity.pendingGrant(thread, "k1", me);
    expect(selfGrant).toBeDefined();
    expect(f.relay.store.genesisGrant(f.account, thread)).toBe(selfGrant!);
    expect(first.store.pendingCommand(from, id)?.progress).toEqual({ kind: "thread_create" });
    expect(first.store.thread(thread)).toBeNull();
    expect(first.store.envelopeAt(thread, 0, 1)).toBeNull();
    expect(f.relay.store.head(thread, f.account)).toBeUndefined();
    expect(f.client.keyrings.has(thread)).toBe(false);
    expect(f.client.results.has(id)).toBe(false);

    await first.bosund.stop();
    faults.mockRestore();
    first.store.close();
    f.client.disconnect();
    // The saved intent must produce the original reply even without a mailbox redelivery.
    expect(f.relay.store.ack(f.account, id, me, from, Date.now())).toBe(true);
    await f.restartRelay();
    await f.client.connect();

    // Queue fresh command ids with matching and conflicting parameters across the restart.
    const retry = await f.client.command(create);
    const conflicting = await f.client.command({ ...create, model: "different" });
    const restarted = await f.bosund({ waitForSync: false });
    const after = restarted.bosund as unknown as { onMessage(msg: RelayMessage): void };
    const observed = spyOn(after, "onMessage");
    expect(await f.client.result(id)).toMatchObject({ outcome: "accepted", disposition: "applied", thread });
    expect(await f.client.result(retry)).toMatchObject({ outcome: "accepted", disposition: "applied", thread });
    expect(await f.client.result(conflicting)).toMatchObject({ outcome: "rejected", reason: "thread_exists" });
    expect(observed.mock.calls.map(([msg]) => msg)).toContainEqual({
      v: 0, t: "granted", scope: thread, key: "k1", to: me, duplicate: true,
    });
    observed.mockRestore();
    expect(f.relay.store.genesisGrant(f.account, thread)).toBe(selfGrant!);
    expect(restarted.store.preparedThread(thread)).toBeNull();
    expect(restarted.store.pendingCommand(from, id)).toBeNull();
    expect(restarted.store.thread(thread)?.createdAt).toBe(prepared!.createdAt);
    await f.follow(thread);
    expect(await f.client.waitFor(thread, body => body.kind === "thread")).toMatchObject({ ts: prepared!.createdAt });
    expect(restarted.store.envelopeAt(thread, 0, 2)).toBeNull();
    expect(f.relay.store.head(thread, f.account)).toMatchObject({ seq: 1, epoch: 0, writer: me });
    expect(f.client.alerts).toEqual([]);
  } finally {
    await f.cleanup();
  }
});

test("a failed local genesis write retries on the same socket and retains the prepared key", async () => {
  const f = await fixture({ signedRelay: true });
  try {
    const first = await f.bosund();
    const { thread, nonce } = f.newThread();
    const request = { op: "thread_create", thread, nonce, project: f.project.id, runtime: "fake" };
    const relays = () => f.logs.filter(line => line.startsWith("device list synced")).length;
    const sessions = relays();
    first.store.log.db.run(`CREATE TEMP TRIGGER fail_genesis BEFORE INSERT ON thread_state
      BEGIN SELECT RAISE(ABORT, 'test write failure'); END`);
    const insert = first.store.createThread.bind(first.store);
    const fence = spyOn(first.store, "createThread").mockImplementation((info, now) => {
      expect(first.store.log.db.query("PRAGMA synchronous").get()).toEqual({ synchronous: 2 });
      expect(first.store.log.db.query("PRAGMA fullfsync").get()).toEqual({ fullfsync: 1 });
      insert(info, now);
    });
    const original = await f.client.command(request);
    await until(() => f.logs.some(line => line.startsWith(`thread creation paused id=${original}`)), 3000, "local genesis write failed");
    const grant = first.identity.pendingGrant(thread, "k1", f.machine.device);
    expect(grant).toBe(f.relay.store.genesisGrant(f.account, thread)!);
    expect(first.store.log.db.query("PRAGMA user_version").get()).toEqual({ user_version: 2 });
    expect(first.store.thread(thread)).toBeNull();
    expect(first.store.ledger(f.client.keys.device, original)).toBeNull();

    first.store.log.db.run("DROP TRIGGER fail_genesis");
    expect(await f.client.result(original, 4_000)).toMatchObject({ outcome: "accepted", thread });
    expect(relays()).toBe(sessions);
    expect(f.relay.store.genesisGrant(f.account, thread)).toBe(grant!);
    expect(first.store.log.db.query("PRAGMA user_version").get()).toEqual({ user_version: 1 });
    expect(first.store.log.db.query("PRAGMA fullfsync").get()).toEqual({ fullfsync: 0 });
    expect(first.store.envelopeAt(thread, 0, 1)).not.toBeNull();
    expect(first.store.envelopeAt(thread, 0, 2)).toBeNull();
    fence.mockRestore();
  } finally {
    await f.cleanup();
  }
});

test("matching live creates pending the first self-grant ACK publish one genesis", async () => {
  const f = await fixture({ signedRelay: true });
  try {
    const first = await f.bosund();
    const { thread, nonce } = f.newThread();
    const request = { op: "thread_create", thread, nonce, project: f.project.id, runtime: "fake" };
    const receiver = first.bosund as unknown as { onMessage(msg: RelayMessage): void };
    const receive = receiver.onMessage.bind(receiver);
    const acknowledgments: RelayMessage[] = [];
    const faults = spyOn(receiver, "onMessage").mockImplementation(msg => {
      if (msg.t === "granted" && msg.scope === thread && msg.to === f.machine.device) acknowledgments.push(msg);
      else receive(msg);
    });
    try {
      const original = await f.client.command(request);
      await until(() => acknowledgments.length === 1, 3000, "hold first self-grant ACK");
      const repeat = await f.client.command(request);
      expect(first.store.thread(thread)).toBeNull();
      receive(acknowledgments[0]!);
      expect(await f.client.result(original)).toMatchObject({ outcome: "accepted", thread });
      expect(await f.client.result(repeat)).toMatchObject({ outcome: "accepted", thread });
      expect(acknowledgments).toHaveLength(1);
      expect(first.store.envelopeAt(thread, 0, 2)).toBeNull();
    } finally {
      faults.mockRestore();
    }
  } finally {
    await f.cleanup();
  }
});

test("a terminal self-grant rejection finalizes the request without replacing the prepared key", async () => {
  const f = await fixture({ signedRelay: true });
  try {
    const first = await f.bosund();
    const { thread, nonce } = f.newThread();
    const request = { op: "thread_create", thread, nonce, project: f.project.id, runtime: "fake" };
    const receiver = first.bosund as unknown as { onMessage(msg: RelayMessage): void };
    const receive = receiver.onMessage.bind(receiver);
    let grantAttempts = 0;
    const faults = spyOn(receiver, "onMessage").mockImplementation(msg => {
      if (msg.t === "granted" && msg.scope === thread && msg.to === f.machine.device) {
        grantAttempts++;
        receive({ ...msg, t: "rejected", code: "key_conflict" });
      } else receive(msg);
    });
    try {
      expect(await f.client.call(request)).toMatchObject({ outcome: "rejected", reason: "conflict" });
      const grant = first.identity.pendingGrant(thread, "k1", f.machine.device);
      expect(grant).toBeDefined();
      expect(await f.client.call(request)).toMatchObject({ outcome: "rejected", reason: "conflict" });
      expect(first.identity.pendingGrant(thread, "k1", f.machine.device)).toBe(grant!);
      expect(first.store.preparedThread(thread)?.rejected).toBe("conflict");
      expect(first.store.thread(thread)).toBeNull();
      expect(grantAttempts).toBe(1);
    } finally {
      faults.mockRestore();
    }
  } finally {
    await f.cleanup();
  }
});

test("a committed pre-upgrade outbox genesis waits for its outstanding writer grant", async () => {
  const f = await fixture({ signedRelay: true });
  try {
    const first = await f.bosund();
    await first.bosund.stop();
    const { thread, nonce } = f.newThread();
    first.store.atomic(() => {
      first.identity.createThreadKey(thread, nonce);
      first.store.createThread({
        thread, runtime: "fake", project: f.project.id, cwd: f.dir, mode: "approval_required", model: null,
      }, 1);
      const writer = new ThreadWriter(thread, first.store, first.identity, () => {});
      writer.write({ item: "itm_thread", kind: "thread", status: "completed", ts: 1, data: {} });
    });
    first.store.close();
    const { store } = await f.bosund();
    await until(() => store.uplink(thread).seq === 1, 3000, "legacy genesis uplink");
    expect(store.uplink(thread).diverged).toBe(false);
    expect(f.relay.store.genesisGrant(f.account, thread)).toBeDefined();
    expect(f.relay.store.head(thread, f.account)).toMatchObject({ seq: 1, writer: f.machine.device });
  } finally {
    await f.cleanup();
  }
});
