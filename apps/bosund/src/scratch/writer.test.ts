import { expect, spyOn, test } from "bun:test";
import { mkdirSync, renameSync, statSync, truncateSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { canonicalBytes, ed25519Sign, sealBox, sha256 } from "@bosun/crypto";
import { addEntry, buildCommand, buildPortMessage, createDevice, DeviceList, deviceSigner, joinRequest, Keyring, openDiscovery, openPortMessage } from "@bosun/identity";
import { b64u, directId, portHandle } from "@bosun/protocol";
import { FakeRuntimeAdapter } from "../adapters/fake.ts";
import { dispatchRefusal } from "../adapters/types.ts";
import type { RuntimeInventory } from "../inventory/types.ts";
import { StaticProjectRegistry } from "../projects.ts";
import type { RelayMessage } from "../relay-client.ts";
import { probeTerminalDirectory } from "../terminal/cwd.ts";
import { fixture, TestClient, until } from "../testing/e2e.ts";

const scratchTest = test.skipIf(process.platform !== "darwin" && process.platform !== "linux");

scratchTest("project-less scratch launch waits for its cwd probe", async () => {
  const f = await fixture({ signedRelay: true });
  try {
    let blocked = true;
    const checks: string[] = [];
    const { store } = await f.bosund({ projects: {
      resolve: () => undefined,
      async folderAccess(path) {
        checks.push(path);
        return blocked ? { status: "folder_access" } : probeTerminalDirectory(path);
      },
    } });
    const thread = await f.createThread("fake", { project: null });
    const send = { op: "send", thread, text: "fixture", delivery: "new" };
    expect(await f.client.call(send)).toMatchObject({ outcome: "rejected", reason: "not_readable" });
    expect(checks).toContain(store.thread(thread)!.cwd);
    expect(f.adapters).toHaveLength(0);
    blocked = false;
    expect(await f.client.call(send)).toMatchObject({ outcome: "accepted" });
    await f.client.waitFor(thread, body => body.kind === "run" && body.status === "completed");
  } finally { await f.cleanup(); }
});

scratchTest("scratch creation requires a valid device-list checkpoint before reserving anything", async () => {
  const f = await fixture({ signedRelay: true });
  try {
    const { identity, store } = await f.bosund();
    const { client, machine } = f;
    const create = (project: string | null) => ({ op: "thread_create", ...f.newThread(), project, runtime: "fake" });
    const noCheckpoint = async (body: ReturnType<typeof create>) => {
      const id = `cmd_genesis_${crypto.randomUUID()}`;
      const header = { v: 0, t: "cmd", id, to: machine.device, from: client.keys.device,
        nonce: b64u(crypto.getRandomValues(new Uint8Array(24))) };
      const ct = sealBox(machine.box.publicKey, canonicalBytes(body));
      const sig = ed25519Sign(client.keys.sign.seed, sha256(canonicalBytes(header), ct));
      const tracked = client as unknown as { outstanding: Map<string, string> };
      tracked.outstanding.set(id, body.op);
      client.ws!.send(JSON.stringify({ ...header, ct: b64u(ct), sig: b64u(sig) }));
      return client.result(id);
    };
    const missing = create(null);
    expect(await noCheckpoint(missing)).toMatchObject({ outcome: "rejected", reason: "missing_checkpoint" });
    expect(store.scratchAllocations()).toBe(0);
    expect(store.preparedThread(missing.thread)).toBeNull();
    expect(f.relay.store.genesisGrant(f.account, missing.thread)).toBeUndefined();
    expect(await noCheckpoint(create(f.project.id))).toMatchObject({ outcome: "accepted" });
    expect(await client.call(create(null))).toMatchObject({ outcome: "accepted" });

    const forked = DeviceList.verify(JSON.parse(JSON.stringify(client.list.entries)), { account: f.account });
    const addClient = (list: DeviceList) => JSON.parse(JSON.stringify(addEntry(list, deviceSigner(client.keys),
      joinRequest(createDevice("client"), f.account), Date.now())));
    forked.append(addClient(forked));
    const next = addClient(client.list);
    client.list.append(next);
    await client.publish(next);
    await until(() => identity.list.head?.seq === client.list.head?.seq, 2000, "writer checkpoint advance");
    const conflict = create(null);
    expect(await client.call(conflict, { list: forked })).toMatchObject({ outcome: "rejected", reason: "fork" });
    expect(identity.list.frozen).toBe(true);
    expect(store.scratchAllocations()).toBe(1);
    expect(store.preparedThread(conflict.thread)).toBeNull();
    expect(f.relay.store.genesisGrant(f.account, conflict.thread)).toBeUndefined();
    expect(() => buildCommand({ list: identity.list, from: client.keys, to: machine.device, id: "cmd_blocked", body: conflict }))
      .toThrow("fork");
  } finally { await f.cleanup(); }
});

scratchTest("signed scratch sends from a private pinned cwd and redacts durable and split live output", async () => {
  const f = await fixture({ signedRelay: true, activatedAccountKey: true });
  try {
    const codex: RuntimeInventory = {
      id: "codex", name: "Codex", installed: true, path: null, version: null, login: "logged_in", accounts: [],
      health: { ok: true, checkedAt: 0, failure: null },
    };
    const { store } = await f.bosund({
      projects: new StaticProjectRegistry([]),
      developmentPorts: true,
      discovery: { name: "Scratch fixture", inventory: {
        refreshRuntimes: async () => [codex], inventory: () => [codex], rateLimits: () => [],
        quotaSink: () => () => {}, accountFor: () => "fixture-account",
      } },
      openAdapter: async (info, config) => {
        expect(info.project).toBeNull();
        expect(config.cwd).toBe(info.cwd);
        expect(config.rememberApproval).toBeUndefined();
        const adapter = await FakeRuntimeAdapter.open(config);
        const startRun = adapter.startRun.bind(adapter);
        adapter.startRun = input => {
          const item = "itm_scratch_output";
          const hidden = config.cwd.length - 3;
          config.sink.frame({ kind: "delta", item, part: "text", idx: 0, text: "cwd " + config.cwd.slice(0, hidden) });
          // A period cannot start a scratch path or token, so the redactor will release the full suffix.
          config.sink.frame({ kind: "delta", item, part: "text", idx: 1, text: config.cwd.slice(hidden) + " end." });
          config.sink.record({ item, kind: "assistant_message", ts: Date.now(), status: "completed",
            data: { text: `cwd ${config.cwd} end. ${basename(config.cwd)}`, cwd: config.cwd } });
          return startRun(input);
        };
        return adapter;
      },
    });
    const descriptor = f.newThread();
    const create = { op: "thread_create", ...descriptor, project: null, runtime: "fake" };
    const peer = new TestClient(f.peer, () => f.relay.port!, f.machine, f.client.list, true);
    await peer.connect();
    try { expect(await peer.call(create)).toMatchObject({ outcome: "rejected", reason: "not_client" }); }
    finally { peer.disconnect(); }
    for (const bad of [{ path: "forbidden" }, { workspace: "shared" }, { base: null }, { worktree: false }]) {
      expect(await f.client.call({ ...create, ...bad })).toMatchObject({ outcome: "rejected", reason: "invalid" });
    }
    expect(await f.client.call(create)).toMatchObject({ outcome: "accepted", disposition: "applied" });
    const { thread } = descriptor;
    const info = store.thread(thread)!;
    expect(info.project).toBeNull();
    expect(basename(info.cwd)).toMatch(/^scr_[a-z2-7]{52}$/u);
    expect(info.cwd.includes(thread)).toBe(false);
    expect(info.scratch?.pin?.path).toBe(info.cwd);
    expect(statSync(info.cwd).mode & 0o777).toBe(0o700);
    expect(store.log.db.query("PRAGMA user_version").get()).toEqual({ user_version: 3 });
    const accountKeys = new Keyring(f.account);
    accountKeys.add(f.accountMaterial);
    f.client.ws!.send(JSON.stringify({ v: 0, t: "discs", account: f.account }));
    const discovery = () => {
      const latest = f.client.inbox.filter(row => row.t === "disc" && row.author === f.machine.device).at(-1);
      return latest && openDiscovery(latest, { list: f.client.list, accountKeys }).inventory;
    };
    await until(() => !!discovery(), 3000, "scratch capability");
    const inventory = discovery()!;
    expect(inventory.scratchThreads).toBe(true);
    expect(JSON.stringify(inventory)).not.toContain(basename(info.cwd));
    await f.follow(thread);
    expect(await f.client.waitFor(thread, body => body.kind === "thread")).toMatchObject({ data: { project: null } });

    expect(await f.client.call({ ...create, project: f.project.id })).toMatchObject({ outcome: "rejected", reason: "thread_exists" });
    expect(await f.client.call({ op: "workspace_action", action: "pin", workspace: thread })).toMatchObject({ outcome: "rejected", reason: "unknown_project" });
    expect(await f.client.call({ op: "permission_rule_edit", scope: "project", project: null, effect: "allow", tool: "Read",
      pattern: { kind: "path_glob", glob: "**" } })).toMatchObject({ outcome: "rejected", reason: "scope_not_offered" });
    expect(await f.client.call({ op: "fs.readFile", thread, epoch: 0, path: "missing" })).toMatchObject({ outcome: "rejected", reason: "not_found" });
    const portRequest = directId();
    const expiresAt = Date.now() + 3000;
    f.client.ws!.send(buildPortMessage(f.client.list, f.client.keys, f.machine.device,
      { op: "port_preview_start", thread, listener: portHandle(), expiresAt }, portRequest));
    const direct = () => f.client.inbox.find(row => row.t === "device_direct" &&
      (row.cmd as { id?: string } | undefined)?.id?.startsWith("tun_"));
    await until(() => !!direct(), 2000, "scratch preview refusal");
    expect(openPortMessage(direct(), f.client.list, f.client.keys).body)
      .toMatchObject({ op: "port_reply", replyTo: portRequest, error: "unavailable" });

    const overBudget = join(info.cwd, "sparse");
    writeFileSync(overBudget, "");
    truncateSync(overBudget, 1_073_741_824);
    const send = { op: "send", thread, text: "hello", delivery: "new" };
    expect(await f.client.call(send)).toMatchObject({ outcome: "rejected", reason: "unavailable" });
    truncateSync(overBudget, 0);
    expect(await f.client.call(send)).toMatchObject({ outcome: "accepted" });
    const projected = await f.client.waitFor(thread, body => body.item === "itm_scratch_output");
    expect(projected.data).toEqual({ text: "cwd [scratch] end. [scratch]" });
    await until(() => (f.client.frames.get(thread)?.filter(frame => frame.item === "itm_scratch_output").length ?? 0) === 2,
      2000, "split scratch deltas");
    const wire = f.client.frames.get(thread)!.filter(frame => frame.item === "itm_scratch_output");
    expect(wire.map(frame => frame.text).join("")).toBe("cwd [scratch] end.");
    await f.client.waitFor(thread, body => body.kind === "run" && body.status === "completed");
    expect(await f.client.call({ op: "thread_runtime_switch", thread, expectedRuntimeEpoch: 0, runtime: "codex" }))
      .toMatchObject({ outcome: "accepted" });
    expect(store.runtimeHandoff(thread)?.source).toMatchObject({ project: null, workspace: thread, head: null });
    expect(await f.client.call(create)).toMatchObject({ outcome: "accepted" });

    const second = await f.createThread("fake", { project: null });
    expect(store.thread(second)?.cwd).not.toBe(info.cwd);
    renameSync(info.cwd, info.cwd + "-replaced");
    mkdirSync(info.cwd, { mode: 0o700 });
    expect(await f.client.call(create)).toMatchObject({ outcome: "rejected", reason: "unavailable" });
    expect(await f.client.call(send)).toMatchObject({ outcome: "rejected", reason: "unavailable" });
  } finally { await f.cleanup(); }
});

scratchTest("scratch limits new allocations and retains all completed directories", async () => {
  const f = await fixture({ signedRelay: true });
  try {
    const { bosund, store } = await f.bosund();
    const dirs: string[] = [];
    for (let index = 0; index < 64; index++) {
      const descriptor = f.newThread();
      expect(await f.client.call({ op: "thread_create", ...descriptor, project: null, runtime: "fake" }))
        .toMatchObject({ outcome: "accepted" });
      dirs.push(store.thread(descriptor.thread)!.cwd);
    }
    expect(new Set(dirs).size).toBe(64);
    expect(store.scratchAllocations()).toBe(64);
    expect(await f.client.call({ op: "thread_create", ...f.newThread(), project: null, runtime: "fake" }))
      .toMatchObject({ outcome: "rejected", reason: "unavailable" });
    const retained = join(dirs[0]!, "retain");
    writeFileSync(retained, "fixture data");
    await bosund.stop();
    expect(statSync(retained).size).toBe(12);
  } finally { await f.cleanup(); }
}, 12_000);

scratchTest("queued scratch work is rechecked at dispatch while an existing run can still stop", async () => {
  const f = await fixture({ signedRelay: true });
  try {
    const { store } = await f.bosund();
    const thread = await f.createThread("fake", { project: null });
    await f.client.waitFor(thread, body => body.kind === "thread");
    const active = await f.client.call({ op: "send", thread, delivery: "new", text: "hold" });
    expect(active.run).toBeString();
    await f.client.waitFor(thread, body => body.kind === "run" && body.run === active.run && body.status === "running");
    const queued = await f.client.call({ op: "send", thread, delivery: "queue", text: "later" });
    expect(queued).toMatchObject({ outcome: "accepted", disposition: "queued" });
    const file = join(store.thread(thread)!.cwd, "sparse");
    writeFileSync(file, "");
    truncateSync(file, 1_073_741_824);
    expect(await f.client.call({ op: "interrupt", thread, run: active.run })).toMatchObject({ outcome: "accepted" });
    await f.client.waitFor(thread, body => body.item === queued.item && body.status === "pending" &&
      (body.data.dispatch as { state?: string; reason?: string } | undefined)?.reason === "unavailable");
    expect(f.adapters.flatMap(adapter => adapter.delivered).some(input => input.text === "later")).toBe(false);
    truncateSync(file, 0);
    expect(await f.client.call({ op: "queue_edit", thread, queuedItem: queued.item, retry: true }))
      .toMatchObject({ outcome: "accepted" });
    await f.client.waitFor(thread, body => body.kind === "assistant_message" && body.data.text === "echo: later");
  } finally { await f.cleanup(); }
});

scratchTest("a scratch directory that fills during adapter preflight refuses the exact turn", async () => {
  const f = await fixture({ signedRelay: true });
  try {
    const { store } = await f.bosund({ openAdapter: async (_info, config) => {
      const adapter = await FakeRuntimeAdapter.open(config);
      const start = adapter.startRun.bind(adapter);
      adapter.startRun = async input => {
        await Bun.sleep(0);
        const file = join(config.cwd, "late-sparse");
        writeFileSync(file, "");
        truncateSync(file, 1_073_741_824);
        const code = dispatchRefusal(input.canDispatch);
        return code ? { ok: false, code } : start(input);
      };
      return adapter;
    } });
    const thread = await f.createThread("fake", { project: null });
    await f.client.waitFor(thread, body => body.kind === "thread");
    const result = await f.client.call({ op: "send", thread, delivery: "new", text: "late" });
    expect(result).toMatchObject({ outcome: "rejected", reason: "unavailable" });
    expect(store.items(thread, "run")).toHaveLength(0);
    expect(store.item(thread, result.item!)).toMatchObject({ status: "pending", data: { dispatch: { state: "refused" } } });
  } finally { await f.cleanup(); }
});

scratchTest("scratch resumes after a lost grant acknowledgment with its original token, key and directory", async () => {
  const f = await fixture({ signedRelay: true });
  try {
    const first = await f.bosund();
    const { thread, nonce } = f.newThread();
    const body = { op: "thread_create", thread, nonce, project: null, runtime: "fake" };
    const receiver = first.bosund as unknown as { onMessage(msg: RelayMessage): void };
    const receive = receiver.onMessage.bind(receiver);
    const dropped = spyOn(receiver, "onMessage").mockImplementation(msg => {
      if (msg.t !== "granted" || msg.scope !== thread || msg.to !== f.machine.device) receive(msg);
    });
    const id = await f.client.command(body);
    await until(() => f.relay.store.genesisGrant(f.account, thread) !== undefined, 3000, "scratch grant stored");
    const intent = first.store.preparedThread(thread)!;
    expect(intent.scratch?.pin?.path).toBe(intent.cwd);
    expect(first.store.thread(thread)).toBeNull();
    const grant = first.identity.pendingGrant(thread, "k1", f.machine.device);
    expect(grant).toBeDefined();
    await first.bosund.stop();
    dropped.mockRestore();
    first.store.close();

    const restarted = await f.bosund();
    expect(await f.client.result(id)).toMatchObject({ outcome: "accepted", thread });
    expect(restarted.store.thread(thread)?.scratch).toEqual(intent.scratch);
    expect(restarted.store.scratchAllocations()).toBe(1);
    expect(restarted.store.preparedThread(thread)).toBeNull();
    expect(f.relay.store.genesisGrant(f.account, thread)).toBe(grant!);
    expect(await f.client.call(body)).toMatchObject({ outcome: "accepted" });
  } finally { await f.cleanup(); }
});

test("a legacy shared-token writer refuses a signed scratch choice", async () => {
  const f = await fixture();
  try {
    await f.bosund();
    expect(await f.client.call({ op: "thread_create", ...f.newThread(), project: null, runtime: "fake" }))
      .toMatchObject({ outcome: "rejected", reason: "unsupported_op" });
  } finally { await f.cleanup(); }
});
