// Signed `thread_delete` (§5.2.4, #731) and `project_remove` (§5.2.3, #730) through the real CommandClient, with a fake relay
// connection. The machine's answers are built with the fixture keys, so the replies are authenticated like a real writer's.
import { describe, expect, test } from "bun:test";
import { buildCommand, DeviceList, openCommand, parseCheckpoint } from "@bosun/identity";
import { ProtocolError, type CommandEnvelope } from "@bosun/protocol";
import { CommandClient, type CommandConnection, type CommandIdentity } from "../../apps/client/src/commands/client.ts";
import { resultCommandId } from "../../apps/client/src/commands/result.ts";
import { account, ACTIVE, fixtureEntries, mini, phone } from "../../packages/identity/src/fixture.ts";

const THREAD = "thr_abcdefghijklmnopqrstuvwxyz";
const PROJECT = "prj_proj1";

function fixture(options: { signError?: string; refuse?: boolean } = {}) {
  const list = DeviceList.verify(fixtureEntries().entries.slice(0, ACTIVE), { account: account.account });
  const identity: CommandIdentity = {
    account: account.account,
    signCommand: (to, id, body) => {
      if (options.signError) throw new ProtocolError(options.signError, "cannot sign");
      list.requireOpen();
      list.approver(phone.device);
      return buildCommand({ list, from: phone, to, id, body });
    },
    openCommand: async raw => {
      const command = openCommand(raw, { list, me: phone });
      list.acceptCheckpoint(command.body.ckpt);
      return command;
    },
    recordContext: () => ({ list }),
  };
  const sent: CommandEnvelope[] = [];
  const connection: CommandConnection = { send: envelope => { if (options.refuse) return false; sent.push(envelope); return true; } };
  const client = new CommandClient(identity, connection, 5_000);
  const reply = (command: CommandEnvelope, body: Record<string, unknown>) => buildCommand({
    list, from: mini, to: phone.device, id: resultCommandId(command),
    body: { op: "command_result", replyTo: command.id, at: 1, ...body },
  });
  async function nextSent(index: number) {
    for (let n = 0; n < 80 && !sent[index]; n++) await Promise.resolve();
    const envelope = sent[index];
    if (!envelope) throw new Error("Expected a signed command");
    const { body: { ckpt, ...body }, sender } = openCommand(envelope, { me: mini, list });
    expect(sender.device).toBe(phone.device);
    // The sealed body carries the sender's verified device-list checkpoint (the sensitive checkpoint rule, §11.2).
    expect(parseCheckpoint(ckpt)).toEqual(list.checkpoint());
    return { envelope, body };
  }
  async function answer(index: number, body: Record<string, unknown>) {
    const command = await nextSent(index);
    expect(await client.receiveResult(reply(command.envelope, body))).toBe("handled");
    return command;
  }
  return { client, sent, nextSent, answer, reply };
}

const applied = { outcome: "accepted", disposition: "applied" };

describe("thread_delete", () => {
  test("signs exactly the thread and a fresh deadline, with the checkpoint and nothing else", async () => {
    const f = fixture();
    const now = 1_800_000_000_123;
    const pending = f.client.threadDelete(mini.device, THREAD, now);
    const { body } = await f.answer(0, { ...applied, thread: THREAD });
    expect(body).toEqual({ op: "thread_delete", thread: THREAD, expiresAt: now + 240_000 });
    expect(Object.keys(body).sort()).toEqual(["expiresAt", "op", "thread"]);
    expect(body.expiresAt as number - now).toBeLessThanOrEqual(300_000);
    expect(await pending).toEqual({ kind: "deleted" });
  });

  test("a retry signs a new command with a new deadline; nothing is reused", async () => {
    const f = fixture();
    const first = f.client.threadDelete(mini.device, THREAD, 1_000_000);
    const one = await f.answer(0, { outcome: "indeterminate", reason: "delivery_unknown", thread: THREAD });
    expect(await first).toEqual({ kind: "unknown" });
    const second = f.client.threadDelete(mini.device, THREAD, 9_000_000);
    const two = await f.answer(1, { ...applied, thread: THREAD });
    expect(await second).toEqual({ kind: "deleted" });
    expect(two.envelope.id).not.toBe(one.envelope.id);
    expect(one.body.expiresAt).toBe(1_240_000);
    expect(two.body.expiresAt).toBe(9_240_000);
  });

  test("never signs a path, an id of another shape, or an empty thread", async () => {
    const f = fixture();
    for (const thread of ["/var/x", "../thr_1", "thr 1", "", "thr_1\0", "abc", "thr_victim1", "thr_abcdefghijklmnopqrstuvwxy", "thr_abcdefghijklmnopqrstuvwxyz0"]) {
      await expect(f.client.threadDelete(mini.device, thread)).rejects.toMatchObject({ code: "invalid" });
    }
    expect(f.sent).toHaveLength(0);
  });

  test.each([
    ["busy", { kind: "busy" }],
    ["not_target", { kind: "not_target" }],
    ["expired", { kind: "expired" }],
    ["invalid", { kind: "invalid" }],
    ["unavailable", { kind: "unavailable" }],
    ["unsupported_op", { kind: "unsupported" }],
    // A bare unknown_thread proves nothing about the relay copy: it is a failure, never a deletion.
    ["unknown_thread", { kind: "failed" }],
    ["internal_error", { kind: "failed" }],
    ["not_client", { kind: "refused" }],
    ["fork", { kind: "refused" }],
    ["missing_checkpoint", { kind: "refused" }],
    ["wrong_account", { kind: "refused" }],
  ] as const)("a %s rejection maps to %p", async (reason, outcome) => {
    const f = fixture();
    const pending = f.client.threadDelete(mini.device, THREAD, 1);
    await f.answer(0, { outcome: "rejected", reason });
    expect(await pending).toEqual(outcome);
  });

  test.each([
    ["an indeterminate delivery_unknown with the thread", { outcome: "indeterminate", reason: "delivery_unknown", thread: THREAD }],
    ["an indeterminate delivery_unknown without it", { outcome: "indeterminate", reason: "delivery_unknown" }],
    ["an indeterminate result with another reason", { outcome: "indeterminate", reason: "busy", thread: THREAD }],
    ["an indeterminate result for another thread", { outcome: "indeterminate", reason: "delivery_unknown", thread: "thr_other" }],
    ["an applied result for another thread", { ...applied, thread: "thr_other" }],
    ["an applied result with no thread", applied],
    ["an applied result with an extra field", { ...applied, thread: THREAD, purged: true }],
    ["an applied result with a path", { ...applied, thread: THREAD, path: "/var/x" }],
    ["a rejection carrying the thread", { outcome: "rejected", reason: "busy", thread: THREAD }],
    ["an accepted result that is only queued", { outcome: "accepted", disposition: "queued", thread: THREAD }],
    ["an accepted result that is only dispatched", { outcome: "accepted", disposition: "dispatched", thread: THREAD }],
  ])("%s was delivered, so it is uncertain: never success, never a refusal that says nothing happened", async (_name, body) => {
    const f = fixture();
    const pending = f.client.threadDelete(mini.device, THREAD, 1);
    const command = await f.nextSent(0);
    await f.client.receiveResult(f.reply(command.envelope, body));
    expect(await pending).toEqual({ kind: "unknown" });
  });

  test("a command that cannot be signed is not sent, with a fork told apart", async () => {
    for (const [code, kind] of [["fork", "paused"], ["list_behind", "behind"], ["other", "not_sent"]] as const) {
      const f = fixture({ signError: code });
      expect(await f.client.threadDelete(mini.device, THREAD, 1)).toEqual({ kind });
      expect(f.sent).toHaveLength(0);
    }
  });

  test("a connection that does not take the command is not sent", async () => {
    expect(await fixture({ refuse: true }).client.threadDelete(mini.device, THREAD, 1)).toEqual({ kind: "not_sent" });
  });

  test("no answer within the wait is unknown", async () => {
    const list = DeviceList.verify(fixtureEntries().entries.slice(0, ACTIVE), { account: account.account });
    const client = new CommandClient({ account: account.account,
      signCommand: (to, id, body) => buildCommand({ list, from: phone, to, id, body }),
      openCommand: async () => { throw new Error("unused"); }, recordContext: () => { throw new Error("unused"); } },
    { send: () => true }, 20);
    expect(await client.threadDelete(mini.device, THREAD, 1)).toEqual({ kind: "unknown" });
  });
});

describe("project_remove", () => {
  const removed = { ...applied, project: PROJECT, removed: true, already: false };

  test("signs exactly the registry id and a fresh deadline, with the checkpoint and nothing else", async () => {
    const f = fixture();
    const now = 1_800_000_000_123;
    const pending = f.client.projectRemove(mini.device, PROJECT, now);
    const { body } = await f.answer(0, removed);
    expect(body).toEqual({ op: "project_remove", project: PROJECT, expiresAt: now + 240_000 });
    expect(Object.keys(body).sort()).toEqual(["expiresAt", "op", "project"]);
    expect(body.expiresAt as number - now).toBeLessThanOrEqual(300_000);
    expect(await pending).toEqual({ kind: "removed" });
  });

  test("an absent registration is also removed, and says it was already gone", async () => {
    const f = fixture();
    const pending = f.client.projectRemove(mini.device, PROJECT, 1);
    await f.answer(0, { ...applied, project: PROJECT, removed: false, already: true });
    expect(await pending).toEqual({ kind: "removed", already: true });
  });

  test("a retry signs a new command with a new deadline", async () => {
    const f = fixture();
    const first = f.client.projectRemove(mini.device, PROJECT, 1_000_000);
    const one = await f.answer(0, { outcome: "indeterminate", reason: "delivery_unknown" });
    expect(await first).toEqual({ kind: "unknown" });
    const second = f.client.projectRemove(mini.device, PROJECT, 9_000_000);
    const two = await f.answer(1, { ...applied, project: PROJECT, removed: false, already: true });
    expect(await second).toEqual({ kind: "removed", already: true });
    expect(two.envelope.id).not.toBe(one.envelope.id);
    expect(one.body.expiresAt).toBe(1_240_000);
    expect(two.body.expiresAt).toBe(9_240_000);
  });

  test("never signs a path, a name or another id shape", async () => {
    const f = fixture();
    for (const project of ["/Users/me/code", "Berth", "prj_", "prj_A", "prj_a b", "", "thr_abcdefghijklmnopqrstuvwxyz"]) {
      await expect(f.client.projectRemove(mini.device, project)).rejects.toMatchObject({ code: "invalid" });
    }
    expect(f.sent).toHaveLength(0);
  });

  test.each([
    ["busy", { kind: "busy" }],
    ["not_target", { kind: "not_target" }],
    ["expired", { kind: "expired" }],
    ["invalid", { kind: "invalid" }],
    ["unavailable", { kind: "unavailable" }],
    ["unsupported_op", { kind: "unsupported" }],
    ["not_client", { kind: "refused" }],
    ["internal_error", { kind: "failed" }],
    ["missing_checkpoint", { kind: "refused" }],
    ["fork", { kind: "refused" }],
  ] as const)("a %s rejection maps to %p", async (reason, outcome) => {
    const f = fixture();
    const pending = f.client.projectRemove(mini.device, PROJECT, 1);
    await f.answer(0, { outcome: "rejected", reason });
    expect(await pending).toEqual(outcome);
  });

  test.each([
    ["an indeterminate delivery_unknown", { outcome: "indeterminate", reason: "delivery_unknown" }],
    ["an indeterminate result with another reason", { outcome: "indeterminate", reason: "busy" }],
    ["an applied result for another project", { ...removed, project: "prj_other" }],
    ["an applied result with no project", { ...applied, removed: true, already: false }],
    ["an applied result without removed/already", { ...applied, project: PROJECT }],
    ["an applied result with both flags true", { ...removed, already: true }],
    ["an applied result with both flags false", { ...removed, removed: false }],
    ["an applied result with a non-boolean flag", { ...removed, removed: "true" }],
    ["an applied result with a path", { ...removed, path: "/Users/me/code" }],
    ["a rejection carrying a project", { outcome: "rejected", reason: "busy", project: PROJECT }],
    ["an accepted result that is only queued", { outcome: "accepted", disposition: "queued", project: PROJECT, removed: true, already: false }],
  ])("%s was delivered, so it is uncertain: never success", async (_name, body) => {
    const f = fixture();
    const pending = f.client.projectRemove(mini.device, PROJECT, 1);
    const command = await f.nextSent(0);
    await f.client.receiveResult(f.reply(command.envelope, body));
    expect(await pending).toEqual({ kind: "unknown" });
  });

  test("a command that cannot be signed is not sent, with a fork told apart", async () => {
    for (const [code, kind] of [["fork", "paused"], ["list_behind", "behind"], ["other", "not_sent"]] as const) {
      const f = fixture({ signError: code });
      expect(await f.client.projectRemove(mini.device, PROJECT, 1)).toEqual({ kind });
      expect(f.sent).toHaveLength(0);
    }
  });

  test("a connection that does not take the command is not sent; no answer is unknown", async () => {
    expect(await fixture({ refuse: true }).client.projectRemove(mini.device, PROJECT, 1)).toEqual({ kind: "not_sent" });
    const list = DeviceList.verify(fixtureEntries().entries.slice(0, ACTIVE), { account: account.account });
    const client = new CommandClient({ account: account.account,
      signCommand: (to, id, body) => buildCommand({ list, from: phone, to, id, body }),
      openCommand: async () => { throw new Error("unused"); }, recordContext: () => { throw new Error("unused"); } },
    { send: () => true }, 20);
    expect(await client.projectRemove(mini.device, PROJECT, 1)).toEqual({ kind: "unknown" });
  });
});
