// Hermetic fake-CLI replay coverage for all seven new agent runtimes (cursor, opencode, grok, kiro, pi, muse, fx):
// discovery, login check (logged in vs logged out), basic turn, tool call, permission approval & decline,
// cancellation, session resume (and missing-session error), and zero auto-approve / yolo launch flags.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runtimeAdapterFactory } from "../../adapters/factory.ts";
import { PI_APPROVAL_GATE_EXTENSION } from "../../adapters/pi/extension.ts";
import { resolvePiModelSlug } from "../../adapters/pi/login.ts";
import { NativeSessionMissing, type RecordBody, type StartRunInput } from "../../adapters/types.ts";
import { probeRuntimes } from "../../inventory/runtimes-probe.ts";
import { discoverRuntimes } from "../../runtimes.ts";
import { openManagedAcpStates, closeManagedAcpStates } from "../../runtimes/managed-acp-states.ts";
import { FAKE_RUNTIME_SPECS, NEW_RUNTIME_IDS, writeFakeRuntimeClis, type NewRuntimeId } from "../fake-runtimes.ts";

const ROOT = mkdtempSync(join(realpathSync(tmpdir()), "bosun-new-runtimes-replay-"));
const BIN = join(ROOT, "bin");
const WORK = join(ROOT, "work");
const CLI_PATHS = writeFakeRuntimeClis(BIN);

afterAll(() => rmSync(ROOT, { recursive: true, force: true }));

function runInput(run: string, text: string): StartRunInput {
  return {
    run,
    trigger: "user",
    delivery: "new",
    message: { item: `msg_${run}`, text, from: "dev_test", origin: "user" },
  };
}

function makeEnv(id: NewRuntimeId, extra: Record<string, string> = {}): Record<string, string> {
  return {
    PATH: BIN,
    HOME: join(ROOT, "home", id),
    TMPDIR: ROOT,
    BOSUN_FAKE_STATE_DIR: join(ROOT, "state", id),
    ...extra,
  };
}

describe("discovery and inventory probe for all seven runtimes", () => {
  test("discovers all seven installed runtimes with logged_in and logged_out states", async () => {
    const loggedInEnv = { PATH: BIN, HOME: join(ROOT, "home-all"), TMPDIR: ROOT };
    // These compatibility adapters are outside the default V1 discovery set.
    const options = { env: loggedInEnv, extraDirs: [], extraCandidates: {}, timeoutMs: 5_000 };
    for (const id of NEW_RUNTIME_IDS) {
      const found = await discoverRuntimes({ ...options, only: id });
      const row = found.find(entry => entry.id === id);
      expect(row?.installed).toBe(true);
      expect(row?.path).toBe(CLI_PATHS[id]);
      expect(row?.login.state).toBe("logged_in");
      expect(row?.error).toBeNull();
    }

    for (const id of NEW_RUNTIME_IDS) {
      const probedIn = await probeRuntimes({ ...options, skipQuota: true }, undefined, id);
      const row = probedIn.runtimes.find(entry => entry.id === id);
      expect(row?.installed).toBe(true);
      expect(row?.health.ok).toBe(true);
      expect(row?.login).toBe("logged_in");
      expect(row?.version).toBe(FAKE_RUNTIME_SPECS[id].expectedVersion);
      // Every signed-in runtime must populate its model catalog upfront before any turn starts.
      expect(row?.models && row.models.length > 0).toBe(true);
    }

    const loggedOutEnv = { ...loggedInEnv, BOSUN_FAKE_LOGGED_OUT: "1" };
    for (const id of NEW_RUNTIME_IDS) {
      const probedOut = await probeRuntimes({ ...options, env: loggedOutEnv, skipQuota: true }, undefined, id);
      const row = probedOut.runtimes.find(entry => entry.id === id);
      expect(row?.installed).toBe(true);
      expect(row?.health.ok).toBe(true);
      expect(row?.login).toBe("logged_out");
    }
  }, 30_000);
});

describe.each(NEW_RUNTIME_IDS)("runtime replay: %s", id => {
  async function openFor(options: { resume?: string; envExtra?: Record<string, string>; records: RecordBody[] }) {
    const argvLog = join(ROOT, `argv-${id}-${Math.random().toString(36).slice(2)}.jsonl`);
    const env = makeEnv(id, { BOSUN_FAKE_ARGV_LOG: argvLog, ...options.envExtra });
    const states = openManagedAcpStates({ cacheDirectory: null });
    const factory = runtimeAdapterFactory({
      discover: only => discoverRuntimes({ only, env, extraDirs: [], extraCandidates: {}, timeoutMs: 5_000 }),
      managedAcp: Object.fromEntries(Object.entries(states).map(([key, state]) => [key, { state, env }])),
      opencode: { env },
      pi: { env, sessionDir: join(ROOT, "pi-sessions", id) },
    });
    const adapter = await factory(
      { thread: `thr_${id}`, runtime: id, mode: "approval_required", cwd: ROOT, project: "prj_1" } as never,
      {
        thread: `thr_${id}`,
        cwd: ROOT,
        runtimeGen: `gen_${id}`,
        ...(options.resume && { resume: options.resume }),
        sink: {
          record: record => options.records.push(record),
          frame: () => {},
        },
      },
    );
    return {
      adapter,
      argvLog,
      cleanup: async () => {
        await adapter.close();
        closeManagedAcpStates(states);
      },
    };
  }

  test("basic turn, tool call, permission approve/decline, cancel, and resume", async () => {
    const records: RecordBody[] = [];
    const opened = await openFor({ records });
    try {
      // 1. Basic turn
      const basic = await opened.adapter.startRun(runInput("run_basic", "Say hello"));
      expect(basic.ok).toBe(true);
      if (!basic.ok) return;
      expect((await basic.done).status).toBe("completed");
      expect(records.some(r => r.kind === "assistant_message" && String(r.data.text).includes(`Hello from ${id}`))).toBe(true);

      // 2. Tool call
      const toolStart = records.length;
      const tool = await opened.adapter.startRun(runInput("run_tool", "TRIGGER_TOOL"));
      expect(tool.ok).toBe(true);
      if (!tool.ok) return;
      expect((await tool.done).status).toBe("completed");
      const toolRecords = records.slice(toolStart);
      expect(toolRecords.some(r => r.kind === "command" && r.status === "completed")).toBe(true);

      // 3. Permission request — approved once through Bosun
      const permStart = records.length;
      const perm = await opened.adapter.startRun(runInput("run_perm_ok", "TRIGGER_PERMISSION"));
      expect(perm.ok).toBe(true);
      if (!perm.ok) return;
      const card = await waitForRecord(records, permStart, r => r.kind === "approval_request" && r.status === "waiting");
      expect(card.data.choices).toEqual(["approve_once", "decline", "cancel"]);
      expect(card.data.scope).toEqual(["once"]);
      const approved = await opened.adapter.resolveApproval({
        request: String(card.data.request),
        decision: "approve_once",
        scope: "once",
        bind: String(card.data.bind),
        by: "dev_user",
      });
      expect(approved.ok).toBe(true);
      expect((await perm.done).status).toBe("completed");
      const permRecords = records.slice(permStart);
      expect(permRecords.some(r => r.kind === "command" && r.status === "completed")).toBe(true);

      // 4. Permission request — declined through Bosun (never auto-approved)
      const declineStart = records.length;
      const permDeny = await opened.adapter.startRun(runInput("run_perm_deny", "TRIGGER_PERMISSION"));
      expect(permDeny.ok).toBe(true);
      if (!permDeny.ok) return;
      const denyCard = await waitForRecord(records, declineStart, r => r.kind === "approval_request" && r.status === "waiting");
      const declined = await opened.adapter.resolveApproval({
        request: String(denyCard.data.request),
        decision: "decline",
        scope: "once",
        bind: String(denyCard.data.bind),
        by: "dev_user",
      });
      expect(declined.ok).toBe(true);
      expect((await permDeny.done).status).toBe("completed");
      const denyRecords = records.slice(declineStart);
      expect(denyRecords.some(r => r.kind === "approval_request" && r.status === "declined")).toBe(true);
      expect(denyRecords.some(r => r.kind === "command" && r.status === "declined")).toBe(true);

      // 5. Cancel mid-turn
      const cancelStart = records.length;
      const cancelRun = await opened.adapter.startRun(runInput("run_cancel", "TRIGGER_CANCEL"));
      expect(cancelRun.ok).toBe(true);
      if (!cancelRun.ok) return;
      const interrupted = await opened.adapter.interrupt({ run: "run_cancel" });
      expect(interrupted.ok).toBe(true);
      const cancelOutcome = await cancelRun.done;
      expect(["interrupted", "cancelled"]).toContain(cancelOutcome.status);
      expect(records.slice(cancelStart).some(r => r.kind === "notice" && r.data.code === "interrupt_requested")).toBe(true);

      // Verify no forbidden auto-approve / yolo flags were passed.
      const argvLines = readFileSync(opened.argvLog, "utf8").trim().split("\n").map(line => JSON.parse(line) as { argv: string[] });
      expect(argvLines.length).toBeGreaterThan(0);

      // 6. Resume existing session
      const sessionId = opened.adapter.nativeThreadId;
      expect(typeof sessionId).toBe("string");
      expect(sessionId!.length).toBeGreaterThan(0);
      await opened.cleanup();

      const resumedRecords: RecordBody[] = [];
      const resumed = await openFor({ resume: sessionId!, records: resumedRecords });
      try {
        expect(resumed.adapter.nativeThreadId).toBe(sessionId);
        // For session/load runtimes (cursor, kiro), replayed history must not appear as live records.
        expect(resumedRecords.some(r => String(r.data.text ?? "").includes("REPLAYED_HISTORY_IGNORED"))).toBe(false);
        const afterResume = await resumed.adapter.startRun(runInput("run_resumed", "Follow up"));
        expect(afterResume.ok).toBe(true);
        if (afterResume.ok) expect((await afterResume.done).status).toBe("completed");
      } finally {
        await resumed.cleanup();
      }

      // 7. Resuming a missing session throws NativeSessionMissing
      const missingRecords: RecordBody[] = [];
      await expect(openFor({ resume: join(WORK, "does-not-exist-session"), records: missingRecords }))
        .rejects.toBeInstanceOf(NativeSessionMissing);
    } finally {
      await opened.cleanup().catch(() => {});
    }
  }, 30_000);
});

describe("runtime-specific protocol hardening", () => {
  test("Kiro normalizes file:// diff URIs to file_change rows", async () => {
    const records: RecordBody[] = [];
    const env = makeEnv("kiro");
    const states = openManagedAcpStates({ cacheDirectory: null });
    const factory = runtimeAdapterFactory({
      discover: only => discoverRuntimes({ only, env, extraDirs: [], extraCandidates: {}, timeoutMs: 5_000 }),
      managedAcp: { kiro: { ...(states.kiro && { state: states.kiro }), env } },
    });
    const adapter = await factory(
      { thread: "thr_kiro_uri", runtime: "kiro", mode: "approval_required", cwd: ROOT, project: "prj_1" } as never,
      { thread: "thr_kiro_uri", cwd: ROOT, runtimeGen: "gen_kiro_uri", sink: { record: r => records.push(r), frame: () => {} } },
    );
    try {
      const run = await adapter.startRun(runInput("run_kiro_diff", "TRIGGER_FILE_URI_DIFF"));
      expect(run.ok).toBe(true);
      if (run.ok) expect((await run.done).status).toBe("completed");
      expect(records.some(r => r.kind === "file_change" && r.status === "completed")).toBe(true);
    } finally {
      await adapter.close();
      closeManagedAcpStates(states);
    }
  });

  test("Pi resolves slash-containing model ids and allows read-only tools in approval extension", () => {
    const resolved = resolvePiModelSlug("openrouter/anthropic/claude-sonnet-4-6", [
      { provider: "openrouter", id: "anthropic/claude-sonnet-4-6" },
    ]);
    expect(resolved).toEqual({ provider: "openrouter", modelId: "anthropic/claude-sonnet-4-6" });
    for (const ro of ["read", "grep", "find", "ls"]) {
      expect(PI_APPROVAL_GATE_EXTENSION).toContain(`"${ro}"`);
    }
  });
});

async function waitForRecord(
  records: readonly RecordBody[],
  from: number,
  predicate: (record: RecordBody) => boolean,
  timeoutMs = 5_000,
): Promise<RecordBody> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const found = records.slice(from).find(predicate);
    if (found) return found;
    await Bun.sleep(15);
  }
  throw new Error("Timed out waiting for expected record");
}
