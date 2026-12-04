import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CommandEnvelope } from "@bosun/protocol";
import { policyAction } from "./adapters/claude/map.ts";
import { ApprovalPolicyStore } from "./approval-policy-store.ts";
import { evaluateApprovalPolicy, projectRelativeApprovalPath, type ApprovalPolicyRule } from "./approval-policy.ts";

const machine = "dev_machine";
const client = "dev_client";
const argvRule: ApprovalPolicyRule = {
  id: "rule_git",
  scope: "machine",
  machine,
  tool: "Bash",
  effect: "allow",
  pattern: { kind: "argv_prefix", argv: ["/usr/bin/git", "status"] },
  source: { device: client, at: 1 },
};
const pathRule: ApprovalPolicyRule = {
  ...argvRule,
  id: "rule_edit",
  tool: "Edit",
  pattern: { kind: "path_glob", glob: "src/**/*.ts" },
};

test("modes allow intrinsic reads and only auto-edit confined file targets", () => {
  const read = { kind: "read", tool: "Read" } as const;
  const edit = { kind: "edit", tool: "Edit", paths: ["src/a.ts"] } as const;
  const outside = { ...edit, paths: ["../outside"] };
  const shell = { kind: "command", tool: "Bash" } as const;

  for (const mode of ["read_only", "approval_required", "auto_edit", "full_access"] as const) {
    expect(evaluateApprovalPolicy(mode, read, [])).toBe("allow");
  }
  expect(evaluateApprovalPolicy("read_only", edit, [pathRule])).toBe("deny");
  expect(evaluateApprovalPolicy("approval_required", edit, [])).toBe("ask");
  expect(evaluateApprovalPolicy("auto_edit", edit, [])).toBe("allow");
  expect(evaluateApprovalPolicy("auto_edit", outside, [])).toBe("ask");
  expect(evaluateApprovalPolicy("auto_edit", shell, [])).toBe("ask");
  expect(evaluateApprovalPolicy("full_access", shell, [])).toBe("ask");
  expect(evaluateApprovalPolicy("full_access", { kind: "unknown", tool: "FutureTool" }, [])).toBe("ask");
});

test("prefixes match exact argv tokens and deny or ask can restrict wider modes", () => {
  const command = { kind: "command", tool: "Bash", argv: ["/usr/bin/git", "status", "--short"] } as const;
  const opaque = { kind: "command", tool: "Bash" } as const;
  const ask = { ...argvRule, effect: "ask" } as const;
  const deny = { ...argvRule, effect: "deny" } as const;
  expect(evaluateApprovalPolicy("approval_required", command, [argvRule])).toBe("allow");
  expect(evaluateApprovalPolicy("approval_required", { ...command, argv: ["git", "status"] }, [argvRule])).toBe("ask");
  expect(evaluateApprovalPolicy("approval_required", { ...command, argv: ["/usr/bin/git", "status-other"] }, [argvRule])).toBe("ask");
  expect(evaluateApprovalPolicy("full_access", command, [ask, argvRule])).toBe("ask");
  expect(evaluateApprovalPolicy("full_access", command, [argvRule, ask, deny])).toBe("deny");
  expect(evaluateApprovalPolicy("full_access", opaque, [deny])).toBe("deny");
});

test("path allow covers every target while a single matching deny blocks the operation", () => {
  const edit = { kind: "edit", tool: "Edit", paths: ["src/a.ts", "src/deeper/b.ts"] } as const;
  const mixed = { ...edit, paths: ["src/a.ts", "docs/b.ts"] };
  const blocked = { ...pathRule, effect: "deny" } as const;
  expect(evaluateApprovalPolicy("approval_required", edit, [pathRule])).toBe("allow");
  expect(evaluateApprovalPolicy("approval_required", mixed, [pathRule])).toBe("ask");
  expect(evaluateApprovalPolicy("full_access", mixed, [blocked])).toBe("deny");
});

test("path classification resolves missing files and rejects traversal and symlink escapes", () => {
  const base = mkdtempSync(join(tmpdir(), "bosun-approval-path-"));
  try {
    const root = join(base, "project");
    mkdirSync(root);
    mkdirSync(join(base, "other"));
    symlinkSync(join(base, "other"), join(root, "outside"));
    symlinkSync(join(base, "missing"), join(root, "dangling"));
    expect(projectRelativeApprovalPath(root, "new/a.ts")).toBe("new/a.ts");
    expect(projectRelativeApprovalPath(root, "outside/new.ts")).toBeUndefined();
    expect(projectRelativeApprovalPath(root, "dangling")).toBeUndefined();
    expect(projectRelativeApprovalPath(root, "../other/new.ts")).toBeUndefined();
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("every verified command segment must be allowed and any denial wins", () => {
  const command = {
    kind: "command", tool: "Bash", argvSegments: [["/usr/bin/git", "status"], ["/bin/rm", "file"]],
  } as const;
  const remove = { ...argvRule, pattern: { kind: "argv_prefix", argv: ["/bin/rm"] } } as const;
  expect(evaluateApprovalPolicy("approval_required", command, [argvRule])).toBe("ask");
  expect(evaluateApprovalPolicy("approval_required", command, [argvRule, remove])).toBe("allow");
  expect(evaluateApprovalPolicy("full_access", command, [argvRule, { ...remove, effect: "ask" }])).toBe("ask");
  expect(evaluateApprovalPolicy("full_access", command, [argvRule, { ...remove, effect: "deny" }])).toBe("deny");
});

test("Claude shell segments can restrict a command but never authorize execution", () => {
  const rule = { ...argvRule, effect: "deny" } as const;
  const shell = policyAction("Bash", { command: "echo ok && git status; echo done" }, "/project");
  expect(evaluateApprovalPolicy("full_access", shell!, [rule])).toBe("deny");
  expect(evaluateApprovalPolicy("full_access", shell!, [argvRule])).toBe("ask");
  const unrelated = policyAction("Bash", { command: "echo ok" }, "/project");
  expect(evaluateApprovalPolicy("full_access", unrelated!, [rule])).toBe("ask");
  const indirect = policyAction("Bash", { command: "echo $(git status)" }, "/project");
  expect(evaluateApprovalPolicy("approval_required", indirect!, [rule])).toBe("deny");
  expect(evaluateApprovalPolicy("full_access", indirect!, [])).toBe("ask");
});

test("deny checks read paths and both spellings of a confined symlink", () => {
  const read = { kind: "read", tool: "Read", paths: ["src/a.ts"], lexicalPaths: ["alias.ts"] } as const;
  const denyRead = { ...pathRule, tool: "Read", effect: "deny" } as const;
  expect(evaluateApprovalPolicy("read_only", read, [denyRead])).toBe("deny");
  expect(evaluateApprovalPolicy("approval_required", { ...read, tool: "Grep" }, [denyRead])).toBe("deny");
  expect(evaluateApprovalPolicy("full_access", { ...read, tool: "Glob", kind: "unknown",
    pathTargetsUnknown: true }, [denyRead])).toBe("deny");
  expect(evaluateApprovalPolicy("approval_required", read, [
    { ...denyRead, pattern: { kind: "path_glob", glob: "alias.ts" } },
  ])).toBe("deny");
  const engineEdit = { ...read, kind: "edit", tool: "Edit", paths: ["src/cafe\u0301.ts"] } as const;
  expect(evaluateApprovalPolicy("full_access", engineEdit, [
    { ...pathRule, effect: "ask", pattern: { kind: "path_glob", glob: "src/café.ts" } },
  ])).toBe("ask");
});

test("Claude preserves normalized targets for rules and asks on protected writes", () => {
  const base = mkdtempSync(join(tmpdir(), "bosun-policy-classify-"));
  try {
    const root = join(base, "project");
    mkdirSync(root);
    mkdirSync(join(root, ".claude"));
    writeFileSync(join(root, ".env"), "synthetic fixture");
    symlinkSync(join(root, ".claude"), join(root, "alias"));
    symlinkSync(base, join(root, "outside"));
    const protectedWrite = policyAction("Write", { file_path: join(root, "alias", "hook.sh"), content: "hello" }, root);
    expect(protectedWrite).toMatchObject({ protectedEdit: true, paths: [".claude/hook.sh"], lexicalPaths: ["alias/hook.sh"] });
    expect(evaluateApprovalPolicy("auto_edit", protectedWrite!, [{ ...pathRule, tool: "Write" }])).toBe("ask");
    const outside = policyAction("Write", { file_path: join(root, "outside", "file"), content: "hello" }, root);
    expect(outside).toMatchObject({ outsideProject: true });
    expect(evaluateApprovalPolicy("full_access", outside!, [])).toBe("ask");
    const notebookDelete = policyAction("NotebookEdit", {
      notebook_path: join(root, "notes.ipynb"), edit_mode: "delete", new_source: "",
    }, root);
    expect(evaluateApprovalPolicy("auto_edit", notebookDelete!, [])).toBe("ask");
    const readEnv = policyAction("Read", { file_path: join(root, ".env") }, root);
    expect(evaluateApprovalPolicy("approval_required", readEnv!, [{
      ...pathRule, tool: "Read", effect: "deny", pattern: { kind: "path_glob", glob: ".env" },
    }])).toBe("deny");
    const grep = policyAction("Grep", { path: root, pattern: "needle" }, root);
    expect(evaluateApprovalPolicy("approval_required", grep!, [{ ...pathRule, tool: "Grep", effect: "deny" }])).toBe("deny");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("Claude Read enforces signed denies when the target cannot be verified", () => {
  const base = mkdtempSync(join(tmpdir(), "bosun-read-coverage-"));
  const root = join(base, "project");
  const deny: ApprovalPolicyRule = { ...pathRule, tool: "Read", effect: "deny" };
  try {
    mkdirSync(root);
    symlinkSync("unavailable", join(root, "unknown.txt"));
    const outside = join(base, "outside.txt");
    writeFileSync(outside, "fixture");
    for (const file_path of [join(root, "unknown.txt"), `${root}/../outside.txt`]) {
      const action = policyAction("Read", { file_path }, root)!;
      expect(action).toMatchObject({ kind: "unknown", pathTargetsUnknown: true });
      expect(action.outsideProject).toBeUndefined();
      expect(evaluateApprovalPolicy("approval_required", action, [deny])).toBe("deny");
    }
    const verified = policyAction("Read", { file_path: outside }, root)!;
    expect(verified).toMatchObject({ outsideProject: true, pathTargetsUnknown: false });
    expect(evaluateApprovalPolicy("approval_required", verified, [deny])).toBe("ask");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("MCP rules match the exact registration and tool", () => {
  const rule: ApprovalPolicyRule = {
    ...argvRule,
    tool: "Mcp",
    pattern: { kind: "mcp_tool", server: "server_a", name: "write" },
  };
  expect(evaluateApprovalPolicy("approval_required", {
    kind: "mcp", tool: "Mcp", mcp: { server: "server_a", tool: "write" },
  }, [rule])).toBe("allow");
  expect(evaluateApprovalPolicy("approval_required", {
    kind: "mcp", tool: "Mcp", mcp: { server: "server_b", tool: "write" },
  }, [rule])).toBe("ask");
});

test("verified rules persist, fence revisions and expire with their session or project binding", () => {
  const base = mkdtempSync(join(tmpdir(), "bosun-approval-rules-"));
  const path = join(base, "rules.sqlite");
  const signed = new Map<string, Record<string, unknown> & { op: string }>();
  let projectIdentity = "registered_root";
  let session = "native_gen_a";
  let role: "client" | "machine" = "client";
  let revoked = false;
  const options = {
    owner: machine,
    openCommand(envelope: CommandEnvelope) {
      const body = signed.get(envelope.sig);
      if (!body) throw new Error("signature");
      return {
        envelope,
        body,
        sender: {
          device: envelope.from, role, sign: new Uint8Array(), box: new Uint8Array(), addedBy: "", addedSeq: 0,
          ...(revoked ? { revokedSeq: 1 } : {}),
        },
      };
    },
    projectIdentity: (project: string) => project === "project" ? projectIdentity : undefined,
    sessionForThread: (thread: string) => thread === "thread" ? session : undefined,
    supports: () => true,
    now: () => 1,
  };
  function authorize(id: string, body: Record<string, unknown> & { op: string }): CommandEnvelope {
    signed.set(id, body);
    return { v: 0, t: "cmd", to: machine, from: client, id, sig: id, nonce: "", ct: "" };
  }
  const edit = {
    op: "permission_rule_edit",
    tool: pathRule.tool,
    effect: "ask",
    pattern: pathRule.pattern,
  } as const;
  let db = new Database(path);
  try {
    let store = new ApprovalPolicyStore(db, options);
    const local = authorize("cmd_local", { ...edit, scope: "project", project: "project" });
    expect(store.apply({ ...local, sig: "fake" }).status).toBe("invalid_authorization");
    role = "machine";
    expect(store.apply(local).status).toBe("invalid_authorization");
    role = "client";
    const applied = store.apply(local);
    expect(applied.status).toBe("applied");
    if (applied.status !== "applied" || !applied.rule) throw new Error("missing rule");
    const id = applied.rule.id;

    expect(store.apply(authorize("cmd_session", { ...edit, scope: "session", thread: "thread" })).status).toBe("applied");
    expect(store.list({ project: "project", thread: "thread", session })).toHaveLength(2);
    session = "native_gen_b";
    expect(store.list({ project: "project", thread: "thread", session })).toHaveLength(1);
    store.expireSession("native_gen_a");
    expect(store.apply(authorize("cmd_session_b", { ...edit, scope: "session", thread: "thread" })).status).toBe("applied");

    db.close();
    db = new Database(path);
    store = new ApprovalPolicyStore(db, options);
    expect(store.list({ project: "project", thread: "thread", session })).toEqual([applied.rule]);
    expect(store.list({ project: "different" })).toEqual([]);
    projectIdentity = "different_root";
    expect(store.list({ project: "project" })).toEqual([]);
    projectIdentity = "registered_root";
    revoked = true;
    expect(store.list({ project: "project" })).toEqual([]);
    revoked = false;

    const updated = store.apply(authorize("cmd_edit", {
      ...edit, effect: "deny", scope: "project", project: "project", rule: id, ifRevision: 1,
    }));
    expect(updated).toMatchObject({ status: "applied", rule: { id, effect: "deny", revision: 2 } });
    expect(store.apply(authorize("cmd_scope", {
      ...edit, scope: "machine", rule: id, ifRevision: 2,
    })).status).toBe("invalid_target");
    expect(store.apply(authorize("cmd_stale", {
      op: "permission_rule_revoke", rule: id, ifRevision: 1,
    })).status).toBe("stale_rule");
    expect(store.apply(authorize("cmd_revoke", {
      op: "permission_rule_revoke", rule: id, ifRevision: 2,
    }))).toEqual({ status: "applied", revoked: id });
    expect(store.listManaged()).toEqual({ rules: [], next: null });
  } finally {
    db.close();
    rmSync(base, { recursive: true, force: true });
  }
});
