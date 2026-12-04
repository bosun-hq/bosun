// The MCP controls' commands through the real CommandClient (§5.10): the exact closed body each press signs, and what a real signed
// refusal, or no answer at all, becomes in the page's vocabulary. The page tests (apps/client/McpSettings.test.tsx) use a fake source;
// this file closes the gap between that fake and the wire.
import { expect, test } from "bun:test";
import { buildCommand, DeviceList, openCommand } from "@bosun/identity";
import type { CommandEnvelope } from "@bosun/protocol";
import { account, ACTIVE, fixtureEntries, mini, phone } from "../../packages/identity/src/fixture.ts";
import { CommandClient } from "../../apps/client/src/commands/client.ts";
import { resultCommandId } from "../../apps/client/src/commands/result.ts";
import { mcpFailure, mcpFailureMessages, toolSetting, type McpFailureKind } from "../../apps/client/src/data/mcp-settings.ts";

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
  /** The body the machine received, after checking it is signed by this client for this machine and carries its checkpoint. */
  const received = () => {
    const command = sent.shift()!;
    const { body } = openCommand(command, { list, me: mini });
    const { ckpt, ...rest } = body;
    expect(ckpt).toEqual(list.checkpoint());
    expect(command.from).toBe(phone.device);
    expect(command.to).toBe(mini.device);
    return { command, body: rest };
  };
  const reply = async (command: CommandEnvelope, detail: Record<string, unknown>) => {
    const envelope = buildCommand({ list, from: mini, to: phone.device, id: resultCommandId(command), body: {
      op: "command_result", replyTo: command.id, at: Date.now(), ...detail,
    } });
    expect(await client.receiveResult(envelope)).toBe("handled");
  };
  return { client, sent, received, reply };
}

const accepted = { outcome: "accepted", disposition: "applied" };

test("each control signs exactly one closed body, with the risk the person saw on 始终允许", async () => {
  const { client, received, reply } = harness();
  const edits: [() => Promise<void>, Record<string, unknown>][] = [
    [() => client.setMcpTool(mini.device, "srv_berth", "deploy", toolSetting({ risk: "write" }, "ask")!),
      { op: "mcp_tool_setting", server: "srv_berth", tool: "deploy", setting: "ask" }],
    [() => client.setMcpTool(mini.device, "srv_berth", "delete_service", toolSetting({ risk: "destructive" }, "deny")!),
      { op: "mcp_tool_setting", server: "srv_berth", tool: "delete_service", setting: "deny" }],
    [() => client.setMcpTool(mini.device, "srv_berth", "list_services", toolSetting({ risk: "read" }, "always_allow")!),
      { op: "mcp_tool_setting", server: "srv_berth", tool: "list_services", setting: "always_allow", expectedRisk: "read" }],
    [() => client.setMcpTool(mini.device, "srv_berth", "deploy", toolSetting({ risk: "write" }, "always_allow")!),
      { op: "mcp_tool_setting", server: "srv_berth", tool: "deploy", setting: "always_allow", expectedRisk: "write" }],
    [() => client.revokeMcpRule(mini.device, "rule_1"), { op: "mcp_rule_revoke", rule: "rule_1" }],
  ];
  for (const [send, expected] of edits) {
    const pending = send();
    const { command, body } = received();
    // The contract's MCP bodies are closed: only the operation and its fields. No revision, thread or origin travels with them.
    expect(body).toEqual(expected as never);
    await reply(command, accepted);
    await pending;
  }
  client.close();
});

test("every press signs a fresh command: a new id, never a replay of the last one", async () => {
  const { client, received, reply } = harness();
  const ids = new Set<string>();
  for (let index = 0; index < 3; index++) {
    const pending = client.revokeMcpRule(mini.device, "rule_1");
    const { command } = received();
    ids.add(command.id);
    await reply(command, accepted);
    await pending;
  }
  expect(ids.size).toBe(3);
  client.close();
});

test("an unclassified tool has no 始终允许 body, and an id the contract does not allow is refused before anything is signed", async () => {
  const { client, sent } = harness();
  expect(toolSetting({ risk: "unclassified" }, "always_allow")).toBeUndefined();
  expect(toolSetting({ risk: "unclassified" }, "ask")).toEqual({ setting: "ask" });
  await expect(client.setMcpTool(mini.device, "bad id", "deploy", { setting: "ask" })).rejects.toMatchObject({ code: "invalid" });
  await expect(client.setMcpTool(mini.device, "srv_berth", "", { setting: "deny" })).rejects.toMatchObject({ code: "invalid" });
  await expect(client.revokeMcpRule(mini.device, "")).rejects.toMatchObject({ code: "invalid" });
  expect(sent.length).toBe(0);
  client.close();
});

test("a signed refusal reaches the page as its own state, with its own words", async () => {
  const { client, received, reply } = harness();
  const reasons: [string, McpFailureKind][] = [
    ["stale_registration", "stale_registration"], ["not_found", "not_found"], ["unknown_rule", "unknown_rule"], ["risk_changed", "risk_changed"],
    ["unclassified_tool", "unclassified_tool"], ["mcp_config_update_failed", "config_failed"], ["not_client", "not_client"], ["fork", "fork"],
    ["missing_checkpoint", "missing_checkpoint"], ["wrong_account", "wrong_account"], ["expired", "expired"], ["invalid", "invalid"],
    ["unavailable", "unavailable"], ["unsupported_op", "unsupported"], ["internal_error", "internal"],
  ];
  for (const [reason, kind] of reasons) {
    const pending = client.setMcpTool(mini.device, "srv_berth", "deploy", { setting: "ask" });
    const { command } = received();
    await reply(command, { outcome: "rejected", reason });
    const error = await pending.then(() => undefined, caught => caught);
    expect(mcpFailure(error)).toBe(kind);
    expect(mcpFailureMessages[kind].length).toBeGreaterThan(8);
  }
  const revoke = client.revokeMcpRule(mini.device, "rule_1");
  await reply(received().command, { outcome: "rejected", reason: "unknown_rule" });
  expect(mcpFailure(await revoke.then(() => undefined, caught => caught))).toBe("unknown_rule");
  client.close();
});

test("an indeterminate answer and no answer at all are uncertain, never success and never a plain failure", async () => {
  const { client, received, reply } = harness(40);
  const unknown = client.setMcpTool(mini.device, "srv_berth", "deploy", { setting: "deny" });
  await reply(received().command, { outcome: "indeterminate", reason: "delivery_unknown" });
  expect(mcpFailure(await unknown.then(() => undefined, caught => caught))).toBe("unknown");
  const silent = client.revokeMcpRule(mini.device, "rule_1");
  received();
  const error = await silent.then(() => undefined, caught => caught);
  expect(error).toBeDefined();
  expect(mcpFailure(error)).toBe("unknown");
  client.close();
});

test("an MCP result carrying anything beyond the contract's fields is not an answer", async () => {
  const { client, received } = harness();
  const pending = client.setMcpTool(mini.device, "srv_berth", "deploy", { setting: "ask" });
  const { command } = received();
  const list = DeviceList.verify(fixtureEntries().entries.slice(0, ACTIVE), { account: account.account });
  const envelope = buildCommand({ list, from: mini, to: phone.device, id: resultCommandId(command), body: {
    op: "command_result", replyTo: command.id, at: Date.now(), ...accepted, token: "must-not-be-here",
  } });
  // The reply is dropped as invalid; the wait ends without a result, which is uncertain.
  await client.receiveResult(envelope).catch(() => {});
  client.close();
  expect(mcpFailure(await pending.then(() => undefined, caught => caught))).toBe("unknown");
});
