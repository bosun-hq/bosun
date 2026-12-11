// The adapter boundary of a start that carries a stop proof (`StartRunInput.submission`, protocol §5.7), for every
// adapter: the receiving process is bound before the first turn byte, a refusal writes nothing, a receipt is final,
// anything else is unknown, and only the runtime's own end of the turn is native.
import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RecordBody } from "@bosun/protocol";
import { openAgyAdapter } from "./agy/adapter.ts";
import { openAgyState } from "./agy/state.ts";
import { ClaudeAdapter } from "./claude/adapter.ts";
import { fakeQueryFn, sdk, type FakeQuery } from "./claude/fake-query.ts";
import { openCodexAdapter } from "./codex/index.ts";
import { openDshAdapter } from "./dsh/adapter.ts";
import type { AdapterSink, RuntimeAdapter, StartRunInput, StartRunResult } from "./types.ts";

const cleanup: (() => unknown)[] = [];
afterEach(async () => { for (const step of cleanup.splice(0).reverse()) await step(); });

function temp(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "bosun-submission-")));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function capture() {
  const records: RecordBody[] = [];
  const nativeEnds: string[] = [];
  const sink: AdapterSink = {
    record: (body, nativeEnd) => {
      records.push(body);
      if (nativeEnd) nativeEnds.push(body.item);
    },
    frame: () => {},
  };
  return { records, nativeEnds, sink };
}

/** A continue with a stop proof; `bound` records each `receiving` call and answers `answer`. */
function continued(extra: Partial<StartRunInput> = {}, answer = true, atBinding: () => void = () => {}) {
  const bound: number[] = [];
  const item = crypto.randomUUID();
  const input: StartRunInput = {
    run: "run_continue", trigger: "limit_resume", delivery: "new", resumes: "run_paused",
    message: { item, text: "stream", origin: "agent", from: "thr_child" },
    submission: { receiving: ({ pid }) => { atBinding(); bound.push(pid); return answer; } },
    ...extra,
  };
  return { input, bound, item };
}

const done = (result: StartRunResult) => {
  if (!result.ok) throw new Error(`refused: ${result.code}`);
  return result.done;
};

// ── ACP: DSH ──────────────────────────────────────────────────────────────────────────────────────────────────────

async function dsh() {
  const cwd = temp();
  const lines = join(cwd, "received.jsonl");
  const binary = join(cwd, "fake-dsh.ts");
  writeFileSync(binary, `#!${process.execPath}\nObject.assign(globalThis, { receivedLines: ${JSON.stringify(lines)} });\n` +
    `await import(${JSON.stringify(join(import.meta.dir, "dsh/fixture.ts"))});\n`);
  chmodSync(binary, 0o700);
  const seen = capture();
  const adapter = await openDshAdapter({
    thread: "thread", cwd, runtimeGen: "generation", binary, activeAccount: async () => null, resume: "native-session",
    env: {}, sink: seen.sink, log: () => {},
  });
  cleanup.push(() => adapter.close());
  const prompted = () => existsSync(lines) && readFileSync(lines, "utf8").includes('"session/prompt"');
  return { adapter, ...seen, prompted };
}

test("DSH binds its process before the prompt is written, and a native end settles the accepted turn", async () => {
  const t = await dsh();
  let promptedAtBinding: boolean | undefined;
  const c = continued({}, true, () => { promptedAtBinding = t.prompted(); });
  const result = await t.adapter.startRun(c.input);
  expect(result.delivery).toBe("accepted");
  expect(await done(result)).toMatchObject({ status: "completed", native: true });
  expect(promptedAtBinding).toBe(false);
  expect(c.bound).toHaveLength(1);
  expect(t.nativeEnds).toEqual(["run_continue"]);
});

test("DSH writes nothing when the binding or the final gate refuses", async () => {
  const t = await dsh();
  expect(await t.adapter.startRun(continued({}, false).input)).toMatchObject({ ok: false, delivery: "refused" });
  let open = true;
  const gated = continued({ canDispatch: () => open }, true, () => { open = false; });
  expect(await t.adapter.startRun(gated.input)).toMatchObject({ ok: false, code: "closed", delivery: "refused" });
  expect(gated.bound).toHaveLength(1);
  expect(t.prompted()).toBe(false);
  expect(t.records).toEqual([]);
});

test("DSH reports a receipt that ends in an error as accepted, and a lost process as unknown", async () => {
  const limited = await dsh();
  const c = continued();
  c.input.message = { ...c.input.message, text: "429" };
  const accepted = await limited.adapter.startRun(c.input);
  expect(accepted.delivery).toBe("accepted");
  expect(await done(accepted)).toMatchObject({ status: "failed", failure: { class: "usage_limit" }, native: true });

  const lost = await dsh();
  const exit = continued();
  exit.input.message = { ...exit.input.message, text: "exit" };
  expect(await lost.adapter.startRun(exit.input)).toMatchObject({ ok: false, delivery: "unknown" });
  expect(lost.nativeEnds).toEqual([]);
});

// ── managed ACP: Antigravity ──────────────────────────────────────────────────────────────────────────────────────

async function agy() {
  const cwd = temp();
  const received = join(cwd, ".received.jsonl");
  const binary = join(cwd, "fake-agy.ts");
  writeFileSync(binary, `#!${process.execPath}\nObject.assign(globalThis, { agyFixture: ${JSON.stringify({ received, argv: true })} });\n` +
    `await import(${JSON.stringify(join(import.meta.dir, "agy/fixture.ts"))});\n`);
  chmodSync(binary, 0o700);
  const seen = capture();
  const adapter = await openAgyAdapter({
    thread: "thread", cwd, runtimeGen: "generation", binary, env: process.env, state: openAgyState({ cacheDirectory: null }),
    timing: { openMs: 10_000, modeConfirmMs: 300, safeStopMs: 1_000, receiptMs: 2_000, termAfterMs: 500, killAfterMs: 500 },
    sink: seen.sink, log: () => {},
  });
  cleanup.push(() => adapter.close());
  const prompted = () => existsSync(received) && readFileSync(received, "utf8").includes('"session/prompt"');
  return { adapter, ...seen, prompted };
}

const script = (...steps: object[]) => "script:" + JSON.stringify({ steps });
const chunk = { method: "session/update", params: { sessionId: "$S",
  update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "working" } } } };

const scripted = (text: string, extra: Partial<StartRunInput> = {}, answer = true, atBinding?: () => void) => {
  const c = continued(extra, answer, atBinding);
  c.input.message = { ...c.input.message, text };
  return c;
};

test("managed ACP binds before the prompt, writes nothing on a refusal, and marks only the prompt's answer native", async () => {
  const t = await agy();
  expect(await t.adapter.startRun(scripted(script({ end: { stopReason: "end_turn" } }), {}, false).input))
    .toMatchObject({ ok: false, delivery: "refused" });
  let open = true;
  expect(await t.adapter.startRun(scripted(script({ end: { stopReason: "end_turn" } }), { canDispatch: () => open }, true,
    () => { open = false; }).input)).toMatchObject({ ok: false, code: "closed", delivery: "refused" });
  expect(t.prompted()).toBe(false);
  let promptedAtBinding: boolean | undefined;
  const c = scripted(script({ end: { stopReason: "end_turn" } }), {}, true, () => { promptedAtBinding = t.prompted(); });
  const result = await t.adapter.startRun(c.input);
  expect(result.delivery).toBe("accepted");
  expect(await done(result)).toMatchObject({ status: "completed", native: true });
  expect(promptedAtBinding).toBe(false);
  expect(t.nativeEnds).toEqual(["run_continue"]);
});

test("managed ACP keeps a receipted turn accepted after the transport is lost, without a native end", async () => {
  const t = await agy();
  const accepted = await t.adapter.startRun(scripted(script(chunk, { sleep: 100 }, { exit: 3 })).input);
  expect(accepted.delivery).toBe("accepted");
  expect(await done(accepted)).not.toHaveProperty("native");
  expect(t.nativeEnds).toEqual([]);

  const lost = await agy();
  expect(await lost.adapter.startRun(scripted(script({ exit: 3 })).input)).toMatchObject({ ok: false, delivery: "unknown" });
  expect(lost.nativeEnds).toEqual([]);
});

// ── Codex ─────────────────────────────────────────────────────────────────────────────────────────────────────────

async function codex(scenario: string) {
  const seen = capture();
  const adapter = await openCodexAdapter({
    sink: seen.sink, thread: "bosun-test-thread", runtimeGen: "generation-" + scenario, cwd: join(import.meta.dir, "codex"),
    argv: [process.execPath, join(import.meta.dir, "codex/fake-app-server.ts"), scenario],
    ...(scenario === "history" && { resume: "thread-fixture" }),
  });
  cleanup.push(() => adapter.close());
  return { adapter: adapter as RuntimeAdapter, ...seen, account: await adapter.activeAccount!() };
}

test("Codex binds the app server before turn/start and writes nothing when the binding or the gate refuses", async () => {
  // This fixture asserts on any `turn/start`.
  const t = await codex("history");
  const unbound = continued({ account: t.account }, false);
  expect(await t.adapter.startRun(unbound.input)).toMatchObject({ ok: false, code: "closed", delivery: "refused" });
  expect(unbound.bound[0]).toBeGreaterThan(0);
  let open = true;
  const gated = continued({ account: t.account, canDispatch: () => open }, true, () => { open = false; });
  expect(await t.adapter.startRun(gated.input)).toMatchObject({ ok: false, code: "closed", delivery: "refused" });
  expect(gated.bound).toHaveLength(1);
  expect(t.adapter.isClosed).toBeFalsy();
  expect(t.records).toEqual([]);
});

test("Codex classifies a rejected start as refused and a lost one as unknown", async () => {
  const rejected = await codex("rejected-start");
  expect(await rejected.adapter.startRun(continued({ account: rejected.account }).input))
    .toMatchObject({ ok: false, delivery: "refused" });
  expect(rejected.nativeEnds).toEqual([]);
  await rejected.adapter.close();

  const lost = await codex("unconfirmed-start");
  expect(await lost.adapter.startRun(continued({ account: lost.account }).input)).toMatchObject({ delivery: "unknown" });
  expect(lost.nativeEnds).toEqual([]);
});

test("Codex keeps a receipted turn accepted when its reply is lost, and reports the app server's end as native", async () => {
  const t = await codex("lost-start-result");
  const result = await t.adapter.startRun(continued({ account: t.account }).input);
  expect(result.delivery).toBe("accepted");
  expect(await done(result)).toMatchObject({ status: "completed", native: true });
  expect(t.nativeEnds).toEqual(["run_continue"]);
});

// ── Claude ────────────────────────────────────────────────────────────────────────────────────────────────────────

/** The adapter over a scripted query that "spawns" its process the way the SDK's transport does. */
function claude(run: (q: FakeQuery) => Promise<void>, initialized?: Promise<void>) {
  const seen = capture();
  const { fn, calls } = fakeQueryFn(run);
  const adapter = new ClaudeAdapter({
    thread: "thr_1", cwd: "/work/proj", runtimeGen: "gen_1", executable: "/fake/bin/claude", resume: "sess_1",
    sink: seen.sink,
    query: params => {
      const query = fn(params);
      const child = params.options.spawnClaudeCodeProcess!({
        command: "/bin/sleep", args: ["30"], cwd: "/", env: {}, signal: params.options.abortController!.signal,
      }) as import("node:child_process").ChildProcess;
      child.on("error", () => {});
      cleanup.push(() => child.kill("SIGKILL"));
      return initialized ? Object.assign(query, { initializationResult: () => initialized }) : query;
    },
  });
  cleanup.push(() => adapter.close());
  return { adapter, ...seen, calls };
}

const answers = async (q: FakeQuery) => {
  if (await q.nextInput()) q.emit(sdk.result());
};

test("Claude binds the spawned process, releases the prompt afterwards and reports the result as native", async () => {
  let pulledAtBinding: number | undefined;
  const t = claude(answers);
  const c = continued({}, true, () => { pulledAtBinding = t.calls[0]?.inputs.length ?? 0; });
  const result = await t.adapter.startRun(c.input);
  expect(result.delivery).toBe("accepted");
  expect(await done(result)).toMatchObject({ status: "completed", native: true });
  expect(pulledAtBinding).toBe(0);
  expect(c.bound[0]).toBeGreaterThan(0);
  expect(t.calls[0]!.inputs).toHaveLength(1);
  expect(t.nativeEnds).toEqual(["run_continue"]);
});

test("Claude writes nothing when the binding refuses", async () => {
  const t = claude(answers);
  expect(await t.adapter.startRun(continued({}, false).input)).toMatchObject({ ok: false, code: "closed", delivery: "refused" });
  expect(t.calls[0]!.inputs).toEqual([]);
  expect(t.records).toEqual([]);
});

test("Claude refuses a prompt whose dispatch closed after it was queued and before the SDK may write it", async () => {
  const initialized = Promise.withResolvers<void>();
  const t = claude(answers, initialized.promise);
  let open = true;
  const c = continued({ canDispatch: () => open });
  const starting = t.adapter.startRun(c.input);
  await Bun.sleep(20);
  expect(c.bound).toHaveLength(1);
  expect(t.calls[0]!.inputs).toEqual([]);
  open = false;
  initialized.resolve();
  expect(await starting).toMatchObject({ ok: false, code: "closed", delivery: "refused" });
  await Bun.sleep(20);
  expect(t.calls[0]!.inputs).toEqual([]);
  expect(t.records).toEqual([]);
  expect(t.adapter.activeRunId).toBeNull();
});

test("Claude records a gated follow-up only once the prompt is released, and not at all when refused", async () => {
  const initialized = Promise.withResolvers<void>();
  const t = claude(answers, initialized.promise);
  let open = true;
  const follow: StartRunInput = {
    run: "run_follow", trigger: "queue", delivery: "queue", canDispatch: () => open,
    message: { item: "itm_follow", text: "next", origin: "agent", from: "thr_parent" },
  };
  const starting = t.adapter.startRun(follow);
  await Bun.sleep(20);
  expect(t.records).toEqual([]);
  open = false;
  initialized.resolve();
  expect(await starting).toMatchObject({ ok: false, code: "closed" });
  expect(t.records).toEqual([]);
});

test("Claude reports a lost turn as unknown, and a receipted one as accepted without a native end", async () => {
  const lost = claude(async q => { await q.nextInput(); throw new Error("gone"); });
  expect(await lost.adapter.startRun(continued().input)).toMatchObject({ ok: false, delivery: "unknown" });
  expect(lost.nativeEnds).toEqual([]);

  // The stream ends without a result: an end the adapter writes itself.
  const silent = claude(async q => { await q.nextInput(); });
  expect(await silent.adapter.startRun(continued().input)).toMatchObject({ ok: false, delivery: "unknown" });
  expect(silent.nativeEnds).toEqual([]);

  const receipted = claude(async q => {
    await q.nextInput();
    q.emit(sdk.assistant("reply", [sdk.text("working")]));
    await Bun.sleep(5);
    throw new Error("gone");
  });
  const result = await receipted.adapter.startRun(continued().input);
  expect(result.delivery).toBe("accepted");
  expect(await done(result)).toMatchObject({ status: "failed" });
  expect(receipted.nativeEnds).toEqual([]);
});

/** The pinned SDK against a CLI that answers `initialize` late and logs every user message it reads. */
async function pinned(atBinding: () => void) {
  const dir = temp();
  const log = join(dir, "stdin.log");
  const path = join(dir, "claude");
  await Bun.write(path, `#!${process.execPath}
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
for await (const line of createInterface({ input: process.stdin })) {
  const m = JSON.parse(line);
  if (m.type === "control_request") {
    if (m.request.subtype === "initialize") await Bun.sleep(300);
    console.log(JSON.stringify({ type: "control_response", response: { subtype: "success", request_id: m.request_id, response: {
      hook_on_failure_supported: true, commands: [], output_style: "default", available_output_styles: ["default"], models: [], account: {},
    } } }));
  } else if (m.type === "user") {
    appendFileSync(${JSON.stringify(log)}, line + "\\n");
    console.log(JSON.stringify(${JSON.stringify(sdk.result())}));
  }
}`);
  chmodSync(path, 0o700);
  const seen = capture();
  const adapter = new ClaudeAdapter({
    thread: "thr_sdk", cwd: dir, executable: path, runtimeGen: "gen_sdk", resume: "sess_1",
    inspectTerminalResume: async () => false, sink: seen.sink,
  });
  cleanup.push(() => adapter.close());
  const c = continued({}, true, atBinding);
  return { adapter, c, ...seen, written: () => existsSync(log) ? readFileSync(log, "utf8") : "" };
}

test("with the pinned SDK, a dispatch closed while the SDK holds the prompt reaches no stdin", async () => {
  let open = true;
  const t = await pinned(() => { setTimeout(() => { open = false; }, 100); });
  const result = await t.adapter.startRun({ ...t.c.input, canDispatch: () => open });
  expect(result).toMatchObject({ ok: false, code: "closed", delivery: "refused" });
  expect(t.c.bound).toHaveLength(1);
  await Bun.sleep(400);
  expect(t.written()).toBe("");
  expect(t.records).toEqual([]);
}, 20_000);

test("with the pinned SDK, an open dispatch writes the prompt once, after the binding", async () => {
  const t = await pinned(() => {});
  const result = await t.adapter.startRun({ ...t.c.input, canDispatch: () => true });
  expect(result.delivery).toBe("accepted");
  expect(await done(result)).toMatchObject({ status: "completed", native: true });
  expect(t.written().trim().split("\n")).toHaveLength(1);
}, 20_000);

// The gate relies on the SDK writing a prompt it pulled in the same step once its `initialize` hold is gone. A change
// to this path needs the gate in `ClaudeAdapter.gatedInput` reviewed again.
test("the pinned SDK still writes a pulled prompt directly unless it holds prompts", () => {
  const entry = require.resolve("@anthropic-ai/claude-agent-sdk");
  expect(JSON.parse(readFileSync(join(entry, "../package.json"), "utf8")).version).toBe("0.3.332");
  expect(readFileSync(entry, "utf8")).toMatch(/if\(this\.promptHold===void 0\)await Promise\.resolve\(this\.writeStreamMessage\(\w\)\);else/);
});
