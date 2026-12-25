import { expect, test } from "bun:test";
import { DeviceList, Keyring, threadKey } from "@bosun/identity";
import { CommandClient } from "../../apps/client/src/commands/client";
import { LiveIncomingTasks } from "../../apps/client/src/data/live-incoming-tasks";
import { currentIncomingTask, incomingTaskRecord, type IncomingTaskEntry } from "../../apps/client/src/data/incoming-tasks";
import { account, ACTIVE, fixtureEntries, mini, phone, vm } from "../../packages/identity/src/fixture";

const owner = { thread: "thr_inbox", target: vm.device };
const body = {
  item: "req_1", kind: "task_request", status: "pending", ts: 1,
  data: { request: "req_1", source: mini.device, task: "tsk_1", attempt: "tsk_1.a1",
    spawnDigest: "A".repeat(43), project: "prj_1", runtime: "codex", mode: "approval_required",
    textPreview: "Review the diff", expiresAt: 10_000, policyRevision: 0 },
} as const;

test("only the closed writer-owned request subject is displayed", () => {
  const pending = incomingTaskRecord(owner, body);
  expect(pending).toEqual({ state: "pending", request: { ...owner, ...body.data } });
  expect(incomingTaskRecord(owner, { ...body, status: "completed", data: {
    ...body.data, decision: "accept", decidedBy: phone.device, at: 9_000,
  } })).toMatchObject({ state: "resolved", decision: "accept" });
  expect(incomingTaskRecord(owner, { ...body, status: "cancelled", data: { ...body.data, reason: "expired" } }))
    .toMatchObject({ state: "expired" });

  for (const extra of [
    { target: mini.device }, { parentThread: "thr_parent" }, { attempt: "tsk_2.a1" },
    { spawnDigest: "invalid" }, { policyRevision: "0" }, { request: "req_other" },
  ]) {
    expect(incomingTaskRecord(owner, { ...body, data: { ...body.data, ...extra } })).toBeUndefined();
  }
  expect(incomingTaskRecord(owner, { ...body, status: "completed", data: body.data })).toBeUndefined();
  expect(incomingTaskRecord(owner, { ...body, status: "cancelled", data: { ...body.data, reason: "abandoned" } })).toBeUndefined();
});

test("elapsed, superseded and ambiguous incoming requests cannot be submitted", () => {
  const entry: IncomingTaskEntry = { ...incomingTaskRecord(owner, body)!, availability: "ready", canRemember: true };
  const { request } = entry;
  expect(currentIncomingTask([entry], request, 0)).toBe(entry);
  expect(currentIncomingTask([entry], request, request.expiresAt)).toBeUndefined();
  expect(currentIncomingTask([entry, entry], request, 0)).toBeUndefined();
  expect(currentIncomingTask([entry], { ...request, spawnDigest: "B".repeat(43) }, 0)).toBeUndefined();
  expect(currentIncomingTask([{ ...entry, state: "expired" }], request, 0)).toBeUndefined();
});

test("a focused admission rechecks the parent after the inbox refresh and before signing", async () => {
  const list = DeviceList.verify(fixtureEntries().entries.slice(0, ACTIVE), { account: account.account });
  const { key, thread } = threadKey({ list, writer: vm });
  const keyring = new Keyring(thread.thread);
  keyring.add(key);
  let parentLive = false;
  let state = "pending_policy";
  let changeParent = false;
  let sent = 0;
  const pending = incomingTaskRecord({ target: vm.device, thread: thread.thread }, {
    ...body, data: { ...body.data, expiresAt: Date.now() + 60_000 },
  })!;
  const client = Object.assign(new CommandClient({
    account: account.account,
    signCommand() { throw new Error("not used by this decision seam"); },
    async openCommand() { throw new Error("not used by this decision seam"); },
    recordContext: () => ({ list }),
  }, { send: () => false }), {
    async decideTask() {
      sent++;
      return { replyTo: "cmd_test", outcome: "accepted", disposition: "applied", at: 1,
        attempt: body.data.attempt, state: "accepted", revision: 1 } as const;
    },
  });
  const adapter = new LiveIncomingTasks({
    async incomingTasks() {
      if (changeParent) state = "cancelling";
      return [pending];
    },
    committedWriter: () => mini.device,
    committedRecord: () => ({ kind: "task", item: "itm_parent", ts: 1, status: "waiting",
      data: { state, task: body.data.task, attempt: body.data.attempt, target: { machine: vm.device } } }),
  }, { status: "ready", deviceId: phone.device, recordContext: () => ({ list, keyring }) },
  client, () => true, () => parentLive);

  const focus = { parentThread: "thr_parent", itemId: "itm_parent", source: mini.device, target: vm.device,
    task: body.data.task, attempt: body.data.attempt };
  const input = { focus, request: pending.request, decision: "accept" as const, remember: true };
  await adapter.refresh(thread.thread);
  expect(await adapter.decide(input)).toBe("not_sent");
  parentLive = true;
  expect(adapter.focusReady(focus)).toBe(true);
  changeParent = true;
  expect(await adapter.decide(input)).toBe("not_sent");
  expect(sent).toBe(0);
  state = "pending_policy";
  changeParent = false;
  expect(adapter.snapshot()[0]!.canRemember).toBe(true);
  expect(await adapter.decide(input)).toBe("confirmed");
  expect(sent).toBe(1);
  // A machine remembers no answer to its own request.
  pending.request = { ...pending.request, source: vm.device };
  await adapter.refresh(thread.thread);
  expect(adapter.snapshot()[0]).toMatchObject({ availability: "ready", canRemember: false });
  expect(await adapter.decide({ request: pending.request, decision: "accept", remember: true })).toBe("not_sent");
  expect(sent).toBe(1);
});
