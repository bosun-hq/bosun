import { expect, test } from "bun:test";

import { normalizePermissionMode, parseCommandResult, parsePermissionCommand, readPermissionCaps, resultReason, type PermissionCaps, type PermissionCommand, type PermissionRule } from "./index.ts";

const edit = {
  op: "permission_rule_edit", scope: "project", project: "prj_bosun", effect: "ask",
  tool: "Edit", pattern: { kind: "path_glob", glob: "src/**" },
} satisfies PermissionCommand;

test("permission rule changes require a closed selector and matching revision fields", () => {
  expect(parsePermissionCommand(edit)).toEqual(edit);
  expect(parsePermissionCommand({ ...edit, rule: "rule_1", ifRevision: 2 }))
    .toMatchObject({ rule: "rule_1", ifRevision: 2 });
  expect(() => parsePermissionCommand({ ...edit, rule: "rule_1" })).toThrow();
  expect(() => parsePermissionCommand({ ...edit, thread: "thr_1" })).toThrow();
  expect(() => parsePermissionCommand({ ...edit, source: { device: "dev_1", at: 0 } })).toThrow();
  for (const glob of ["/src/**", "../**", "src/../**", "C:/src/*", "src\\*"]) {
    expect(() => parsePermissionCommand({ ...edit, pattern: { kind: "path_glob", glob } })).toThrow();
  }
  expect(() => parsePermissionCommand({ ...edit, pattern: { kind: "argv_prefix", shell: "git status" } })).toThrow();
});

test("permission results retain the authorized variant and reject malformed selectors", () => {
  const result = { op: "command_result", replyTo: "cmd_1", at: 0, outcome: "accepted", disposition: "applied" };
  const rule: PermissionRule = {
    scope: "project", project: "prj_bosun", effect: "ask", tool: "Edit", pattern: edit.pattern,
    id: "rule_1", revision: 1, machine: "dev_mbp", source: { device: "dev_mac", at: 0 },
  };
  const permissions = { rules: [rule], next: null };
  expect(parseCommandResult({ ...result, permissions }).permissions).toEqual(permissions);
  expect(() => parseCommandResult({ ...result, disposition: "queued", permissions })).toThrow();
  expect(() => parseCommandResult({ ...result, permissions: { rule: { ...rule, revision: 0 } } })).toThrow();
  expect(resultReason("stale_rule")).toBe("stale_rule");
});

test("advertised modes cannot exceed their capability cap", () => {
  const caps: PermissionCaps = { modes: ["approval_required"], cap: "auto_edit", rules: true, scopes: ["once", "session"] };
  expect(readPermissionCaps(caps)).toEqual(caps);
  expect(readPermissionCaps({ ...caps, modes: ["full_access"] })).toBeUndefined();
});

test("legacy modes decode explicitly and incompatible rule selectors fail closed", () => {
  expect(normalizePermissionMode("auto")).toBe("auto_edit");
  expect(normalizePermissionMode("approval-required")).toBe("approval_required");
  expect(normalizePermissionMode("whatever")).toBeUndefined();
  expect(() => parsePermissionCommand({ ...edit, tool: "UnknownTool" })).toThrow();
  expect(() => parsePermissionCommand({ ...edit, tool: "Bash" })).toThrow();
  expect(() => parsePermissionCommand({ ...edit, tool: "Bash",
    pattern: { kind: "argv_prefix", argv: Array(33).fill("git") } })).toThrow();
  expect(parsePermissionCommand({ ...edit, tool: "lookup", pattern: { kind: "mcp_tool", server: "catalog", name: "lookup" } }))
    .toMatchObject({ tool: "lookup" });
});
