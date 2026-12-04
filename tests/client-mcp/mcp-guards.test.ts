// The decisions between a press and a signed MCP command (src/data/mcp-guards.ts): each one is made with the state read at that
// moment. These are the guards the page tests can only reach through a window; here every refusal is reached directly.
import { describe, expect, test } from "bun:test";
import { allowStillHolds, decideAllow, decideRevoke, decideSet, refusalSticks, revokeStillHolds, type GuardState } from "../../apps/client/src/data/mcp-guards";
import { allowRequest, mcpFailureMessages, revokeRequest, type McpFailureKind } from "../../apps/client/src/data/mcp-settings";
import type { McpServerSummary } from "../../apps/client/src/data/mcp-inventory";
import { berth, MINI, projectName, servers, STUDIO } from "./fixtures";

const state = (over: Partial<GuardState> = {}): GuardState => ({ machineId: MINI.id, servers, toolEnabled: true, revokeEnabled: true, ...over });
const allowDeploy = () => allowRequest(servers, "srv_berth", "deploy", MINI, projectName)!;

describe("ask and deny", () => {
  test("a change on an enabled, idle, writable tool signs exactly the setting", () => {
    expect(decideSet(state(), false, "srv_berth", "deploy", "deny")).toEqual({ ok: true, body: { setting: "deny" } });
    expect(decideSet(state(), false, "srv_berth", "mystery", "deny")).toEqual({ ok: true, body: { setting: "deny" } });
    expect(decideSet(state(), false, "srv_berth", "list_services", "ask")).toEqual({ ok: true, body: { setting: "ask" } });
  });

  test("each guard refuses with its own kind", () => {
    const refused = (kind: McpFailureKind, result: ReturnType<typeof decideSet>) => expect(result).toEqual({ ok: false, kind });
    refused("not_available", decideSet(state({ toolEnabled: false }), false, "srv_berth", "deploy", "deny"));
    refused("in_progress", decideSet(state(), true, "srv_berth", "deploy", "deny"));
    refused("stale_registration", decideSet(state(), false, "srv_old", "deploy", "deny"));
    refused("stale_registration", decideSet(state(), false, "srv_fs", "read_file", "deny"));
    refused("not_found", decideSet(state(), false, "srv_berth", "gone", "deny"));
    refused("already_set", decideSet(state(), false, "srv_berth", "deploy", "ask"));
    refused("stale_registration", decideSet(state({ servers: undefined }), false, "srv_berth", "deploy", "deny"));
  });
});

describe("始终允许", () => {
  test("a confirmed request on the machine it was opened for signs the risk the person saw", () => {
    expect(decideAllow(state(), false, allowDeploy())).toEqual({ ok: true, body: { setting: "always_allow", expectedRisk: "write" } });
    const destructive = allowRequest(servers, "srv_berth", "delete_service", MINI, projectName)!;
    expect(decideAllow(state(), false, destructive)).toEqual({ ok: true, body: { setting: "always_allow", expectedRisk: "destructive" } });
  });

  test("a confirmation opened for another machine signs nothing, even when its registration and tool ids exist there too", () => {
    const request = allowDeploy();
    expect(decideAllow(state({ machineId: STUDIO.id }), false, request)).toEqual({ ok: false, kind: "stale_registration" });
    // The same inventory on the other machine (same ids): the machine, not the ids, decides.
    expect(decideAllow(state({ machineId: STUDIO.id, servers: [...servers] }), false, request).ok).toBe(false);
  });

  test("a risk that is not the one confirmed signs nothing", () => {
    const request = allowDeploy();
    const changed = servers.map(server => server.id === "srv_berth"
      ? { ...server, tools: server.tools.map(tool => tool.id === "deploy" ? { ...tool, risk: "destructive" as const } : tool) } : server);
    expect(decideAllow(state({ servers: changed }), false, request)).toEqual({ ok: false, kind: "risk_changed" });
    const unclassified = servers.map(server => server.id === "srv_berth"
      ? { ...server, tools: server.tools.map(tool => tool.id === "deploy" ? { ...tool, risk: "unclassified" as const } : tool) } : server);
    expect(decideAllow(state({ servers: unclassified }), false, request)).toEqual({ ok: false, kind: "risk_changed" });
  });

  test("a gone or replaced registration or tool, a disabled server and a tool that is already allowed each say why", () => {
    const request = allowDeploy();
    expect(decideAllow(state({ servers: servers.filter(server => server.id !== "srv_berth") }), false, request)).toEqual({ ok: false, kind: "stale_registration" });
    expect(decideAllow(state({ servers: servers.map(server => server.id === "srv_berth" ? { ...server, tools: [] } : server) }), false, request))
      .toEqual({ ok: false, kind: "not_found" });
    expect(decideAllow(state({ servers: servers.map(server => server.id === "srv_berth" ? { ...server, status: "disabled" as const } : server) }), false, request))
      .toEqual({ ok: false, kind: "stale_registration" });
    const allowed = servers.map(server => server.id === "srv_berth"
      ? { ...server, tools: server.tools.map(tool => tool.id === "deploy" ? { ...tool, setting: "always_allow" as const } : tool) } : server);
    expect(decideAllow(state({ servers: allowed }), false, request)).toEqual({ ok: false, kind: "already_set" });
  });

  test("disabled controls and a press already in flight sign nothing", () => {
    expect(decideAllow(state({ toolEnabled: false }), false, allowDeploy())).toEqual({ ok: false, kind: "not_available" });
    expect(decideAllow(state(), true, allowDeploy())).toEqual({ ok: false, kind: "in_progress" });
  });

  test("an open confirmation holds only while it is still true of the inventory", () => {
    const request = allowDeploy();
    expect(allowStillHolds(state(), request)).toBeUndefined();
    expect(allowStillHolds(state({ machineId: STUDIO.id }), request)).toBe("stale_registration");
    expect(allowStillHolds(state({ servers: [] }), request)).toBe("stale_registration");
    expect(allowStillHolds(state({ servers: servers.map(server => ({ ...server, tools: [] })) }), request)).toBe("not_found");
    const changed = servers.map(server => ({ ...server, tools: server.tools.map(tool => tool.id === "deploy" ? { ...tool, risk: "read" as const } : tool) }));
    expect(allowStillHolds(state({ servers: changed }), request)).toBe("risk_changed");
  });
});

describe("撤销", () => {
  test("an allow rule is one press", () => {
    expect(decideRevoke(state(), false, "rule_a")).toEqual({ ok: true });
  });

  test("a deny or ask rule cannot be revoked without the confirmation: there is no path around the dialog", () => {
    expect(decideRevoke(state(), false, "rule_b")).toEqual({ ok: false, kind: "needs_confirmation" });
    expect(decideRevoke(state(), false, "rule_c")).toEqual({ ok: false, kind: "needs_confirmation" });
  });

  test("a confirmed deny or ask rule signs, on the machine it was opened for only", () => {
    for (const rule of ["rule_b", "rule_c"]) {
      const request = revokeRequest(servers, rule, MINI, projectName)!;
      expect(decideRevoke(state(), false, rule, request)).toEqual({ ok: true });
      expect(decideRevoke(state({ machineId: STUDIO.id }), false, rule, request)).toEqual({ ok: false, kind: "stale_registration" });
    }
  });

  test("a confirmation that no longer describes the rule signs nothing", () => {
    const request = revokeRequest(servers, "rule_b", MINI, projectName)!;
    const changed: McpServerSummary[] = servers.map(server => server.id === "srv_berth"
      ? { ...server, rules: server.rules!.map(rule => rule.id === "rule_b" ? { ...rule, decision: "ask" as const } : rule) } : server);
    expect(decideRevoke(state({ servers: changed }), false, "rule_b", request)).toEqual({ ok: false, kind: "rule_changed" });
    const rescoped = servers.map(server => server.id === "srv_berth"
      ? { ...server, rules: server.rules!.map(rule => rule.id === "rule_b" ? { ...rule, scope: "session" as const } : rule) } : server);
    expect(decideRevoke(state({ servers: rescoped }), false, "rule_b", request)).toEqual({ ok: false, kind: "rule_changed" });
    const other = { ...request, rule: "rule_c" };
    expect(decideRevoke(state(), false, "rule_b", other)).toEqual({ ok: false, kind: "rule_changed" });
    const gone = servers.map(server => ({ ...server, rules: (server.rules ?? []).filter(rule => rule.id !== "rule_b") }));
    expect(decideRevoke(state({ servers: gone }), false, "rule_b", request)).toEqual({ ok: false, kind: "unknown_rule" });
    // A confirmation of one rule cannot carry another rule's revoke.
    expect(decideRevoke(state(), false, "rule_c", request)).toEqual({ ok: false, kind: "rule_changed" });
  });

  test("disabled controls and a press already in flight sign nothing", () => {
    expect(decideRevoke(state({ revokeEnabled: false }), false, "rule_a")).toEqual({ ok: false, kind: "not_available" });
    expect(decideRevoke(state(), true, "rule_a")).toEqual({ ok: false, kind: "in_progress" });
    expect(decideRevoke(state(), false, "rule_zzz")).toEqual({ ok: false, kind: "unknown_rule" });
  });

  test("an open revoke confirmation holds only while it still describes the rule", () => {
    const request = revokeRequest(servers, "rule_b", MINI, projectName)!;
    expect(revokeStillHolds(state(), request)).toBeUndefined();
    expect(revokeStillHolds(state({ machineId: STUDIO.id }), request)).toBe("stale_registration");
    expect(revokeStillHolds(state({ servers: [berth, ...servers.slice(1)].map(server => ({ ...server, rules: [] })) }), request)).toBe("unknown_rule");
    // A confirmation stays true while the controls are momentarily disabled: it is the rule that matters, not the connection.
    expect(revokeStillHolds(state({ revokeEnabled: false }), request)).toBeUndefined();
  });
});

describe("what a refusal says", () => {
  test("every guard kind has words, and only refusals about what the machine holds stay on the row", () => {
    for (const kind of ["not_available", "in_progress", "already_set", "needs_confirmation", "rule_changed"] as const) {
      expect(mcpFailureMessages[kind].length).toBeGreaterThan(8);
    }
    expect(["not_available", "in_progress", "already_set", "needs_confirmation"].some(kind => refusalSticks(kind as McpFailureKind))).toBe(false);
    for (const kind of ["stale_registration", "not_found", "unknown_rule", "risk_changed", "unclassified_tool", "rule_changed"] as const) {
      expect(refusalSticks(kind)).toBe(true);
    }
  });
});
