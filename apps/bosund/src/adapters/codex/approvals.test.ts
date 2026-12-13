import { expect, test } from "bun:test";
import { computeBind } from "../bind.ts";
import { approvalBinding, isSpawnTool, taskConsentCall, taskElicitationInput, visibleSpawnInput, type NativeApproval } from "./approvals.ts";
import type { Change } from "./records.ts";

const shell = "printf '%s\\n' 'fixture'\n";
const argv = ["printf", "%s\\n", "fixture"];
const approval: NativeApproval = {
  method: "item/commandExecution/requestApproval",
  params: {
    command: shell, cwd: "/fixture", env: { FIXTURE: "1" }, environmentId: "local",
    additionalPermissions: { network: null, fileSystem: null },
    proposedExecpolicyAmendment: { command: ["printf"] },
    availableDecisions: ["accept", "acceptForSession", "decline"],
  },
  native: { provider: "codex", thread: "native-thread", turn: "native-turn", item: "native-command", requestId: 17 },
};

function bind(params = approval.params) {
  const tuple = approvalBinding("approval-fixture", "gen-fixture", { ...approval, params });
  if (!tuple) throw new Error("Unexpected fixture without a binding");
  return computeBind(tuple);
}

test("binds Codex shell source and real argv as distinct #102 vectors", () => {
  // Compact sorted JSON + SHA-256 cross-checked independently in Python for these ASCII-only tuples.
  expect(bind()).toBe("QRCvczDSQUzoH5IFYCG0azetx5663QaaJLmBA1PJCRE");
  expect(bind({ ...approval.params, command: argv })).toBe("dNFP6wQs86ohkn0L0PEQZcY9_n1gmVbiIMRi0H7yH0Q");
  expect(bind({ ...approval.params, command: shell.trimEnd() })).toBe("b49JwjspOCGBGjWIPUswt1b0-YjpKBHrVJ7qBmGVSJM");
});

test("binds execution context and ignores native presentation metadata", () => {
  expect(bind({ ...approval.params, startedAtMs: 123, reason: "UI hint", commandActions: [] })).toBe(bind());
  for (const fields of [
    { cwd: "/other" }, { env: { FIXTURE: "0" } }, { environmentId: "other" },
    { additionalPermissions: { network: { enabled: true }, fileSystem: null } },
    { proposedExecpolicyAmendment: { command: ["echo"] } },
  ]) {
    expect(bind({ ...approval.params, ...fields })).not.toBe(bind());
  }
});

test("limits native patch session approval to top-level cacheable requests or explicit grants", () => {
  const patch: NativeApproval = {
    method: "item/fileChange/requestApproval",
    params: { reason: null, grantRoot: null },
    native: { ...approval.native, item: "native-patch" },
  };
  const changes: Change[] = [{ path: "fixture.txt", kind: "update", diff: "@@ -1 +1 @@\n-before\n+after" }];
  const scopes = (request: NativeApproval) => approvalBinding("approval-patch", "gen-fixture", request, changes)?.scope;
  expect(scopes(patch)).toEqual(["once", "session"]);
  expect(scopes({ ...patch, childThread: true })).toEqual(["once"]);
  expect(scopes({ ...patch, params: { ...patch.params, reason: "Retry outside sandbox" } })).toEqual(["once"]);
  expect(scopes({ ...patch, params: { reason: "Explicit native grant", grantRoot: "/fixture" } })).toEqual(["once", "session"]);
});

test("verified command refusal preserves native allows and excludes other approval shapes", () => {
  const params: NativeApproval["params"] = { ...approval.params, kind: "command", additionalPermissions: null, availableDecisions: ["accept", "cancel"] };
  const offered = (candidate = params) => approvalBinding("apr", "gen", {
    ...approval, params: candidate, canDeclineCommand: true,
  });
  expect(offered()?.choices).toEqual(["approve_once", "cancel", "decline"]);
  expect(offered()?.scope).toEqual(["once"]);
  expect(offered({ ...params, additionalPermissions: approval.params.additionalPermissions })?.choices)
    .toEqual(["approve_once", "cancel"]);
  expect(offered({ ...params, networkApprovalContext: { host: "fixture.test", port: 443 } })?.choices)
    .toEqual(["approve_once", "cancel"]);
  expect(offered({ ...params, kind: "writeStdin" })).toBeUndefined();
  const { kind: _, ...unspecified } = params;
  expect(offered(unspecified)?.choices).toEqual(["approve_once", "cancel"]);
  expect(offered({ ...params, availableDecisions: ["accept"] })?.choices).toEqual(["approve_once"]);
  expect(offered({ ...params, availableDecisions: ["cancel"] })?.choices).toEqual(["cancel"]);
  expect(offered({ ...params, availableDecisions: ["accept", "decline", "cancel"] })?.choices)
    .toEqual(["approve_once", "decline", "cancel"]);
});

test("supports spawn_tasks, send_to_peer, and read_peer_inbox consent and strips nested fileKey/childKey.secret", () => {
  expect(isSpawnTool("bosun", "spawn_task")).toBe(true);
  expect(isSpawnTool("bosun", "spawn_tasks")).toBe(true);
  expect(isSpawnTool("bosun", "send_to_peer")).toBe(false);

  const batchArgs = {
    tasks: [{
      target: "dev_local", project: "prj_1", runtime: "codex", text: "Worker A", clientKey: "a", peers: ["b"],
      attachments: [{ id: "att_1", name: "a.png", mime: "image/png", size: 42, fileKey: "TOP_SECRET_NESTED_FILE_KEY" }],
    }, {
      target: "dev_local", project: "prj_1", runtime: "codex", text: "Worker B", clientKey: "b", peers: ["a"],
    }],
  };
  const consent = taskConsentCall({
    server: "bosun", tool: "spawn_tasks", environmentId: null, pluginId: null, arguments: batchArgs,
  });
  expect(consent?.tool).toBe("spawn_tasks");
  const visible = visibleSpawnInput(consent!.tool === "spawn_tasks" ? consent!.input : (() => { throw new Error("expected spawn_tasks"); })());
  expect(JSON.stringify(visible)).not.toContain("TOP_SECRET_NESTED_FILE_KEY");
  expect(visible.digest).toEqual(expect.any(String));

  // Defense-in-depth: strip childKey.secret if present on a spawn entry
  const withSecret = visibleSpawnInput({
    ...batchArgs,
    tasks: [{ ...batchArgs.tasks[0]!, childKey: { thread: "thr_c", secret: "SUPER_SECRET_CHILD_KEY" } }],
  } as unknown as Parameters<typeof visibleSpawnInput>[0]);
  expect(JSON.stringify(withSecret)).not.toContain("SUPER_SECRET_CHILD_KEY");
  expect(JSON.stringify(withSecret)).not.toContain("TOP_SECRET_NESTED_FILE_KEY");

  // send_to_peer and read_peer_inbox (including empty/omitted params)
  expect(taskConsentCall({
    server: "bosun", tool: "send_to_peer", environmentId: null, pluginId: null,
    arguments: { to: "tsk_peer", message: "hello peer" },
  })).toEqual({ tool: "send_to_peer", input: { to: "tsk_peer", message: "hello peer" } });
  expect(taskConsentCall({
    server: "bosun", tool: "read_peer_inbox", environmentId: null, pluginId: null, arguments: {},
  })).toEqual({ tool: "read_peer_inbox", input: {} });
  expect(taskConsentCall({
    server: "bosun", tool: "read_peer_inbox", environmentId: null, pluginId: null, arguments: null,
  })).toEqual({ tool: "read_peer_inbox", input: {} });

  // Malformed elicitation for read_peer_inbox fails closed (does not default to {})
  expect(taskElicitationInput({
    mode: "form", serverName: "other", environmentId: null, message: "bad",
    requestedSchema: { type: "object", properties: {} },
    _meta: { codex_approval_kind: "mcp_tool_call", tool_name: "read_peer_inbox" },
  })).toBeUndefined();
});
