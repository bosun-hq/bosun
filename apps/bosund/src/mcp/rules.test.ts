import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import {
  accountSigner, addEntry, authenticateCommand, buildCommand, createAccount, createDevice, DeviceList,
  deviceSigner, genesisEntry, joinRequest, revokeEntry,
} from "@bosun/identity";
import { computeMcpApprovalBind, type McpApprovalContext, McpRules } from "./rules.ts";

function fixture() {
  const { keys } = createAccount();
  const client = createDevice("client");
  const machine = createDevice("machine");
  const list = new DeviceList(keys.account);
  list.append(genesisEntry(keys, joinRequest(client, keys.account), 1));
  list.append(addEntry(list, deviceSigner(client), joinRequest(machine, keys.account), 2));
  const db = new Database(":memory:");
  const identity = { list, authenticateCommand: (raw: unknown, historicalClient = false) => authenticateCommand(raw, { list, me: machine, historicalClient }) };
  const rules = new McpRules(db, identity);
  let next = 0;
  const sign = (body: { op: string; [k: string]: unknown }, from = client) =>
    buildCommand({ list, from, to: machine.device, id: `command_${++next}`, body });
  const revokeDevice = () => list.append(revokeEntry(list, accountSigner(keys), client.device, 3));
  return { db, identity, rules, sign, machine, revokeDevice };
}

test("only signed, current and classified tool settings may grant permission", () => {
  const { db, identity, rules, sign, machine, revokeDevice } = fixture();
  const body = { op: "mcp_tool_setting", server: "registration", tool: "lookup", setting: "always_allow", expectedRisk: "read" };
  expect(() => rules.set("registration", "lookup", "read", sign(body, machine))).toThrow("is not a client");
  const proof = sign(body);
  expect(() => rules.set("registration", "lookup", "unclassified", proof)).toThrow("unclassified_tool");
  expect(() => rules.set("registration", "lookup", "write", proof)).toThrow("risk_changed");
  rules.set("registration", "lookup", "read", proof);
  const restored = new McpRules(db, identity);
  expect(restored.decision("registration", "lookup", "read", undefined, true)).toBe("allow");
  expect(restored.decision("registration", "lookup", "read")).toBe("ask");
  expect(restored.decision("registration", "lookup", "write", undefined, true)).toBe("ask");
  expect(restored.decision("registration", "lookup", "read", undefined, true)).toBe("ask");
  rules.set("registration", "lookup", "read", sign(body));
  expect(restored.decision("different_registration", "lookup", "read", undefined, true)).toBe("ask");
  revokeDevice();
  expect(restored.decision("registration", "lookup", "read", undefined, true)).toBe("ask");
  db.close();
});

test("approved scopes bind arguments, generation and registration and apply only to matching live tools", () => {
  const { db, rules, sign } = fixture();
  const live: McpApprovalContext = {
    server: "example", registration: "registration", tool: "lookup", risk: "read", args: { query: "one" },
    scopes: ["once", "server_readonly"], choices: ["approve_once", "decline"], native: "native",
    runtimeGen: "generation", thread: "thread", request: "request",
  };
  const proof = sign({
    op: "approve", thread: live.thread, request: live.request,
    decision: "approve_once", scope: "server_readonly", bind: computeMcpApprovalBind(live),
  });
  expect(() => rules.approve({ ...live, args: { query: "two" } }, proof)).toThrow("bind_mismatch");
  expect(() => rules.approve({ ...live, runtimeGen: "new_generation" }, proof)).toThrow("bind_mismatch");
  expect(() => rules.approve({ ...live, registration: "new_registration" }, proof)).toThrow("bind_mismatch");
  rules.approve(live, proof);
  expect(rules.decision("registration", "another_tool", "read", undefined, true)).toBe("allow");
  expect(rules.decision("registration", "wipe", "destructive", undefined, true)).toBe("ask");
  const [entry] = rules.inventory("registration", () => "read");
  expect(entry).toMatchObject({ decision: "allow", scope: "server_readonly" });
  rules.revoke(sign({ op: "mcp_rule_revoke", rule: entry!.id }));
  expect(rules.decision("registration", "lookup", "read", undefined, true)).toBe("ask");
  db.close();
});

test("classification overrides require active client proof and can be withdrawn", () => {
  const { db, rules, sign, revokeDevice } = fixture();
  const body = { op: "mcp_tool_classify", server: "registration", tool: "lookup", risk: "read" };
  rules.classify("registration", "lookup", sign(body));
  expect(rules.effectiveRisk("registration", "lookup", "unclassified")).toBe("read");
  rules.classify("registration", "lookup", sign({ ...body, risk: "unclassified" }));
  expect(rules.effectiveRisk("registration", "lookup", "unclassified")).toBe("unclassified");
  rules.classify("registration", "lookup", sign(body));
  revokeDevice();
  expect(rules.effectiveRisk("registration", "lookup", "unclassified")).toBe("unclassified");
  db.close();
});

test("denial wins over a server grant and a forged stored approval is ignored", () => {
  const { db, rules, sign } = fixture();
  const live: McpApprovalContext = {
    server: "example", registration: "registration", tool: "lookup", risk: "read", args: {},
    scopes: ["once", "server_readonly"], choices: ["approve_once", "decline"], native: "native",
    runtimeGen: "generation", thread: "thread", request: "request",
  };
  rules.approve(live, sign({
    op: "approve", thread: live.thread, request: live.request, decision: "approve_once",
    scope: "server_readonly", bind: computeMcpApprovalBind(live),
  }));
  rules.set("registration", "lookup", "read",
    sign({ op: "mcp_tool_setting", server: "registration", tool: "lookup", setting: "deny" }));
  expect(rules.decision("registration", "lookup", "read", undefined, true)).toBe("deny");
  expect(rules.decision("registration", "another_tool", "read", undefined, true)).toBe("allow");
  db.exec("UPDATE mcp_authorization SET evidence = json_set(evidence, '$.context.args.forged', 1) WHERE kind = 'approval'");
  expect(rules.decision("registration", "another_tool", "read", undefined, true)).toBe("ask");
  db.close();
});

test("permission edits and MCP aliases share stable ids, revisions and decision order", () => {
  const { db, rules, sign, revokeDevice } = fixture();
  const setting = { op: "mcp_tool_setting", server: "registration", tool: "lookup", expectedRisk: "read", setting: "always_allow" };
  rules.set("registration", "lookup", "read", sign(setting));
  const list = () => rules.list(undefined, () => ({ scope: "machine" }), () => false).rules;
  const original = list()[0]!;
  const target = { scope: "machine" } as const;
  const pattern = { kind: "mcp_tool", server: "registration", name: "lookup" } as const;
  const ask = { op: "permission_rule_edit", ...target, tool: "lookup", pattern, effect: "ask" } as const;
  const separate = rules.edit("registration", "lookup", "read", "ask", target, {}, sign(ask), 10);
  rules.set("registration", "lookup", "read", sign(setting));
  expect(list().find(entry => entry.id === original.id)).toMatchObject({ revision: 2, effect: "allow" });
  expect(rules.decision("registration", "lookup", "read", undefined, true)).toBe("ask");
  expect(() => rules.revoke(sign({ op: "permission_rule_revoke", rule: original.id, ifRevision: 1 }))).toThrow("stale_rule");
  rules.revoke(sign({ op: "mcp_rule_revoke", rule: separate.id }));
  expect(rules.decision("registration", "lookup", "read", undefined, true)).toBe("allow");
  rules.set("registration", "lookup", "read", sign({ ...setting, setting: "ask" }));
  expect(list()[0]).toMatchObject({ id: original.id, revision: 3, effect: "ask" });
  revokeDevice();
  expect(list()[0]).toMatchObject({ id: original.id, revision: 3 });
  expect(rules.inventory("registration", () => "read")).toEqual([]);
  db.close();
});

test("retirement expires only approvals signed for the retired thread and generation", () => {
  const { db, rules, sign } = fixture();
  const context: McpApprovalContext = {
    server: "example", registration: "registration", tool: "lookup", risk: "read", args: {}, native: "native",
    scopes: ["once", "session", "project", "machine", "server_readonly"], choices: ["approve_once", "approve_session"],
    runtimeGen: "generation", thread: "thread", session: "native_session", request: "request",
    project: "project", workspace: "/fixture",
  };
  const approve = (scope: McpApprovalContext["scopes"][number], bound = context) => {
    const id = rules.approve(bound, sign({ op: "approve", scope, thread: bound.thread, request: bound.request,
      decision: "approve_session", bind: computeMcpApprovalBind(bound) }));
    if (!id) throw new Error("Missing approval rule");
    return id;
  };
  const retired = approve("session");
  const otherThread = approve("session", { ...context, thread: "other" });
  const newerGeneration = approve("session", { ...context, runtimeGen: "newer" });
  const widerRules = [approve("project"), approve("machine"), approve("server_readonly")];
  rules.expireSession(context.thread, context.runtimeGen);
  const ids = rules.list(undefined, () => undefined, () => true).rules.map(rule => rule.id);
  expect(ids).not.toContain(retired);
  expect(new Set(ids)).toEqual(new Set([otherThread, newerGeneration, ...widerRules]));
  db.close();
});

test("a revision cannot move a stored session rule to another generation", () => {
  const { db, rules, sign } = fixture();
  const target = { scope: "session", thread: "thread" } as const;
  const binding = { thread: "thread", session: "native_session", runtimeGen: "generation" };
  const deny = { op: "permission_rule_edit", ...target, tool: "lookup", effect: "deny",
    pattern: { kind: "mcp_tool", server: "registration", name: "lookup" } } as const;
  const original = rules.edit("registration", "lookup", "read", "deny", target, binding, sign(deny), 10);
  const edit = sign({ ...deny, rule: original.id, ifRevision: 1, effect: "ask" });
  expect(() => rules.edit("registration", "lookup", "read", "ask", target, { ...binding, runtimeGen: "newer" }, edit, 20))
    .toThrow("stale_rule");
  expect(rules.decision("registration", "lookup", "read", binding.session, true, binding)).toBe("deny");
  expect(rules.edit("registration", "lookup", "read", "ask", target, binding, edit, 20)).toMatchObject({ revision: 2 });
  db.close();
});
