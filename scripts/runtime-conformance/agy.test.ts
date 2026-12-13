import { expect, test } from "bun:test";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { MANAGED_ACP_TIMING } from "../../apps/bosund/src/adapters/managed-acp/adapter.ts";
import { fixture, TestClientError, until } from "../../apps/bosund/src/testing/e2e.ts";
import { execute } from "./agy.ts";
import { flowCases } from "./cases.ts";
import { compare, signature } from "./comparison.ts";
import { commandBudgets, sanitizeDiagnosticCode } from "./harness.ts";
import { relativeAppDataDir, sandboxLaunchPlan } from "./launch.ts";
import { Recording } from "./recording.ts";

const invocation = (asked: boolean) => ({ name: "run_command", kind: "execute", asked, reported: true });

test("signature records mixed asking and counts repeated calls independently", () => {
  expect(signature([invocation(true), invocation(false)])).toEqual([
    { name: "run_command", kind: "execute", asked: 1, unasked: 1 },
  ]);
  expect(signature([invocation(true), invocation(true)])).not.toEqual(signature([invocation(true), invocation(false)]));
});

test("comparison accumulates both profiles and stops after the third round", async () => {
  let calls = 0;
  const settled = await compare(async form => ({ signature: signature([invocation(++calls <= 6 ? form : !form)]) }));
  expect(settled).toMatchObject({ rounds: 2, equal: true, variability: { empty: 2, form: 2 } });
  const different = await compare(async form => ({ signature: signature([invocation(form)]) }));
  expect(different).toMatchObject({ rounds: 3, equal: false });
  expect(different.profiles.form).toHaveLength(9);
  expect(different.emptyOnly).toHaveLength(1);
  expect(different.formOnly).toHaveLength(1);
});

test("relativeAppDataDir resolves a relative path from ~/.gemini regardless of HOME depth", () => {
  for (const home of ["/Users/alice", "/private/var/folders/ab/cd/T/deep/home"]) {
    const data = "/private/tmp/agy-conf/app-data";
    const rel = relativeAppDataDir(data, home);
    expect(isAbsolute(rel)).toBe(false);
    expect(resolve(join(home, ".gemini"), rel)).toBe(data);
  }
});

test("persistence flow cases declare writableAppData and keep sandbox write confinement scoped to ROOT", () => {
  const byId = new Map(flowCases.map(c => [c.id, c]));
  expect(byId.get("subagent")?.writableAppData).toBe(true);
  expect(byId.get("restart-open")?.writableAppData).toBe(true);
  expect(byId.get("restart-answered")?.writableAppData).toBe(true);

  const original = sandboxLaunchPlan("conf-01", "/usr/local/bin/agy", { homeDir: "/Users/alice" });
  expect(original.profile).toBe("original");
  expect(original.appDataDir).toBeUndefined();
  expect(original.launch.argv).not.toContain("--app-data-dir");
  expect(original.launch.argv[1]).toContain("(deny file-write*)");
  expect(original.launch.argv[1]).toContain('(allow file-write* (subpath "/private/tmp/agy-conf"))');

  const persistent = sandboxLaunchPlan("subagent", "/usr/local/bin/agy", { writableAppData: true, homeDir: "/Users/alice" });
  expect(persistent.profile).toBe("scratch-data");
  expect(persistent.appDataDir).toBe("/private/tmp/agy-conf/app-data");
  const flagIndex = persistent.launch.argv.indexOf("--app-data-dir");
  expect(flagIndex).toBeGreaterThan(-1);
  const arg = persistent.launch.argv[flagIndex + 1]!;
  expect(isAbsolute(arg)).toBe(false);
  expect(resolve("/Users/alice/.gemini", arg)).toBe("/private/tmp/agy-conf/app-data");
  // Sandbox write confinement stays identical (no broader filesystem write grants).
  expect(persistent.launch.argv[1]).toContain("(deny file-write*)");
  expect(persistent.launch.argv[1]).toContain('(allow file-write* (subpath "/private/tmp/agy-conf"))');
  expect(persistent.launch.argv[1]).not.toContain("(allow file-write*)");
});

test("Recording preserves total form counts across multi-turn prompts and tracks resumed sessions", () => {
  const rec = new Recording();
  rec.observe("sent", { id: 1, method: "initialize", params: { clientCapabilities: { elicitation: { form: {} } } } });
  rec.observe("received", { id: 1, result: { agentInfo: { version: "1.5.30" } } });
  rec.observe("sent", { id: 2, method: "session/new", params: {} });
  rec.observe("received", { id: 2, result: { sessionId: "sess-1" } });
  rec.observe("sent", { id: 3, method: "session/prompt", params: {} });
  rec.observe("received", {
    method: "session/update",
    params: {
      sessionId: "sess-1",
      update: {
        sessionUpdate: "tool_call", toolCallId: "q1", name: "ask_question", kind: "other", status: "pending",
        rawInput: { questions: [{ question: "Pick?", options: ["A", "B"], is_multi_select: false }] },
      },
    },
  });
  rec.observe("received", {
    id: "e1", method: "elicitation/create",
    params: {
      sessionId: "sess-1", toolCallId: "q1", mode: "form", message: "Pick?",
      requestedSchema: {
        type: "object",
        properties: {
          q1: { type: "string", title: "Pick?", oneOf: [{ const: "1", title: "A" }, { const: "2", title: "B" }] },
          q1_other: { type: "string" },
        },
      },
    },
  });
  rec.observe("sent", { id: "e1", result: { action: "accept", content: { q1: "1" } } });
  rec.observe("received", { id: 3, result: { stopReason: "end_turn" } });

  // Second process resumes the same session and sends a continuation prompt.
  rec.observe("sent", { id: 1, method: "initialize", params: { clientCapabilities: { elicitation: { form: {} } } } });
  rec.observe("received", { id: 1, result: { agentInfo: { version: "1.5.30" } } });
  rec.observe("sent", { id: 2, method: "session/resume", params: { sessionId: "sess-1" } });
  rec.observe("received", { id: 2, result: {} });
  rec.observe("sent", { id: 3, method: "session/prompt", params: {} });
  rec.observe("received", { id: 3, result: { stopReason: "end_turn" } });

  const ev = rec.evidence();
  expect(ev.forms).toBe(1);
  expect(ev.encodedAnswers).toBe(1);
  expect(ev.sessionNewCount).toBe(1);
  expect(ev.sessionResumeCount).toBe(1);
  expect(ev.resumedSameSession).toBe(true);
});

test("commandBudgets keeps hermetic fast-fail and aligns live budgets with ManagedAcpAdapter", () => {
  const dry = commandBudgets(true);
  const live = commandBudgets(false);
  expect(dry.queueTimeoutMs).toBe(3_000);
  expect(dry.controlMs).toBe(3_000);
  expect(dry.sendOpenMs).toBeLessThan(live.sendOpenMs);
  expect(live.sendOpenMs).toBeGreaterThanOrEqual(MANAGED_ACP_TIMING.openMs + MANAGED_ACP_TIMING.receiptMs);
  expect(live.sendWarmMs).toBeGreaterThanOrEqual(MANAGED_ACP_TIMING.receiptMs);
  expect(live.softResultTimeoutMs).toBe(3_000);
});

test("TestClient.observeResult distinguishes delayed receipt, true timeout, and connection loss without resending", async () => {
  const f = await fixture({ loopback: true });
  try {
    let releaseStart: (() => void) | undefined;
    const release = () => {
      const fn = releaseStart;
      releaseStart = undefined;
      fn?.();
    };
    let startCalls = 0;
    const { FakeRuntimeAdapter } = await import("../../apps/bosund/src/adapters/fake.ts");
    await f.bosund({
      waitForDrain: true,
      openAdapter: async (_info, config) => {
        const fake = await FakeRuntimeAdapter.open(config);
        const origStart = fake.startRun.bind(fake);
        fake.startRun = async (input) => {
          startCalls++;
          await new Promise<void>(resolve => { releaseStart = resolve; });
          return origStart(input);
        };
        return fake;
      },
    });
    const thread = await f.createThread();

    // 1. Delayed receipt past softTimeoutMs still succeeds on the same command id with zero resend.
    const cmdId = await f.client.command({ op: "send", thread, delivery: "new", text: "slow ack" }, { failOnDisconnect: true });
    let delayedFired = 0;
    const waiting = f.client.observeResult(cmdId, {
      timeoutMs: 3_000,
      softTimeoutMs: 40,
      failOnDisconnect: true,
      onDelayed: () => { delayedFired++; },
    });
    await Bun.sleep(70);
    expect(delayedFired).toBe(1);
    release();
    const observed = await waiting;
    expect(observed.delayed).toBe(true);
    expect(observed.result).toMatchObject({ outcome: "accepted", disposition: "dispatched" });
    expect(startCalls).toBe(1);
    await f.client.waitFor(thread, row => row.kind === "run" && row.status === "completed", "first run");

    // 2. True receipt timeout throws TestClientError("receipt_timeout"), and late arrival settles cleanly once.
    const cmd2 = await f.client.command({ op: "send", thread, delivery: "new", text: "timeout then late" }, { failOnDisconnect: true });
    const err = await f.client.observeResult(cmd2, { timeoutMs: 40, failOnDisconnect: true }).catch(e => e);
    expect(err).toBeInstanceOf(TestClientError);
    expect((err as TestClientError).kind).toBe("receipt_timeout");
    release();
    const late = await f.client.observeResult(cmd2, { timeoutMs: 3_000, failOnDisconnect: true });
    expect(late.result).toMatchObject({ outcome: "accepted" });
    expect(startCalls).toBe(2);
    await f.client.waitFor(thread, row => row.kind === "run" && row.run === late.result.run && row.status === "completed", "second run");

    // 3. Connection drop fails fast with TestClientError("connection_closed") instead of waiting out timeoutMs.
    const cmd3 = await f.client.command({ op: "send", thread, delivery: "new", text: "disconnect" }, { failOnDisconnect: true });
    const started = performance.now();
    const dropPromise = f.client.observeResult(cmd3, { timeoutMs: 5_000, failOnDisconnect: true });
    await Bun.sleep(25);
    f.client.disconnect();
    const dropErr = await dropPromise.catch(e => e);
    expect(dropErr).toBeInstanceOf(TestClientError);
    expect((dropErr as TestClientError).kind).toBe("connection_closed");
    expect(performance.now() - started).toBeLessThan(1_500);
    release();
  } finally {
    await f.cleanup();
  }
}, 20_000);

test("until reports structured wait_timeout errors while preserving legacy message format", async () => {
  const err = await until(() => false, 15, "demo condition").catch(e => e);
  expect(err).toBeInstanceOf(TestClientError);
  expect((err as TestClientError).kind).toBe("wait_timeout");
  expect((err as Error).message).toBe("timeout waiting for demo condition");
});

test("sanitizeDiagnosticCode rejects raw text and failure diagnostics exclude secrets", async () => {
  expect(sanitizeDiagnosticCode("runtime_unavailable")).toBe("runtime_unavailable");
  expect(sanitizeDiagnosticCode("secret token=ghp_1234567890")).toBeUndefined();
  expect(sanitizeDiagnosticCode("recovery code 1234-5678")).toBeUndefined();

  const root = await mkdtemp(join(tmpdir(), "bosun-kit-fail-"));
  try {
    const badBin = join(root, "bad-agy");
    await writeFile(badBin, `#!${process.execPath}
if (process.argv[2] === "--version") { console.log("1.5.30"); process.exit(0); }
console.error("SECRET_OAUTH_TOKEN_DO_NOT_LEAK OTP=998877");
process.exit(42);
`);
    await chmod(badBin, 0o700);
    const out = join(root, "out");
    const result = await execute({ dry: false, binary: badBin, output: out, only: "conf-13" });
    expect(result.passed).toBe(0);
    const raw = await readFile(join(out, "conf-13.json"), "utf8");
    expect(raw).not.toContain("SECRET_OAUTH_TOKEN");
    expect(raw).not.toContain("998877");
    const parsed = JSON.parse(raw);
    expect(parsed.pass).toBe(false);
    expect(parsed.profiles.empty[0].problems).toEqual(["run_failed"]);
    expect(parsed.profiles.empty[0].failure).toMatchObject({
      stage: expect.any(String),
      durationMs: expect.any(Number),
      errorKind: expect.any(String),
      errorClass: expect.any(String),
    });
    if (process.platform === "darwin") {
      expect(parsed.profiles.empty[0].failure.exitCode).toBe(42);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 25_000);

test("dry mode writes signed permission, question, restart and version-reopen case results", async () => {
  const root = await mkdtemp(join(tmpdir(), "bosun-kit-test-"));
  try {
    for (const id of [
      "conf-06", "conf-13", "conf-24-wrapped-followup", "direct", "subagent", "race-and-replay",
      "interrupt", "mode-drift", "restart-open", "restart-answered", "relay-off-continuation", "version-reopen",
    ]) {
      const output = join(root, id);
      const result = await execute({ dry: true, output, only: id });
      expect(result.results[0]).toMatchObject({ id, pass: true });
      if (id === "restart-answered" || id === "restart-open") {
        expect(result.results[0]).toMatchObject({
          evidence: {
            forms: 1,
            sessionNewCount: 1,
            sessionResumeCount: 1,
            resumedSameSession: true,
          },
        });
      }
      if (id === "version-reopen") expect(result.results[0]).toMatchObject({ evidence: {
        printedVersion: "1.5.25", versions: [
          { advertisement: "form", version: "1.5.26" }, { advertisement: "empty", version: "1.5.26" },
        ],
      } });
      expect(result.eligible).toBe(false);
      expect(JSON.parse(await readFile(join(output, id + ".json"), "utf8"))).toMatchObject({ id, dry: true, pass: true });
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 60_000);
