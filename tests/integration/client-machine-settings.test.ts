import { expect, test } from "bun:test";
import { buildCommand, DeviceList, openCommand } from "@bosun/identity";
import type { CommandEnvelope } from "@bosun/protocol";
import { account, ACTIVE, fixtureEntries, mini, phone } from "../../packages/identity/src/fixture.ts";
import { CommandClient } from "../../apps/client/src/commands/client.ts";
import { parseResult, resultCommandId } from "../../apps/client/src/commands/result.ts";
import { MachineDirectory } from "../../apps/client/src/data/machine-directory.ts";

test("machine status, rename and policy go through signed, closed expiring commands", async () => {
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
  }, { send: envelope => { sent.push(envelope); return true; } }, 500);
  async function answer(expected: { op: string; [field: string]: unknown }, detail: Record<string, unknown> = {}) {
    const command = sent.shift()!;
    const { body } = openCommand(command, { list, me: mini });
    const expiresAt = body.expiresAt as number;
    expect(expiresAt).toBeGreaterThan(Date.now());
    expect(expiresAt - Date.now()).toBeLessThanOrEqual(30_000);
    expect(body).toEqual({ ...expected, expiresAt, ckpt: list.checkpoint() });
    const reply = buildCommand({ list, from: mini, to: phone.device, id: resultCommandId(command), body: {
      op: "command_result", replyTo: command.id, at: Date.now(), outcome: "accepted", disposition: "applied", ...detail,
    } });
    expect(await client.receiveResult(reply)).toBe("handled");
    expect(await client.receiveResult(reply)).toBe("drop");
  }
  const status = client.machineStatus(mini.device);
  await answer({ op: "machine_status_get" }, { machineStatus: { inventorySeq: 4 } });
  expect(await status).toMatchObject({ inventorySeq: 4, lastSeenAt: expect.any(Number) });

  const toggle = client.setRuntimeEnabled(mini.device, "dsh", false, 0);
  await answer({ op: "machine_runtime_set", runtime: "dsh", enabled: false, ifRevision: 0 });
  await toggle;

  const source = { runtime: "all", url: "https://example.invalid/usage", fields: { used: "used" }, header: "", key: "" };
  const added = client.addUsageSource(mini.device, source);
  await answer({ ...source, op: "machine_usage_source_add" });
  await added;

  const refreshed = client.refreshUsageSource(mini.device, "cmd_test");
  await answer({ op: "machine_usage_source_refresh", sourceId: "cmd_test" });
  await refreshed;
  const removed = client.removeUsageSource(mini.device, "cmd_test");
  await answer({ op: "machine_usage_source_remove", sourceId: "cmd_test" });
  await removed;
  await expect(client.removeUsageSource(mini.device, "../other")).rejects.toThrow();
  expect(sent).toEqual([]);

  const renamed = client.renameMachine(mini.device, "  小机器  ", 2);
  await answer({ op: "machine_rename", name: "小机器", ifRevision: 2 });
  await renamed;

  const patched = client.setMachineTaskPolicy(mini.device, { cap: "read_only" }, 3);
  await answer({ op: "machine_task_policy_set", patch: { cap: "read_only" }, ifRevision: 3 });
  await patched;
  client.close();
});

test("machine status data appears only on the matching successful result", () => {
  const status = { op: "command_result", replyTo: "cmd_1", at: Date.now(), outcome: "accepted", disposition: "applied" };
  expect(() => parseResult(status, "machine_status_get")).toThrow();
  expect(() => parseResult({ ...status, machineStatus: { inventorySeq: 1 } }, "machine_rename")).toThrow();
  expect(() => parseResult({ ...status, machineStatus: { inventorySeq: 0 } }, "machine_status_get")).toThrow();
});

test("machine settings results accept only the rejection codes defined for each operation", () => {
  const rejection = { op: "command_result", replyTo: "cmd_1", at: Date.now(), outcome: "rejected" };
  expect(() => parseResult({ ...rejection, reason: "checks_required" }, "machine_rename")).toThrow();
  expect(() => parseResult({ ...rejection, reason: "stale_revision" }, "machine_status_get")).toThrow();
  expect(parseResult({ ...rejection, reason: "stale_revision" }, "machine_rename")).toMatchObject({ reason: "stale_revision" });
  expect(parseResult({ ...rejection, reason: "stale_revision" }, "machine_task_policy_set")).toMatchObject({ reason: "stale_revision" });
  expect(parseResult({ ...rejection, reason: "unavailable" }, "machine_status_get")).toMatchObject({ reason: "unavailable" });
});

test("machine directory keeps verified contact while offline and removes revoked rows", () => {
  const directory = new MachineDirectory();
  directory.sync({ key: "k1", machines: [mini.device] });
  const apply = (seq: number, at: number, settings: unknown) => directory.apply({
    envelope: { author: mini.device, key: "k1", seq },
    inventory: { name: "mini", at, machineSettings: settings },
  } as never);
  apply(1, Date.now() + 60_000, { daemonVersion: "0.0.0", registeredProjects: 0, labelRevision: 0 });
  expect(directory.machines()[0]).toMatchObject({ presenceUnknown: true, inventorySeq: 1, machineSettings: { registeredProjects: 0 } });
  expect(directory.machines()[0]?.lastSeenAt).toBeUndefined();
  apply(2, 100, { daemonVersion: "0.0.0", registeredProjects: 0, labelRevision: 0, nativeImportConsent: false });
  expect(directory.machines()[0]?.lastSeenAt).toBe(100);
  directory.welcome([mini.device]);
  expect(directory.confirmContact(mini.device, 200)).toBe(true);
  directory.disconnect();
  expect(directory.machines()[0]).toMatchObject({ online: false, presenceUnknown: true, lastSeenAt: 200 });
  directory.sync({ key: "k2", machines: [] });
  apply(3, 300, {});
  expect(directory.confirmContact(mini.device, 300)).toBe(false);
  expect(directory.machines()).toEqual([]);
});
