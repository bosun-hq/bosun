import { expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { computeBind, type BindInput } from "../bind.ts";
import { openDshAdapter } from "./adapter.ts";
import type { AdapterConfig, DeltaFrame, RecordBody } from "../types.ts";
import { MESSAGE_CONTENT, SESSION_UPDATES, TOOL_CONTENT } from "../acp/acp.ts";
import { ERROR_CODES, STOP_REASONS } from "./outcome.ts";

async function withPeer(run: (context: {
  start(text: string): ReturnType<Awaited<ReturnType<typeof openDshAdapter>>["startRun"]>;
  adapter: Awaited<ReturnType<typeof openDshAdapter>>;
  records: RecordBody[];
  frames: DeltaFrame[];
  logs: string[];
}) => Promise<void>, resume?: string, previousPending?: readonly RecordBody[], env?: Record<string, string>, taskMcp?: AdapterConfig["taskMcp"], developmentPorts = false) {
  const cwd = await mkdtemp(join(tmpdir(), "bosun-dsh-test-"));
  try {
    const binary = join(cwd, "fake-dsh.ts");
    const fixture = join(import.meta.dir, "fixture.ts");
    await writeFile(binary, `#!${process.execPath}\nObject.assign(globalThis, { expectedDshHome: ${JSON.stringify(env?.HOME)}, expectedTaskMcp: ${JSON.stringify(taskMcp?.http)} });\nawait import(${JSON.stringify(fixture)});\n`);
    await chmod(binary, 0o700);
    const records: RecordBody[] = [];
    const frames: DeltaFrame[] = [];
    const logs: string[] = [];
    const adapter = await openDshAdapter({
      thread: "thread", cwd, developmentPorts, runtimeGen: "generation", binary, activeAccount: async () => null, ...(resume ? { resume } : {}),
      ...(previousPending ? { previousPending } : {}),
      env: { DSH_TELEMETRY_DISABLED: "0", ...env },
      ...(taskMcp && { taskMcp }),
      sink: { record: record => records.push(record), frame: frame => frames.push(frame) },
      log: line => logs.push(line),
    });
    try {
      await run({ adapter, records, frames, logs, start: text => adapter.startRun({
        run: "run", trigger: "user", delivery: "new", message: { item: "user", text, origin: "user", from: "device" },
      }) });
    } finally {
      await adapter.close();
    }
  } finally {
    await rm(cwd, { force: true, recursive: true });
  }
}

async function until(condition: () => boolean) {
  for (let i = 0; i < 100; i++) {
    if (condition()) return;
    await Bun.sleep(10);
  }
  throw new Error("Timed out waiting for ACP record");
}

test("rechecks the profile after native preflight and preserves the refusal", () => withPeer(async ({ adapter, records }) => {
  const failure = { class: "permission_error", retryable: false, message: "Execution profile is no longer authorized" } as const;
  let authorized = true;
  const start = adapter.startRun({
    run: "run", trigger: "user", delivery: "new",
    message: { item: "user", text: "stream", origin: "user", from: "device" },
    profileFailure: () => authorized ? undefined : failure,
  });
  authorized = false;
  expect(await start).toEqual({ ok: false, code: "runtime_error", failure });
  expect(records).toEqual([]);
}));

test("resumes with session/resume and emits each output block as one segment", () => withPeer(async ({ adapter, start, records, frames }) => {
  expect(adapter.nativeThreadId).toBe("native-session");
  const run = await start("stream");
  if (!run.ok) throw new Error(run.code);
  expect((await run.done).status).toBe("completed");
  const messages = records.filter(record => record.kind === "assistant_message");
  expect(messages.map(record => record.data.text)).toEqual(["first\nline", "second"]);
  const thought = records.find(record => record.kind === "reasoning")!;
  expect(frames).toEqual([
    { kind: "delta", item: thought.item, part: "reasoning", idx: 0, text: "Thinking" },
    ...messages.map((record, index): DeltaFrame => ({
      kind: "delta", item: record.item, part: "text", idx: 0, text: ["first\nline", "second"][index]!,
    })),
  ]);
}, "native-session"));

test("records the latest valid context usage once and resets it between runs", () => withPeer(async ({ start, records }) => {
  for (const text of ["usage", "stream"]) {
    const run = await start(text);
    if (!run.ok) throw new Error(run.code);
    expect((await run.done).status).toBe("completed");
  }
  const usage = records.filter(record => record.kind === "usage");
  expect(usage).toHaveLength(1);
  expect(usage[0]?.data).toEqual({ model: null, input: 400, output: 17, cachedInput: 70, reasoning: 0, context: { used: 30, size: 1000 } });
}));

test("sends DSH task guidance once after new or resumed ACP MCP negotiation", async () => {
  const taskMcp = { call: async () => ({ content: [] }), http: {
    url: "http://127.0.0.1:1/mcp", headers: { Authorization: "fixture" },
  } };
  for (const resume of [undefined, "native-session"]) {
    for (const capability of ["supported", "unsupported"]) {
      await withPeer(async ({ start, records }) => {
        for (const text of ["stream", "next"]) {
          const run = await start(text);
          if (!run.ok) throw new Error(run.code);
          expect((await run.done).status).toBe("completed");
        }
        expect(records.filter(record => record.kind === "user_message").map(record => record.data.text))
          .toEqual(["stream", "next"]);
        expect(JSON.stringify(records)).not.toContain("Bosun orchestration v1");
      }, resume, undefined, { BOSUN_DSH_TEST_MCP: capability }, taskMcp);
    }
  }
});

test("invalidates a displayed approval when the live tool input changes", () => withPeer(async ({ adapter, start, records }) => {
  const run = await start("approval");
  if (!run.ok) throw new Error(run.code);
  const waiting = () => records.filter(record => record.kind === "approval_request" && record.status === "waiting");
  await until(() => waiting().length === 2);
  const [before, after] = waiting();
  const approve = (record: RecordBody, overrides: Partial<Parameters<typeof adapter.resolveApproval>[0]> = {}) => adapter.resolveApproval({
    request: String(record.data.request), bind: String(record.data.bind), by: "dev", decision: "approve_once", scope: "once", ...overrides,
  });
  expect(await approve(before!)).toEqual({ ok: false, code: "unknown_request" });
  expect(await approve(after!, { bind: "tampered" })).toEqual({ ok: false, code: "bind_mismatch" });
  const oldBind = computeBind({ ...(after!.data as unknown as BindInput), runtimeGen: "old" });
  expect(await approve(after!, { bind: oldBind })).toEqual({ ok: false, code: "bind_mismatch" });
  expect(await approve(after!, { decision: "approve_session" })).toEqual({ ok: false, code: "choice_not_offered" });
  expect(await approve(after!, { scope: "session" })).toEqual({ ok: false, code: "scope_not_offered" });
  expect(await approve(after!)).toEqual({ ok: true });
  expect((await run.done).status).toBe("completed");
}));

for (const force of [false, true]) {
  test(`writes interrupt notice before the terminal run (force=${force})`, () => withPeer(async ({ adapter, start, records }) => {
    const run = await start("cancel");
    if (!run.ok) throw new Error(run.code);
    expect(await adapter.interrupt({ run: "run", force })).toEqual({ ok: true });
    expect((await run.done).status).toBe("interrupted");
    expect(records.at(-2)?.data.code).toBe("interrupt_requested");
    expect(records.at(-1)?.status).toBe("interrupted");
  }));
}

test("refuses all unverified elicitation formats, including nested password schemas", () => withPeer(async ({ start, records }) => {
  for (const text of ["question", "secret"]) {
    const run = await start(text);
    if (!run.ok) throw new Error(run.code);
    expect((await run.done).status).toBe("completed");
    expect(records.at(-2)?.data.code).toBe("native_secret_unsupported");
  }
  expect(records.some(record => record.kind === "question")).toBe(false);
}));

test("commits text before approval and cancels the native request before the turn can stop", () => withPeer(async ({ adapter, start, records }) => {
  const run = await start("cancel approval");
  if (!run.ok) throw new Error(run.code);
  await until(() => records.some(record => record.kind === "approval_request"));
  expect(records.slice(-3).map(record => [record.kind, record.status])).toEqual([
    ["assistant_message", "completed"], ["reasoning", "completed"], ["approval_request", "waiting"],
  ]);
  expect(records.at(-1)?.data.choices).toEqual(["approve_once", "cancel"]);
  expect(records.find(record => record.kind === "run")?.data.steerSemantics).toBeUndefined();
  expect(await adapter.interrupt({ run: "run" })).toEqual({ ok: true });
  expect((await run.done).status).toBe("interrupted");
  expect(records.at(-2)).toMatchObject({ kind: "approval_request", status: "cancelled", data: { reason: "interrupted" } });
}));

test("closes waiting records from the previous generation on open", () => withPeer(async ({ records }) => {
  expect(records).toMatchObject([
    { item: "old-approval", status: "cancelled", data: { reason: "runtime_restarted" } },
    { item: "old-question", status: "cancelled", data: { reason: "runtime_restarted" } },
  ]);
}, undefined, [
  { item: "old-approval", kind: "approval_request", run: "old", ts: 0, status: "waiting", data: { runtimeGen: "old" } },
  { item: "old-question", kind: "question", run: "old", ts: 0, status: "waiting", data: { runtimeGen: "old" } },
]));

test("fails explicitly if the advertised resume endpoint rejects the session", async () => {
  await expect(withPeer(async () => {}, "missing")).rejects.toThrow("Native session not found");
});

test("treats a resume answered with resource not found as a missing native session", async () => {
  await expect(withPeer(async () => {}, "removed")).rejects.toThrow("Native session not found");
});

test("ends the run and closes the adapter on peer exit", () => withPeer(async ({ start }) => {
  const run = await start("exit");
  if (!run.ok) throw new Error(run.code);
  expect((await run.done).failure?.class).toBe("transport_error");
  expect(await start("stream")).toEqual({ ok: false, code: "closed" });
}));

test("maps provider 429 with the response's Retry-After and an unknown quota window", async () => {
  await withPeer(async ({ start, records }) => {
    const before = Date.now();
    const result = await start("429");
    if (!result.ok) throw new Error(result.code);
    const outcome = await result.done;
    expect(outcome).toMatchObject({ status: "failed", failure: {
      class: "usage_limit", window: { kind: "unknown" },
    } });
    const failure = outcome.failure!;
    if (failure.class !== "usage_limit") throw new Error(failure.class);
    expect(failure.resetAt !== null && failure.resetAt >= before + 60_000 && failure.resetAt <= Date.now() + 60_000).toBe(true);
    expect(records.find(r => r.kind === "run" && r.status === "failed")?.data.failure).toEqual(failure);
  });
});

test("launches the configured DSH store without injecting provider keys or rewriting settings", async () => {
  const home = await mkdtemp(join(tmpdir(), "bosun-dsh-home-"));
  try {
    const dshHome = join(home, ".dsh");
    await mkdir(dshHome);
    const config = join(dshHome, "settings.yaml");
    const settings = "fixture: true\n";
    await writeFile(config, settings);
    await withPeer(async ({ adapter }) => {
      expect(adapter.nativeThreadId).toBe("native-session");
    }, undefined, undefined, {
      HOME: home, DSH_HOME: dshHome,
      CUSTOM_GATEWAY_TOKEN: "fixture", DEEPSEEK_BASE_URL: "fixture", DEEPSEEK_SEARCH_BASE_URL: "fixture",
      DEEPSEEK_API_KEY: "fixture", DSH_AUTH_TOKEN: "fixture", OPENAI_API_KEY: "fixture",
      ANTHROPIC_API_KEY: "fixture", CLAUDE_CODE_SESSION_ID: "fixture", CODEX_THREAD_ID: "fixture",
      BOSUN_RELAY_TOKEN: "fixture", NODE_OPTIONS: "--no-warnings",
    });
    expect(await Bun.file(config).text()).toBe(settings);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test.skipIf(!["darwin", "linux"].includes(process.platform))("DSH registers only an opted-in live peer", async () => {
  await withPeer(async ({ adapter }) => {
    expect(adapter.portLaunch).toBeUndefined();
  });
  await withPeer(async ({ adapter }) => {
    expect(adapter.portLaunch).toMatchObject({ generation: "generation", start: expect.any(String) });
    await adapter.close();
    expect(adapter.portLaunch).toBeUndefined();
  }, undefined, undefined, undefined, undefined, true);
});

const sessionId = "native-session";
const chunk = (sessionUpdate: string, content: object) =>
  ({ method: "session/update", params: { sessionId, update: { sessionUpdate, content } } });
const script = (steps: { send?: (object | string)[]; await?: string[]; end?: object }) => "script:" + JSON.stringify(steps);
type Context = Parameters<Parameters<typeof withPeer>[0]>[0];

/** Runs one scripted turn and returns its outcome with the records and log lines it added. */
async function turn({ start, records, logs }: Context, steps: Parameters<typeof script>[0]) {
  const [recordsBefore, logsBefore] = [records.length, logs.length];
  const run = await start(script(steps));
  if (!run.ok) throw new Error(run.code);
  const outcome = await run.done;
  return { outcome, records: records.slice(recordsBefore), logs: logs.slice(logsBefore) };
}

const shown = (records: RecordBody[]) => records.filter(record => !["user_message", "run"].includes(record.kind));

test("skips malformed stdout lines without ending the session and logs only their size", () => withPeer(async context => {
  const { outcome, records, logs } = await turn(context, { send: [
    "plain log line with private text", '{"jsonrpc":"2.0","method":"session/upd', '{"jsonrpc":"1.0","method":"x"}', "[1,2]",
    chunk("agent_message_chunk", { type: "text", text: "after" }),
  ] });
  expect(outcome.status).toBe("completed");
  expect(shown(records).map(record => record.data.text)).toEqual(["after"]);
  expect(logs).toEqual([
    "dsh acp skipped_line reason=json bytes=32 count=1", "dsh acp skipped_line reason=json bytes=38 count=2",
    "dsh acp skipped_line reason=envelope bytes=5 count=4",
  ]);
  expect(logs.join("\n")).not.toContain("private");
  expect((await turn(context, {})).outcome.status).toBe("completed");
}));

test("logs a response whose id matches no request", () => withPeer(async context => {
  const { outcome, logs } = await turn(context, { send: [
    { id: 999, result: {} }, { id: "stray", error: { code: -32603, message: "private" } },
  ] });
  expect(outcome.status).toBe("completed");
  expect(logs).toEqual(["dsh acp unmatched_response id=999 count=1", "dsh acp unmatched_response id=string error=-32603 count=2"]);
}));

// One sample of every sessionUpdate kind of the pinned schema, and what Bosun writes for it.
const updateSamples: Record<keyof typeof SESSION_UPDATES, object> = {
  agent_message_chunk: { content: { type: "text", text: "Hello" } },
  agent_thought_chunk: { content: { type: "text", text: "Thinking" } },
  plan: { entries: [{ content: "Reproduce", priority: "high", status: "completed" }, { content: "Fix", priority: "low", status: "in_progress" }] },
  usage_update: { used: 10, size: 1000 },
  compaction_update: { compactionId: "c1", status: "completed" },
  tool_call: { toolCallId: "t1", title: "Read" },
  tool_call_update: { toolCallId: "t1", status: "completed" },
  user_message_chunk: { content: { type: "text", text: "script:" } },
  available_commands_update: { availableCommands: [] },
  session_info_update: { title: "Private title" },
  current_mode_update: { currentModeId: "code" },
  config_option_update: { configOptions: [] },
  plan_update: { plan: { type: "markdown", markdown: "private" } },
  plan_removed: { planId: "p1" },
  notice: { severity: "info", title: "private" },
  compaction_summary_chunk: { compactionId: "c1", content: { type: "text", text: "private" } },
  subagent_update: { sessionId: "child" },
  session_message: { messageId: "m1" },
  session_message_chunk: { messageId: "m1", content: { type: "text", text: "private" } },
};
const rendersAs: Partial<Record<keyof typeof SESSION_UPDATES, string>> = {
  agent_message_chunk: "assistant_message", agent_thought_chunk: "reasoning", plan: "plan", usage_update: "usage",
  compaction_update: "compaction",
};

test("handles every sessionUpdate kind as its tier says and traces an unhandled kind once per run", () => withPeer(async context => {
  expect(Object.keys(rendersAs).sort()).toEqual(Object.entries(SESSION_UPDATES)
    .filter(([, [tier]]) => tier === "rendered").map(([kind]) => kind).sort());
  for (const [kind, [tier]] of Object.entries(SESSION_UPDATES)) {
    const update = { method: "session/update", params: { sessionId, update: { sessionUpdate: kind, ...updateSamples[kind as keyof typeof SESSION_UPDATES] } } };
    for (let attempt = 0; attempt < 2; attempt++) {
      const { outcome, records, logs } = await turn(context, { send: [update, update] });
      expect([kind, outcome.status]).toEqual([kind, "completed"]);
      const kinds: string[] = [...new Set(shown(records).map(record => record.kind))];
      expect([kind, kinds]).toEqual([kind, tier === "rendered" ? [rendersAs[kind as keyof typeof SESSION_UPDATES]!] : []]);
      expect([kind, logs]).toEqual([kind, tier === "unhandled" ? [`dsh acp unhandled session_update ${kind} thread=thread run=run`] : []]);
    }
  }
  const future = { method: "session/update", params: { sessionId, update: { sessionUpdate: "future_kind", text: "private" } } };
  const { outcome, logs } = await turn(context, { send: [future, future] });
  expect(outcome.status).toBe("completed");
  expect(logs).toEqual(["dsh acp unhandled session_update future_kind (not in schema) thread=thread run=run"]);
}));

test("writes the plan as running and closes it with the run status", () => withPeer(async context => {
  const plan = { method: "session/update", params: { sessionId, update: { sessionUpdate: "plan", ...updateSamples.plan } } };
  const { records } = await turn(context, { send: [plan], end: { stopReason: "max_tokens" } });
  const plans = records.filter(record => record.kind === "plan");
  expect(plans.map(record => record.status)).toEqual(["running", "failed"]);
  expect(new Set(plans.map(record => record.item)).size).toBe(1);
  expect(plans[0]!.data).toEqual({ steps: [{ text: "Reproduce", status: "completed" }, { text: "Fix", status: "running" }] });
}));

test("traces a user message echo that differs from the prompt", () => withPeer(async context => {
  // The scripted prompt carries these texts JSON-escaped, so the quotes make them differ from it.
  const { logs } = await turn(context, { send: [
    chunk("user_message_chunk", { type: "text", text: '"other"' }), chunk("user_message_chunk", { type: "text", text: '"another"' }),
  ] });
  expect(logs).toEqual(["dsh acp unhandled user_echo_mismatch text thread=thread run=run"]);
}));

const contentSamples: Record<keyof typeof MESSAGE_CONTENT, object> = {
  text: { type: "text", text: "Hello" },
  resource_link: { type: "resource_link", name: "notes [draft]", uri: "file:///tmp/notes draft.md" },
  image: { type: "image", data: "AAAA", mimeType: "image/png" },
  audio: { type: "audio", data: "AAAA", mimeType: "audio/wav" },
  resource: { type: "resource", resource: { uri: "file:///private", text: "private" } },
};

test("renders or traces each message content type, once per run", () => withPeer(async context => {
  for (const [type, [tier]] of Object.entries(MESSAGE_CONTENT)) {
    const sample = contentSamples[type as keyof typeof MESSAGE_CONTENT];
    const { records, logs } = await turn(context, { send: [
      chunk("agent_message_chunk", sample), chunk("agent_message_chunk", sample), chunk("agent_thought_chunk", sample),
    ] });
    expect([type, shown(records).length]).toEqual([type, tier === "rendered" ? 3 : 0]);
    expect([type, logs]).toEqual([type, tier === "rendered" ? [] : [
      `dsh acp unhandled message_content ${type} thread=thread run=run`, `dsh acp unhandled thought_content ${type} thread=thread run=run`,
    ]]);
  }
  const { records } = await turn(context, { send: [chunk("agent_message_chunk", contentSamples.resource_link)] });
  expect(shown(records)[0]?.data.text).toBe("[notes \\[draft\\]](<file:///tmp/notes%20draft.md>)");
  const { logs } = await turn(context, { send: [chunk("agent_message_chunk", { type: "future", text: "private" })] });
  expect(logs).toEqual(["dsh acp unhandled message_content future (not in schema) thread=thread run=run"]);
}));

test("traces each tool content type once per run", () => withPeer(async context => {
  const content = [...Object.keys(TOOL_CONTENT), "future"].map(type => ({ type, text: "private", path: "/private" }));
  const call = { method: "session/update", params: { sessionId, update: { sessionUpdate: "tool_call", toolCallId: "t", title: "Edit", content } } };
  const { logs } = await turn(context, { send: [call, call] });
  expect(logs).toEqual([...Object.keys(TOOL_CONTENT).map(type => `dsh acp unhandled tool_content ${type} thread=thread run=run`),
    "dsh acp unhandled tool_content future (not in schema) thread=thread run=run"]);
}));

test("refuses file system, terminal and unknown requests with -32601 and logs their parameter keys only", () => withPeer(async context => {
  const { outcome, logs } = await turn(context, { send: [
    { id: "fs", method: "fs/read_text_file", params: { sessionId, path: "/private/file", line: 1, limit: 10 } },
    { id: "term", method: "terminal/create", params: { sessionId, command: "cat", args: ["/private/file"], env: [] } },
    { id: "ext", method: "_vendor/private", params: { token: "private" } },
    { id: "fs-again", method: "fs/read_text_file", params: { sessionId, path: "/private/other", line: 1, limit: 10 } },
    { method: "elicitation/complete", params: { elicitationId: "private" } },
  ], await: ["fs", "term", "ext", "fs-again"] });
  expect(outcome.status).toBe("completed");
  expect(logs).toEqual([
    "dsh acp unhandled request fs/read_text_file keys=limit,line,path,sessionId thread=thread run=run",
    "dsh acp unhandled request terminal/create keys=args,command,env,sessionId thread=thread run=run",
    "dsh acp unhandled request _vendor/private (not in schema) keys=token thread=thread run=run",
    "dsh acp unhandled notification elicitation/complete thread=thread run=run",
  ]);
}));

test("reports each stop reason of the table, and an unknown one as an unknown failure", () => withPeer(async context => {
  for (const [reason, [end]] of Object.entries(STOP_REASONS)) {
    const { outcome, records, logs } = await turn(context, { end: { stopReason: reason } });
    expect([reason, outcome]).toEqual([reason, { run: "run", ...end }]);
    expect([reason, records.at(-1)?.status]).toEqual([reason, end.status]);
    expect([reason, records.filter(record => record.kind === "error").length]).toEqual([reason, end.status === "failed" ? 1 : 0]);
    expect(logs).toEqual([]);
  }
  const { outcome, logs } = await turn(context, { end: { stopReason: "future_reason" } });
  expect(outcome).toEqual({ run: "run", status: "failed", failure: {
    class: "unknown", retryable: false, message: "DSH ended the turn for an unrecognized reason" } });
  expect(logs).toEqual(["dsh acp unhandled stop_reason future_reason thread=thread run=run"]);
}));

test("maps each ACP error code of the table before the HTTP status heuristics", () => withPeer(async context => {
  for (const [code, [entry]] of Object.entries(ERROR_CODES)) {
    const { outcome, logs } = await turn(context, { end: { error: { code: Number(code), message: "private" } } });
    expect([code, outcome]).toEqual([code, entry.kind === "cancelled" ? { run: "run", status: "cancelled" }
      : { run: "run", status: "failed", failure: entry.failure }]);
    expect(logs).toEqual([]);
  }
  const provider = await turn(context, { end: { error: { code: -32603, message: "private", data: { statusCode: 503 } } } });
  expect(provider.outcome.failure).toEqual({ class: "provider_error", retryable: true, message: "Provider unavailable" });
  const specific = await turn(context, { end: { error: { code: -32000, message: "private", data: { statusCode: 503 } } } });
  expect(specific.outcome.failure?.class).toBe("runtime_unavailable");
  const unknown = await turn(context, { end: { error: { code: -1, message: "private", data: { statusCode: 401 } } } });
  expect(unknown.outcome.failure).toEqual({ class: "permission_error", retryable: false, message: "Provider denied the request" });
  expect(unknown.logs).toEqual(["dsh acp unhandled error_code -1 thread=thread run=run"]);
}));

test("a missing provider key before acceptance is refused with a safe notice", () => withPeer(async ({ adapter, records }) => {
  const message = 'Internal error: turn failed: llm-deepseek: no API key for provider route "deepseek-official" (private)';
  const result = await adapter.startRun({
    run: "run", trigger: "user", delivery: "new", requireNativeReceipt: true,
    message: { item: "user", text: script({ end: { error: { code: -32603, message } } }), origin: "user", from: "device" },
  });
  expect(result).toMatchObject({ ok: false, delivery: "refused", failure: { class: "runtime_unavailable", retryable: false } });
  expect(records.filter(r => r.kind === "notice").map(r => r.data.code)).toEqual(["runtime_provider_key_missing"]);
  expect(JSON.stringify([records, result])).not.toContain("private");
}));

test.each([
  ["a receipt", { send: [chunk("agent_message_chunk", { type: "text", text: "a" })] }, "accepted"],
  ["a rejection before execution", { end: { error: { code: -32602, message: "bad params" } } }, "refused"],
  ["a generic missing-key message", { end: { error: { code: -32603, message: "no API key for provider route" } } }, "unknown"],
  ["an internal error", { end: { error: { code: -32603, message: "failed" } } }, "unknown"],
] as const)("reports the delivery of a receipt-required turn: %s", (_name, steps, delivery) => withPeer(async ({ adapter }) => {
  const result = await adapter.startRun({
    run: "run", trigger: "user", delivery: "new", requireNativeReceipt: true,
    message: { item: "user", text: script(steps as Parameters<typeof script>[0]), origin: "user", from: "device" },
  });
  expect(result.delivery).toBe(delivery);
  if (result.ok) await result.done;
}));
