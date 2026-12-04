import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  accountKey, addEntry, buildCommand, buildGrant, committedAccountKey, createAccount, createDevice, DeviceList, deviceSigner,
  genesisEntry, joinRequest, Keyring, openCommand, openDiscovery, readProjectSummaries, type DiscoveryEnvelope,
} from "@bosun/identity";
import type { CommandEnvelope, RecordBody } from "@bosun/protocol";
import { bosunPaths } from "../config.ts";
import { SqliteEventLog } from "../eventlog.ts";
import { MachineIdentity, type IdentityProvider } from "../identity.ts";
import { InventoryPublisher } from "../inventory/discovery.ts";
import { readGitDirty } from "../projects/git.ts";
import { addProject, FileProjectRegistry, projectsFile, readProjectsFile } from "../projects/registry.ts";
import {
  canRememberApproval, isRememberableExecutable, RememberedApprovalStore, type RememberedApprovalContext,
} from "../remembered-approval.ts";
import { DaemonStore } from "../store.ts";
import { ThreadRuntime, type AdapterFactory, type CommandContext } from "../thread.ts";
import { ThreadWriter } from "../writer.ts";
import { computeBind } from "./bind.ts";
import { openClaudeAdapter, type ClaudeAdapterConfig } from "./claude/adapter.ts";
import { fakeQueryFn, sdk, type FakeQuery } from "./claude/fake-query.ts";
import { openCodexAdapter } from "./codex/index.ts";
import type { AdapterSink, BosunMode, DeltaFrame, UserInput } from "./types.ts";

async function until(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for condition");
    await Bun.sleep(5);
  }
}

function makeDeviceFixture() {
  const { keys } = createAccount();
  const client = createDevice("client");
  const machine = createDevice("machine");
  const list = new DeviceList(keys.account);
  list.append(genesisEntry(keys, joinRequest(client, keys.account), 1));
  list.append(addEntry(list, deviceSigner(client), joinRequest(machine, keys.account), 2));
  return { client, machine, list };
}

function makeUserMessage(item = "msg_1", text = "go"): UserInput {
  return { item, text, origin: "user", from: "dev_client" };
}

test("ClaudeAdapter switches permission mode immediately mid-turn without auto-approving waiting requests", async () => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "bosun-p1-claude-mode-")));
  const srcFile = join(cwd, "a.ts");
  writeFileSync(srcFile, "const x = 1;\n");
  try {
    const records: RecordBody[] = [];
    const frames: DeltaFrame[] = [];
    const sink: AdapterSink = { record: body => records.push(body), frame: frame => frames.push(frame) };
    let firstDecision!: Promise<unknown>;
    let resolveSecondResult!: (value: unknown) => void;
    const secondDecision = new Promise<unknown>(resolve => { resolveSecondResult = resolve; });
    let releaseSecond!: () => void;
    const waitSecond = new Promise<void>(resolve => { releaseSecond = resolve; });

    const { fn, calls } = fakeQueryFn(async (q: FakeQuery) => {
      await q.nextInput();
      q.emit(sdk.init("sess_live"));
      // 1st tool call arrives while mode is approval_required -> prompts and waits.
      firstDecision = q.canUseTool("Edit", { file_path: srcFile, old_string: "const x = 1;", new_string: "const x = 2;" },
        { toolUseID: "tu_1", requestId: "req_1" });
      await waitSecond;
      // 2nd confined Edit arrives after live switch to auto_edit/full_access -> auto-allowed immediately in same turn!
      const res2 = await q.canUseTool("Edit", { file_path: srcFile, old_string: "const x = 2;", new_string: "const x = 3;" },
        { toolUseID: "tu_2", requestId: "req_2" });
      resolveSecondResult(res2);
      await firstDecision;
      q.emit(sdk.result());
    });

    const adapter = await openClaudeAdapter({
      thread: "thr_live",
      cwd,
      runtimeGen: "gen_live",
      freshSession: "sess_live",
      mode: "approval_required",
      modeCap: "full_access",
      sink,
      query: fn,
    } satisfies ClaudeAdapterConfig);

    try {
      const started = await adapter.startRun({ run: "run_1", trigger: "user", delivery: "new", message: makeUserMessage() });
      expect(started.ok).toBe(true);
      await until(() => records.some(r => r.kind === "approval_request" && r.status === "waiting"));
      const waiting = records.find(r => r.kind === "approval_request" && r.status === "waiting")!;

      // Switch to auto_edit mid-turn -> calls SDK query.setPermissionMode("acceptEdits")
      expect(await adapter.setPermissionMode?.("auto_edit")).toEqual({ ok: true });
      expect(calls[0]!.permissionModes).toEqual(["acceptEdits"]);
      // Already waiting Bash request must NOT be auto-resolved by mode switch.
      expect(records.filter(r => r.item === waiting.item)).toHaveLength(1);

      // Switch to full_access mid-turn -> calls SDK query.setPermissionMode("default") (Bosun-mediated full_access)
      expect(await adapter.setPermissionMode?.("full_access")).toEqual({ ok: true });
      expect(calls[0]!.permissionModes).toEqual(["acceptEdits", "default"]);

      // Subsequent tool call in the SAME turn is allowed immediately without creating a 2nd approval card!
      releaseSecond();
      expect(await secondDecision).toMatchObject({ behavior: "allow", toolUseID: "tu_2" });
      expect(records.filter(r => r.kind === "approval_request")).toHaveLength(1);

      // Resolve the original waiting request manually via client signature.
      expect(await adapter.resolveApproval({
        request: waiting.data.request as string,
        bind: waiting.data.bind as string,
        decision: "approve_once",
        scope: "once",
        by: "dev_client",
      })).toEqual({ ok: true });
      expect(await firstDecision).toMatchObject({ behavior: "allow", toolUseID: "tu_1" });
      if (started.ok) expect((await started.done).status).toBe("completed");
    } finally {
      await adapter.close();
    }
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("ClaudeAdapter mid-turn setPermissionMode fails closed when SDK rejects or returns wider mode", async () => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "bosun-p1-claude-fail-")));
  try {
    const records: RecordBody[] = [];
    const sink: AdapterSink = { record: body => records.push(body), frame: () => {} };
    let finish!: () => void;
    const waitFinish = new Promise<void>(resolve => { finish = resolve; });
    const { fn, calls } = fakeQueryFn(async (q: FakeQuery) => {
      await q.nextInput();
      q.emit(sdk.init("sess_fail"));
      q.onSetPermissionMode = async () => ({ mode: "bypassPermissions" });
      await waitFinish;
      q.emit(sdk.result());
    });
    const adapter = await openClaudeAdapter({
      thread: "thr_fail", cwd, runtimeGen: "gen_fail", mode: "approval_required", modeCap: "auto_edit", sink, query: fn,
    });
    try {
      const started = await adapter.startRun({ run: "run_1", trigger: "user", delivery: "new", message: makeUserMessage() });
      expect(started.ok).toBe(true);
      await until(() => calls.length === 1);
      // Wait for query to start reading
      await Bun.sleep(15);
      // Wider mode returned by SDK is rejected fail-closed.
      const wider = await adapter.setPermissionMode?.("auto_edit");
      expect(wider?.ok).toBe(false);
      // SDK rejection also fails closed.
      calls[0]!.onSetPermissionMode = async () => { throw new Error("refused"); };
      const refused = await adapter.setPermissionMode?.("auto_edit");
      expect(refused?.ok).toBe(false);
      finish();
      if (started.ok) await started.done;
    } finally {
      await adapter.close();
    }
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("Claude confined built-in read tools expose remember scopes while Bash and protected paths remain once-only", async () => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "bosun-p1-claude-read-")));
  mkdirSync(join(cwd, "src"));
  writeFileSync(join(cwd, "src", "index.ts"), "export const a = 1;\n");
  writeFileSync(join(cwd, ".env"), "SECRET=1\n");
  const { client, machine, list } = makeDeviceFixture();
  const db = new Database(":memory:");
  try {
    const store = new RememberedApprovalStore(db, {
      owner: machine.device,
      openCommand: (auth) => openCommand(auth, { list, me: machine }),
    });
    const ctx: RememberedApprovalContext = {
      thread: "thr_read", project: "prj_read", workspace: cwd, runtime: "claude", runtimeGen: "gen_read", session: "sess_read",
    };

    // Confined Glob inside workspace IS rememberable; protected .env / outside workspace / Bash are NOT.
    expect(canRememberApproval(ctx, {
      type: "tool", action: { server: "claude", name: "Glob", input: { pattern: "**/*.ts", path: join(cwd, "src") } },
    })).toBe(true);
    expect(canRememberApproval(ctx, {
      type: "tool", action: { server: "claude", name: "Read", input: { file_path: join(cwd, ".env") } },
    })).toBe(false);
    expect(canRememberApproval(ctx, {
      type: "tool", action: { server: "claude", name: "Glob", input: { pattern: "*", path: "/tmp" } },
    })).toBe(false);
    expect(canRememberApproval(ctx, {
      type: "command", action: { command: { shell: "git status && ls" }, cwd },
    })).toBe(false);

    // End-to-end in ClaudeAdapter: 1st Glob prompts with session/project/machine, remembered at project scope,
    // 2nd identical Glob auto-allows without prompting.
    const records: RecordBody[] = [];
    const sink: AdapterSink = { record: body => records.push(body), frame: () => {} };
    const outcomes: string[] = [];
    const { fn } = fakeQueryFn(async (q: FakeQuery) => {
      await q.nextInput();
      q.emit(sdk.init("sess_read"));
      const r1 = await q.canUseTool("Glob", { pattern: "**/*.ts", path: join(cwd, "src") }, { toolUseID: "tu_g1", requestId: "req_g1" });
      outcomes.push(r1?.behavior ?? "null");
      const r2 = await q.canUseTool("Glob", { pattern: "**/*.ts", path: join(cwd, "src") }, { toolUseID: "tu_g2", requestId: "req_g2" });
      outcomes.push(r2?.behavior ?? "null");
      q.emit(sdk.result());
    });
    const adapter = await openClaudeAdapter({
      thread: "thr_read", cwd, runtimeGen: "gen_read", freshSession: "sess_read", mode: "approval_required", modeCap: "full_access", sink, query: fn,
      rememberApproval: (auth, binding, session) => store.remember(auth, { ...ctx, session }, binding),
      matchesRememberedApproval: (candidate, session) => store.match({ ...ctx, session }, candidate) !== undefined,
    });
    try {
      const started = await adapter.startRun({ run: "run_read", trigger: "user", delivery: "new", message: makeUserMessage() });
      expect(started.ok).toBe(true);
      await until(() => records.some(r => r.kind === "approval_request" && r.status === "waiting"));
      const req = records.find(r => r.kind === "approval_request" && r.status === "waiting")!;
      expect(req.data.scope).toEqual(["once", "session", "project", "machine"]);
      const auth: CommandEnvelope = buildCommand({
        from: client, list, to: machine.device, id: "cmd_glob_proj",
        body: { op: "approve", thread: "thr_read", request: req.data.request, bind: req.data.bind, decision: "approve_once", scope: "project" },
      });
      expect(await adapter.resolveApproval({
        request: req.data.request as string,
        bind: req.data.bind as string,
        decision: "approve_once",
        scope: "project",
        by: client.device,
        authorization: auth,
      })).toEqual({ ok: true });
      if (started.ok) expect((await started.done).status).toBe("completed");
      expect(outcomes).toEqual(["allow", "allow"]);
      // Only 1 approval_request item created (2nd call auto-matched!).
      expect(new Set(records.filter(r => r.kind === "approval_request").map(r => r.item)).size).toBe(1);
    } finally {
      await adapter.close();
    }
  } finally {
    db.close();
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("Codex verified-argv commands expose session/project/machine remember scopes while shell wrappers stay once-only", async () => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "bosun-p1-codex-remember-")));
  const { client, machine, list } = makeDeviceFixture();
  const db = new Database(":memory:");
  try {
    const store = new RememberedApprovalStore(db, {
      owner: machine.device,
      openCommand: (auth) => openCommand(auth, { list, me: machine }),
    });
    const records: RecordBody[] = [];
    const sink: AdapterSink = { record: body => records.push(body), frame: () => {} };
    const baseCtx = { thread: "thr_codex", project: "prj_codex", workspace: cwd, runtime: "codex", runtimeGen: "gen_codex" };

    const adapter = await openCodexAdapter({
      thread: "thr_codex",
      cwd,
      runtimeGen: "gen_codex",
      approvalPolicy: "on-request",
      sink,
      argv: [process.execPath, join(import.meta.dir, "codex", "fake-app-server.ts"), "remember-verified-argv", cwd],
      rememberApproval: (auth, binding, session) => store.remember(auth, { ...baseCtx, session }, binding),
      matchesRememberedApproval: (candidate, session) => store.match({ ...baseCtx, session }, candidate) !== undefined,
    });
    try {
      const started = await adapter.startRun({ run: "run_codex", trigger: "user", delivery: "new", message: makeUserMessage() });
      expect(started.ok).toBe(true);
      await until(() => records.some(r => r.kind === "approval_request" && r.status === "waiting"));
      const first = records.find(r => r.kind === "approval_request" && r.status === "waiting")!;
      // Verified absolute-path argv command offers all 4 scopes.
      expect(first.data.scope).toEqual(["once", "session", "project", "machine"]);
      expect(first.data.choices).toContain("approve_session");
      const auth = buildCommand({
        from: client, list, to: machine.device, id: "cmd_codex_proj",
        body: { op: "approve", thread: "thr_codex", request: first.data.request, bind: first.data.bind, decision: "approve_once", scope: "project" },
      });
      expect(await adapter.resolveApproval({
        request: first.data.request as string,
        bind: first.data.bind as string,
        decision: "approve_once",
        scope: "project",
        by: client.device,
        authorization: auth,
      })).toEqual({ ok: true });

      // argv-2 matches the remembered rule and auto-answers without prompting;
      // shell-wrapper-3 (`/bin/sh -c "git status && id"`) must prompt as once-only!
      await until(() => records.some(r => r.kind === "approval_request" && r.status === "waiting" && r.item !== first.item));
      const shellReq = records.find(r => r.kind === "approval_request" && r.status === "waiting" && r.item !== first.item)!;
      expect(shellReq.data.scope).toEqual(["once"]);
      expect(shellReq.data.choices).not.toContain("approve_session");
      expect(await adapter.resolveApproval({
        request: shellReq.data.request as string,
        bind: shellReq.data.bind as string,
        decision: "decline",
        scope: "once",
        by: client.device,
      })).toEqual({ ok: true });
      if (started.ok) expect((await started.done).status).toBe("completed");
      // Verify rule id was recorded in resolution of first approval!
      const resolvedFirst = records.findLast(r => r.item === first.item)!;
      expect((resolvedFirst.data.resolution as { rule?: string })?.rule).toMatch(/^exact_/);
      expect(computeBind).toBeDefined();
    } finally {
      await adapter.close();
    }
  } finally {
    db.close();
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("readGitDirty detects clean vs dirty git repositories via argv", async () => {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), "bosun-p1-dirty-")));
  try {
    expect(await readGitDirty(repo)).toBeNull();
    Bun.spawnSync(["git", "-C", repo, "init", "-q"]);
    Bun.spawnSync(["git", "-C", repo, "config", "user.email", "test@example.com"]);
    Bun.spawnSync(["git", "-C", repo, "config", "user.name", "Test"]);
    writeFileSync(join(repo, "file.txt"), "hello\n");
    expect(await readGitDirty(repo)).toBe(true);
    Bun.spawnSync(["git", "-C", repo, "add", "file.txt"]);
    Bun.spawnSync(["git", "-C", repo, "commit", "-q", "-m", "init"]);
    expect(await readGitDirty(repo)).toBe(false);
    writeFileSync(join(repo, "file.txt"), "modified\n");
    expect(await readGitDirty(repo)).toBe(true);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("R2-H5: isRememberableExecutable and canRememberApproval reject symlinks to shells, wrappers, interpreters, workspace bins, temp bins, and unresolvable paths", () => {
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), "bosun-r2h5-ws-")));
  const tmpBinDir = realpathSync(mkdtempSync(join(tmpdir(), "bosun-r2h5-tmp-")));
  try {
    const wsExe = join(workspace, "bin-tool");
    writeFileSync(wsExe, "#!/bin/sh\necho hi\n");
    chmodSync(wsExe, 0o755);

    const tmpExe = join(tmpBinDir, "my-tool");
    writeFileSync(tmpExe, "#!/bin/sh\necho hi\n");
    chmodSync(tmpExe, 0o755);

    const symlinkToShell = join(tmpBinDir, "innocent-name");
    symlinkSync("/bin/sh", symlinkToShell);

    const symlinkToGitInTmp = join(tmpBinDir, "git-link");
    symlinkSync("/usr/bin/git", symlinkToGitInTmp);

    const ctx: RememberedApprovalContext = {
      thread: "thr_h5", project: "prj_h5", workspace, runtime: "codex", runtimeGen: "gen_h5", session: "sess_h5",
    };

    // Genuine system non-wrapper executable is accepted.
    expect(isRememberableExecutable("/usr/bin/git", workspace)).toBe(true);
    expect(canRememberApproval(ctx, {
      type: "command", verifiedCommand: true, action: { command: ["/usr/bin/git", "status"], cwd: workspace },
    })).toBe(true);

    // Unresolvable path fails closed.
    expect(isRememberableExecutable("/usr/bin/bosun-nonexistent-binary-xyz", workspace)).toBe(false);
    // Executable inside workspace is rejected.
    expect(isRememberableExecutable(wsExe, workspace)).toBe(false);
    // Executable inside temp dir and symlink in temp dir are rejected.
    expect(isRememberableExecutable(tmpExe, workspace)).toBe(false);
    expect(isRememberableExecutable(symlinkToGitInTmp, workspace)).toBe(false);
    // Symlink pointing to /bin/sh is rejected even with innocent symlink basename.
    expect(isRememberableExecutable(symlinkToShell, workspace)).toBe(false);

    // Shells, wrappers, and interpreters present on the system are rejected.
    for (const candidate of [
      "/bin/sh", "/bin/bash", "/bin/zsh", "/usr/bin/env", "/usr/bin/nohup", "/usr/bin/nice",
      "/usr/bin/xargs", "/usr/bin/sudo", "/usr/bin/su", "/usr/bin/awk", "/usr/bin/perl",
      "/usr/bin/ruby", "/usr/bin/python3", "/usr/bin/osascript", "/usr/bin/caffeinate", "/usr/bin/arch",
      process.execPath, // bun
    ]) {
      expect(isRememberableExecutable(candidate, workspace)).toBe(false);
      expect(canRememberApproval(ctx, {
        type: "command", verifiedCommand: true, action: { command: [candidate, "--version"], cwd: workspace },
      })).toBe(false);
    }
  } finally {
    rmSync(workspace, { recursive: true, force: true });
    rmSync(tmpBinDir, { recursive: true, force: true });
  }
});

test("R2-H6: ClaudeAdapter closes live SDK query fail-closed when wider mode cannot be reverted, and keeps alive when revert succeeds", async () => {
  // Case A: wider mode returned AND revert fails/returns wider -> query must be closed!
  const cwdA = realpathSync(mkdtempSync(join(tmpdir(), "bosun-r2h6-claude-a-")));
  try {
    const sink: AdapterSink = { record: () => {}, frame: () => {} };
    let finish!: () => void;
    const waitFinish = new Promise<void>(resolve => { finish = resolve; });
    const { fn, calls } = fakeQueryFn(async (q: FakeQuery) => {
      await q.nextInput();
      q.emit(sdk.init("sess_a"));
      q.onSetPermissionMode = async () => ({ mode: "bypassPermissions" });
      await waitFinish;
      q.emit(sdk.result());
    });
    const adapter = await openClaudeAdapter({
      thread: "thr_a", cwd: cwdA, runtimeGen: "gen_a", mode: "approval_required", modeCap: "auto_edit", sink, query: fn,
    });
    try {
      const started = await adapter.startRun({ run: "run_a", trigger: "user", delivery: "new", message: makeUserMessage() });
      expect(started.ok).toBe(true);
      await until(() => calls.length === 1);
      await Bun.sleep(15);
      const res = await adapter.setPermissionMode?.("auto_edit");
      expect(res?.ok).toBe(false);
      // Tried switching to acceptEdits, then attempted revert to default, then closed query fail-closed!
      expect(calls[0]!.permissionModes).toEqual(["acceptEdits", "default"]);
      expect(calls[0]!.closed).toBe(true);
      finish();
      if (started.ok) await started.done;
    } finally {
      await adapter.close();
    }
  } finally {
    rmSync(cwdA, { recursive: true, force: true });
  }

  // Case B: wider mode returned, revert to safe default SUCCEEDS -> returns ok:false while query stays alive.
  const cwdB = realpathSync(mkdtempSync(join(tmpdir(), "bosun-r2h6-claude-b-")));
  try {
    const sink: AdapterSink = { record: () => {}, frame: () => {} };
    let finish!: () => void;
    const waitFinish = new Promise<void>(resolve => { finish = resolve; });
    const { fn, calls } = fakeQueryFn(async (q: FakeQuery) => {
      await q.nextInput();
      q.emit(sdk.init("sess_b"));
      let step = 0;
      q.onSetPermissionMode = async (m) => (++step === 1 ? { mode: "bypassPermissions" } : { mode: m });
      await waitFinish;
      q.emit(sdk.result());
    });
    const adapter = await openClaudeAdapter({
      thread: "thr_b", cwd: cwdB, runtimeGen: "gen_b", mode: "approval_required", modeCap: "auto_edit", sink, query: fn,
    });
    try {
      const started = await adapter.startRun({ run: "run_b", trigger: "user", delivery: "new", message: makeUserMessage() });
      expect(started.ok).toBe(true);
      await until(() => calls.length === 1);
      await Bun.sleep(15);
      const res = await adapter.setPermissionMode?.("auto_edit");
      expect(res?.ok).toBe(false);
      expect(calls[0]!.permissionModes).toEqual(["acceptEdits", "default"]);
      expect(calls[0]!.closed).toBe(false);
      finish();
      if (started.ok) await started.done;
    } finally {
      await adapter.close();
    }
  } finally {
    rmSync(cwdB, { recursive: true, force: true });
  }
});

test("R2-H6: ThreadRuntime.setPermissionMode authorizes before and after await, rolls back on post-await failure, and evicts on rollback failure", async () => {
  const makeThreadFixture = (opts: { rollbackOk: boolean }) => {
    const store = new DaemonStore(new SqliteEventLog(":memory:"));
    const machine = createDevice("machine");
    const threadKey = { id: "k1", key: crypto.getRandomValues(new Uint8Array(32)) };
    const identity = { machine, threadKey: () => threadKey } as unknown as IdentityProvider;
    const thread = "thr_perm_test";
    const now = () => 1_000_000;
    store.createThread({
      thread, runtime: "claude", project: "prj_test", cwd: "/tmp/fixture", model: "claude-test", mode: "approval_required",
    }, now());
    const writer = new ThreadWriter(thread, store, identity, () => {});
    writer.write({
      kind: "thread", item: "itm_thread", ts: now(), status: "completed",
      data: { runtime: "claude", model: "claude-test", mode: "approval_required", runtimeEpoch: 0 },
    });

    const modeCalls: BosunMode[] = [];
    let closedCount = 0;
    const openAdapter: AdapterFactory = Object.assign(
      async (info: { runtime: string; model: string | null }, config: { runtimeGen: string; sink: AdapterSink }) => {
        let closed = false;
        let callIdx = 0;
        return {
          runtime: "claude" as const,
          runtimeGen: config.runtimeGen,
          nativeThreadId: "sess_perm",
          steerSemantics: "same_turn" as const,
          route: { provider: "claude" as const, model: info.model ?? "claude-test", mode: "approval_required" as const },
          get activeRunId() { return null; },
          get isClosed() { return closed; },
          activeAccount: async () => "acct_local",
          nativeStateKey: "state_local",
          estimateInputTokens: () => 1,
          startRun: async (input: { run: string }) => {
            config.sink.record({ kind: "run", item: input.run, run: input.run, ts: now(), status: "completed", data: { trigger: "user" } });
            return { ok: true as const, done: Promise.resolve({ run: input.run, status: "completed" as const }) };
          },
          setPermissionMode: async (mode: BosunMode) => {
            modeCalls.push(mode);
            callIdx++;
            if (callIdx >= 2 && !opts.rollbackOk) return { ok: false as const, code: "runtime_error" as const };
            return { ok: true as const };
          },
          close: async () => { closed = true; closedCount++; },
          steer: async () => ({ ok: false as const, code: "stale_run" as const }),
          interrupt: async () => ({ ok: false as const, code: "stale_run" as const }),
          resolveApproval: async () => ({ ok: false as const, code: "unknown_request" as const }),
          answer: async () => ({ ok: false as const, code: "stale_question" as const }),
        };
      },
      { permissionModeCap: () => "full_access" as const },
    );

    const runtime = new ThreadRuntime(store.thread(thread)!, writer, {
      store, secrets: () => null, openAdapter, frame: () => {}, log: () => {}, now, canDispatch: () => true, heartbeatMs: 0,
    });
    const ctx = (id: string): CommandContext => ({ id, from: "dev_client", to: machine.device, persist: () => {} });
    return { store, runtime, ctx, modeCalls, getClosedCount: () => closedCount };
  };

  // 1. Pre-await authorize() failure must NEVER touch adapter.setPermissionMode.
  const f1 = makeThreadFixture({ rollbackOk: true });
  await f1.runtime.apply({ op: "send", thread: "thr_perm_test", text: "hi", delivery: "new" }, f1.ctx("m1"));
  await expect(f1.runtime.setPermissionMode("full_access", f1.ctx("c1"), () => {
    throw new Error("revoked_before");
  })).rejects.toThrow("revoked_before");
  expect(f1.modeCalls).toEqual([]);
  await f1.runtime.close();

  // 2. Post-await authorize() failure rolls back adapter to previousMode ("approval_required").
  const f2 = makeThreadFixture({ rollbackOk: true });
  await f2.runtime.apply({ op: "send", thread: "thr_perm_test", text: "hi", delivery: "new" }, f2.ctx("m1"));
  let authCalls = 0;
  await expect(f2.runtime.setPermissionMode("full_access", f2.ctx("c2"), () => {
    if (++authCalls === 2) throw new Error("revoked_during_await");
  })).rejects.toThrow("revoked_during_await");
  expect(f2.modeCalls).toEqual(["full_access", "approval_required"]);
  expect(f2.store.thread("thr_perm_test")?.mode).toBe("approval_required");
  expect(f2.getClosedCount()).toBe(0);
  await f2.runtime.close();

  // 3. When rollback fails, adapter is closed and evicted fail-closed!
  const f3 = makeThreadFixture({ rollbackOk: false });
  await f3.runtime.apply({ op: "send", thread: "thr_perm_test", text: "hi", delivery: "new" }, f3.ctx("m1"));
  let authCalls3 = 0;
  await expect(f3.runtime.setPermissionMode("full_access", f3.ctx("c3"), () => {
    if (++authCalls3 === 2) throw new Error("revoked_during_await");
  })).rejects.toThrow("revoked_during_await");
  expect(f3.modeCalls).toEqual(["full_access", "approval_required"]);
  expect(f3.getClosedCount()).toBe(1);
  await f3.runtime.close();
});

test("R2-H10: CLI addProject records git dirty state and FileProjectRegistry.refreshProjectDirtyStates updates clean<->dirty transitions", async () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "bosun-r2h10-home-")));
  const repo = realpathSync(mkdtempSync(join(tmpdir(), "bosun-r2h10-repo-")));
  try {
    Bun.spawnSync(["git", "-C", repo, "init", "-q"]);
    Bun.spawnSync(["git", "-C", repo, "config", "user.email", "test@example.com"]);
    Bun.spawnSync(["git", "-C", repo, "config", "user.name", "Test"]);
    writeFileSync(join(repo, "file.txt"), "hello\n");
    Bun.spawnSync(["git", "-C", repo, "add", "file.txt"]);
    Bun.spawnSync(["git", "-C", repo, "commit", "-q", "-m", "init"]);

    // CLI addProject on clean repo records dirty: false.
    const paths = bosunPaths(home);
    await addProject(paths, repo, "prj_demo");
    expect(readProjectsFile(projectsFile(home))[0]?.dirty).toBe(false);

    // Make repo dirty and refresh via FileProjectRegistry.refreshProjectDirtyStates().
    const registry = new FileProjectRegistry(projectsFile(home));
    writeFileSync(join(repo, "file.txt"), "dirty-change\n");
    expect(await registry.refreshProjectDirtyStates()).toBe(true);
    expect(registry.get("prj_demo")?.dirty).toBe(true);
    // Second refresh with unchanged dirty state is a no-op (returns false).
    expect(await registry.refreshProjectDirtyStates()).toBe(false);

    // Clean up repo and refresh -> flips back to dirty: false.
    writeFileSync(join(repo, "file.txt"), "hello\n");
    expect(await registry.refreshProjectDirtyStates()).toBe(true);
    expect(registry.get("prj_demo")?.dirty).toBe(false);

    // CLI addProject on dirty repo records dirty: true immediately.
    writeFileSync(join(repo, "untracked.txt"), "new\n");
    await addProject(paths, repo, "prj_demo");
    expect(readProjectsFile(projectsFile(home))[0]?.dirty).toBe(true);

    // InventoryPublisher.refreshProjects() refreshes registered project dirty states into published discovery.
    const { keys } = createAccount();
    const machine = createDevice("machine");
    const client = createDevice("client");
    const db = new Database(":memory:");
    try {
      const now = 1_796_074_800_000;
      const identity = new MachineIdentity(machine, keys.account, db);
      identity.list.append(genesisEntry(keys, joinRequest(client, keys.account), now - 100));
      identity.list.append(addEntry(identity.list, deviceSigner(client), joinRequest(machine, keys.account), now - 50));
      const key = accountKey({ list: identity.list, author: client, at: now });
      identity.list.append(key.entry);
      const material = committedAccountKey(keys.account, key.material);
      const keyring = new Keyring(keys.account);
      keyring.add(material);
      const grant = buildGrant(material, { id: machine.device, box: machine.box.publicKey }, client, identity.list);
      const envelopes: DiscoveryEnvelope[] = [];
      const publisher = new InventoryPublisher({
        name: "dirty-test",
        allowLegacyAccountKey: true,
        inventory: { refreshRuntimes: async () => [], inventory: () => [], rateLimits: () => [], quotaSink: () => () => {}, accountFor: () => "unknown" },
        projects: () => readProjectSummaries(registry.list(true)),
        refreshProjectStates: () => registry.refreshProjectDirtyStates(),
      }, identity, db, envelope => { envelopes.push(envelope); return true; }, () => now);
      publisher.acceptGrant(grant);

      // Remove untracked file -> refreshProjects() should update dirty to false and publish it!
      rmSync(join(repo, "untracked.txt"));
      await publisher.refreshProjects();
      publisher.publish();
      const opened = openDiscovery(envelopes.at(-1), { list: identity.list, accountKeys: keyring });
      expect(opened.inventory.projects).toMatchObject([{ id: "prj_demo", dirty: false }]);
    } finally {
      db.close();
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
  }
});
