import { expect, test } from "bun:test";
import type { CommandEnvelope, RecordBody } from "@bosun/protocol";
import type { ThreadWriter } from "../writer.ts";
import type { ManagedMcpRegistration, McpManagement } from "./management.ts";
import { McpSession } from "./session.ts";

function fixture() {
  const registration: ManagedMcpRegistration = {
    id: "mcp_registration", name: "fixture", scope: "user", status: "connected",
    endpoint: "https://example.invalid/mcp", enforcesRules: true,
    tools: [{ id: "search", name: "Search", metadataRisk: "read" }],
  };
  const records: RecordBody[] = [];
  let ruleWrites = 0;
  const management = {
    registration: () => registration,
    target: () => ({ scope: "machine" }),
    projectWorkspace: () => undefined,
    rules: {
      effectiveRisk: () => "read",
      decision: () => "ask",
      verifyApproval: () => {},
      approve: () => { ruleWrites++; },
    },
  } as unknown as McpManagement;
  let fail = false;
  const writer = {
    maxBytes: 1024,
    measure: () => 100,
    write(body: RecordBody, commit?: () => void) {
      if (fail) throw new Error("write failed");
      commit?.();
      records.push(body);
    },
  } as unknown as ThreadWriter;
  const broker = new McpSession(management, writer, "thread", () => ({
    run: "run", session: "session", runtimeGen: "gen", readOnly: false,
  }), () => 1000);
  return {
    broker, registration, records,
    rulesWritten: () => ruleWrites,
    failNextWrite: () => { fail = true; },
  };
}

const envelope = { from: "client" } as CommandEnvelope;

test("managed MCP abort cancels the request and prevents a later grant", async () => {
  const f = fixture();
  const abort = new AbortController();
  const allowed = f.broker.allow(f.registration, "search", { query: "a" }, abort.signal);
  const request = f.records[0]?.data.request;
  expect(f.records[0]?.data.action).toMatchObject({
    registration: "mcp_registration", name: "search", risk: "read", input: { query: "a" },
  });
  abort.abort();
  expect(await allowed).toBe(false);
  expect(f.records.at(-1)?.status).toBe("cancelled");
  expect(f.broker.resolve({ request, decision: "approve_once", scope: "machine" }, envelope, () => {})).toBe(false);
  expect(f.rulesWritten()).toBe(0);
});

test("managed MCP does not release a call if the approval cannot commit", async () => {
  const f = fixture();
  const allowed = f.broker.allow(f.registration, "search", {}, new AbortController().signal);
  f.failNextWrite();
  expect(() => f.broker.resolve({ request: f.records[0]?.data.request, decision: "approve_once" }, envelope, () => {})).toThrow("write failed");
  expect(await allowed).toBe(false);
  expect(f.rulesWritten()).toBe(0);
});

test("managed MCP rechecks disabled state for a pending call", async () => {
  const f = fixture();
  const allowed = f.broker.allow(f.registration, "search", {}, new AbortController().signal);
  f.registration.status = "disabled";
  expect(() => f.broker.resolve({ request: f.records[0]?.data.request, decision: "approve_once" }, envelope, () => {})).toThrow("bind_mismatch");
  expect(await allowed).toBe(false);
  expect(f.rulesWritten()).toBe(0);
});
