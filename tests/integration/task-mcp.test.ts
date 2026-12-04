import { expect, test } from "bun:test";
import { sha256 } from "@bosun/crypto";
import { buildGrant, committedAccountKey, cutoffFor, deviceSigner, keyActiveEntry, openCommand, revokeEntry } from "@bosun/identity";
import { mkdirSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { Bosund } from "../../apps/bosund/src/bosund.ts";
import type { DiscoveryInventory } from "../../apps/bosund/src/inventory/discovery.ts";
import type { RuntimeInventory } from "../../apps/bosund/src/inventory/types.ts";
import { MachineIdentity } from "../../apps/bosund/src/identity.ts";
import { StaticProjectRegistry } from "../../apps/bosund/src/projects.ts";
import type { DaemonStore } from "../../apps/bosund/src/store.ts";
import { taskResultReceipt } from "../../apps/bosund/src/subtasks/mcp.ts";
import { openCodexAdapter } from "../../apps/bosund/src/adapters/codex/index.ts";
import { FakeRuntimeAdapter } from "../../apps/bosund/src/adapters/fake.ts";
import { type AdapterConfig } from "../../apps/bosund/src/adapters/types.ts";
import { createReference, MAX_SNAPSHOT_BYTES, type ReferenceSource } from "../../apps/bosund/src/refs/index.ts";
import { TestClient, fixture, fixtureStore, relayUrl, until } from "../../apps/bosund/src/testing/e2e.ts";
import { timelineItem } from "../../apps/client/src/data/record-view.ts";
import { b64u, openRecord } from "@bosun/protocol";
import { envelopeHash } from "../../apps/bosund/src/writer.ts";

async function activateDiscoveryKey(f: Awaited<ReturnType<typeof fixture>>) {
  const list = f.client.list;
  const material = committedAccountKey(f.account, f.accountMaterial);
  const recipients = [f.client.keys, f.machine, f.peer].map(device => ({ id: device.device, box: device.box.publicKey }));
  recipients.push({ id: f.account, box: list.accountKeys.rbox });
  for (const recipient of recipients) {
    const grant = buildGrant(material, recipient, f.client.keys, list);
    f.client.ws!.send(JSON.stringify(grant));
    await until(() => f.client.inbox.some(message => message.t === "granted" && message.to === grant.to &&
      message.scope === f.account && message.key === material.key), 3000, "account key grant");
  }
  const activation = keyActiveEntry(list, deviceSigner(f.client.keys), material.key, Date.now());
  list.append(activation);
  await f.client.publish(activation);
}

test("a live session stages only its own refs and a client-signed exact approval releases one sealed task", async () => {
  const f = await fixture({ signedRelay: true });
  const bindings = new Map<string, NonNullable<AdapterConfig["taskMcp"]>>();
  const peer = new TestClient(f.peer, () => f.relay.port!, f.machine, f.client.list, true);
  try {
    const { bosund, store, identity } = await f.bosund({
      taskMcp: {
        targets: () => [{
          device: f.peer.device, name: "fixture", online: true, lastSeen: 1,
          projects: [{ id: f.project.id, name: "fixture" }],
          runtimes: [{ id: "codex", loggedIn: true, models: ["fixture"], limited: false }], policy: "accept",
        }],
        cap: () => "approval_required",
      },
      openAdapter: async (_info, config) => {
        if (config.taskMcp) bindings.set(config.thread, config.taskMcp);
        const adapter = await FakeRuntimeAdapter.open(config);
        return Object.assign(adapter, { route: { provider: "claude", model: null, mode: "approval_required" as const } });
      },
    });
    const thread = await f.createThread("claude");
    const foreign = await f.createThread("claude");
    for (const t of [thread, foreign]) {
      const start = await f.client.call({ op: "send", thread: t, text: "hold parent", delivery: "new" });
      expect(start.outcome).toBe("accepted");
      expect(bosund.threads.get(t)?.activeRun).toBeString();
    }
    const last = store.lastEnvelope(thread)!;
    const key = identity.threadKey(thread);
    const capture = await createReference({
      thread, writer: { deviceId: f.machine.device, signingSeed: f.machine.sign.seed }, threadKey: key,
      epoch: last.epoch, seq: last.seq + 1, prev: envelopeHash(last),
    }, { type: "message_text", text: "private content" });
    const record = openRecord(capture.envelope, {
      thread, writer: identity.list.writer(f.machine.device), threadKeys: () => key.key,
    });
    if (!record.supported) throw new Error("Expected an owned reference");
    bosund.threads.get(thread)!.writer.write(record.body);

    const call = (t: string, name: string, args: unknown, request = 1) =>
      bindings.get(t)!.call(name, args, request, new AbortController().signal).then(reply => JSON.parse(reply.content[0]!.text));
    expect(await call(thread, "read_ref", { ref: capture.ref })).toMatchObject({ text: "private content" });
    expect(await call(foreign, "read_ref", { ref: capture.ref })).toEqual({ error: "not_found" });

    const body = { target: f.peer.device, project: f.project.id, runtime: "codex", model: "fixture",
      text: "synthetic prompt", refs: [{ ref: capture.ref }] };
    expect(await call(foreign, "spawn_task", body)).toEqual({ error: "invalid" });
    const first = call(thread, "spawn_task", body, 2);
    const retry = call(thread, "spawn_task", body, 2);
    const card = await f.client.waitFor(thread, b => b.kind === "approval_request" && b.status === "waiting", "task approval");
    expect(timelineItem(card)).toMatchObject({ type: "tool", tool: { name: "spawn_task", args: expect.arrayContaining([
      ["text", body.text], ["target", body.target], ["mode", "approval_required"],
    ]) } });
    const approve = { op: "approve", thread, request: card.data.request, bind: card.data.bind, decision: "approve_once", scope: "once" };
    const pending = () => f.relay.store.pending(f.peer.device, Date.now(), f.account);
    expect(pending()).toEqual([]);
    await peer.connect();
    expect(await peer.call(approve)).toMatchObject({ outcome: "rejected", reason: "not_client" });
    expect(await f.client.call({ ...approve, bind: "tampered" })).toMatchObject({ outcome: "rejected", reason: "bind_mismatch" });
    expect(pending()).toEqual([]);
    expect(await f.client.call(approve)).toMatchObject({ outcome: "accepted" });
    const spawned = await first;
    expect(await retry).toEqual(spawned);
    expect(spawned).toMatchObject({ state: "requested" });
    await until(() => pending().length === 1, 3000, "sealed spawn");
    const envelope = pending()[0]!;
    expect(envelope.envelope).not.toContain(body.text);
    const opened = openCommand(JSON.parse(envelope.envelope), { list: f.client.list, me: f.peer }).body;
    expect(opened).toMatchObject({ op: "task_spawn", task: spawned.task, attempt: spawned.attempt, ...body });
    expect(opened.refs).toEqual([{ ref: capture.ref }]); // This target did not advertise support for reference copies.
    expect(await call(foreign, "task_status", { tasks: [spawned.task] })).toEqual({ error: "unknown_task" });
    expect(await peer.call({ op: "task_ack", task: spawned.task, attempt: spawned.attempt, state: "accepted" }))
      .toMatchObject({ outcome: "accepted" });
    expect(await peer.call({ op: "read_ref", ref: capture.ref })).toMatchObject({ outcome: "accepted" });
    expect(await call(thread, "cancel_task", { task: spawned.task }, 3)).toMatchObject({ state: "cancelling" });
    expect(await peer.call({ op: "read_ref", ref: capture.ref })).toMatchObject({ outcome: "rejected", reason: "not_found" });
  } finally {
    peer.disconnect();
    await f.cleanup();
  }
});

test("a late dependency publishes its signed final text before it creates any new spawn", async () => {
  const f = await fixture({ signedRelay: true });
  const peer = new TestClient(f.peer, () => f.relay.port!, f.machine, f.client.list, true);
  let mcp: NonNullable<AdapterConfig["taskMcp"]> | undefined;
  try {
    const { bosund, store } = await f.bosund({
      taskMcp: {
        targets: () => [{
          device: f.peer.device, name: "fixture", online: true, lastSeen: 1,
          projects: [{ id: f.project.id, name: "fixture" }],
          runtimes: [{ id: "codex", loggedIn: true, models: [], limited: false }], policy: "accept",
        }],
        cap: () => "approval_required",
      },
      openAdapter: async (_info, config) => {
        mcp = config.taskMcp;
        return Object.assign(await FakeRuntimeAdapter.open(config), {
          route: { provider: "claude", model: null, mode: "approval_required" as const },
        });
      },
    });
    const thread = await f.createThread("claude");
    await f.client.call({ op: "send", thread, text: "hold parent", delivery: "new" });
    let id = 0;
    const call = (name: string, args: object) => mcp!.call(name, args, ++id, new AbortController().signal)
      .then(reply => JSON.parse(reply.content[0]!.text));
    const spawn = { target: f.peer.device, project: f.project.id, runtime: "codex", text: "follow the prerequisite" };
    const waiting = (label: string, previous?: string) => f.client.waitFor(thread, item => item.kind === "approval_request" &&
      item.status === "waiting" && item.item !== previous, label);
    const decision = (card: { data: Record<string, unknown> }, choice: string) => ({
      op: "approve", thread, request: card.data.request, bind: card.data.bind, decision: choice, scope: "once",
    });
    const first = call("spawn_task", spawn);
    const firstCard = await waiting("first approval");
    await f.client.call(decision(firstCard, "approve_once"));
    const dependency = await first;

    const blocked = await call("spawn_task", { ...spawn, dependsOn: [dependency.task], include: "results" });
    const countSpawns = () => store.log.db.query<{ count: number }, []>(
      "SELECT COUNT(*) AS count FROM ref_task_outbox",
    ).get()!.count;
    expect(blocked.state).toBe("blocked");
    expect(countSpawns()).toBe(1);
    await peer.connect();
    for (const state of ["accepted", "running", "done"]) {
      await peer.call({ op: "task_ack", task: dependency.task, attempt: dependency.attempt, state,
        ...(state === "done" && { result: "pinned output" }) });
    }

    const nextCard = await waiting("late final approval", firstCard.item);
    const staged = bosund.subtasks!.journal.parent(blocked.attempt)?.staged;
    expect(staged?.spawn.text).toContain("pinned output");
    expect(nextCard.data.action).toMatchObject({ input: {
      text: staged?.spawn.text, dependencies: [{ task: dependency.task, attempt: dependency.attempt, resultDigest: expect.any(String) }],
    } });
    expect(countSpawns()).toBe(1);
    const release = decision(nextCard, "approve_once");
    const approval = await f.client.call(release, { id: "cmd_approve_staged" });
    expect(approval).toMatchObject({ outcome: "accepted" });
    expect(countSpawns()).toBe(2);
    expect(await f.client.call(release, { id: "cmd_approve_staged" })).toEqual(approval);
    expect(bosund.subtasks!.parent(blocked.task)).toMatchObject({ state: "requested" });
    expect(await f.client.call(decision(nextCard, "approve_once"))).toMatchObject({ outcome: "rejected" });
    expect(countSpawns()).toBe(2);
  } finally {
    peer.disconnect();
    await f.cleanup();
  }
});

test("two signed daemons fence native steer and recover a revoked target while the parent is offline", async () => {
  const f = await fixture({ signedRelay: true });
  const policyClient = new TestClient(f.client.keys, () => f.relay.port!, f.peer, f.client.list, true);
  const peerHome = join(f.dir, "peer-state");
  const peerStore = fixtureStore(peerHome);
  const directory = (device: string) => ({
    targets: () => [{
      device, name: "fixture", online: true, lastSeen: 1,
      projects: [{ id: f.project.id, name: "fixture" }],
      runtimes: [{ id: "codex", loggedIn: true, models: [], limited: false }], policy: "accept" as const,
    }],
    cap: () => "auto" as const,
  });
  const target = new Bosund({
    home: peerHome, store: peerStore, identity: new MachineIdentity(f.peer, f.account, peerStore.log.db),
    relay: { url: relayUrl(f.relay.port!) }, projects: new StaticProjectRegistry([f.project]),
    log: line => f.logs.push(line), heartbeatMs: 0,
    taskMcp: { ...directory(f.peer.device), admit: () => ({ state: "accepted", cap: "auto" }) },
    openAdapter: async (_info, config) => Object.assign(await FakeRuntimeAdapter.open(config), { runtime: "codex" }),
  });
  let mcp: NonNullable<AdapterConfig["taskMcp"]> | undefined;
  try {
    await target.start();
    await policyClient.connect();
    const { bosund, store } = await f.bosund({
      taskMcp: directory(f.peer.device),
      openAdapter: async (_info, config) => {
        mcp = config.taskMcp;
        return Object.assign(await FakeRuntimeAdapter.open(config), { route: { provider: "claude", model: null, mode: "full_access" as const } });
      },
    });
    const thread = await f.createThread("claude", { mode: "auto" });
    const started = await f.client.call({ op: "send", thread, text: "hold parent", delivery: "new" });
    expect(started.outcome).toBe("accepted");
    let sequence = 0;
    const signal = new AbortController().signal;
    const response = (tool: string, args: object) => mcp!.call(tool, args, ++sequence, signal);
    const call = async (tool: string, args: object) => JSON.parse((await response(tool, args)).content[0]!.text);
    const childPrompt = "hold child\nfixture detail";
    const { task, attempt } = await call("spawn_task", {
      target: f.peer.device, project: f.project.id, runtime: "codex", text: childPrompt,
    });
    await until(() => target.subtasks.journal.target(attempt)?.state === "pending_policy", 3000, "verified task policy offer");
    const policyRow = target.subtasks.journal.target(attempt)!;
    const offered = policyRow.policyOffer;
    expect(offered?.data.attempt).toBe(attempt);
    expect(peerStore.thread(policyRow.childThread!)).toBeNull();
    expect(await policyClient.call({ op: "task_decide", task, attempt, request: offered!.data.request,
      spawnDigest: offered!.data.spawnDigest, decision: "accept" })).toMatchObject({ outcome: "accepted" });
    const running = await f.client.waitFor(thread, r => r.item === task && r.data.state === "running", "child running");
    expect(running.data.run).toBeString();
    expect(await call("send_to_task", { task, text: "old", delivery: "steer", expectedRun: "run_old" }))
      .toEqual({ task, attempt, outcome: "stale_run" });
    expect(await call("send_to_task", { task, text: "hold queued follow-up", delivery: "queue" }))
      .toEqual({ task, attempt, outcome: "queued" });
    const wait = response("task_status", { tasks: [task], wait: { until: "all", timeoutSec: 4 } });
    expect(await call("send_to_task", { task, text: "finish", delivery: "steer", expectedRun: running.data.run }))
      .toEqual({ task, attempt, run: running.data.run, outcome: "dispatched" });
    const followUp = await f.client.waitFor(thread, r => r.item === task && r.data.state === "running" &&
      r.data.run !== running.data.run, "follow-up run stays in the current attempt");
    expect(await call("send_to_task", { task, text: "stale now", delivery: "steer", expectedRun: running.data.run }))
      .toEqual({ task, attempt, outcome: "stale_run" });
    expect(await call("send_to_task", { task, text: "finish", delivery: "steer", expectedRun: followUp.data.run }))
      .toEqual({ task, attempt, run: followUp.data.run, outcome: "dispatched" });
    const first = await wait;
    expect(JSON.parse(first.content[0]!.text)).toMatchObject({ tasks: [{ task, attempt, state: "done", result: "finished" }] });
    const receipt = taskResultReceipt(first.content);
    expect(receipt).toBeString();
    expect(await call("task_status", { tasks: [task] })).toMatchObject({ tasks: [{ state: "done", delivered: "pending" }] });
    expect((await call("task_status", { tasks: [task] })).tasks[0].result).toBeUndefined();
    mcp!.receipt?.("wrong_run", receipt!);
    expect(bosund.subtasks!.journal.resultDelivery(attempt)).toBe("claimed");
    mcp!.receipt?.(bosund.threads.get(thread)!.activeRun!, receipt!);
    expect(await call("task_status", { tasks: [task] })).toMatchObject({ tasks: [{ result: "finished", delivered: true, reread: true }] });
    const child = running.data.childThread as string;
    const sent = peerStore.items(child, "user_message", "completed");
    expect(sent.map(item => item.data.text)).toEqual([childPrompt, "finish", "hold queued follow-up", "finish"]);
    expect(sent.every(item => item.data.origin === "agent" && item.data.from === thread)).toBe(true);
    expect(peerStore.item(child, "itm_thread")?.data).toMatchObject({ title: "hold child", parent: { thread, task, attempt } });
    expect(await call("send_to_task", { task, text: "after completion", delivery: "queue" }))
      .toEqual({ task, attempt, outcome: "queued" });
    await until(() => peerStore.items(child, "user_message", "completed").some(item =>
      item.data.text === "after completion" && item.data.origin === "agent" && item.data.from === thread), 3000, "finished child follow-up");
    expect(await call("task_status", { tasks: [task] })).toMatchObject({ tasks: [{ attempt, state: "done", result: "finished" }] });
    expect(await policyClient.call({ op: "send", thread: child, text: "signed user follow-up", delivery: "queue" }))
      .toMatchObject({ outcome: "accepted", disposition: "queued" });
    await until(() => peerStore.items(child, "user_message", "completed").some(item =>
      item.data.text === "signed user follow-up" && item.data.origin === "user" && item.data.from === f.client.keys.device),
    3000, "signed user provenance");

    const pending = await call("spawn_task", {
      target: f.peer.device, project: f.project.id, runtime: "codex", text: "hold before device removal",
    });
    await until(() => target.subtasks.journal.target(pending.attempt)?.state === "pending_policy", 3000, "second task offer");
    const removalOffer = target.subtasks.journal.target(pending.attempt)!.policyOffer!;
    expect(await policyClient.call({ op: "task_decide", task: pending.task, attempt: pending.attempt,
      request: removalOffer.data.request, spawnDigest: removalOffer.data.spawnDigest, decision: "accept" }))
      .toMatchObject({ outcome: "accepted" });
    const runningAtRemoval = await f.client.waitFor(thread,
      row => row.item === pending.task && row.data.state === "running", "second child running");
    const childAtRemoval = runningAtRemoval.data.childThread as string;
    await f.client.fetchGrants();
    const childKeys = f.client.keyrings.get(childAtRemoval)!;
    expect(childKeys.writer).toBe(f.peer.device);
    f.client.sub(childAtRemoval);
    await f.client.waitFor(childAtRemoval,
      row => row.kind === "user_message" && row.data.text === "hold before device removal", "verified child history");
    const anchor = f.client.cursors.get(childAtRemoval)!;
    const cutoff = cutoffFor(childKeys, { epoch: anchor.epoch, seq: anchor.lastAppliedSeq, hash: anchor.headHash });

    await bosund.stop();
    expect(bosund.subtasks.journal.parent(pending.attempt)?.state).toBe("running");
    store.close();
    const removal = revokeEntry(f.client.list, deviceSigner(f.client.keys), f.peer.device, Date.now(), [cutoff]);
    f.client.list.append(removal);
    await f.client.publish(removal);
    const recovered = await f.bosund({ taskMcp: directory(f.peer.device) });
    const failed = await f.client.waitFor(thread,
      row => row.item === pending.task && row.data.state === "failed", "signed recovered target_revoked card");
    expect(failed.data).toMatchObject({ attempt: pending.attempt, reason: "target_revoked" });
    expect(recovered.bosund.subtasks.journal.parent(pending.attempt)).toMatchObject({
      attempt: pending.attempt, state: "failed", proof: "revoked", outcome: { reason: "target_revoked" },
    });
    expect(recovered.identity.canWriteThread(thread)).toBe(true);
    expect(recovered.bosund.subtasks.journal.effects().some(({ effect }) =>
      effect.kind === "spawn" && effect.spawn.attempt === pending.attempt)).toBe(false);

  } finally {
    policyClient.disconnect();
    await target.stop();
    peerStore.close();
    await f.cleanup();
  }
});

test("signed child reads only shared captures and maps only its matching registered checkout", async () => {
  const f = await fixture({ signedRelay: true });
  const checkout = join(f.dir, "child-checkout");
  mkdirSync(checkout);
  const peerHome = join(f.dir, "reference-peer");
  const peerStore = fixtureStore(peerHome);
  const policy = new TestClient(f.client.keys, () => f.relay.port!, f.peer, f.client.list, true);
  const scopes = new Map<string, NonNullable<AdapterConfig["taskMcp"]>>();
  const inventory: DiscoveryInventory = {
    refreshRuntimes: async () => runtimes, inventory: () => runtimes, rateLimits: () => [],
    quotaSink: () => () => {}, accountFor: () => "unknown",
  };
  const runtimes: RuntimeInventory[] = [{
    id: "codex", name: "Codex", installed: true, path: null, version: null, login: "logged_in", accounts: [],
    health: { ok: true, checkedAt: Date.now(), failure: null },
  }];
  const openAdapter = async (_info: unknown, config: AdapterConfig) => {
    if (config.taskMcp) scopes.set(config.thread, config.taskMcp);
    return Object.assign(await FakeRuntimeAdapter.open(config), {
      runtime: "codex", route: { provider: "codex", model: null, mode: "approval_required" as const },
    });
  };
  const target = new Bosund({
    home: peerHome, store: peerStore, identity: new MachineIdentity(f.peer, f.account, peerStore.log.db),
    relay: { url: relayUrl(f.relay.port!) },
    projects: { resolve: id => id === f.project.id ? { id, path: checkout } : undefined,
      list: () => [{ id: f.project.id, path: checkout }] },
    discovery: { name: "Reference target", inventory }, openAdapter,
    log: line => f.logs.push(line), heartbeatMs: 0,
  });
  const path = "reference-fixture.txt";
  const selected = "captured from the source";
  const content = "outside capture\n" + selected + "\nlast line\n";
  const canonicalRemote = "https://example.invalid/bosun/refs";
  function git(cwd: string, ...args: string[]) {
    const result = Bun.spawnSync(["git", "-C", cwd, ...args]);
    if (result.exitCode !== 0) throw new Error(result.stderr.toString());
    return result.stdout.toString().trim();
  }
  let requestId = 0;
  const call = async (thread: string, tool: string, args: object) =>
    JSON.parse((await scopes.get(thread)!.call(tool, args, ++requestId, new AbortController().signal)).content[0]!.text);
  try {
    for (const [cwd, remote] of [[f.project.path, canonicalRemote], [checkout, "git@example.invalid:bosun/refs.git"]] as const) {
      await Bun.write(join(cwd, path), content);
      git(cwd, "init", "-q");
      git(cwd, "remote", "add", "origin", remote);
      git(cwd, "add", "--", path);
      git(cwd, "-c", "user.name=Bosun Fixture", "-c", "user.email=fixture@example.invalid",
        "-c", "commit.gpgsign=false", "commit", "-qm", "fixture");
    }
    await activateDiscoveryKey(f);
    await target.start();
    await policy.connect();
    const { bosund, identity, store } = await f.bosund({ discovery: { name: "Reference source", inventory }, openAdapter });
    await until(() => !!store.log.db.query("SELECT 1 FROM bosun_task_discovery WHERE author = ?").get(f.peer.device),
      3000, "signed target discovery");
    const thread = await f.createThread("codex");
    expect(await f.client.call({ op: "send", thread, text: "hold parent", delivery: "new" })).toMatchObject({ outcome: "accepted" });

    async function capture(source: ReferenceSource) {
      const last = store.lastEnvelope(thread)!;
      const key = identity.threadKey(thread);
      const item = await createReference({
        thread, writer: { deviceId: f.machine.device, signingSeed: f.machine.sign.seed }, threadKey: key,
        epoch: last.epoch, seq: last.seq + 1, prev: envelopeHash(last),
      }, source);
      const record = openRecord(item.envelope, { thread, writer: identity.list.writer(f.machine.device), threadKeys: () => key.key });
      if (!record.supported) throw new Error("expected reference");
      bosund.threads.get(thread)!.writer.write(record.body);
      return { ref: item.ref, at: record.body.ts };
    }
    const shared = await capture({ type: "file_range", root: f.project.path, path, lines: [2, 2] });
    const hidden = await capture({ type: "message_text", text: "unshared fixture text" });
    const spawn = { target: f.peer.device, project: f.project.id, runtime: "codex", text: "hold child" };
    const tooLarge = [];
    for (let n = 0; n < 6; n++) {
      const captureResult = await capture({ type: "message_text", text: "\\".repeat(MAX_SNAPSHOT_BYTES) });
      tooLarge.push({ ref: captureResult.ref });
    }
    expect(await call(thread, "spawn_task", { ...spawn, refs: tooLarge })).toEqual({ error: "too_large" });
    expect(store.log.db.query("SELECT 1 FROM ref_task_outbox").get()).toBeNull();
    const spawning = call(thread, "spawn_task", { ...spawn, refs: [{ ref: shared.ref }] });
    const approval = await f.client.waitFor(thread, record => record.kind === "approval_request" && record.status === "waiting", "source approval");
    expect(await f.client.call({ op: "approve", thread, request: approval.data.request, bind: approval.data.bind,
      decision: "approve_once", scope: "once" })).toMatchObject({ outcome: "accepted" });
    const { task, attempt } = await spawning;
    await until(() => target.subtasks.journal.target(attempt)?.state === "pending_policy", 3000, "signed target policy offer");
    const offer = target.subtasks.journal.target(attempt)!.policyOffer!.data;
    expect(await policy.call({ op: "task_decide", task, attempt, request: offer.request, spawnDigest: offer.spawnDigest,
      decision: "accept" })).toMatchObject({ outcome: "accepted" });
    const running = await f.client.waitFor(thread, item => item.item === task && item.data.state === "running", "child running");
    const child = String(running.data.childThread);
    const read = (ref: string, range?: [number, number]) => call(child, "read_ref", { ref, ...(range && { range }) });
    const original = {
      machine: f.machine.device, uri: "bosun://thread/" + thread + "/ref/" + shared.ref.slice(4), path, lines: [2, 2],
      base: { remote: canonicalRemote, commit: git(f.project.path, "rev-parse", "HEAD") },
      contentHash: b64u(sha256(new TextEncoder().encode(content))),
    };
    const mapped = { version: "match", path: join(checkout, path) };
    expect(await read(shared.ref)).toEqual({ ref: shared.ref, type: "file_range", source: "file", capturedAt: shared.at,
      text: content, mapping: mapped, original });
    expect(await read(hidden.ref)).toEqual({ error: "not_found" });
    expect(await read(shared.ref, [1, 1])).toMatchObject({ text: "outside capture", lines: [1, 1], original, mapping: mapped });
    expect(await read(shared.ref, [4, 4])).toEqual({ error: "invalid_range" });

    await Bun.write(join(f.project.path, path), "changed at source");
    expect(await read(shared.ref)).toMatchObject({ source: "snapshot", text: selected, lines: [2, 2], original, mapping: mapped });
    await Bun.write(join(checkout, path), "changed at target");
    expect(await read(shared.ref)).toMatchObject({ source: "snapshot", text: selected, mapping: { ...mapped, version: "changed" } });
    const outside = join(f.dir, "outside-project.txt");
    await Bun.write(outside, "outside-project sentinel");
    await Bun.file(join(checkout, path)).delete();
    symlinkSync(outside, join(checkout, path));
    expect(await read(shared.ref)).toMatchObject({ source: "snapshot", mapping: { version: "snapshot_only" } });
    await Bun.file(join(checkout, path)).delete();
    await Bun.write(join(checkout, path), content);
    git(checkout, "remote", "set-url", "origin", "https://example.invalid/somewhere-else");
    expect(await read(shared.ref)).toMatchObject({ source: "snapshot", text: selected, mapping: { version: "snapshot_only" } });

    const follow = await capture({ type: "terminal", text: "before\nshared command output", lines: [2, 2] });
    expect(await read(follow.ref)).toEqual({ error: "not_found" });
    const sending = call(thread, "send_to_task", { task, text: "hold follow-up", delivery: "queue", refs: [{ ref: follow.ref }] });
    const followApproval = await f.client.waitFor(thread, record => record.item !== approval.item &&
      record.kind === "approval_request" && record.status === "waiting", "follow-up approval");
    expect(await f.client.call({ op: "approve", thread, request: followApproval.data.request, bind: followApproval.data.bind,
      decision: "approve_once", scope: "once" })).toMatchObject({ outcome: "accepted" });
    expect(await sending).toMatchObject({ outcome: "queued" });
    expect(await read(follow.ref)).toMatchObject({ source: "snapshot", text: "shared command output", lines: [2, 2],
      original: { machine: f.machine.device, lines: [2, 2] } });

    const recovering = await capture({ type: "message_text", text: "capture from a recovered steer" });
    const recordProgress = peerStore.recordProgress.bind(peerStore);
    let acceptedAfterHandoff = false;
    peerStore.recordProgress = (...args: Parameters<DaemonStore["recordProgress"]>) => {
      const [sender, id, , , progress] = args;
      const staged = peerStore.pendingCommand(sender, id)?.progress;
      if (!acceptedAfterHandoff && progress.kind === "final" && progress.result.outcome === "accepted" &&
          staged?.kind === "handoff" && staged.taskReferences?.entries.some(entry => entry.ref === recovering.ref)) {
        acceptedAfterHandoff = true;
        throw new Error("fixture paused after native receipt and before final command progress");
      }
      recordProgress(...args);
    };
    const steering = call(thread, "send_to_task", { task, text: "hold steered input", delivery: "steer", expectedRun: running.data.run,
      refs: [{ ref: recovering.ref }] });
    const steerApproval = await f.client.waitFor(thread, record => record.item !== followApproval.item &&
      record.kind === "approval_request" && record.status === "waiting", "steer approval");
    expect(await f.client.call({ op: "approve", thread, request: steerApproval.data.request, bind: steerApproval.data.bind,
      decision: "approve_once", scope: "once" })).toMatchObject({ outcome: "accepted" });
    expect(await steering).toMatchObject({ outcome: "dispatched" });
    expect(acceptedAfterHandoff).toBe(true);
    expect(await read(recovering.ref)).toMatchObject({ source: "snapshot", text: "capture from a recovered steer" });

    const relayText = f.relay.store.db.query<{ envelope: string }, []>(
      "SELECT envelope FROM records UNION ALL SELECT envelope FROM mailbox",
    ).all().map(row => row.envelope).join("\n");
    for (const plaintext of [selected, path, "shared command output", "unshared fixture text"]) {
      expect(relayText).not.toContain(plaintext);
      expect(f.logs.join("\n")).not.toContain(plaintext);
    }
    const message = peerStore.items(child, "user_message")[0];
    expect(message?.data).toMatchObject({ text: spawn.text, refs: [{ ref: shared.ref }] });
    expect(JSON.stringify(message)).not.toContain(selected);
    await f.restartRelay(async () => {
      await until(() => !target.relayConnected, 3000, "target offline");
      expect(await read(shared.ref, [2, 2])).toMatchObject({ source: "snapshot", capturedAt: shared.at,
        text: selected, lines: [2, 2], original, mapping: { version: "snapshot_only" } });
      expect(await read(shared.ref, [1, 1])).toEqual({ error: "invalid_range" });
      expect(await read(hidden.ref)).toEqual({ error: "not_found" });
    });
  } finally {
    policy.disconnect();
    await target.stop();
    peerStore.close();
    await f.cleanup();
  }
}, 20_000);

test("signed child approval follows a Codex patch replacement and only its new bind can settle", async () => {
  const f = await fixture({ signedRelay: true });
  const peerHome = join(f.dir, "approval-peer");
  const peerStore = fixtureStore(peerHome);
  const client = new TestClient(f.client.keys, () => f.relay.port!, f.peer, f.client.list, true);
  const signal = join(f.dir, "replace-patch");
  const runtimes: RuntimeInventory[] = [{
    id: "codex", name: "Codex", installed: true, path: null, version: null, login: "logged_in", accounts: [],
    health: { ok: true, checkedAt: Date.now(), failure: null },
  }];
  const inventory: DiscoveryInventory = {
    refreshRuntimes: async () => runtimes, inventory: () => runtimes, rateLimits: () => [],
    quotaSink: () => () => {}, accountFor: () => "unknown",
  };
  const target = new Bosund({
    home: peerHome, store: peerStore, identity: new MachineIdentity(f.peer, f.account, peerStore.log.db),
    relay: { url: relayUrl(f.relay.port!) },
    projects: { resolve: id => id === f.project.id ? f.project : undefined, list: () => [f.project] },
    log: line => f.logs.push(line), heartbeatMs: 0,
    discovery: { name: "Approval target", inventory },
    openAdapter: async (_info, config) => openCodexAdapter({
      ...config, approvalPolicy: "untrusted",
      argv: [process.execPath, join(import.meta.dir, "../../apps/bosund/src/adapters/codex/fake-app-server.ts"),
        "task-approval-replacement", signal],
    }),
  });
  let mcp: NonNullable<AdapterConfig["taskMcp"]> | undefined;
  try {
    await activateDiscoveryKey(f);
    await target.start();
    await client.connect();
    const { bosund, store } = await f.bosund({
      discovery: { name: "Approval source", inventory },
      openAdapter: async (_info, config) => {
        mcp = config.taskMcp;
        return Object.assign(await FakeRuntimeAdapter.open(config), {
          route: { provider: "claude", model: null, mode: "full_access" as const },
        });
      },
    });
    await until(() => !!store.log.db.query("SELECT 1 FROM bosun_task_discovery WHERE author = ?").get(f.peer.device),
      3000, "verified target discovery");
    const thread = await f.createThread("claude", { mode: "auto" });
    expect(await f.client.call({ op: "send", thread, text: "hold parent", delivery: "new" })).toMatchObject({ outcome: "accepted" });
    const list = await mcp!.call("list_targets", {}, 1, new AbortController().signal);
    expect(JSON.parse(list.content[0]!.text)).toMatchObject({ machines: expect.arrayContaining([expect.objectContaining({
      device: f.peer.device, name: "Approval target", policy: "ask", projects: [{ id: f.project.id, name: f.project.id }],
    })]) });
    const result = await mcp!.call("spawn_task", {
      target: f.peer.device, project: f.project.id, runtime: "codex", text: "synthetic change",
    }, 2, new AbortController().signal);
    const { task, attempt } = JSON.parse(result.content[0]!.text);
    await until(() => target.subtasks.journal.target(attempt)?.state === "pending_policy", 3000, "verified task policy offer");
    const policyRow = target.subtasks.journal.target(attempt)!;
    const offered = policyRow.policyOffer;
    expect(offered?.data.attempt).toBe(attempt);
    expect(peerStore.thread(policyRow.childThread!)).toBeNull();
    expect(await client.call({ op: "task_decide", task, attempt, request: offered!.data.request,
      spawnDigest: offered!.data.spawnDigest, decision: "accept" })).toMatchObject({ outcome: "accepted" });
    const approvalId = (data: Record<string, unknown>) => (data.pending as { approval?: string } | undefined)?.approval;
    const first = await f.client.waitFor(thread, item => item.item === task && item.data.state === "waiting_approval", "early child approval");
    const childThread = first.data.childThread as string;
    await f.follow(childThread);
    const old = await f.client.waitFor(childThread, item => item.item === approvalId(first.data) && item.status === "waiting", "old child action");
    expect(first.data.run).toBe(old.run);
    const patchDigest = (version: number) => b64u(sha256(new TextEncoder().encode("@@ -1 +1 @@\n-before\n+after-" + version)));
    expect(old.data.action).toMatchObject({ changes: [{ diffSha256: patchDigest(1) }] });

    await Bun.write(signal, "");
    const replaced = await f.client.waitFor(thread, item => item.item === task && item.data.state === "waiting_approval" &&
      approvalId(item.data) !== old.item, "replacement on the parent card");
    expect(replaced.data).toMatchObject({ attempt, run: old.run });
    const next = await f.client.waitFor(childThread, item => item.item === approvalId(replaced.data) && item.status === "waiting", "new child action");
    expect(next.data.action).toMatchObject({ changes: [{ diffSha256: patchDigest(2) }] });
    expect(next.data.request).not.toBe(old.data.request);
    expect(next.data.bind).not.toBe(old.data.bind);
    await f.client.waitFor(childThread, item => item.item === old.item && item.status === "cancelled", "withdrawn child action");
    const parentChanges = f.client.bodies(thread).filter(item => item.item === task);
    expect(parentChanges.slice(parentChanges.findIndex(item => approvalId(item.data) === old.item)).map(item => item.data.state))
      .toEqual(["waiting_approval", "waiting_approval"]);

    const decide = (request: unknown, bind: unknown) =>
      client.call({ op: "approve", thread: childThread, request, bind, decision: "approve_once", scope: "once" });
    expect(await decide(old.data.request, old.data.bind)).toMatchObject({ outcome: "rejected", reason: "unknown_request" });
    expect(await decide(next.data.request, old.data.bind)).toMatchObject({ outcome: "rejected", reason: "bind_mismatch" });
    expect(bosund.subtasks!.parent(task)?.outcome?.pending).toEqual({ approval: next.item });
    expect(await decide(next.data.request, next.data.bind)).toMatchObject({ outcome: "accepted" });
    await f.client.waitFor(childThread, item => item.item === next.item && item.status === "completed", "native settlement");
    const settled = await f.client.waitFor(thread, item => item.item === task && item.data.state === "running", "cleared parent approval");
    expect(settled.data).toMatchObject({ attempt, run: old.run });
    expect(settled.data.pending).toBeUndefined();
  } finally {
    client.disconnect();
    await target.stop();
    peerStore.close();
    await f.cleanup();
  }
});
