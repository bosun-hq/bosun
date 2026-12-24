import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RecordBody } from "@bosun/protocol";
import type { ApprovalPolicyRule } from "../../approval-policy.ts";
import { directoryIdentityAt } from "../../projects/linked-identity.ts";
import { openCodex } from "../../runtimes/codex-open.ts";
import { terminalDirectory } from "../../terminal/cwd.ts";
import { computeBind } from "../bind.ts";
import type { AdapterSink } from "../types.ts";
import {
  approvalBinding, codexFileChangePolicyAction, evaluateCodexFileChangePolicy, isSpawnTool,
  isVerifiedManagedWorktree, taskConsentCall, taskElicitationInput, visibleSpawnInput,
  type NativeApproval,
} from "./approvals.ts";
import { openCodexAdapter } from "./index.ts";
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

test("codexFileChangePolicyAction and evaluateCodexFileChangePolicy enforce scoped auto_edit rules", () => {
  const base = mkdtempSync(join(tmpdir(), "bosun-codex-fc-policy-"));
  const root = join(base, "project");
  const realRoot = (mkdirSync(root, { recursive: true }), realpathSync(root));
  const outside = join(base, "outside");
  const customHooks = join(realRoot, "custom-hooks");
  try {
    mkdirSync(outside, { recursive: true });
    mkdirSync(join(realRoot, ".git"), { recursive: true });
    mkdirSync(join(realRoot, ".codex"), { recursive: true });
    mkdirSync(join(realRoot, ".bosun"), { recursive: true });
    mkdirSync(customHooks, { recursive: true });
    writeFileSync(join(realRoot, "existing.txt"), "before\n");
    writeFileSync(join(outside, "secret.txt"), "outside\n");
    symlinkSync(outside, join(realRoot, "escape-dir"));
    symlinkSync(join(realRoot, "missing-target"), join(realRoot, "dangling.txt"));
    symlinkSync(join(realRoot, ".env"), join(realRoot, "env-alias.txt"));

    const absSmoke: Change = { path: join(realRoot, "smoke.txt"), kind: "add", diff: "hello\n" };
    const relSmoke: Change = { path: "smoke.txt", kind: "add", diff: "hello\n" };
    const updateExisting: Change = { path: join(realRoot, "existing.txt"), kind: "update", diff: "@@ -1 +1 @@\n-before\n+after\n" };

    // Exact Codex 0.179.0 payload shape: grantRoot: null, absolute path inside project (even if cwd has macOS symlinked ancestor)
    expect(codexFileChangePolicyAction({ cwd: root, grantRoot: null, changes: [absSmoke] })).toMatchObject({
      tool: "file_change",
      kind: "create",
      paths: ["smoke.txt"],
    });
    expect(evaluateCodexFileChangePolicy("auto_edit", { cwd: root, grantRoot: null, changes: [absSmoke] })).toBe("allow");
    expect(evaluateCodexFileChangePolicy("auto", { cwd: realRoot, grantRoot: null, changes: [relSmoke] })).toBe("allow");
    expect(evaluateCodexFileChangePolicy("auto_edit", { cwd: realRoot, grantRoot: null, changes: [updateExisting] })).toBe("allow");
    expect(evaluateCodexFileChangePolicy("auto_edit", { cwd: realRoot, requestCwd: realRoot, grantRoot: null, changes: [absSmoke] })).toBe("allow");

    // Stricter modes must NOT auto-allow
    expect(evaluateCodexFileChangePolicy("approval_required", { cwd: realRoot, grantRoot: null, changes: [absSmoke] })).toBe("ask");
    expect(evaluateCodexFileChangePolicy("read_only", { cwd: realRoot, grantRoot: null, changes: [absSmoke] })).toBe("deny");

    // Protected paths MUST still prompt in auto_edit
    for (const protectedPath of [
      join(realRoot, ".git", "config"),
      join(realRoot, ".env"),
      join(realRoot, ".env.local"),
      join(realRoot, ".ssh", "id_rsa"),
      join(realRoot, "server.pem"),
      join(realRoot, ".codex", "config.toml"),
      join(realRoot, ".bosun", "state.db"),
      join(realRoot, ".claude", "settings.json"),
      join(realRoot, "bosun.toml"),
      join(realRoot, ".husky", "pre-commit"),
      join(realRoot, "env-alias.txt"),
      join(customHooks, "post-checkout"),
    ]) {
      expect(evaluateCodexFileChangePolicy("auto_edit", {
        cwd: realRoot,
        grantRoot: null,
        changes: [{ path: protectedPath, kind: "add", diff: "x\n" }],
        protectedPaths: [customHooks],
      })).toBe("ask");
    }

    // Outside-project, traversal, symlink escape, dangling symlink, non-null grantRoot, delete, movePath, unknown kind/path -> MUST prompt
    const unsafeCases: Array<{ label: string; changes: Change[]; grantRoot?: unknown; requestCwd?: unknown }> = [
      { label: "outside absolute", changes: [{ path: join(outside, "pwn.txt"), kind: "add", diff: "x\n" }] },
      { label: "relative traversal", changes: [{ path: "../outside/pwn.txt", kind: "add", diff: "x\n" }] },
      { label: "absolute traversal", changes: [{ path: `${realRoot}/../outside/pwn.txt`, kind: "add", diff: "x\n" }] },
      { label: "symlink escape", changes: [{ path: join(realRoot, "escape-dir", "pwn.txt"), kind: "add", diff: "x\n" }] },
      { label: "dangling symlink", changes: [{ path: join(realRoot, "dangling.txt"), kind: "update", diff: "x\n" }] },
      { label: "delete", changes: [{ path: join(realRoot, "existing.txt"), kind: "delete", diff: "-before\n" }] },
      { label: "rename/movePath", changes: [{ path: join(realRoot, "existing.txt"), kind: "update", movePath: join(realRoot, "moved.txt"), diff: "" }] },
      { label: "non-null grantRoot", changes: [absSmoke], grantRoot: realRoot },
      { label: "outside requestCwd", changes: [relSmoke], requestCwd: outside },
      { label: "empty changes", changes: [] },
      { label: "missing path", changes: [{ path: "", kind: "add", diff: "x\n" }] },
      { label: "unknown kind", changes: [{ path: join(realRoot, "smoke.txt"), kind: "chmod" as unknown as Change["kind"], diff: "x\n" }] },
    ];
    for (const tc of unsafeCases) {
      expect(evaluateCodexFileChangePolicy("auto_edit", {
        cwd: realRoot,
        grantRoot: tc.grantRoot ?? null,
        requestCwd: tc.requestCwd,
        changes: tc.changes,
      }), tc.label).toBe("ask");
    }

    // Explicit ask / deny rules override auto_edit
    const baseRule: ApprovalPolicyRule = {
      id: "rule_1",
      scope: "project",
      machine: "dev_machine",
      project: "prj_1",
      tool: "Write",
      effect: "ask",
      pattern: { kind: "path_glob", glob: "smoke.txt" },
      source: { device: "dev_client", at: 1 },
    };
    expect(evaluateCodexFileChangePolicy("auto_edit", { cwd: realRoot, grantRoot: null, changes: [absSmoke] }, [baseRule])).toBe("ask");
    expect(evaluateCodexFileChangePolicy("auto_edit", { cwd: realRoot, grantRoot: null, changes: [absSmoke] }, [{ ...baseRule, effect: "deny" }])).toBe("deny");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("CodexAdapter auto_edit auto-approves safe in-project apply_patch on main/shared and worktree, and prompts on unsafe edits", async () => {
  const base = mkdtempSync(join(tmpdir(), "bosun-codex-auto-edit-"));
  const sharedRoot = join(base, "shared-proj");
  const worktreeRoot = join(base, "worktree-proj");
  const outside = join(base, "outside");
  mkdirSync(sharedRoot, { recursive: true });
  mkdirSync(worktreeRoot, { recursive: true });
  mkdirSync(outside, { recursive: true });
  const realShared = realpathSync(sharedRoot);
  const realWorktree = realpathSync(worktreeRoot);
  const realOutside = realpathSync(outside);
  symlinkSync(realOutside, join(realShared, "escape-link"));
  writeFileSync(join(realShared, "existing.txt"), "old\n");

  const runScenario = async (opts: {
    cwd: string;
    mode: "auto_edit" | "approval_required" | "read_only";
    modeCap?: "auto_edit" | "approval_required";
    rootIdentity?: ReturnType<typeof terminalDirectory>;
    spec: Record<string, unknown>;
    resolveWaiting?: "decline" | "approve_once";
  }) => {
    const records: RecordBody[] = [];
    const sink: AdapterSink = { record: body => records.push(body), frame: () => {} };
    const adapter = await openCodexAdapter({
      thread: "thr_codex_auto_edit",
      cwd: opts.cwd,
      runtimeGen: "gen_auto_edit",
      sandbox: opts.mode === "auto_edit" ? "workspace-write" : "read-only",
      approvalPolicy: "untrusted",
      mode: opts.mode,
      ...(opts.modeCap && { modeCap: opts.modeCap }),
      ...(opts.rootIdentity && { rootIdentity: { device: opts.rootIdentity.device, inode: opts.rootIdentity.inode, birthtimeNs: opts.rootIdentity.birthtimeNs } }),
      sink,
      argv: [process.execPath, join(import.meta.dir, "fake-app-server.ts"), "auto-edit-file-change", JSON.stringify(opts.spec)],
    });
    try {
      const started = await adapter.startRun({
        run: "run_auto_edit",
        trigger: "user",
        delivery: "new",
        message: { item: "msg_1", text: "create smoke.txt", origin: "user", from: "dev_client" },
      });
      if (!started.ok) throw new Error(`startRun failed: ${started.code}`);
      if (opts.resolveWaiting) {
        const deadline = Date.now() + 3_000;
        let waiting: RecordBody | undefined;
        while (Date.now() < deadline && !waiting) {
          waiting = records.find(r => r.kind === "approval_request" && r.status === "waiting");
          if (!waiting) await Bun.sleep(10);
        }
        expect(waiting).toBeDefined();
        const res = await adapter.resolveApproval({
          request: waiting!.data.request as string,
          bind: waiting!.data.bind as string,
          decision: opts.resolveWaiting,
          scope: "once",
          by: "dev_client",
        });
        expect(res).toEqual({ ok: true });
      }
      const outcome = await started.done;
      expect(outcome.status).toBe("completed");
      return records;
    } finally {
      await adapter.close();
    }
  };

  try {
    // 1. Exact Codex 0.179.0 payload on main/shared (absolute path strictly inside project, grantRoot: null) -> auto-accepted, zero approval_request!
    for (const order of ["item-first", "request-first"] as const) {
      const sharedRecords = await runScenario({
        cwd: sharedRoot, // intentionally un-realpathed on macOS to verify symlinked ancestor handling
        mode: "auto_edit",
        spec: {
          order,
          grantRoot: null,
          reason: null,
          expectDecision: "accept",
          changes: [{ path: join(realShared, "smoke.txt"), kind: { type: "add" }, diff: "hello smoke\n" }],
        },
      });
      expect(sharedRecords.filter(r => r.kind === "approval_request")).toHaveLength(0);
      expect(sharedRecords.some(r => r.kind === "file_change" && r.status === "completed")).toBe(true);
    }

    // 2. Worktree mode (with real rootIdentity pin) -> auto-accepted, zero approval_request!
    const wtIdentity = terminalDirectory(realWorktree);
    expect(wtIdentity).toBeDefined();
    const wtRecords = await runScenario({
      cwd: realWorktree,
      mode: "auto_edit",
      rootIdentity: wtIdentity,
      spec: {
        grantRoot: null,
        reason: null,
        expectDecision: "accept",
        changes: [{ path: join(realWorktree, "smoke.txt"), kind: { type: "add" }, diff: "worktree smoke\n" }],
      },
    });
    expect(wtRecords.filter(r => r.kind === "approval_request")).toHaveLength(0);
    expect(wtRecords.some(r => r.kind === "file_change" && r.status === "completed")).toBe(true);

    // 3. Negative cases: protected (.env, .git/config), outside project, symlink escape, approval_required, modeCap -> MUST emit approval_request!
    const promptCases = [
      { label: "protected .env", mode: "auto_edit" as const, path: join(realShared, ".env") },
      { label: "protected .git/config", mode: "auto_edit" as const, path: join(realShared, ".git", "config") },
      { label: "outside project", mode: "auto_edit" as const, path: join(realOutside, "leak.txt") },
      { label: "symlink escape", mode: "auto_edit" as const, path: join(realShared, "escape-link", "leak.txt") },
      { label: "approval_required mode", mode: "approval_required" as const, path: join(realShared, "smoke.txt") },
      { label: "modeCap narrows auto_edit", mode: "auto_edit" as const, modeCap: "approval_required" as const, path: join(realShared, "smoke.txt") },
    ];
    for (const tc of promptCases) {
      const records = await runScenario({
        cwd: realShared,
        mode: tc.mode,
        ...(tc.modeCap ? { modeCap: tc.modeCap } : {}),
        resolveWaiting: "decline",
        spec: {
          grantRoot: null,
          reason: null,
          expectDecision: "decline",
          changes: [{ path: tc.path, kind: { type: "add" }, diff: "secret\n" }],
        },
      });
      const approvals = records.filter(r => r.kind === "approval_request" && r.status === "waiting");
      expect(approvals, tc.label).toHaveLength(1);
    }

    // 4. read_only mode -> declined automatically without prompting
    const roRecords = await runScenario({
      cwd: realShared,
      mode: "read_only",
      spec: {
        grantRoot: null,
        reason: null,
        expectDecision: "decline",
        changes: [{ path: join(realShared, "smoke.txt"), kind: { type: "add" }, diff: "no\n" }],
      },
    });
    expect(roRecords.filter(r => r.kind === "approval_request")).toHaveLength(0);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("CodexAdapter auto_edit allows plain files inside verified ~/.bosun/worktrees/<current-id> while protecting ~/.bosun state, sibling worktrees, hooks, dotfiles, symlinks, traversal, and deletes", async () => {
  const base = mkdtempSync(join(tmpdir(), "bosun-codex-home-wt-"));
  const fakeHome = realpathSync(base);
  const bosunDir = join(fakeHome, ".bosun");
  const worktreesDir = join(bosunDir, "worktrees");
  const currentWorktree = join(worktreesDir, "thr_current");
  const otherWorktree = join(worktreesDir, "thr_other");
  try {
    mkdirSync(join(bosunDir, "keys"), { recursive: true });
    mkdirSync(join(bosunDir, "logs"), { recursive: true });
    mkdirSync(join(currentWorktree, "src"), { recursive: true });
    mkdirSync(otherWorktree, { recursive: true });

    writeFileSync(join(bosunDir, "state.db"), "sqlite\n");
    writeFileSync(join(bosunDir, "config.toml"), "mode = 'strict'\n");
    writeFileSync(join(bosunDir, "keys", "device.key"), "key\n");
    writeFileSync(join(bosunDir, "logs", "bosund.log"), "log\n");
    writeFileSync(join(currentWorktree, "existing.txt"), "before\n");
    writeFileSync(join(otherWorktree, "smoke.txt"), "sibling\n");
    symlinkSync(join(bosunDir, "state.db"), join(currentWorktree, "escape-state.txt"));
    symlinkSync(otherWorktree, join(currentWorktree, "escape-other"));
    symlinkSync(join(currentWorktree, "existing.txt"), join(currentWorktree, "internal-link.txt"));

    const wtIdentity = terminalDirectory(currentWorktree)!;
    expect(wtIdentity).toBeDefined();
    const idPin = { device: wtIdentity.device, inode: wtIdentity.inode, birthtimeNs: wtIdentity.birthtimeNs };

    // Helper verification: ONLY verified <home>/.bosun/worktrees/<single-id> is exempt from the ~/.bosun ancestor guard
    expect(isVerifiedManagedWorktree(currentWorktree, bosunDir, idPin)).toBe(true);
    expect(isVerifiedManagedWorktree(currentWorktree, bosunDir, undefined)).toBe(false);
    expect(isVerifiedManagedWorktree(bosunDir, bosunDir, idPin)).toBe(false);
    expect(isVerifiedManagedWorktree(worktreesDir, bosunDir, idPin)).toBe(false);

    const runWorktreeScenario = async (opts: {
      cwd?: string;
      withIdentity?: boolean;
      changes: Array<{ path: string; kind: { type: string }; diff: string }>;
      expectAutoApprove: boolean;
    }) => {
      const records: RecordBody[] = [];
      const sink: AdapterSink = { record: body => records.push(body), frame: () => {} };
      const adapter = await openCodexAdapter({
        thread: "thr_current",
        cwd: opts.cwd ?? currentWorktree,
        env: { HOME: fakeHome, PATH: process.env.PATH },
        runtimeGen: "gen_wt_bosun",
        sandbox: "workspace-write",
        approvalPolicy: "untrusted",
        mode: "auto_edit",
        ...(opts.withIdentity !== false ? { rootIdentity: idPin } : {}),
        sink,
        argv: [
          process.execPath,
          join(import.meta.dir, "fake-app-server.ts"),
          "auto-edit-file-change",
          JSON.stringify({
            grantRoot: null,
            reason: null,
            expectDecision: opts.expectAutoApprove ? "accept" : "decline",
            changes: opts.changes,
          }),
        ],
      });
      try {
        const started = await adapter.startRun({
          run: "run_wt_bosun",
          trigger: "user",
          delivery: "new",
          message: { item: "msg_wt", text: "edit file", origin: "user", from: "dev_client" },
        });
        if (!started.ok) throw new Error(`startRun failed: ${started.code}`);
        if (!opts.expectAutoApprove) {
          const deadline = Date.now() + 3_000;
          let waiting: RecordBody | undefined;
          while (Date.now() < deadline && !waiting) {
            waiting = records.find(r => r.kind === "approval_request" && r.status === "waiting");
            if (!waiting) await Bun.sleep(10);
          }
          expect(waiting).toBeDefined();
          expect(await adapter.resolveApproval({
            request: waiting!.data.request as string,
            bind: waiting!.data.bind as string,
            decision: "decline",
            scope: "once",
            by: "dev_client",
          })).toEqual({ ok: true });
        }
        expect((await started.done).status).toBe("completed");
        return records;
      } finally {
        await adapter.close();
      }
    };

    // 1. Plain file create AND update strictly inside ~/.bosun/worktrees/<current-id> -> AUTO-APPROVED!
    for (const allowed of [
      { label: "create smoke.txt (abs)", changes: [{ path: join(currentWorktree, "smoke.txt"), kind: { type: "add" }, diff: "hello\n" }] },
      { label: "create nested plain file (rel)", changes: [{ path: "src/note.txt", kind: { type: "add" }, diff: "nested\n" }] },
      { label: "update existing plain file", changes: [{ path: join(currentWorktree, "existing.txt"), kind: { type: "update" }, diff: "@@ -1 +1 @@\n-before\n+after\n" }] },
    ]) {
      const records = await runWorktreeScenario({ changes: allowed.changes, expectAutoApprove: true });
      expect(records.filter(r => r.kind === "approval_request"), allowed.label).toHaveLength(0);
      expect(records.some(r => r.kind === "file_change" && r.status === "completed"), allowed.label).toBe(true);
    }

    // 2. ALL private ~/.bosun state, sibling worktrees, hooks, dotfiles, protected config, symlinks, traversal, deletes -> MUST PROMPT!
    const guardedCases: Array<{ label: string; cwd?: string; withIdentity?: boolean; changes: Array<{ path: string; kind: { type: string }; diff: string }> }> = [
      { label: "~/.bosun/state.db", changes: [{ path: join(bosunDir, "state.db"), kind: { type: "update" }, diff: "+x\n" }] },
      { label: "~/.bosun/keys/device.key", changes: [{ path: join(bosunDir, "keys", "device.key"), kind: { type: "update" }, diff: "+x\n" }] },
      { label: "~/.bosun/config.toml", changes: [{ path: join(bosunDir, "config.toml"), kind: { type: "update" }, diff: "+x\n" }] },
      { label: "~/.bosun/logs/bosund.log", changes: [{ path: join(bosunDir, "logs", "bosund.log"), kind: { type: "update" }, diff: "+x\n" }] },
      { label: "sibling worktree ~/.bosun/worktrees/<other-id>/smoke.txt", changes: [{ path: join(otherWorktree, "smoke.txt"), kind: { type: "update" }, diff: "+x\n" }] },
      { label: "traversal to sibling worktree", changes: [{ path: "../thr_other/smoke.txt", kind: { type: "update" }, diff: "+x\n" }] },
      { label: "traversal to ~/.bosun/state.db", changes: [{ path: "../../state.db", kind: { type: "update" }, diff: "+x\n" }] },
      { label: ".git/hooks/pre-commit", changes: [{ path: join(currentWorktree, ".git", "hooks", "pre-commit"), kind: { type: "add" }, diff: "#!/bin/sh\n" }] },
      { label: "dotfile .env", changes: [{ path: join(currentWorktree, ".env"), kind: { type: "add" }, diff: "A=1\n" }] },
      { label: "dotfile .npmrc", changes: [{ path: join(currentWorktree, ".npmrc"), kind: { type: "add" }, diff: "//reg\n" }] },
      { label: "dot-directory .github/workflows/ci.yml", changes: [{ path: join(currentWorktree, ".github", "workflows", "ci.yml"), kind: { type: "add" }, diff: "name: ci\n" }] },
      { label: "protected config bosun.toml", changes: [{ path: join(currentWorktree, "bosun.toml"), kind: { type: "add" }, diff: "x = 1\n" }] },
      { label: "symlink escape to ~/.bosun/state.db", changes: [{ path: join(currentWorktree, "escape-state.txt"), kind: { type: "update" }, diff: "+x\n" }] },
      { label: "symlink escape to sibling worktree", changes: [{ path: join(currentWorktree, "escape-other", "smoke.txt"), kind: { type: "update" }, diff: "+x\n" }] },
      { label: "in-worktree symlink target", changes: [{ path: join(currentWorktree, "internal-link.txt"), kind: { type: "update" }, diff: "+x\n" }] },
      { label: "delete plain file inside worktree", changes: [{ path: join(currentWorktree, "existing.txt"), kind: { type: "delete" }, diff: "-before\n" }] },
      { label: "unverified worktree without rootIdentity", withIdentity: false, changes: [{ path: join(currentWorktree, "smoke.txt"), kind: { type: "add" }, diff: "hello\n" }] },
    ];

    for (const tc of guardedCases) {
      const records = await runWorktreeScenario({
        ...(tc.cwd ? { cwd: tc.cwd } : {}),
        ...(tc.withIdentity !== undefined ? { withIdentity: tc.withIdentity } : {}),
        changes: tc.changes,
        expectAutoApprove: false,
      });
      expect(records.filter(r => r.kind === "approval_request" && r.status === "waiting"), tc.label).toHaveLength(1);
    }
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("openCodex brackets core.hooksPath lookup with rootIdentity and fails closed on unverified git config", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "bosun-codex-open-hooks-")));
  const repo = join(root, "repo");
  const fakeHome = join(root, "home");
  const customHooks = join(repo, "custom-hooks-dir");
  mkdirSync(customHooks, { recursive: true });
  mkdirSync(fakeHome, { recursive: true });
  try {
    const gitInit = Bun.spawnSync(["git", "init", repo], { env: { HOME: fakeHome, PATH: process.env.PATH } });
    expect(gitInit.exitCode).toBe(0);
    const gitCfg = Bun.spawnSync(["git", "-C", repo, "config", "core.hooksPath", customHooks], {
      env: { HOME: fakeHome, PATH: process.env.PATH },
    });
    expect(gitCfg.exitCode).toBe(0);

    const validIdentity = directoryIdentityAt(repo)!;
    const wrongIdentity = { ...validIdentity, inode: String(BigInt(validIdentity.inode) + 1n) };

    const runOpenCodexCase = async (params: {
      env: Record<string, string | undefined>;
      rootIdentity: typeof validIdentity;
      targetPath: string;
      expectAutoApprove: boolean;
    }) => {
      const records: RecordBody[] = [];
      const sink: AdapterSink = { record: body => records.push(body), frame: () => {} };
      const adapter = await openCodex({
        thread: {
          thread: "thr_codex_open",
          cwd: repo,
          runtime: "codex",
          model: null,
          mode: "auto_edit",
          createdAt: Date.now(),
        } as never,
        config: {
          thread: "thr_codex_open",
          cwd: repo,
          runtimeGen: "gen_open_1",
          rootIdentity: params.rootIdentity,
          sink,
        },
        mode: "auto_edit",
        modeCap: "full_access",
        options: {
          codex: {
            env: params.env,
            argv: [
              process.execPath,
              join(import.meta.dir, "fake-app-server.ts"),
              "auto-edit-file-change",
              JSON.stringify({
                grantRoot: null,
                reason: null,
                expectDecision: params.expectAutoApprove ? "accept" : "decline",
                changes: [{ path: params.targetPath, kind: { type: "add" }, diff: "ok\n" }],
              }),
            ],
          },
        },
        status: async () => ({ id: "codex", installed: true, path: "/bin/true" } as never),
      });
      try {
        const started = await adapter.startRun({
          run: "run_open_1",
          trigger: "user",
          delivery: "new",
          message: { item: "msg_1", text: "edit", origin: "user", from: "dev_client" },
        });
        if (!started.ok) throw new Error(`startRun failed: ${started.code}`);
        if (!params.expectAutoApprove) {
          const deadline = Date.now() + 3_000;
          let waiting: RecordBody | undefined;
          while (Date.now() < deadline && !waiting) {
            waiting = records.find(r => r.kind === "approval_request" && r.status === "waiting");
            if (!waiting) await Bun.sleep(10);
          }
          expect(waiting).toBeDefined();
          expect(await adapter.resolveApproval({
            request: waiting!.data.request as string,
            bind: waiting!.data.bind as string,
            decision: "decline",
            scope: "once",
            by: "dev_client",
          })).toEqual({ ok: true });
        }
        expect((await started.done).status).toBe("completed");
        return records;
      } finally {
        await adapter.close();
      }
    };

    // 1. Verified rootIdentity + verified core.hooksPath: plain smoke.txt auto-approves, custom hooks dir MUST ask!
    const safeRecs = await runOpenCodexCase({
      env: { HOME: fakeHome, PATH: process.env.PATH },
      rootIdentity: validIdentity,
      targetPath: join(repo, "smoke.txt"),
      expectAutoApprove: true,
    });
    expect(safeRecs.filter(r => r.kind === "approval_request")).toHaveLength(0);

    const hookRecs = await runOpenCodexCase({
      env: { HOME: fakeHome, PATH: process.env.PATH },
      rootIdentity: validIdentity,
      targetPath: join(customHooks, "pre-commit"),
      expectAutoApprove: false,
    });
    expect(hookRecs.filter(r => r.kind === "approval_request" && r.status === "waiting")).toHaveLength(1);

    // 2a. Unverified git lookup (PATH without git so lookup fails to run): MUST fail closed and prompt even for smoke.txt!
    const failedLookupRecs = await runOpenCodexCase({
      env: { HOME: fakeHome, PATH: "/nonexistent-bosun-bin" },
      rootIdentity: validIdentity,
      targetPath: join(repo, "smoke.txt"),
      expectAutoApprove: false,
    });
    expect(failedLookupRecs.filter(r => r.kind === "approval_request" && r.status === "waiting")).toHaveLength(1);

    // 2b. Unverified git lookup (corrupted .git/config in an initialized git repo -> exit 128): MUST fail closed and prompt even for smoke.txt!
    const badRepo = join(root, "bad-repo");
    const badInit = Bun.spawnSync(["git", "init", badRepo], { env: { HOME: fakeHome, PATH: process.env.PATH } });
    expect(badInit.exitCode).toBe(0);
    writeFileSync(join(badRepo, ".git", "config"), "[core\n  broken\n");
    const badRepoIdentity = directoryIdentityAt(badRepo)!;
    const badRecords: RecordBody[] = [];
    const badAdapter = await openCodex({
      thread: {
        thread: "thr_codex_open_bad",
        cwd: badRepo,
        runtime: "codex",
        model: null,
        mode: "auto_edit",
        createdAt: Date.now(),
      } as never,
      config: {
        thread: "thr_codex_open_bad",
        cwd: badRepo,
        runtimeGen: "gen_open_bad",
        rootIdentity: badRepoIdentity,
        sink: { record: body => badRecords.push(body), frame: () => {} },
      },
      mode: "auto_edit",
      modeCap: "full_access",
      options: {
        codex: {
          env: { HOME: fakeHome, PATH: process.env.PATH },
          argv: [
            process.execPath,
            join(import.meta.dir, "fake-app-server.ts"),
            "auto-edit-file-change",
            JSON.stringify({
              grantRoot: null,
              reason: null,
              expectDecision: "decline",
              changes: [{ path: join(badRepo, "smoke.txt"), kind: { type: "add" }, diff: "ok\n" }],
            }),
          ],
        },
      },
      status: async () => ({ id: "codex", installed: true, path: "/bin/true" } as never),
    });
    try {
      const started = await badAdapter.startRun({
        run: "run_open_bad",
        trigger: "user",
        delivery: "new",
        message: { item: "msg_bad", text: "edit", origin: "user", from: "dev_client" },
      });
      if (!started.ok) throw new Error(`startRun failed: ${started.code}`);
      const deadline = Date.now() + 3_000;
      let waiting: RecordBody | undefined;
      while (Date.now() < deadline && !waiting) {
        waiting = badRecords.find(r => r.kind === "approval_request" && r.status === "waiting");
        if (!waiting) await Bun.sleep(10);
      }
      expect(waiting).toBeDefined();
      expect(await badAdapter.resolveApproval({
        request: waiting!.data.request as string,
        bind: waiting!.data.bind as string,
        decision: "decline",
        scope: "once",
        by: "dev_client",
      })).toEqual({ ok: true });
      expect((await started.done).status).toBe("completed");
    } finally {
      await badAdapter.close();
    }

    // 3. Mismatched rootIdentity at launch: MUST fail closed and prompt even for smoke.txt!
    const badRootRecs = await runOpenCodexCase({
      env: { HOME: fakeHome, PATH: process.env.PATH },
      rootIdentity: wrongIdentity,
      targetPath: join(repo, "smoke.txt"),
      expectAutoApprove: false,
    });
    expect(badRootRecs.filter(r => r.kind === "approval_request" && r.status === "waiting")).toHaveLength(1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
