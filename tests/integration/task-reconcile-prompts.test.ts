import { expect, test } from "bun:test";
import { buildCommand, openCommand } from "@bosun/identity";
import { join } from "node:path";
import { openCodexAdapter } from "../../apps/bosund/src/adapters/codex/index.ts";
import { FakeRuntimeAdapter } from "../../apps/bosund/src/adapters/fake.ts";
import type { AdapterConfig } from "../../apps/bosund/src/adapters/types.ts";
import { fixture, TestClient } from "../../apps/bosund/src/testing/e2e.ts";

test("the parent sees and can answer the child question emitted with approval settlement", async () => {
  const f = await fixture({ signedRelay: true });
  let mcp: NonNullable<AdapterConfig["taskMcp"]> | undefined;
  try {
    const { bosund, store } = await f.bosund({
      taskMcp: {
        targets: () => [{
          device: f.machine.device, name: "fixture", online: true, lastSeen: 1,
          projects: [{ id: f.project.id, name: "fixture" }],
          runtimes: [{ id: "codex", loggedIn: true, models: [], limited: false }], policy: "accept",
        }],
        cap: () => "approval_required",
        admit: () => ({ state: "accepted", cap: "approval_required" }),
      },
      openAdapter: async (info, config) => {
        if (info.runtime === "codex") return openCodexAdapter({
          ...config, approvalPolicy: "untrusted",
          argv: [process.execPath, join(import.meta.dir, "../../apps/bosund/src/adapters/codex/fake-app-server.ts"),
            "task-approval-question"],
        });
        mcp = config.taskMcp;
        return Object.assign(await FakeRuntimeAdapter.open(config), {
          route: { provider: "claude", model: null, mode: "full_access" as const },
        });
      },
    });
    const thread = await f.createThread("claude", { mode: "auto" });
    expect(await f.client.call({ op: "send", thread, text: "hold parent", delivery: "new" }))
      .toMatchObject({ outcome: "accepted" });
    const spawned = await mcp!.call("spawn_task", {
      target: f.machine.device, project: f.project.id, runtime: "codex", text: "synthetic request",
    }, 1, new AbortController().signal);
    const { task, attempt } = JSON.parse(spawned.content[0]!.text);
    const awaitingApproval = await f.client.waitFor(thread,
      item => item.item === task && item.data.state === "waiting_approval", "parent approval");
    const childThread = awaitingApproval.data.childThread as string;
    await f.follow(childThread);
    const approval = await f.client.waitFor(childThread,
      item => item.kind === "approval_request" && item.status === "waiting", "native approval");
    expect(awaitingApproval.data).toMatchObject({ attempt, run: approval.run, pending: { approval: approval.item } });
    expect(await f.client.call({
      op: "approve", thread: childThread, request: approval.data.request, bind: approval.data.bind,
      decision: "approve_once", scope: "once",
    })).toMatchObject({ outcome: "accepted" });

    const question = await f.client.waitFor(childThread,
      item => item.kind === "question" && item.status === "waiting", "committed native question");
    const awaitingInput = await f.client.waitFor(thread,
      item => item.item === task && item.data.state === "waiting_input", "parent question");
    expect(awaitingInput.data).toMatchObject({ attempt, run: approval.run, pending: { question: question.item } });
    expect(bosund.subtasks!.journal.target(attempt)).toMatchObject({
      run: question.run, runtimeGen: question.data.runtimeGen,
      question: { item: question.item, request: question.data.request },
    });
    const followUp = {
      op: "task_send", thread: childThread, parentThread: thread, task, attempt,
      text: "Review the staging change", origin: "user", delivery: "queue",
    };
    for (const tampered of [{ parentThread: childThread }, { thread }, { attempt: task + ".missing" }]) {
      expect(await f.client.call({ ...followUp, ...tampered }))
        .toMatchObject({ outcome: "rejected", reason: "stale_attempt" });
    }
    expect(await f.client.call({ ...followUp, refs: [] })).toMatchObject({ outcome: "rejected", reason: "invalid" });
    const machineSigned = buildCommand({ list: f.client.list, from: f.machine, to: f.machine.device,
      id: "cmd_machine_follow_up", body: followUp });
    await bosund.handleCommand({ ...machineSigned });
    expect(store.ledger(f.machine.device, machineSigned.id)?.outcome).toBe("rejected:invalid");

    const receipt = await f.client.call(followUp);
    expect(receipt).toMatchObject({ outcome: "accepted", disposition: "queued" });
    expect(store.item(childThread, receipt.item!)).toMatchObject({
      kind: "user_message", status: "pending", data: { origin: "user", from: f.client.keys.device },
    });
    expect(await f.client.call(followUp, { id: receipt.id })).toMatchObject({ item: receipt.item });
    expect(store.items(childThread, "user_message").filter(item => item.data.text === followUp.text)).toHaveLength(1);
    expect(store.item(childThread, question.item)?.status).toBe("waiting");
    expect(await f.client.call({ op: "send", thread, text: "Main thread note", delivery: "queue" }))
      .toMatchObject({ outcome: "accepted" });

    expect(await f.client.call({
      op: "answer", thread: childThread, item: question.item, request: question.data.request, bind: question.data.bind,
      origin: "user", answer: { env: { selected: ["staging"], other: null, note: null } },
    })).toMatchObject({ outcome: "accepted" });
    await f.client.waitFor(childThread, item => item.item === receipt.item && item.status === "completed", "follow-up dispatch");
    const completed = await f.client.waitFor(thread, item => item.item === task && item.data.state === "done", "finished child");
    expect(completed.data.attempt).toBe(attempt);
    expect(completed.data.pending).toBeUndefined();

    const parentSender = new TestClient(f.machine, () => f.relay.port!, f.machine, f.client.list, true);
    await bosund.stop();
    // Queue the signed note first. The drain must apply the later cancellation before admitting it.
    const held = await f.client.command({ ...followUp, text: "Held while offline" });
    await parentSender.connect();
    try {
      await parentSender.command({ op: "task_cancel", task, attempt, reason: "fixture cancellation" });
    } finally {
      parentSender.disconnect();
    }
    const restarted = await f.bosund();
    expect(await f.client.result(held)).toMatchObject({ outcome: "rejected", reason: "cancelled" });
    expect(restarted.store.items(childThread, "user_message").some(item => item.data.text === "Held while offline")).toBe(false);
    const replay = buildCommand({ list: f.client.list, from: f.client.keys, to: f.machine.device,
      id: receipt.id, body: followUp });
    await restarted.bosund.handleCommand({ ...replay });
    const saved = restarted.store.ledger(f.client.keys.device, receipt.id);
    expect(openCommand(JSON.parse(saved!.result!), { list: f.client.list, me: f.client.keys }).body)
      .toMatchObject({ outcome: "accepted", replyTo: receipt.id, item: receipt.item });
    expect(restarted.store.items(childThread, "user_message").filter(item => item.data.text === followUp.text)).toHaveLength(1);
  } finally {
    await f.cleanup();
  }
}, 15_000);
