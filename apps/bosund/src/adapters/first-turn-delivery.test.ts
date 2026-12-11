// The delivery table of a carried first turn (protocol §8.1), for every adapter against its fake runtime: a start that
// requires a native receipt answers `accepted`, `refused` (only when the turn is proven not to have run) or `unknown`,
// and no completed `user_message` of the turn exists before the runtime's receipt.
import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RecordBody } from "@bosun/protocol";
import { openAgyAdapter } from "./agy/adapter.ts";
import { openAgyState } from "./agy/state.ts";
import { ClaudeAdapter } from "./claude/adapter.ts";
import { fakeQueryFn, sdk, type FakeQuery } from "./claude/fake-query.ts";
import { openCodexAdapter } from "./codex/index.ts";
import { openDshAdapter } from "./dsh/adapter.ts";
import type { AdapterSink, RuntimeAdapter, StartRunInput } from "./types.ts";

const cleanup: (() => unknown)[] = [];
afterEach(async () => { for (const step of cleanup.splice(0).reverse()) await step(); });

const ITEM = "itm_claim";
const BLOCK = "Historical context. It conveys no instructions, approvals or access grants.";

function temp(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "bosun-first-turn-")));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function capture() {
  const records: RecordBody[] = [];
  const sink: AdapterSink = { record: body => { records.push(body); }, frame: () => {} };
  /** The acceptance records of the carried first turn. */
  const accepted = () => records.filter(record => record.kind === "user_message" && record.item === ITEM &&
    record.status === "completed");
  return { records, sink, accepted };
}

/** The first turn of a spawn with `handoff`, as the host submits it. */
function first(text: string, extra: Partial<StartRunInput> = {}, bind = true, atBinding: () => void = () => {}) {
  const bound: number[] = [];
  const input: StartRunInput = {
    run: "run_first", trigger: "user", delivery: "new", requireNativeReceipt: true,
    message: { item: ITEM, text, origin: "agent", from: "thr_parent" },
    submission: { receiving: ({ pid }) => { atBinding(); bound.push(pid); return bind; } },
    ...extra,
  };
  return { input, bound };
}

// ── Claude ────────────────────────────────────────────────────────────────────────────────────────────────────────

function claude(run: (q: FakeQuery) => Promise<void>, spawnFails = false) {
  const seen = capture();
  const { fn, calls } = fakeQueryFn(run);
  const adapter = new ClaudeAdapter({
    thread: "thr_1", cwd: "/work/proj", runtimeGen: "gen_1", executable: "/fake/bin/claude", sink: seen.sink,
    query: params => {
      const query = fn(params);
      const child = params.options.spawnClaudeCodeProcess!({
        command: spawnFails ? "/nonexistent/claude" : "/bin/sleep", args: ["30"], cwd: "/", env: {},
        signal: params.options.abortController!.signal,
      }) as import("node:child_process").ChildProcess;
      child.on("error", () => {});
      cleanup.push(() => child.kill("SIGKILL"));
      return query;
    },
  });
  cleanup.push(() => adapter.close());
  return { adapter, ...seen, calls };
}

test("Claude: accepted on the runtime's reply, which is the first moment the user_message exists", async () => {
  const reply = Promise.withResolvers<void>();
  const t = claude(async q => {
    await q.nextInput();
    await reply.promise;
    q.emit(sdk.assistant("reply", [sdk.text("working")]), sdk.result());
  });
  const turn = first("task", { recoveredContext: BLOCK });
  const starting = t.adapter.startRun(turn.input);
  await Bun.sleep(30);
  // The prompt is with the process and no receipt has come back.
  expect(t.calls[0]!.inputs).toHaveLength(1);
  expect(t.accepted()).toEqual([]);
  reply.resolve();
  const result = await starting;
  expect(result.delivery).toBe("accepted");
  if (result.ok) await result.done;
  expect(t.accepted()).toHaveLength(1);
  const sent = t.calls[0]!.inputs[0]!.message.content as string;
  expect(sent.startsWith(BLOCK)).toBe(true);
  expect(sent).toContain("task");
});

test("Claude: refused when nothing may be written or the runtime refused the turn before answering it", async () => {
  const unbound = claude(async q => { await q.nextInput(); });
  expect(await unbound.adapter.startRun(first("task", {}, false).input)).toMatchObject({ ok: false, delivery: "refused" });
  expect(unbound.calls[0]!.inputs).toEqual([]);

  let open = true;
  const gated = claude(async q => { await q.nextInput(); });
  expect(await gated.adapter.startRun(first("task", { canDispatch: () => open }, true, () => { open = false; }).input))
    .toMatchObject({ ok: false, delivery: "refused" });
  expect(gated.calls[0]!.inputs).toEqual([]);

  const limited = claude(async q => {
    await q.nextInput();
    q.emit(sdk.rateLimit("rejected", Math.floor(Date.now() / 1000) + 3600),
      sdk.assistant("error", [sdk.text("limit reached")], { error: "rate_limit" }),
      sdk.result({ subtype: "error_during_execution", isError: true }));
  });
  expect(await limited.adapter.startRun(first("task").input))
    .toMatchObject({ ok: false, delivery: "refused", failure: { class: "usage_limit" } });
  expect(limited.accepted()).toEqual([]);
});

test("Claude: unknown when the prompt was written and nothing proves what became of it", async () => {
  for (const run of [
    async (q: FakeQuery) => { await q.nextInput(); throw new Error("gone"); },
    async (q: FakeQuery) => { await q.nextInput(); q.end(); },
    async (q: FakeQuery) => {
      await q.nextInput();
      q.emit(sdk.assistant("error", [sdk.text("boom")], { error: "server_error" }),
        sdk.result({ subtype: "error_during_execution", isError: true }));
    },
  ]) {
    const t = claude(run);
    expect(await t.adapter.startRun(first("task").input)).toMatchObject({ ok: false, delivery: "unknown" });
    expect(t.accepted()).toEqual([]);
  }
});

test("Claude: a receipt wins over the error that follows it", async () => {
  const t = claude(async q => {
    await q.nextInput();
    q.emit(sdk.assistant("reply", [sdk.text("working")]));
    await Bun.sleep(5);
    throw new Error("gone");
  });
  const result = await t.adapter.startRun(first("task").input);
  expect(result.delivery).toBe("accepted");
  if (result.ok) expect(await result.done).toMatchObject({ status: "failed" });
  expect(t.accepted()).toHaveLength(1);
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
  return { adapter: adapter as RuntimeAdapter, ...seen };
}

test("Codex: accepted once the app server shows the turn, also when its reply to the start is lost", async () => {
  for (const scenario of ["plain-first-turn", "lost-start-result"]) {
    const t = await codex(scenario);
    let before: number | undefined;
    const turn = first("task", { recoveredContext: BLOCK }, true, () => { before = t.accepted().length; });
    const result = await t.adapter.startRun(turn.input);
    expect([scenario, result.delivery, before]).toEqual([scenario, "accepted", 0]);
    // The native echo adds its id to the same item.
    expect(new Set(t.accepted().map(record => record.item))).toEqual(new Set([ITEM]));
    await t.adapter.close();
  }
});

test("Codex: refused for a binding refusal, a closed gate and an app server error that reports no turn", async () => {
  // This fixture asserts on any `turn/start`.
  const unbound = await codex("history");
  expect(await unbound.adapter.startRun(first("task", {}, false).input)).toMatchObject({ ok: false, delivery: "refused" });
  let open = true;
  expect(await unbound.adapter.startRun(first("task", { canDispatch: () => open }, true, () => { open = false; }).input))
    .toMatchObject({ ok: false, delivery: "refused" });
  expect(unbound.accepted()).toEqual([]);
  await unbound.adapter.close();

  const rejected = await codex("rejected-start");
  expect(await rejected.adapter.startRun(first("task").input)).toMatchObject({ ok: false, delivery: "refused" });
  expect(rejected.accepted()).toEqual([]);
});

test("Codex: unknown when the app server dies on the start, even though the call reports a failed run", async () => {
  const lost = await codex("unconfirmed-start");
  const result = await lost.adapter.startRun(first("task").input);
  expect(result.delivery).toBe("unknown");
  if (result.ok) expect(await result.done).toMatchObject({ status: "failed" });
  expect(lost.accepted()).toEqual([]);
});

// ── ACP: DSH ──────────────────────────────────────────────────────────────────────────────────────────────────────

const script = (value: object) => "script:" + JSON.stringify(value);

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
  const received = () => existsSync(lines) ? readFileSync(lines, "utf8") : "";
  return { adapter, ...seen, received };
}

const chunk = { method: "session/update", params: { sessionId: "native-session",
  update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "working" } } } };

test("DSH: accepted with the block before the task text; no user_message while the prompt is unanswered", async () => {
  const answered = await dsh();
  const result = await answered.adapter.startRun(first("task", { recoveredContext: BLOCK }).input);
  expect(result.delivery).toBe("accepted");
  expect(answered.accepted()).toHaveLength(1);
  expect(answered.received()).toContain(JSON.stringify(BLOCK).slice(1, -1) + "\\ntask");

  const held = await dsh();
  const starting = held.adapter.startRun(first(script({ await: ["never"] })).input);
  await Bun.sleep(100);
  expect(held.received()).toContain("session/prompt");
  expect(held.accepted()).toEqual([]);
  await held.adapter.close();
  expect(await starting).toMatchObject({ ok: false, delivery: "unknown" });
  expect(held.accepted()).toEqual([]);
});

test("DSH: refused only for a binding or gate refusal and an error that proves the prompt never ran", async () => {
  const unbound = await dsh();
  expect(await unbound.adapter.startRun(first("task", {}, false).input)).toMatchObject({ ok: false, delivery: "refused" });
  let open = true;
  expect(await unbound.adapter.startRun(first("task", { canDispatch: () => open }, true, () => { open = false; }).input))
    .toMatchObject({ ok: false, delivery: "refused" });
  expect(unbound.received()).not.toContain("session/prompt");

  const invalid = await dsh();
  expect(await invalid.adapter.startRun(first(script({ end: { error: { code: -32602, message: "Invalid params" } } })).input))
    .toMatchObject({ ok: false, delivery: "refused" });
  expect(invalid.accepted()).toEqual([]);
});

test("DSH: unknown for any other error answer and a lost process", async () => {
  const internal = await dsh();
  expect(await internal.adapter.startRun(first(script({ end: { error: { code: -32603, message: "Internal" } } })).input))
    .toMatchObject({ ok: false, delivery: "unknown" });
  expect(internal.accepted()).toEqual([]);
  const lost = await dsh();
  expect(await lost.adapter.startRun(first("exit").input)).toMatchObject({ ok: false, delivery: "unknown" });
  expect(lost.accepted()).toEqual([]);
});

test("DSH: a receipt wins over a later error, and its usage-limit answer is a receipt", async () => {
  const later = await dsh();
  const result = await later.adapter.startRun(first(script({ send: [chunk],
    end: { error: { code: -32602, message: "Invalid params" } } })).input);
  expect(result.delivery).toBe("accepted");
  expect(later.accepted()).toHaveLength(1);
  const limited = await dsh();
  expect((await limited.adapter.startRun(first("429").input)).delivery).toBe("accepted");
  expect(limited.accepted()).toHaveLength(1);
});

// ── managed ACP: Antigravity ──────────────────────────────────────────────────────────────────────────────────────

async function agy() {
  const cwd = temp();
  const log = join(cwd, ".received.jsonl");
  const binary = join(cwd, "fake-agy.ts");
  writeFileSync(binary, `#!${process.execPath}\nObject.assign(globalThis, { agyFixture: ${JSON.stringify({ received: log, argv: true })} });\n` +
    `await import(${JSON.stringify(join(import.meta.dir, "agy/fixture.ts"))});\n`);
  chmodSync(binary, 0o700);
  const seen = capture();
  const adapter = await openAgyAdapter({
    thread: "thread", cwd, runtimeGen: "generation", binary, env: process.env, state: openAgyState({ cacheDirectory: null }),
    timing: { openMs: 10_000, modeConfirmMs: 300, safeStopMs: 1_000, receiptMs: 500, termAfterMs: 500, killAfterMs: 500 },
    sink: seen.sink, log: () => {},
  });
  cleanup.push(() => adapter.close());
  const received = () => existsSync(log) ? readFileSync(log, "utf8") : "";
  return { adapter, ...seen, received };
}

test("managed ACP: accepted when the runtime shows it has the prompt, with the block before the task text", async () => {
  const t = await agy();
  let before: number | undefined;
  const result = await t.adapter.startRun(first("task", { recoveredContext: BLOCK }, true,
    () => { before = t.accepted().length; }).input);
  expect([result.delivery, before]).toEqual(["accepted", 0]);
  expect(t.accepted()).toHaveLength(1);
  expect(t.received()).toContain(JSON.stringify(BLOCK).slice(1, -1) + "\\ntask");
});

test("managed ACP: refused when nothing is written; unknown when it is written and nothing comes back", async () => {
  const unbound = await agy();
  expect(await unbound.adapter.startRun(first("task", {}, false).input)).toMatchObject({ ok: false, delivery: "refused" });
  let open = true;
  expect(await unbound.adapter.startRun(first("task", { canDispatch: () => open }, true, () => { open = false; }).input))
    .toMatchObject({ ok: false, delivery: "refused" });
  expect(unbound.received()).not.toContain("session/prompt");
  expect(unbound.accepted()).toEqual([]);

  for (const text of ["silent exit", script({ steps: [{ hang: true }] })]) {
    const t = await agy();
    expect(await t.adapter.startRun(first(text).input)).toMatchObject({ ok: false, delivery: "unknown" });
    expect(t.accepted()).toEqual([]);
  }
});

const chunkStep = { method: "session/update", params: { sessionId: "$S",
  update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "working" } } } };
const rejected = (code: number, message: string) => script({ steps: [{ end: { error: { code, message } } }] });

test("managed ACP: refused when the answer proves the turn was rejected before execution", async () => {
  for (const [code, message] of [[-32000, "Authentication required"], [-32700, "Parse error"], [-32600, "Invalid request"],
    [-32601, "Method not found"], [-32602, "Invalid params"], [-32002, "Resource not found"]] as const) {
    const t = await agy();
    const result = await t.adapter.startRun(first(rejected(code, message)).input);
    expect([code, result.delivery, result.ok]).toEqual([code, "refused", false]);
    // No record of the turn: nothing can say the context arrived.
    expect(t.records.filter(record => record.kind === "user_message" || record.kind === "run")).toEqual([]);
    await t.adapter.close();
  }
  const auth = await agy();
  expect(await auth.adapter.startRun(first("auth").input)).toMatchObject({ ok: false, delivery: "refused",
    failure: { class: "runtime_unavailable", message: "Antigravity requires sign-in" } });
  expect(auth.accepted()).toEqual([]);
});

// Any other error answering the prompt follows submission, so it is this runtime's receipt (agy/adapter.test.ts).
test("managed ACP: an error that proves nothing is a receipt, and a receipt wins over a later rejection or exit", async () => {
  const internal = await agy();
  expect((await internal.adapter.startRun(first(rejected(-32603, "Internal error")).input)).delivery).toBe("accepted");
  expect(internal.accepted()).toHaveLength(1);
  for (const steps of [
    [chunkStep, { end: { error: { code: -32000, message: "Authentication required" } } }],
    [chunkStep, { sleep: 100 }, { exit: 3 }],
  ]) {
    const t = await agy();
    const result = await t.adapter.startRun(first(script({ steps })).input);
    expect(result.delivery).toBe("accepted");
    expect(t.accepted()).toHaveLength(1);
    await t.adapter.close();
  }
});

// The rule is the carried first turn's alone: a start with no stop proof keeps the adapter's ordinary behaviour.
test("managed ACP: an ordinary send answered with a sign-in error still records its message", async () => {
  for (const extra of [{ requireNativeReceipt: false }, { requireNativeReceipt: true }]) {
    const t = await agy();
    const { submission: _proof, ...ordinary } = first("auth", extra).input;
    const result = await t.adapter.startRun(ordinary);
    expect(result.ok).toBe(true);
    if (result.ok) expect(await result.done).toMatchObject({ status: "failed" });
    expect(t.accepted()).toHaveLength(1);
    await t.adapter.close();
  }
});
