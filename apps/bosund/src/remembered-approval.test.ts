import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  addEntry, buildCommand, createAccount, createDevice, DeviceList, deviceSigner, genesisEntry, joinRequest, openCommand,
} from "@bosun/identity";
import { readPermissionResult } from "@bosun/protocol";
import { computeBind, sha256B64u, type BindInput } from "./adapters/bind.ts";
import { canRememberApproval, RememberedApprovalStore, type RememberedApprovalContext } from "./remembered-approval.ts";

test("exact signed grants match the same action, project and generation without retaining the action", () => {
  const { keys } = createAccount();
  const client = createDevice("client");
  const machine = createDevice("machine");
  const list = new DeviceList(keys.account);
  list.append(genesisEntry(keys, joinRequest(client, keys.account), 1));
  list.append(addEntry(list, deviceSigner(client), joinRequest(machine, keys.account), 2));
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), "bosun-remembered-approval-")));
  let projectRegistration = "registration_a";
  const options = {
    owner: machine.device,
    projectRegistration: () => projectRegistration,
    sessionForThread: () => "gen_a",
    now: () => 9,
    openCommand: (authorization: unknown) => openCommand(authorization, { list, me: machine }),
  };
  const context: RememberedApprovalContext = {
    workspace, project: "proj_a", projectRegistration, thread: "thr_a", session: "native_a", runtime: "claude", runtimeGen: "gen_a",
  };
  const binding: BindInput = {
    request: "req_a",
    type: "file_change",
    choices: ["approve_once", "approve_session"],
    scope: ["once", "session", "project", "machine"],
    runtimeGen: context.runtimeGen,
    native: { provider: "claude", thread: context.session, requestId: "native_a" },
    action: {
      tool: "Edit",
      grantRoot: workspace,
      changes: [{ path: join(workspace, "src.ts"), kind: "edit", diffSha256: sha256B64u("synthetic patch") }],
    },
  };
  const envelope = (id: string, scope: "session" | "project" | "machine", bind = computeBind(binding), device = client) =>
    buildCommand({
      from: device, list, to: machine.device, id,
      body: { op: "approve", thread: context.thread, request: binding.request, bind, scope,
        decision: scope === "session" ? "approve_session" : "approve_once" },
    });
  const dbPath = join(workspace, "rules.sqlite");
  let db = new Database(dbPath);
  try {
    let store = new RememberedApprovalStore(db, options);
    expect(store.remember(envelope("cmd_wrong_bind", "session", "invalid"), context, binding)).toBeUndefined();
    expect(store.remember(envelope("cmd_machine_sender", "session", computeBind(binding), machine), context, binding)).toBeUndefined();
    const session = store.remember(envelope("cmd_session", "session"), context, binding);
    expect(session).toMatch(/^exact_/);
    expect(store.match(context, binding)).toBe(session);
    expect(store.match({ ...context, runtimeGen: "gen_b" }, binding)).toBeUndefined();
    expect(store.match({ ...context, child: true }, binding)).toBeUndefined();
    expect(store.match({ ...context, project: "proj_b" }, binding)).toBeUndefined();
    const changed = { ...binding, action: { ...binding.action as object, tool: "Write" } };
    expect(store.match(context, changed)).toBeUndefined();
    expect(db.query<{ proof: string }, []>("SELECT proof FROM approval_exact_session_rules").get()?.proof)
      .not.toContain("src.ts");

    const machineRule = store.remember(envelope("cmd_machine", "machine"), context, binding);
    expect(machineRule).toMatch(/^exact_/);
    const first = store.listManaged("", 1);
    expect(first.rules).toHaveLength(1);
    expect(first.next).toBe(first.rules[0]!.id);
    const second = store.listManaged(first.next ?? "");
    expect(second.rules).toHaveLength(1);
    expect(readPermissionResult({ rules: [...first.rules, ...second.rules], next: null })).toMatchObject({
      rules: expect.arrayContaining([
        { kind: "exact", id: session, scope: "session", thread: context.thread, revision: 1, machine: machine.device,
          source: { device: client.device, at: 9 } },
        { kind: "exact", id: machineRule, scope: "machine", revision: 1, machine: machine.device,
          source: { device: client.device, at: 9 } },
      ]),
    });
    expect(JSON.stringify(first)).not.toContain("src.ts");
    db.close();
    db = new Database(dbPath);
    store = new RememberedApprovalStore(db, options);
    expect(store.match({ ...context, thread: "thr_b", session: "native_b", runtimeGen: "gen_b" }, binding)).toBe(machineRule);
    symlinkSync("/dev/null", join(workspace, "src.ts"));
    expect(store.match(context, binding)).toBeUndefined();
    expect(store.revoke(buildCommand({
      from: client, list, to: machine.device, id: "cmd_revoke",
      body: { op: "native_rule_revoke", rule: machineRule },
    }))).toBe("applied");
    rmSync(join(workspace, "src.ts"));
    expect(store.match(context, binding)).toBeUndefined();

    const projectRule = store.remember(envelope("cmd_project", "project"), context, binding);
    expect(projectRule).toMatch(/^exact_/);
    db.close();
    db = new Database(dbPath);
    store = new RememberedApprovalStore(db, options);
    expect(store.match({ ...context, thread: "thr_b", session: "native_b", runtimeGen: "gen_b" }, binding)).toBe(projectRule);
    expect(store.match({ ...context, project: "proj_b" }, binding)).toBeUndefined();
    projectRegistration = "registration_b";
    expect(store.listManaged().rules).toHaveLength(0);
    expect(store.match({ ...context, projectRegistration }, binding)).toBeUndefined();
    projectRegistration = "registration_a";
    expect(store.listManaged().rules).toMatchObject([{ id: projectRule, scope: "project", project: context.project }]);
    const revokeProject = (ifRevision: number) => store.revoke(buildCommand({
      from: client, list, to: machine.device, id: "cmd_revoke_" + ifRevision,
      body: { op: "permission_rule_revoke", rule: projectRule, ifRevision },
    }));
    expect(revokeProject(2)).toBe("stale_rule");
    expect(revokeProject(1)).toBe("applied");
    expect(store.listManaged().rules).toEqual([]);

    expect(canRememberApproval(context, {
      type: "command", action: { command: { shell: "echo hi" }, cwd: workspace },
    })).toBe(false);
    expect(canRememberApproval(context, {
      type: "command", action: { command: ["/bin/echo", "hi"], cwd: workspace },
    })).toBe(false);
  } finally {
    db.close();
    rmSync(workspace, { recursive: true, force: true });
  }
});
