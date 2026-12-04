// The page's patches through the real CommandClient: the exact closed body each control signs (§5.13), and what a real refusal,
// or no answer at all, becomes in the page's vocabulary. The page tests (apps/client/MachineSettings.test.tsx) use a fake source;
// this file closes the gap between that fake and the wire.
import { expect, test } from "bun:test";
import { buildCommand, DeviceList, openCommand } from "@bosun/identity";
import { parseMachineSettingsCommand, type CommandEnvelope } from "@bosun/protocol";
import { account, ACTIVE, fixtureEntries, mini, phone } from "../../packages/identity/src/fixture.ts";
import { CommandClient } from "../../apps/client/src/commands/client.ts";
import { resultCommandId } from "../../apps/client/src/commands/result.ts";
import {
  capPatch, decisionPatch, editFailure, peerPatch, projectsPatch, terminalMode, type EditFailureKind,
} from "../../apps/client/src/data/machine-settings.ts";

function harness(timeoutMs = 500) {
  const list = DeviceList.verify(fixtureEntries().entries.slice(0, ACTIVE), { account: account.account });
  const sent: CommandEnvelope[] = [];
  const client = new CommandClient({
    account: list.account,
    signCommand: (to, id, body) => buildCommand({ list, from: phone, to, id, body }),
    openCommand: async (raw, check) => {
      const command = openCommand(raw, { list, me: phone });
      check?.beforeCheckpoint(command);
      list.acceptCheckpoint(command.body.ckpt);
      return command;
    },
    recordContext: () => ({ list }),
  }, { send: envelope => { sent.push(envelope); return true; } }, timeoutMs);
  /** The body the machine received, after checking it is signed by the client, closed and expiring. */
  const received = (window = 30_000) => {
    const command = sent.shift()!;
    const { body } = openCommand(command, { list, me: mini });
    const expiresAt = body.expiresAt as number;
    expect(expiresAt).toBeGreaterThan(Date.now());
    expect(expiresAt - Date.now()).toBeLessThanOrEqual(window);
    const { ckpt, ...rest } = body;
    expect(ckpt).toEqual(list.checkpoint());
    return { command, body: rest };
  };
  const reply = async (command: CommandEnvelope, detail: Record<string, unknown>) => {
    const envelope = buildCommand({ list, from: mini, to: phone.device, id: resultCommandId(command), body: {
      op: "command_result", replyTo: command.id, at: Date.now(), ...detail,
    } });
    expect(await client.receiveResult(envelope)).toBe("handled");
  };
  return { client, received, reply };
}

test("each control signs exactly one closed body with the revision it was looking at", async () => {
  const { client, received, reply } = harness();
  const accepted = { outcome: "accepted", disposition: "applied" };
  const edits: [() => Promise<void>, Record<string, unknown>][] = [
    [() => client.renameMachine(mini.device, "  Studio  ", 2), { op: "machine_rename", name: "Studio", ifRevision: 2 }],
    [() => client.setMachineTaskPolicy(mini.device, decisionPatch("accept"), 4), { op: "machine_task_policy_set", patch: { default: { decision: "accept" } }, ifRevision: 4 }],
    [() => client.setMachineTaskPolicy(mini.device, capPatch("read_only"), 4), { op: "machine_task_policy_set", patch: { cap: "read_only" }, ifRevision: 4 }],
    [() => client.setMachineTaskPolicy(mini.device, projectsPatch("all", [])!, 4), { op: "machine_task_policy_set", patch: { default: { projects: "all" } }, ifRevision: 4 }],
    [() => client.setMachineTaskPolicy(mini.device, projectsPatch("project:prj_pay", [{ id: "prj_pay", name: "pay" }])!, 4),
      { op: "machine_task_policy_set", patch: { default: { projects: ["prj_pay"] } }, ifRevision: 4 }],
    [() => client.setMachineTaskPolicy(mini.device, peerPatch(phone.device, true), 4),
      { op: "machine_task_policy_set", patch: { peer: { source: phone.device, decision: "accept" } }, ifRevision: 4 }],
    [() => client.setMachineTaskPolicy(mini.device, peerPatch(phone.device, false), 4),
      { op: "machine_task_policy_set", patch: { peer: { source: phone.device, decision: "ask" } }, ifRevision: 4 }],
    [() => client.setTerminalPolicy(mini.device, terminalMode(false), 7), { op: "terminal_policy_set", mode: "disabled", ifRevision: 7 }],
    [() => client.setTerminalPolicy(mini.device, terminalMode(true), 7), { op: "terminal_policy_set", mode: "account", ifRevision: 7 }],
  ];
  for (const [send, expected] of edits) {
    const pending = send();
    const { command, body } = received(expected.op === "terminal_policy_set" ? 300_000 : 30_000);
    // Terminal preferences allow up to five minutes; the §5.13 commands thirty seconds (checked in `received`).
    const { expiresAt: _ignored, ...closed } = body;
    expect(closed).toEqual(expected);
    await reply(command, accepted);
    await pending;
  }
  client.close();
});

test("a signed refusal reaches the page as its own state", async () => {
  const { client, received, reply } = harness();
  const reasons: [string, EditFailureKind][] = [
    ["stale_revision", "stale"], ["not_client", "not_client"], ["fork", "fork"], ["missing_checkpoint", "missing_checkpoint"],
    ["wrong_account", "wrong_account"], ["expired", "expired"], ["invalid", "invalid"], ["unavailable", "unavailable"],
    ["unsupported_op", "unsupported"], ["internal_error", "internal"],
  ];
  for (const [reason, kind] of reasons) {
    const pending = client.setMachineTaskPolicy(mini.device, decisionPatch("accept"), 4);
    const { command } = received();
    await reply(command, { outcome: "rejected", reason });
    const error = await pending.then(() => undefined, caught => caught);
    expect(editFailure(error).kind).toBe(kind);
  }
  client.close();
});

test("a rename that gets no signed answer in time is uncertain, never success and never a plain failure", async () => {
  const { client, received } = harness(40);
  const pending = client.renameMachine(mini.device, "Studio", 2);
  received();
  const error = await pending.then(() => undefined, caught => caught);
  expect(error).toBeDefined();
  expect(editFailure(error).kind).toBe("unknown");
  client.close();
});

test("a body the contract does not allow is refused before anything is signed", async () => {
  const { client, received } = harness();
  await expect(client.renameMachine(mini.device, "   ", 2)).rejects.toMatchObject({ code: "invalid" });
  await expect(client.renameMachine(mini.device, "a\nb", 2)).rejects.toMatchObject({ code: "invalid" });
  await expect(client.setMachineTaskPolicy(mini.device, { cap: "root" } as never, 4)).rejects.toMatchObject({ code: "invalid" });
  expect(() => received()).toThrow();
  client.close();
});

test("a name the client itself refuses shows the name rule, never a retryable not-sent; a policy refusal does not", async () => {
  const { client } = harness();
  const bad = await client.renameMachine(mini.device, "a\nb", 2).then(() => undefined, caught => caught);
  expect(editFailure(bad, "rename").kind).toBe("bad_name");
  const policy = await client.setMachineTaskPolicy(mini.device, { cap: "root" } as never, 4).then(() => undefined, caught => caught);
  expect(editFailure(policy, "decision").kind).toBe("not_sent");
  client.close();
});

test("the removal intent is the closed body the device list signs for itself: the machine id and a deadline, nothing else", () => {
  // The signing and the sealing to this client itself are covered end to end in tests/integration/client-device-removal.test.ts.
  const machine = mini.device;
  expect(parseMachineSettingsCommand({ op: "machine_remove", machine, expiresAt: 300_100 })).toEqual({ op: "machine_remove", machine, expiresAt: 300_100 });
  expect(parseMachineSettingsCommand({ op: "machine_remove", ckpt: {}, machine, expiresAt: 300_100 })).toEqual({ op: "machine_remove", machine, expiresAt: 300_100 });
  for (const extra of [{ thread: "t" }, { name: "x" }, { force: true }]) {
    expect(() => parseMachineSettingsCommand({ op: "machine_remove", machine, expiresAt: 300_100, ...extra })).toThrow();
  }
  expect(() => parseMachineSettingsCommand({ op: "machine_remove", machine: "mac-mini", expiresAt: 300_100 })).toThrow();
  expect(() => parseMachineSettingsCommand({ op: "machine_remove", machine, expiresAt: "soon" })).toThrow();
});
