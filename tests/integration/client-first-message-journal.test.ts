import { expect, test } from "bun:test";
import { addEntry, buildCommand, createDevice, deviceSigner, joinRequest, newThread, openCommand } from "@bosun/identity";
import { resultCommandId, userMessageItemId, type CommandEnvelope } from "@bosun/protocol";
import { CommandClient } from "../../apps/client/src/commands/client";
import {
  FirstMessageJournal, firstMessageCommand, type FirstMessageInput,
} from "../../apps/client/src/commands/first-message-journal";
import type { CommandResult } from "../../apps/client/src/commands/result";
import type { ChatSettingsBridge } from "../../apps/client/src/data/chatSettings";
import { createFakeClientIdentity } from "../../apps/client/src/identity/fake";

const account = "acc_" + "a".repeat(26);
const deviceId = "dev_" + "b".repeat(26);
const machineId = "dev_" + "c".repeat(26);
const otherDevice = "dev_" + "d".repeat(26);
const now = 2_000;
const ttl = 7 * 24 * 60 * 60 * 1000;

class Settings implements ChatSettingsBridge {
  readonly values = new Map<string, unknown>();
  failNextWrite = false;

  async getSetting(accountId: string | null, key: string) {
    return structuredClone(this.values.get(JSON.stringify([accountId, key])) ?? null);
  }

  async setSetting(accountId: string | null, key: string, value: unknown) {
    if (this.failNextWrite) {
      this.failNextWrite = false;
      throw new Error("disk fixture unavailable");
    }
    this.values.set(JSON.stringify([accountId, key]), structuredClone(value));
  }
}

function input(create = "a", send = "b"): FirstMessageInput {
  const { thread, nonce } = newThread(account, machineId);
  return {
    machineId, thread, nonce, projectId: "prj_test", runtime: "claude", mode: "approval_required",
    text: "private offline first message", createId: "cmd_" + create.repeat(32), sendId: "cmd_" + send.repeat(32),
  };
}

function resultFor(entry: FirstMessageInput, phase: "create" | "send") {
  const id = phase === "create" ? entry.createId : entry.sendId;
  const ref = { from: deviceId, to: entry.machineId, id };
  const envelope = { from: ref.to, to: ref.from, id: resultCommandId(ref) };
  const result: CommandResult = {
    outcome: "accepted", disposition: phase === "create" ? "applied" : "dispatched",
    replyTo: id, thread: entry.thread, at: now,
    ...(phase === "send" ? { item: userMessageItemId(ref) } : {}),
  };
  return { envelope, result };
}

test("the first send waits for a verified device-list write, then signs and delivers exactly one create and one message", async () => {
  const { client: identity, machine, inviter, list } = await createFakeClientIdentity();
  const journal = new FirstMessageJournal(new Settings(), identity);
  const sent: CommandEnvelope[] = [];
  const commands = new CommandClient(identity, {
    send(envelope) {
      const { body } = openCommand(envelope, { list, me: machine });
      sent.push(envelope);
      const reply = buildCommand({
        list, from: machine, to: identity.deviceId, id: resultCommandId(envelope),
        body: {
          op: "command_result", replyTo: envelope.id, outcome: "accepted", at: Date.now(), thread: body.thread,
          ...(body.op === "send" ? { disposition: "dispatched", item: userMessageItemId(envelope) } : { disposition: "applied" }),
        },
      });
      void commands.receiveResult(reply);
      return true;
    },
  }, 2_000, journal);
  try {
    const entry = addEntry(list, deviceSigner(inviter), joinRequest(createDevice("client"), identity.account), 4);
    list.append(entry);
    const committing = identity.applyDeviceEntry(entry);
    expect(identity.status).toBe("list_behind");
    const prepared: { thread: string; item?: string }[] = [];
    const first = commands.startProjectThread({
      machineId: machine.device, projectId: "prj_test", runtime: "codex",
    }, "首次发送", undefined, value => prepared.push(value));
    expect(sent).toHaveLength(0);
    const [, result] = await Promise.all([committing, first]);
    expect(result.message).toBe("accepted");
    expect(sent).toHaveLength(2);
    const [create, send] = sent.map(raw => openCommand(raw, { list, me: machine }).body);
    expect(create).toMatchObject({ op: "thread_create", thread: result.thread, project: "prj_test", runtime: "codex" });
    expect(send).toMatchObject({ op: "send", thread: result.thread, text: "首次发送", delivery: "new" });
    expect(prepared).toEqual([{ thread: result.thread, item: userMessageItemId(sent[1]!) }]);
    expect(await journal.list()).toEqual([]);
  } finally { commands.close(); }
});

test("reopening retains both commands and advances only after durable results", async () => {
  const store = new Settings();
  const scope = { account, deviceId };
  const original = new FirstMessageJournal(store, scope);
  const intent = input();
  const create = await original.prepare(intent, now);
  expect(firstMessageCommand(create)).toEqual({
    target: machineId, id: intent.createId,
    body: {
      op: "thread_create", thread: intent.thread, nonce: intent.nonce,
      project: "prj_test", runtime: "claude", mode: "approval_required",
    },
  });

  const reopened = new FirstMessageJournal(store, scope);
  expect(await reopened.list()).toEqual([create]);
  const result = resultFor(intent, "create");
  store.failNextWrite = true;
  await expect(reopened.recordResult(result.envelope, result.result, now + 1)).rejects.toThrow("disk fixture unavailable");
  expect(await original.list()).toEqual([create]);
  expect(await reopened.recordResult(result.envelope, result.result, now + 1)).toBeDefined();
  expect(await reopened.recordResult(result.envelope, result.result, now + 2)).toBeUndefined();

  const secondReopen = new FirstMessageJournal(store, scope);
  const [pending] = await secondReopen.list();
  expect(pending).toMatchObject({ phase: "send", since: now + 1 });
  expect(firstMessageCommand(pending!)).toEqual({
    target: machineId, id: intent.sendId,
    body: { op: "send", thread: intent.thread, text: intent.text, delivery: "new" },
  });

  const sent = resultFor(intent, "send");
  store.failNextWrite = true;
  await expect(secondReopen.recordResult(sent.envelope, sent.result)).rejects.toThrow("disk fixture unavailable");
  expect(await original.list()).toEqual([pending!]);
  expect(await secondReopen.recordResult(sent.envelope, sent.result)).toBeDefined();
  expect(await original.list()).toEqual([]);
});

test("a failed initial write leaves no intent and the journal can retry the write", async () => {
  const store = new Settings();
  const journal = new FirstMessageJournal(store, { account, deviceId });
  const intent = input();
  store.failNextWrite = true;
  await expect(journal.prepare(intent, now)).rejects.toThrow("disk fixture unavailable");
  expect(await journal.list()).toEqual([]);
  expect(await journal.prepare(intent, now)).toMatchObject({ ...intent, phase: "create", since: now });
});

test("result routing, thread and message item are bound to the originating device", async () => {
  const store = new Settings();
  const journal = new FirstMessageJournal(store, { account, deviceId });
  const intent = input();
  const entry = await journal.prepare(intent, now);
  const create = resultFor(intent, "create");
  for (const patch of [{ from: otherDevice }, { to: otherDevice }, { id: "res_wrong" }]) {
    expect(await journal.recordResult({ ...create.envelope, ...patch }, create.result, now + 1)).toBeUndefined();
  }
  for (const patch of [{ thread: "thr_wrong" }, { thread: undefined }, { disposition: "queued" as const }]) {
    const result = { ...create.result, ...patch } as CommandResult;
    expect(await journal.recordResult(create.envelope, result, now + 1)).toBeUndefined();
  }
  const early = resultFor(intent, "send");
  expect(await journal.recordResult(early.envelope, early.result, now + 1)).toBeUndefined();
  expect(await journal.list()).toEqual([entry]);
  expect(await new FirstMessageJournal(store, { account, deviceId: otherDevice }).list()).toEqual([]);
  expect(await new FirstMessageJournal(store, { account: "acc_" + "e".repeat(26), deviceId }).list()).toEqual([]);

  expect(await journal.recordResult(create.envelope, create.result, now + 1)).toBeDefined();
  expect(await journal.recordResult(early.envelope, { ...early.result, item: "msg_wrong" }, now + 2)).toBeUndefined();
  expect(await journal.list()).toEqual([{ ...entry, phase: "send", since: now + 1 }]);
});

test("rejected, indeterminate and expired operations stay unresolved without a resend candidate", async () => {
  const store = new Settings();
  const journal = new FirstMessageJournal(store, { account, deviceId });
  const rejected = input();
  const indeterminate = input("c", "d");
  const expired = input("e", "f");
  await Promise.all([rejected, indeterminate, expired].map(intent => journal.prepare(intent, now)));

  const rejection = resultFor(rejected, "create");
  expect(await journal.recordResult(rejection.envelope, {
    outcome: "rejected", reason: "runtime_unavailable", replyTo: rejected.createId, at: now,
  }, now + 1)).toBeDefined();
  const create = resultFor(indeterminate, "create");
  expect(await journal.recordResult(create.envelope, create.result, now + 2)).toBeDefined();
  const send = resultFor(indeterminate, "send");
  expect(await journal.recordResult(send.envelope, {
    outcome: "indeterminate", reason: "delivery_unknown", replyTo: indeterminate.sendId, at: now, thread: indeterminate.thread,
  }, now + 3)).toBeDefined();
  await journal.markExpired(otherDevice, expired.createId);
  expect((await journal.list()).find(entry => entry.thread === expired.thread)?.phase).toBe("create");
  await journal.expire(now + ttl);
  const reopened = new FirstMessageJournal(store, { account, deviceId });
  const entries = await reopened.list();
  expect(entries.map(entry => firstMessageCommand(entry))).toEqual([undefined, undefined, undefined]);
  expect(entries).toMatchObject([
    { thread: rejected.thread, phase: "unresolved", during: "create", failure: "rejected" },
    { thread: indeterminate.thread, phase: "unresolved", during: "send", failure: "indeterminate" },
    { thread: expired.thread, phase: "unresolved", during: "create", failure: "expired" },
  ]);
});

test("journal instances serialize writes and invalid persisted bindings fail closed", async () => {
  const store = new Settings();
  const scope = { account, deviceId };
  const first = new FirstMessageJournal(store, scope);
  const second = new FirstMessageJournal(store, scope);
  const intent = input();
  const sameId = input("c");
  const results = await Promise.allSettled([first.prepare(intent, now), second.prepare(sameId, now)]);
  expect(results.map(result => result.status)).toEqual(["fulfilled", "rejected"]);
  await second.prepare(input("c", "d"), now);
  expect(await first.list()).toHaveLength(2);
  const [key, raw] = [...store.values][0]! as [string, { account: string; deviceId: string; entries: FirstMessageInput[] }];
  store.values.set(key, { ...raw, entries: [{ ...raw.entries[0], machineId: otherDevice }] });
  await expect(first.list()).rejects.toMatchObject({ code: "invalid" });
  store.values.set(key, { ...raw, deviceId: otherDevice });
  await expect(first.list()).rejects.toMatchObject({ code: "invalid" });
});
