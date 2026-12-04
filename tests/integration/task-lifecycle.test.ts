import { expect, test } from "bun:test";
import { addEntry, buildCommand, createDevice, deviceSigner, joinRequest, revokeEntry } from "@bosun/identity";
import { join } from "node:path";
import { Bosund } from "../../apps/bosund/src/bosund.ts";
import { FakeRuntimeAdapter } from "../../apps/bosund/src/adapters/fake.ts";
import type { AdapterConfig } from "../../apps/bosund/src/adapters/types.ts";
import { MachineIdentity } from "../../apps/bosund/src/identity.ts";
import { StaticProjectRegistry } from "../../apps/bosund/src/projects.ts";
import { fixture, fixtureStore, relayUrl, TestClient, until } from "../../apps/bosund/src/testing/e2e.ts";

test("a real mailbox recovers offline delivery, stalls on missing heartbeats, and retires before reassigning", async () => {
  const f = await fixture({ signedRelay: true });
  let parentNow = Date.now(), targetNow = parentNow;
  const interruptRequested = Promise.withResolvers<void>();
  const releaseInterrupt = Promise.withResolvers<void>();
  const targetHome = join(f.dir, "lifecycle-target");
  const targetStore = fixtureStore(targetHome);
  const client = new TestClient(f.client.keys, () => f.relay.port!, f.peer, f.client.list, true);
  const directory = {
    targets: () => [f.peer.device, f.machine.device].map(device => ({
      device, name: "fixture", online: true, lastSeen: 1,
      projects: [{ id: f.project.id, name: "fixture" }],
      runtimes: [{ id: "codex", loggedIn: true, models: [], limited: false }], policy: "accept" as const,
    })),
    cap: () => "auto" as const,
  };
  const target = new Bosund({
    home: targetHome, store: targetStore, identity: new MachineIdentity(f.peer, f.account, targetStore.log.db),
    relay: { url: relayUrl(f.relay.port!) }, projects: new StaticProjectRegistry([f.project]),
    heartbeatMs: 100, now: () => targetNow, log: line => f.logs.push(line),
    taskMcp: { ...directory, admit: spawn => spawn.text === "logged out"
      ? { state: "not_started", reason: "runtime_logged_out" } : { state: "accepted", cap: "auto" } },
    openAdapter: async (_info, config) => {
      const adapter = await FakeRuntimeAdapter.open(config);
      return Object.assign(adapter, {
        interrupt: async (input: Parameters<FakeRuntimeAdapter["interrupt"]>[0]) => {
          interruptRequested.resolve();
          await releaseInterrupt.promise;
          return FakeRuntimeAdapter.prototype.interrupt.call(adapter, input);
        },
      });
    },
  });
  let mcp: AdapterConfig["taskMcp"];
  try {
    const obsolete = createDevice("client");
    const signer = deviceSigner(f.client.keys);
    const add = addEntry(f.client.list, signer, joinRequest(obsolete, f.account), parentNow);
    f.client.list.append(add);
    await f.client.publish(add);
    const { bosund } = await f.bosund({
      now: () => parentNow, taskMcp: directory,
      openAdapter: async (info, config) => {
        if (info.runtime === "codex") return FakeRuntimeAdapter.open(config);
        mcp = config.taskMcp;
        return Object.assign(await FakeRuntimeAdapter.open(config), { route: { provider: "claude", model: null, mode: "full_access" as const } });
      },
    });
    const thread = await f.createThread("claude", { mode: "auto" });
    expect(await f.client.call({ op: "send", thread, text: "hold parent", delivery: "new" })).toMatchObject({ outcome: "accepted" });
    let sequence = 0;
    const call = async (tool: string, args: object) => JSON.parse((await mcp!.call(tool, args, ++sequence,
      new AbortController().signal)).content[0]!.text);
    const spawn = (text: string) => call("spawn_task", { target: f.peer.device, project: f.project.id, runtime: "codex", text });
    const first = await spawn("approve fixture");
    const card = (id: { task: string; attempt: string }, state: string) => f.client.waitFor(thread, item =>
      item.item === id.task && item.data.attempt === id.attempt && item.data.state === state, state, 5000);
    await card(first, "requested");
    parentNow += 10_000;
    targetNow = parentNow;
    await card(first, "not_delivered");

    await target.start();
    await client.connect();
    const accept = async (id: { task: string; attempt: string }) => {
      await card(id, "pending_policy");
      const offer = target.subtasks.journal.target(id.attempt)?.policyOffer;
      expect(await client.call({ op: "task_decide", ...id, request: offer?.data.request,
        spawnDigest: offer?.data.spawnDigest, decision: "accept" })).toMatchObject({ outcome: "accepted" });
    };
    const firstId = { task: first.task, attempt: first.attempt };
    await accept(firstId);
    const awaiting = await card(first, "waiting_approval");
    await until(() => bosund.subtasks.parent(first.task)?.lastRemoteHeartbeat === targetNow, 5000, "verified child heartbeat");
    parentNow += 121_000;
    const stalled = await card(first, "stalled");
    expect(stalled.data).toMatchObject({ run: awaiting.data.run, lastHeartbeat: targetNow });
    // The next heartbeat is fresh after the target clock catches up.
    targetNow = parentNow;
    await until(() => bosund.subtasks.parent(first.task)?.state === "waiting_approval" &&
      bosund.subtasks.parent(first.task)?.lastRemoteHeartbeat === targetNow, 5000, "verified heartbeat recovered pending approval");
    expect((await card(first, "waiting_approval")).data).toMatchObject({ run: awaiting.data.run, pending: awaiting.data.pending });

    const oldFollowUp = { op: "task_send", parentThread: thread, ...firstId, thread: awaiting.data.childThread,
      delivery: "queue", text: "Remote follow-up", origin: "user" };
    const followUpEnvelope = buildCommand({ list: client.list, from: client.keys, to: f.peer.device,
      id: "cmd_replayed_remote_followup", body: oldFollowUp });
    for (let copy = 0; copy < 2; copy++) await target.handleCommand({ ...followUpEnvelope });
    expect(targetStore.ledger(client.keys.device, followUpEnvelope.id)?.outcome).toBe("accepted:queued");
    const followUps = targetStore.items(oldFollowUp.thread as string, "user_message")
      .filter(item => item.data.text === oldFollowUp.text);
    expect(followUps).toHaveLength(1);
    expect(followUps[0]).toMatchObject({ data: { origin: "user", from: client.keys.device } });
    const delayed = buildCommand({ list: client.list, from: client.keys, to: f.peer.device,
      id: "cmd_delayed_remote_followup", body: { ...oldFollowUp, text: "Old attempt only" } });
    const next = await call("retry_task", { task: first.task, target: f.machine.device, project: f.project.id });
    expect(next).toMatchObject({ task: first.task, state: "blocked" });
    expect(next.attempt).not.toBe(first.attempt);
    await interruptRequested.promise;
    expect(bosund.subtasks.parent(first.task)).toMatchObject({ attempt: next.attempt, state: "blocked" });
    expect(target.subtasks.journal.target(next.attempt)).toBeNull();
    releaseInterrupt.resolve();
    const replacement = await card(next, "requested");
    expect(replacement.data).toMatchObject({ supersedes: first.attempt });
    expect(replacement.data.childThread).not.toBe(awaiting.data.childThread);
    expect(target.subtasks.journal.target(first.attempt)?.state).toBe("cancelled");
    await target.handleCommand({ ...delayed });
    expect(targetStore.ledger(client.keys.device, delayed.id)?.outcome).toBe("rejected:cancelled");
    expect(await f.client.call({ ...oldFollowUp, thread: replacement.data.childThread }))
      .toMatchObject({ outcome: "rejected", reason: "stale_attempt" });
    expect(bosund.subtasks.journal.parent(first.attempt)).toMatchObject({ state: "cancelled", proof: "target_ack", current: false });

    const unavailable = await spawn("logged out");
    await accept({ task: unavailable.task, attempt: unavailable.attempt });
    expect((await card(unavailable, "not_started")).data.reason).toBe("runtime_logged_out");
    expect(targetStore.thread(target.subtasks.journal.target(unavailable.attempt)!.childThread!)).toBeNull();

    const failed = await spawn("die fixture");
    await accept({ task: failed.task, attempt: failed.attempt });
    expect((await card(failed, "failed")).data.failure).toMatchObject({ class: "provider_error" });

    const heartbeatTask = await spawn("approve heartbeat fixture");
    await accept({ task: heartbeatTask.task, attempt: heartbeatTask.attempt });
    const heartbeatCard = await card(heartbeatTask, "waiting_approval");
    await until(() => bosund.subtasks.parent(heartbeatTask.task)?.lastRemoteHeartbeat === targetNow, 5000, "fresh heartbeat");
    const revoke = revokeEntry(f.client.list, signer, obsolete.device, parentNow);
    f.client.list.append(revoke);
    await f.client.publish(revoke);
    await until(() => !bosund.subtasks.journal.heartbeatKeys().some(key => key.attempt === heartbeatTask.attempt), 5000, "verified bootstrap key fence");
    parentNow += 60_000;
    targetNow = parentNow;
    expect((await card(heartbeatTask, "stalled")).data.run).toBe(heartbeatCard.data.run);
    expect(bosund.subtasks.parent(heartbeatTask.task)?.lastRemoteHeartbeat).not.toBe(targetNow);
  } finally {
    releaseInterrupt.resolve();
    client.disconnect();
    await target.stop();
    targetStore.close();
    await f.cleanup();
  }
}, 18_000);
