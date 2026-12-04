// Signed scratch-directory commands (§5.2.2, #586) through the real CommandClient, with a fake relay connection.
// The machine's answers are built with the fixture keys, so the replies are authenticated like a real writer's.
import { describe, expect, test } from "bun:test";
import { buildCommand, DeviceList, openCommand, parseCheckpoint } from "@bosun/identity";
import { ProtocolError, type CommandEnvelope } from "@bosun/protocol";
import { CommandClient, type CommandConnection, type CommandIdentity } from "../../apps/client/src/commands/client.ts";
import { MachineDirectory } from "../../apps/client/src/data/machine-directory.ts";
import { resultCommandId }from "../../apps/client/src/commands/result.ts";
import { SCRATCH_DEADLINE_MAX_MS } from "../../apps/client/src/data/scratch.ts";
import { account, ACTIVE, fixtureEntries, mini, phone } from "../../packages/identity/src/fixture.ts";

const THREAD = "thr_scratch1";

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
    expect(parseCheckpoint(ckpt)).toEqual(list.checkpoint());
    return { envelope, body };
  }
  /** Answers the command at `index` with `body` and returns what the machine opened. */
  async function answer(index: number, body: Record<string, unknown>) {
    const command = await nextSent(index);
    expect(await client.receiveResult(reply(command.envelope, body))).toBe("handled");
    return command;
  }
  return { client, sent, nextSent, answer, reply };
}

const applied = { outcome: "accepted", disposition: "applied" };

describe("scratch_list", () => {
  test("signs a closed body with no fields and returns the private entries", async () => {
    const f = fixture();
    const pending = f.client.scratchList(mini.device);
    const { body } = await f.answer(0, { ...applied, scratchDirectories: [
      { thread: THREAD, bytes: 2048, state: "idle" },
      { thread: "thr_scratch2", bytes: null, state: "removing" },
    ] });
    expect(body).toEqual({ op: "scratch_list" });
    expect(await pending).toEqual([
      { thread: THREAD, bytes: 2048, state: "idle" },
      { thread: "thr_scratch2", bytes: null, state: "removing" },
    ]);
  });

  test("an entry with a path or any other extra field is refused, not displayed", async () => {
    const f = fixture();
    const pending = f.client.scratchList(mini.device);
    void pending.catch(() => {});
    await f.answer(0, { ...applied, scratchDirectories: [{ thread: THREAD, bytes: 1, state: "idle", path: "/var/scratch/x" }] });
    await expect(pending).rejects.toMatchObject({ code: "invalid" });
  });

  test("an accepted list without scratchDirectories is invalid", async () => {
    const f = fixture();
    const pending = f.client.scratchList(mini.device);
    void pending.catch(() => {});
    await f.answer(0, applied);
    await expect(pending).rejects.toMatchObject({ code: "invalid" });
  });

  test("a writer without the capability answers unsupported_op", async () => {
    const f = fixture();
    const pending = f.client.scratchList(mini.device);
    void pending.catch(() => {});
    await f.answer(0, { outcome: "rejected", reason: "unsupported_op" });
    await expect(pending).rejects.toMatchObject({ code: "unsupported_op" });
  });
});

describe("scratch_remove", () => {
  test("signs exactly the thread and a fresh deadline, and nothing else", async () => {
    const f = fixture();
    const now = 1_800_000_000_123;
    const pending = f.client.scratchRemove(mini.device, THREAD, now);
    const { body } = await f.answer(0, { ...applied, thread: THREAD });
    expect(body).toEqual({ op: "scratch_remove", thread: THREAD, expiresAt: now + 240_000 });
    expect(Object.keys(body).sort()).toEqual(["expiresAt", "op", "thread"]);
    expect(Number.isInteger(body.expiresAt)).toBe(true);
    expect(body.expiresAt as number - now).toBeLessThanOrEqual(SCRATCH_DEADLINE_MAX_MS);
    expect(await pending).toEqual({ kind: "removed" });
  });

  test("a second removal signs a new command with a new deadline; nothing is reused", async () => {
    const f = fixture();
    const first = f.client.scratchRemove(mini.device, THREAD, 1_000_000);
    const one = await f.answer(0, { outcome: "indeterminate", reason: "delivery_unknown", thread: THREAD });
    expect(await first).toEqual({ kind: "unknown" });
    // Much later, after the person pressed 重试.
    const second = f.client.scratchRemove(mini.device, THREAD, 9_000_000);
    const two = await f.answer(1, { ...applied, thread: THREAD });
    expect(await second).toEqual({ kind: "removed" });
    expect(f.sent).toHaveLength(2);
    expect(two.envelope.id).not.toBe(one.envelope.id);
    expect(one.body.expiresAt).toBe(1_000_000 + 240_000);
    expect(two.body.expiresAt).toBe(9_000_000 + 240_000);
    expect(two.body).toEqual({ op: "scratch_remove", thread: THREAD, expiresAt: 9_240_000 });
  });

  test("the default deadline is computed when the command is sent", async () => {
    const f = fixture();
    const before = Date.now();
    const pending = f.client.scratchRemove(mini.device, THREAD);
    const { body } = await f.answer(0, { ...applied, thread: THREAD });
    const after = Date.now();
    await pending;
    expect(body.expiresAt as number).toBeGreaterThanOrEqual(before + 240_000);
    expect(body.expiresAt as number).toBeLessThanOrEqual(after + 240_000);
  });

  test("never signs a path, an id of another shape, or an empty thread", async () => {
    const f = fixture();
    for (const thread of ["/var/scratch/x", "../thr_1", "thr 1", "", "thr_1\0"]) {
      await expect(f.client.scratchRemove(mini.device, thread)).rejects.toMatchObject({ code: "invalid" });
    }
    expect(f.sent).toHaveLength(0);
  });

  test.each([
    ["busy", { kind: "busy" }],
    ["unavailable", { kind: "unavailable" }],
    ["unknown_thread", { kind: "unknown_thread" }],
    ["not_target", { kind: "not_target" }],
    ["expired", { kind: "expired" }],
    ["unsupported_op", { kind: "unsupported" }],
    ["invalid", { kind: "invalid" }],
    ["internal_error", { kind: "failed" }],
  ] as const)("a %s rejection maps to %p", async (reason, outcome) => {
    const f = fixture();
    const pending = f.client.scratchRemove(mini.device, THREAD, 1);
    await f.answer(0, { outcome: "rejected", reason });
    expect(await pending).toEqual(outcome);
  });

  test.each([
    ["an indeterminate result with another reason", { outcome: "indeterminate", reason: "busy", thread: THREAD }],
    ["an indeterminate result without a reason", { outcome: "indeterminate", thread: THREAD }],
    ["an applied result with a malformed thread id", { ...applied, thread: "/var/scratch/x" }],
    ["an accepted result that is only queued", { outcome: "accepted", disposition: "queued", thread: THREAD }],
    ["an accepted result that is only dispatched", { outcome: "accepted", disposition: "dispatched", thread: THREAD }],
    ["an accepted result with no disposition", { outcome: "accepted", thread: THREAD }],
  ])("%s was delivered, so it is uncertain and never reads as a refusal", async (_name, body) => {
    const f = fixture();
    const pending = f.client.scratchRemove(mini.device, THREAD, 1);
    const command = await f.nextSent(0);
    await f.client.receiveResult(f.reply(command.envelope, body));
    expect(await pending).toEqual({ kind: "unknown" });
  });

  test("a list answer that is only queued is invalid", async () => {
    const f = fixture();
    const pending = f.client.scratchList(mini.device);
    void pending.catch(() => {});
    const command = await f.nextSent(0);
    await f.client.receiveResult(f.reply(command.envelope, { outcome: "accepted", disposition: "queued", scratchDirectories: [] }));
    await expect(pending).rejects.toMatchObject({ code: "invalid" });
  });

  test("a command that cannot be signed is reported as not sent, with a fork told apart", async () => {
    for (const [code, kind] of [["fork", "paused"], ["list_behind", "behind"], ["other", "not_sent"]] as const) {
      const f = fixture({ signError: code });
      expect(await f.client.scratchRemove(mini.device, THREAD, 1)).toEqual({ kind });
      expect(f.sent).toHaveLength(0);
    }
  });

  test("a connection that does not take the command is not sent; the relay's refusal is too", async () => {
    const f = fixture({ refuse: true });
    expect(await f.client.scratchRemove(mini.device, THREAD, 1)).toEqual({ kind: "not_sent" });
  });

  test("an applied answer for another thread is not an answer to this command", async () => {
    const f = fixture();
    const pending = f.client.scratchRemove(mini.device, THREAD, 1);
    await f.answer(0, { ...applied, thread: "thr_other" });
    expect(await pending).toEqual({ kind: "unknown" });
  });

  test("no answer within the wait is unknown, never a failure that says nothing was removed", async () => {
    const f = fixture();
    const client = new CommandClient({ ...({} as CommandIdentity), account: account.account,
      signCommand: (to, id, body) => buildCommand({ list: DeviceList.verify(fixtureEntries().entries.slice(0, ACTIVE), { account: account.account }), from: phone, to, id, body }),
      openCommand: async () => { throw new Error("unused"); }, recordContext: () => { throw new Error("unused"); } },
    { send: () => true }, 20);
    expect(await client.scratchRemove(mini.device, THREAD, 1)).toEqual({ kind: "unknown" });
  });
});

describe("capability", () => {
  const machines = (inventory: Record<string, unknown>) => {
    const directory = new MachineDirectory();
    directory.sync({ key: "k1", machines: [mini.device] });
    directory.apply({ envelope: { author: mini.device, key: "k1", seq: 1 }, inventory: { name: "mini", at: 1, ...inventory } } as never);
    return directory.machines()[0]!;
  };

  test("is advertised only by the literal true together with scratchThreads", () => {
    expect(machines({ scratchThreads: true, scratchDirectoryManagement: true }).scratchDirectoryManagement).toBe(true);
    for (const inventory of [
      {}, { scratchThreads: true }, { scratchDirectoryManagement: true },
      { scratchThreads: true, scratchDirectoryManagement: "true" }, { scratchThreads: true, scratchDirectoryManagement: 1 },
      { scratchThreads: "true", scratchDirectoryManagement: true }, { scratchThreads: false, scratchDirectoryManagement: true },
    ]) expect(machines(inventory).scratchDirectoryManagement).toBeUndefined();
  });
});
