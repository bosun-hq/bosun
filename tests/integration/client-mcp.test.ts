import { expect, test } from "bun:test";
import { readMcpServerSummaries } from "../../apps/client/src/data/mcp-inventory";
import { parseResult } from "../../apps/client/src/commands/result";

test("MCP authorization is a closed result for auth start only", () => {
  const start = { op: "command_result", replyTo: "cmd_1", at: 1, outcome: "accepted", disposition: "applied" };
  const mcpAuth = { request: "req_1", authorizeUrl: "https://issuer.example/authorize?state=test", expiresAt: 1200, redirectMode: "client" } as const;
  expect(parseResult({ ...start, mcpAuth }, "mcp_auth_start").mcpAuth).toEqual(mcpAuth);
  expect(() => parseResult(start, "mcp_auth_start")).toThrow();
  expect(() => parseResult({ ...start, mcpAuth }, "mcp_auth_callback")).toThrow();
  expect(() => parseResult({ ...start, mcpAuth: { ...mcpAuth, code: "test" } }, "mcp_auth_start")).toThrow();
  expect(() => parseResult({ ...start, mcpAuth: { ...mcpAuth, authorizeUrl: "file:///tmp/test" } }, "mcp_auth_start")).toThrow();
  const rejected = { op: "command_result", replyTo: "cmd_1", at: 1, outcome: "rejected", reason: "oauth_used" };
  expect(parseResult(rejected, "mcp_auth_callback")).toMatchObject({ reason: "oauth_used" });
  expect(parseResult(rejected, "send")).toMatchObject({ reason: "internal_error" });
});

test("MCP discovery projects bounded non-secret registration, tool and rule summaries", () => {
  const tool = { id: "tool_1", name: "Lookup", risk: "read", setting: "always_allow" } as const;
  const rule = { id: "rule_1", decision: "allow", scope: "machine", tool: tool.id } as const;
  const server = { id: "srv_1", name: "Example", scope: "user", status: "connected", tools: [tool], rules: [rule] } as const;
  const extended = { ...server, token: "test", rules: [{ ...rule, authorization: "test" }] };
  expect(readMcpServerSummaries([extended])).toEqual([server]);
  expect(readMcpServerSummaries([{ ...server, scope: "project" }])).toBeUndefined();
  expect(readMcpServerSummaries([server, server])).toBeUndefined();
  expect(readMcpServerSummaries([{ ...server, tools: [{ ...tool, risk: "unclassified" }] }])).toBeUndefined();
  expect(readMcpServerSummaries(Array.from({ length: 65 }, (_, i) => ({ ...server, id: `srv_${i}` })))).toBeUndefined();
  expect(readMcpServerSummaries([{ ...server, tools: Array.from({ length: 257 }, (_, i) => ({ ...tool, id: `tool_${i}` })) }])).toBeUndefined();
});
