import { expect, spyOn, test } from "bun:test";
import { mkdir, rename, symlink, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { addEntry, buildCommand, createDevice, deviceSigner, joinRequest, revokeEntry } from "@bosun/identity";
import { commandDigest, MAX_SCRATCH_DIRECTORIES } from "@bosun/protocol";
import { fixture, TestClient, until } from "../testing/e2e.ts";
import { ScratchWorkspace } from "./files.ts";

const scratchTest = test.skipIf(process.platform !== "darwin" && process.platform !== "linux");

scratchTest("signed scratch removal frees a capped slot and preserves its timeline and creation replay", async () => {
  const f = await fixture({ signedRelay: true });
  try {
    const { store } = await f.bosund();
    const descriptor = f.newThread();
    const create = { op: "thread_create", ...descriptor, project: null, runtime: "fake" };
    const created = await f.client.call(create, { id: "create-retained-scratch" });
    expect(created).toMatchObject({ outcome: "accepted", thread: descriptor.thread });
    const { thread } = descriptor;
    const { cwd } = store.thread(thread)!;
    await f.follow(thread);
    await f.client.waitFor(thread, body => body.kind === "thread");
    const external = join(f.dir, "outside-fixture");
    await Bun.write(external, "outside");
    await Bun.write(join(cwd, "fixture-name"), "data");
    await symlink(external, join(cwd, "link"));
    for (let i = 1; i < MAX_SCRATCH_DIRECTORIES; i++) {
      expect(await f.client.call({ ...create, ...f.newThread() })).toMatchObject({ outcome: "accepted" });
    }
    expect(store.scratchAllocations()).toBe(MAX_SCRATCH_DIRECTORIES);
    expect(await f.client.call({ ...create, ...f.newThread() })).toMatchObject({ outcome: "rejected", reason: "unavailable" });
    const list = await f.client.call({ op: "scratch_list" }, { id: "scratch-private-list" });
    expect(list.scratchDirectories).toHaveLength(MAX_SCRATCH_DIRECTORIES);
    expect(list.scratchDirectories?.find(item => item.thread === thread)).toEqual({ thread, bytes: 4, state: "idle" });
    const local = JSON.stringify(list);
    expect(local).not.toContain(cwd);
    expect(local).not.toContain("fixture-name");
    expect(store.ledger(f.client.keys.device, "scratch-private-list")?.result).not.toContain("scratchDirectories");
    const remove = { op: "scratch_remove", thread, expiresAt: Date.now() + 60_000 };
    expect(await f.client.call(remove)).toMatchObject({ outcome: "accepted", disposition: "applied", thread });
    expect(store.scratchAllocations()).toBe(MAX_SCRATCH_DIRECTORIES - 1);
    expect(store.scratchRemoval(thread)).toEqual({ phase: "removed" });
    expect(await Bun.file(external).text()).toBe("outside");
    expect(store.item(thread, "itm_thread")).toMatchObject({ data: { project: null } });
    expect(await f.client.call(create, { id: "create-retained-scratch" })).toMatchObject(created);
    expect(await f.client.call(create)).toMatchObject({ outcome: "rejected", reason: "unavailable" });
    expect(await f.client.call({ ...create, mode: "read_only" })).toMatchObject({ outcome: "rejected", reason: "thread_exists" });
    expect(await f.client.call({ op: "send", thread, delivery: "new", text: "cannot reopen" }))
      .toMatchObject({ outcome: "rejected", reason: "unavailable" });
    expect(await f.client.call(remove)).toMatchObject({ outcome: "accepted", thread });
    expect((await f.client.call({ op: "scratch_list" })).scratchDirectories?.some(item => item.thread === thread)).toBe(false);
    expect(await f.client.call({ ...create, ...f.newThread() })).toMatchObject({ outcome: "accepted" });
    expect(store.scratchAllocations()).toBe(MAX_SCRATCH_DIRECTORIES);
    store.pruneCommands(Date.now() + 1);
    expect(store.ledger(f.client.keys.device, "create-retained-scratch")).toBeNull();
    expect(await f.client.call(remove)).toMatchObject({ outcome: "accepted", thread });
    expect(store.scratchAllocations()).toBe(MAX_SCRATCH_DIRECTORIES);
  } finally { await f.cleanup(); }
}, 30_000);

scratchTest("scratch removal rejects extra fields, stale authority, deadlines, live work and an unsafe root", async () => {
  const f = await fixture({ signedRelay: true });
  try {
    const now = Date.now();
    const { bosund, store } = await f.bosund({ now: () => now });
    const thread = await f.createThread("fake", { project: null });
    const projectThread = await f.createThread("fake");
    const remove = { op: "scratch_remove", thread, expiresAt: now + 10_000 };
    const machine = new TestClient(f.peer, () => f.relay.port!, f.machine, f.client.list, true);
    await machine.connect();
    try {
      const id = "scratch-remove-machine";
      expect(await machine.call(remove, { id })).toMatchObject({ outcome: "rejected", reason: "not_client" });
      const stored = store.ledger(f.peer.device, id)?.result;
      expect(stored).toBeString();
      const transport = (bosund as unknown as { relay: { sendText(text: string): boolean } }).relay;
      const sent = spyOn(transport, "sendText");
      try {
        const replay = buildCommand({ list: f.client.list, from: f.peer, to: f.machine.device, id, body: remove });
        await bosund.handleCommand({ ...replay });
        expect(sent).toHaveBeenCalledWith(stored!);
      } finally { sent.mockRestore(); }
    } finally { machine.disconnect(); }
    expect(await f.client.call({ ...remove, path: "forbidden" })).toMatchObject({ outcome: "rejected", reason: "invalid" });
    expect(await f.client.call({ op: "scratch_list", thread })).toMatchObject({ outcome: "rejected", reason: "invalid" });
    expect(await f.client.call({ ...remove, expiresAt: now })).toMatchObject({ outcome: "rejected", reason: "expired" });
    expect(await f.client.call({ ...remove, expiresAt: now + 300_001 })).toMatchObject({ outcome: "rejected", reason: "invalid" });
    expect(await f.client.call({ ...remove, thread: projectThread })).toMatchObject({ outcome: "rejected", reason: "unknown_thread" });
    expect(await f.client.call({ ...remove, thread: f.newThread().thread })).toMatchObject({ outcome: "rejected", reason: "unknown_thread" });
    const root = dirname(store.thread(thread)!.cwd);
    await rename(root, root + "-fixture");
    await symlink(root + "-fixture", root);
    expect(await f.client.call(remove)).toMatchObject({ outcome: "rejected", reason: "unavailable" });
    expect(store.scratchRemoval(thread)).toBeUndefined();
    await unlink(root);
    await rename(root + "-fixture", root);
    expect(await f.client.call({ op: "send", thread, delivery: "new", text: "hold fixture" })).toMatchObject({ outcome: "accepted" });
    expect((await f.client.call({ op: "scratch_list" })).scratchDirectories?.find(item => item.thread === thread)?.state).toBe("busy");
    expect(await f.client.call(remove)).toMatchObject({ outcome: "rejected", reason: "busy" });
    expect(store.scratchAllocations()).toBe(1);
  } finally { await f.cleanup(); }
});

scratchTest("a new signed removal recovers exact detachment and exact absence after the original deadline", async () => {
  const f = await fixture({ signedRelay: true });
  try {
    let now = Date.now();
    let daemon = await f.bosund({ now: () => now });
    const detach = ScratchWorkspace.prototype.detach;
    const purge = ScratchWorkspace.prototype.purge;
    for (const stage of ["prepared", "detached"] as const) {
      let { store } = daemon;
      const thread = await f.createThread("fake", { project: null });
      const cwd = store.thread(thread)!.cwd;
      await Bun.write(join(cwd, "fixture-data"), "temporary data");
      const hasDetached = stage === "detached";
      const intercept = hasDetached
        ? spyOn(ScratchWorkspace.prototype, "purge").mockImplementation(async function (this: ScratchWorkspace, ...args) {
          const completed = await purge.apply(this, args);
          expect(completed).toBe(true);
          now += 2_000;
          return completed;
        })
        : spyOn(ScratchWorkspace.prototype, "detach").mockImplementation(async function (this: ScratchWorkspace, ...args) {
          const completed = await detach.apply(this, args);
          expect(completed).toBe(true);
          now += 2_000;
          return false;
        });
      const original = { op: "scratch_remove", thread, expiresAt: now + 1_000 };
      const id = "scratch-crash-" + stage;
      try {
        const result = await f.client.call(original, { id });
        expect(result).toMatchObject({ outcome: "indeterminate", reason: "delivery_unknown", thread });
        expect(store.scratchRemoval(thread)?.phase).toBe(stage);
        expect(store.scratchAllocations()).toBe(1);
        expect(intercept).toHaveBeenCalledTimes(1);
      } finally { intercept.mockRestore(); }
      const request = store.ledger(f.client.keys.device, id);
      const saved = store.scratchRemoval(thread);
      if (!saved || saved.phase === "removed") throw new Error("Expected fenced removal");
      if (!hasDetached) {
        // Model the process stopping between rename and producing a terminal
        // sealed reply. The exact signed pending id cannot start another walk.
        store.durable(() => {
          store.log.db.query("DELETE FROM command_ledger WHERE sender = ? AND id = ?").run(f.client.keys.device, id);
          store.recordProgress(f.client.keys.device, id, commandDigest(original), thread, { kind: "scratch_remove" }, now);
        });
      }
      await daemon.bosund.stop();
      store.close();
      daemon = await f.bosund({ now: () => now });
      ({ store } = daemon);
      await daemon.bosund.handleCommand({ ...saved.request });
      const replay = store.ledger(f.client.keys.device, id);
      expect(replay?.outcome).toBe("indeterminate:delivery_unknown");
      if (hasDetached) expect(replay?.result).toBe(request?.result);
      expect(store.scratchRemoval(thread)).toEqual(saved);
      expect((await f.client.call({ op: "scratch_list" })).scratchDirectories?.find(item => item.thread === thread))
        .toEqual({ thread, bytes: null, state: "removing" });
      expect(await f.client.call({ op: "send", thread, delivery: "new", text: "fenced" }))
        .toMatchObject({ outcome: "rejected", reason: "unavailable" });
      expect(await f.client.call({ ...original, expiresAt: now + 5_000 }))
        .toMatchObject({ outcome: "accepted", thread });
      expect(store.scratchRemoval(thread)).toEqual({ phase: "removed" });
      expect(store.scratchAllocations()).toBe(0);
    }
  } finally { await f.cleanup(); }
});

scratchTest("signed scratch removal refuses a foreign immutable writer", async () => {
  const f = await fixture({ signedRelay: true });
  try {
    const original = await f.bosund();
    const thread = await f.createThread("fake", { project: null });
    await mkdir(join(f.dir, f.peer.device), { mode: 0o700 });
    const other = await f.bosund({ machine: f.peer });
    const genesis = original.store.envelopeAt(thread, 0, 1)!;
    other.store.log.appendRecord({ thread, epoch: 0, seq: 1, payload: new TextEncoder().encode(JSON.stringify(genesis)) });
    const id = "foreign-scratch-writer";
    const request = buildCommand({ list: f.client.list, from: f.client.keys, to: f.peer.device, id,
      body: { op: "scratch_remove", thread, expiresAt: Date.now() + 30_000 } });
    await other.bosund.handleCommand({ ...request });
    expect(other.store.ledger(f.client.keys.device, id)?.outcome).toBe("rejected:not_target");
    expect(original.store.scratchRemoval(thread)).toBeUndefined();
  } finally { await f.cleanup(); }
});

scratchTest("client revocation after the durable fence stops removal before any filesystem effect", async () => {
  const f = await fixture({ signedRelay: true });
  try {
    const { identity, store } = await f.bosund();
    const thread = await f.createThread("fake", { project: null });
    const file = join(store.thread(thread)!.cwd, "retained");
    await Bun.write(file, "retained");
    const author = createDevice("client");
    const signing = deviceSigner(f.client.keys);
    const add = addEntry(f.client.list, signing, joinRequest(author, f.account), Date.now());
    f.client.list.append(add);
    await f.client.publish(add);
    await until(() => identity.list.isActive(author.device), 3_000, "delegate verified");
    const delegate = new TestClient(author, () => f.relay.port!, f.machine, f.client.list, true);
    await delegate.connect();
    try {
      const revoke = revokeEntry(f.client.list, signing, author.device, Date.now());
      const id = "scratch-removal-revoked";
      const detach = ScratchWorkspace.prototype.detach;
      const inspect = spyOn(ScratchWorkspace.prototype, "detach").mockImplementation(async function (this: ScratchWorkspace, ...args) {
        expect(store.scratchRemoval(thread)?.phase).toBe("prepared");
        expect(store.pendingCommand(author.device, id)?.progress.kind).toBe("scratch_remove");
        identity.extendList([revoke]);
        expect(args[4]()).toBe(false);
        return detach.apply(this, args);
      });
      try {
        await delegate.command({ op: "scratch_remove", thread, expiresAt: Date.now() + 30_000 }, { id });
        await until(() => store.ledger(author.device, id)?.outcome === "dropped", 3_000, "revoked removal dropped");
        expect(inspect).toHaveBeenCalledTimes(1);
      } finally { inspect.mockRestore(); }
      expect(store.scratchRemoval(thread)).toBeUndefined();
      expect(await Bun.file(file).text()).toBe("retained");
    } finally { delegate.disconnect(); }
  } finally { await f.cleanup(); }
});
