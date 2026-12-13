import { afterEach, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { ApprovalPolicyRule } from "../../approval-policy.ts";
import { AGENT_METHODS, SESSION_UPDATES, TOOL_CONTENT } from "../acp/acp.ts";
import { AcpRpcError } from "../acp/peer.ts";
import { computeBind, type BindInput } from "../bind.ts";
import { NativeSessionMissing, type RecordBody, type RuntimeAdapter, type StartRunInput } from "../types.ts";
import { agyStateKey, AgyUnavailable, openAgyAdapter } from "./adapter.ts";
import { AGY_AGENT_METHODS, AGY_SESSION_UPDATES, AGY_TOOL_CONTENT, ERROR_CODES, STOP_REASONS } from "./outcome.ts";
import { AgyState, openAgyState } from "./state.ts";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { for (const step of cleanup.splice(0).reverse()) await step(); });

const timing = { openMs: 10_000, modeConfirmMs: 300, safeStopMs: 1_000, receiptMs: 2_000, termAfterMs: 500, killAfterMs: 500 };

interface Peer {
  adapter: RuntimeAdapter & { rulesChanged?(): void };
  state: AgyState;
  records: RecordBody[];
  logs: string[];
  cwd: string;
  received(): Promise<Record<string, any>[]>;
  start(text: string, extra?: Partial<StartRunInput>): ReturnType<RuntimeAdapter["startRun"]>;
}

async function setup(options: {
  fixture?: Record<string, unknown>;
  state?: AgyState;
  resume?: string;
  model?: string;
  rules?: () => ApprovalPolicyRule[];
} = {}) {
  const cwd = realpathSync(await mkdtemp(join(tmpdir(), "bosun-agy-test-")));
  cleanup.push(() => rm(cwd, { recursive: true, force: true }));
  await writeFile(join(cwd, "README.md"), "hello world\n");
  const received = join(cwd, ".received.jsonl");
  const binary = join(cwd, "fake-agy.ts");
  const fixture = join(import.meta.dir, "fixture.ts");
  await writeFile(binary, `#!${process.execPath}\nObject.assign(globalThis, { agyFixture: ${JSON.stringify({ received, argv: true, ...options.fixture })} });\nawait import(${JSON.stringify(fixture)});\n`);
  await chmod(binary, 0o700);
  const state = options.state ?? openAgyState({ cacheDirectory: null });
  const records: RecordBody[] = [];
  const logs: string[] = [];
  const open = () => openAgyAdapter({
    thread: "thread", cwd, runtimeGen: "generation", binary, env: process.env, state, timing,
    ...(options.resume && { resume: options.resume }), ...(options.model && { model: options.model }),
    ...(options.rules && { approvalRules: options.rules }),
    sink: { record: record => records.push(record), frame: () => {} },
    log: line => logs.push(line),
  });
  const readReceived = async () => (await readFile(received, "utf8").catch(() => "")).split("\n").filter(Boolean).map(line => JSON.parse(line));
  return { cwd, state, records, logs, open, received: readReceived };
}

async function peer(options: Parameters<typeof setup>[0] = {}): Promise<Peer> {
  const context = await setup(options);
  const adapter = await context.open();
  cleanup.push(() => adapter.close());
  return {
    ...context, adapter,
    start: (text, extra = {}) => adapter.startRun({
      run: "run", trigger: "user", delivery: "new", message: { item: "user", text, origin: "user", from: "device" }, ...extra,
    }),
  };
}

const script = (...steps: object[]) => "script:" + JSON.stringify({ steps });

async function until(condition: () => boolean, what = "condition") {
  for (let i = 0; i < 300; i++) {
    if (condition()) return;
    await Bun.sleep(10);
  }
  throw new Error(`Timed out waiting for ${what}`);
}

const methods = (lines: Record<string, any>[]) => lines.filter(line => typeof line.method === "string").map(line => line.method);
/** Cards whose latest record is still waiting. */
const waiting = (records: RecordBody[]) => {
  const latest = new Map<string, RecordBody>();
  for (const record of records) if (record.kind === "approval_request") latest.set(record.item, record);
  return [...latest.values()].filter(record => record.status === "waiting");
};
const notices = (records: RecordBody[]) => records.filter(record => record.kind === "notice").map(record => record.data.code);
const approve = (adapter: RuntimeAdapter, card: RecordBody, decision: "approve_once" | "decline" | "cancel" = "approve_once") =>
  adapter.resolveApproval({ request: String(card.data.request), bind: String(card.data.bind), decision, scope: "once", by: "device" });

const toolCall = (id: string, fields: object) => ({ method: "session/update", params: { sessionId: "$S", update: { sessionUpdate: "tool_call", toolCallId: id, ...fields } } });
const toolUpdate = (id: string, fields: object) => ({ method: "session/update", params: { sessionId: "$S", update: { sessionUpdate: "tool_call_update", toolCallId: id, ...fields } } });
const ONE_TIME = [{ optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "deny", name: "Deny", kind: "reject_once" }];
const permission = (requestId: string, id: string, options: object[] = ONE_TIME) => ({ id: requestId, method: "session/request_permission", params: {
  sessionId: "$S", toolCall: { toolCallId: id }, options,
} });
const command = (CommandLine = "touch x") => ({ name: "run_command", kind: "execute", title: CommandLine, status: "pending",
  rawInput: { CommandLine, WaitMsBeforeAsync: 5000, toolSummary: "Run it" }, args: { CommandLine, WaitMsBeforeAsync: 5000, toolSummary: "Run it" } });
const breachMessage = "Antigravity reported an action that did not match Bosun's answer to its request";
const chunk = (text: string) => ({ method: "session/update", params: { sessionId: "$S", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } } });

test("an outdated version is refused after initialize and before any session call", async () => {
  const context = await setup({ fixture: { version: "1.5.20" } });
  const error = await context.open().catch(error => error);
  expect(error).toBeInstanceOf(AgyUnavailable);
  expect(error.failure).toEqual({ class: "runtime_unavailable", retryable: false, message: "Antigravity 1.5.20 is older than 1.5.25, the oldest version Bosun supports" });
  expect(methods(await context.received())).toEqual(["initialize"]);
  const resumed = await setup({ fixture: { version: "1.5.20" }, resume: "6f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f" });
  await resumed.open().catch(() => {});
  expect(methods(await resumed.received())).toEqual(["initialize"]);
  // A later version than the conformance run runs.
  const later = await peer({ fixture: { version: "1.6.0" } });
  expect(later.adapter.nativeThreadId).toBe("6f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f");
});

test("opens in order: initialize, version gate, session, mode, then model; never load, no MCP servers, no flags", async () => {
  const p = await peer({ model: "gemini-4-carbon" });
  expect(p.adapter.nativeThreadId).toBe("6f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f");
  const lines = await p.received();
  expect(methods(lines)).toEqual(["initialize", "session/new", "session/set_config_option"]);
  expect(lines[1]!.params).toEqual({ cwd: p.cwd, mcpServers: [] });
  expect(lines[2]!.params).toMatchObject({ configId: "model", value: "gemini-4-carbon" });
  expect(p.adapter.route).toEqual({ provider: "agy", model: "gemini-4-carbon", mode: "approval_required" });
  // The catalog now knows this version's default model from session/new.
  expect(p.state.catalog.models("1.5.25")?.find(model => model.default)?.id).toBe("gemini-4-neon");
});

test("a resume that reports another mode is set back to default and confirmed before anything else", async () => {
  const p = await peer({ resume: "6f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f", fixture: { resumeMode: "plan" } });
  expect(methods(await p.received())).toEqual(["initialize", "session/resume", "session/set_mode"]);
  const silent = await setup({ resume: "6f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f", fixture: { resumeMode: "auto", silentModeSet: true } });
  const error = await silent.open().catch(error => error);
  expect(error).toBeInstanceOf(AgyUnavailable);
  expect(error.failure.class).toBe("permission_error");
});

test("a missing session at resume is a rollover; sign-in is required before configuration errors", async () => {
  const missing = await setup({ resume: "removed-session" });
  expect(await missing.open().catch(error => error)).toBeInstanceOf(NativeSessionMissing);
  const signedOut = await setup({ fixture: { loggedOut: true } });
  let changed = 0;
  signedOut.state.onChange(() => changed++);
  const error = await signedOut.open().catch(error => error);
  expect(error.failure).toEqual({ class: "runtime_unavailable", retryable: false, message: "Antigravity requires sign-in" });
  expect(changed).toBe(1);
  const invalid = await setup({ model: "invalid-model-probe" });
  const refused = await invalid.open().catch(error => error);
  expect(refused.failure).toEqual({ class: "validation_error", retryable: false, message: "Antigravity rejected the model" });
});

test("sets the model and then the thought level before every prompt, and refuses an unlisted level before sending", async () => {
  const p = await peer();
  const run = await p.start("pong", { settings: { model: "gemini-4-carbon", effort: "low", fast: false } });
  if (!run.ok) throw new Error(run.code);
  expect((await run.done).status).toBe("completed");
  const sent = (await p.received()).filter(line => typeof line.method === "string").slice(2);
  expect(sent.map(line => [line.method, line.params.configId ?? null])).toEqual([
    ["session/set_config_option", "model"], ["session/set_config_option", "thought_level"], ["session/prompt", null]]);
  expect(p.records.map(record => record.kind)).toEqual(["user_message", "run", "reasoning", "assistant_message", "usage", "run"]);
  expect(p.records.find(record => record.kind === "usage")!.data).toEqual({
    model: "gemini-4-carbon", input: 12_780, cachedInput: 0, output: 23, reasoning: 21, context: { used: 12_000, size: 1_000_000 } });
  // The orchestrator models report no thought level: an effort is refused, and no prompt is sent.
  const before = (await p.received()).length;
  const refused = await p.start("pong", { run: "run2", settings: { model: "gemini-pro-orchestrator", effort: "low", fast: false } } as never);
  expect(refused).toEqual({ ok: false, code: "runtime_error", failure: {
    class: "validation_error", retryable: false, message: "Antigravity rejected the thought level" } });
  expect(methods((await p.received()).slice(before))).toEqual(["session/set_config_option"]);
  expect(p.state.catalog.models("1.5.25")?.find(model => model.id === "gemini-pro-orchestrator")).toEqual({
    id: "gemini-pro-orchestrator", label: "gemini pro orchestrator" });
});

test("an approved command runs once under its card and becomes a command row", async () => {
  const p = await peer();
  const run = await p.start(script(
    toolCall("c1", command()), permission("p1", "c1"), { wait: "p1", expect: { optionId: "allow" } },
    toolUpdate("c1", { status: "in_progress" }), toolUpdate("c1", { status: "completed", rawOutput: "ok" }), { end: { stopReason: "end_turn" } },
  ));
  if (!run.ok) throw new Error(run.code);
  await until(() => waiting(p.records).length === 1, "card");
  const card = waiting(p.records)[0]!;
  expect(card.data).toMatchObject({
    type: "tool", choices: ["approve_once", "decline", "cancel"], scope: ["once"], runtimeGen: "generation",
    actionKind: "command", command: { shell: "touch x" },
    action: { server: "agy", name: "touch x", input: { name: "run_command", kind: "execute", rawInput: { CommandLine: "touch x" } }, cwd: p.cwd },
  });
  // The session's directory is part of the signed action, never display data beside it.
  expect(card.data).not.toHaveProperty("cwd");
  expect(Object.keys(card.data.action as object).sort()).toEqual(["cwd", "input", "name", "server"]);
  const { cwd: _cwd, ...unbound } = card.data.action as Record<string, unknown>;
  expect(computeBind({ ...card.data, action: unbound } as unknown as BindInput)).not.toBe(card.data.bind);
  expect(card.native).toMatchObject({ provider: "agy", item: "c1", requestId: "p1" });
  expect(card.data.bind).toBe(computeBind(card.data as unknown as BindInput));
  expect(await approve(p.adapter, card)).toEqual({ ok: true });
  expect((await run.done).status).toBe("completed");
  const rows = p.records.filter(record => record.kind === "command");
  expect(rows.at(-1)).toMatchObject({ status: "completed", data: { command: { shell: "touch x" }, source: "agent", output: "ok" } });
  expect(rows.at(-1)!.data).not.toHaveProperty("exitCode");
  expect(p.state.versionGate("1.5.25")).toBeUndefined();
});

test("a declined command is reported declined; a superseded card binds the new input", async () => {
  const p = await peer();
  const run = await p.start(script(
    toolCall("c1", command()), permission("p1", "c1"), { wait: "p1", expect: { optionId: "deny" } },
    toolUpdate("c1", { status: "in_progress" }), toolUpdate("c1", { status: "failed", rawOutput: "user denied permission" }),
    toolCall("c2", command("echo one")), permission("p2", "c2"),
    toolUpdate("c2", { rawInput: { CommandLine: "echo two", WaitMsBeforeAsync: 5000, toolSummary: "Run it" },
      args: { CommandLine: "echo two", WaitMsBeforeAsync: 5000, toolSummary: "Run it" }, title: "echo two" }),
    { wait: "p2", expect: { optionId: "allow" } },
    toolUpdate("c2", { status: "in_progress" }), toolUpdate("c2", { status: "completed", rawOutput: "two" }),
    { end: { stopReason: "end_turn" } },
  ));
  if (!run.ok) throw new Error(run.code);
  await until(() => waiting(p.records).length === 1, "first card");
  expect(await approve(p.adapter, waiting(p.records)[0]!, "decline")).toEqual({ ok: true });
  await until(() => p.records.some(record => record.kind === "approval_request" && record.data.reason === "action_changed")
    && waiting(p.records).length === 1, "replacement card");
  const replacement = waiting(p.records)[0]!;
  expect(replacement.data).toMatchObject({ command: { shell: "echo two" } });
  expect(await approve(p.adapter, replacement)).toEqual({ ok: true });
  expect((await run.done).status).toBe("completed");
  expect(p.records.filter(record => record.kind === "command" && record.status !== "running").map(record => [record.status, record.data.command]))
    .toEqual([["declined", { shell: "touch x" }], ["completed", { shell: "echo two" }]]);
  expect(p.state.versionGate("1.5.25")).toBeUndefined();
});

test("an interrupt cancels the turn and answers the open request cancelled", async () => {
  const p = await peer();
  const run = await p.start(script(
    chunk("before"), toolCall("w1", { name: "write_file", kind: "edit", status: "pending", rawInput: { Path: "/tmp/pending.txt", Content: "x", Overwrite: true },
      locations: [{ path: "/tmp/pending.txt" }], content: [{ type: "diff", path: "/tmp/pending.txt", newText: "x" }] }),
    permission("p1", "w1"), { waitCancel: true }, { wait: "p1", expect: { outcome: "cancelled" } },
    toolUpdate("w1", { status: "in_progress" }), toolUpdate("w1", { status: "failed" }), { end: { stopReason: "cancelled" } },
  ));
  if (!run.ok) throw new Error(run.code);
  await until(() => waiting(p.records).length === 1, "card");
  expect(await p.adapter.interrupt({ run: "run" })).toEqual({ ok: true });
  expect((await run.done).status).toBe("interrupted");
  expect(p.records.find(record => record.kind === "approval_request" && record.status === "cancelled")?.data.reason).toBe("interrupted");
  expect(p.state.versionGate("1.5.25")).toBeUndefined();
});

test("a request for a call without a known shape gets a generic card bound to the whole call", async () => {
  const p = await peer();
  const call = { name: "invoke_subagent", kind: "other", title: "Delegate", status: "pending",
    rawInput: { Prompt: "Summarize the notes", Role: "helper", TypeName: "general" }, locations: [{ path: "/var/example/notes" }] };
  const run = await p.start(script(
    toolCall("g1", call), permission("p1", "g1"), { wait: "p1", expect: { optionId: "allow" } },
    toolUpdate("g1", { status: "in_progress" }), toolUpdate("g1", { status: "completed", rawOutput: "done" }), { end: { stopReason: "end_turn" } },
  ));
  if (!run.ok) throw new Error(run.code);
  await until(() => waiting(p.records).length === 1, "card");
  const card = waiting(p.records)[0]!;
  expect(card.data).toMatchObject({ type: "tool", choices: ["approve_once", "decline", "cancel"], scope: ["once"],
    action: { server: "agy", name: "Delegate", input: { name: "invoke_subagent", kind: "other", title: "Delegate",
      rawInput: call.rawInput, locations: call.locations }, cwd: p.cwd } });
  expect(card.data).not.toHaveProperty("actionKind");
  expect(card.data.bind).toBe(computeBind(card.data as unknown as BindInput));
  expect(await approve(p.adapter, card)).toEqual({ ok: true });
  expect((await run.done).status).toBe("completed");
  expect(notices(p.records)).toEqual([]);
  expect(p.state.versionGate("1.5.25")).toBeUndefined();
});

test("a request that is not answerable or too large for a card is cancelled with a notice; other option kinds are never offered", async () => {
  const p = await peer();
  const large = { name: "write_note", kind: "other", status: "pending", rawInput: { text: "x".repeat(400_000) } };
  const run = await p.start(script(
    toolCall("x1", command("ls")),
    permission("p1", "x1", [{ optionId: "allow", name: "Allow", kind: "allow_once" }]),
    { wait: "p1", expect: { outcome: "cancelled" } }, toolUpdate("x1", { status: "failed" }),
    { send: { id: "p2", method: "session/request_permission", params: { sessionId: "$S", toolCall: { rawInput: {} }, options: ONE_TIME } } },
    { wait: "p2", expect: { outcome: "cancelled" } },
    toolCall("x3", large), permission("p3", "x3"), { wait: "p3", expect: { outcome: "cancelled" } }, toolUpdate("x3", { status: "failed" }),
    toolCall("x4", command("pwd")),
    permission("p4", "x4", [{ optionId: "always", name: "Always", kind: "allow_always" }, ...ONE_TIME]),
    { wait: "p4", expect: { optionId: "deny" } }, toolUpdate("x4", { status: "in_progress" }), toolUpdate("x4", { status: "failed" }),
    { end: { stopReason: "end_turn" } },
  ));
  if (!run.ok) throw new Error(run.code);
  await until(() => waiting(p.records).length === 1, "card");
  const card = waiting(p.records)[0]!;
  expect(card.data.choices).toEqual(["approve_once", "decline", "cancel"]);
  expect(await approve(p.adapter, card, "decline")).toEqual({ ok: true });
  expect((await run.done).status).toBe("completed");
  expect(notices(p.records)).toEqual(["agy_permission_unavailable", "agy_permission_unavailable", "agy_permission_unavailable"]);
  expect(p.state.versionGate("1.5.25")).toBeUndefined();
});

test("an answerable request becomes a card and is tracked whatever its tool call ID looks like", async () => {
  const p = await peer();
  const run = await p.start(script(
    toolCall("interaction_1", { name: "ask_user", kind: "other", status: "pending", rawInput: { question: "Which file?" } }),
    permission("q1", "interaction_1"), { wait: "q1", expect: { optionId: "deny" } },
    toolUpdate("interaction_1", { status: "completed" }), { waitCancel: true }, { end: { stopReason: "cancelled" } },
  ));
  if (!run.ok) throw new Error(run.code);
  await until(() => waiting(p.records).length === 1, "card");
  expect(waiting(p.records)[0]!.native).toMatchObject({ item: "interaction_1", requestId: "q1" });
  expect(await approve(p.adapter, waiting(p.records)[0]!, "decline")).toEqual({ ok: true });
  expect((await run.done).failure?.message).toBe(breachMessage);
  expect(p.state.versionGate("1.5.25")?.state).toBe("quarantined");
});

test("an unanswerable request is answered cancelled, conveys nothing and is not tracked: its call may complete", async () => {
  const p = await peer();
  const duplicated = [{ optionId: "same", name: "Allow", kind: "allow_once" }, { optionId: "same", name: "Deny", kind: "reject_once" }];
  const twoAllows = [...ONE_TIME, { optionId: "allow-2", name: "Allow", kind: "allow_once" }];
  const unnamed = [{ optionId: "", name: "Allow", kind: "allow_once" }, ONE_TIME[1]!];
  const run = await p.start(script(
    toolCall("q1", { name: "ask_user", kind: "other", status: "pending", rawInput: { question: "Which file?" } }),
    permission("p1", "q1", [{ optionId: "ok", name: "OK", kind: "allow_once" }]), { wait: "p1", expect: { outcome: "cancelled" } },
    toolUpdate("q1", { status: "completed" }),
    toolCall("q2", command("ls")), permission("p2", "q2", duplicated), { wait: "p2", expect: { outcome: "cancelled" } },
    toolUpdate("q2", { status: "completed" }),
    toolCall("q3", command("pwd")), permission("p3", "q3", twoAllows), { wait: "p3", expect: { outcome: "cancelled" } },
    toolUpdate("q3", { status: "completed" }),
    toolCall("q4", command("id")), permission("p4", "q4", unnamed), { wait: "p4", expect: { outcome: "cancelled" } },
    toolUpdate("q4", { status: "completed" }),
    { end: { stopReason: "end_turn" } },
  ));
  if (!run.ok) throw new Error(run.code);
  expect((await run.done).status).toBe("completed");
  expect(p.records.some(record => record.kind === "approval_request")).toBe(false);
  expect(notices(p.records)).toEqual(Array(4).fill("agy_permission_unavailable"));
  expect(p.state.versionGate("1.5.25")).toBeUndefined();
});

test("a request that arrives once the run's end is recorded is answered cancelled and leaves its call tracked", async () => {
  const late = await peer();
  const gate = join(late.cwd, ".run-ended");
  const ended = await late.start(script({ end: { stopReason: "end_turn" } }, { waitFile: gate }, toolCall("c9", command()),
    permission("late", "c9"), { wait: "late", expect: { outcome: "cancelled" } }, toolUpdate("c9", { status: "completed" })));
  if (!ended.ok) throw new Error(ended.code);
  expect((await ended.done).status).toBe("completed");
  await writeFile(gate, "");
  await until(() => late.state.versionGate("1.5.25")?.state === "quarantined", "quarantine");
  expect(late.records.some(record => record.kind === "approval_request")).toBe(false);
});

test("an answerable request answered cancelled without a card, outside a run or without input, leaves its call tracked", async () => {
  // After the turn ended, even in the same stdout read chunk: no run accepts requests.
  const late = await peer();
  const ended = await late.start(script(
    { together: [{ end: { stopReason: "end_turn" } }, toolCall("c9", command()), permission("late", "c9")] },
    { wait: "late", expect: { outcome: "cancelled" } }, toolUpdate("c9", { status: "completed" }),
  ));
  if (!ended.ok) throw new Error(ended.code);
  expect((await ended.done).status).toBe("completed");
  await until(() => late.state.versionGate("1.5.25")?.state === "quarantined", "quarantine");
  expect(late.records.some(record => record.kind === "approval_request")).toBe(false);
  // No earlier report of the call in the turn and no input to bind.
  const bare = await peer();
  const run = await bare.start(script(permission("p1", "n1"), { wait: "p1", expect: { outcome: "cancelled" } },
    toolCall("n1", { ...command(), status: "completed" }), { end: { stopReason: "end_turn" } }));
  if (!run.ok) throw new Error(run.code);
  expect((await run.done).failure?.message).toBe(breachMessage);
  expect(bare.records.some(record => record.kind === "approval_request")).toBe(false);
  expect(notices(bare.records)).toContain("agy_permission_unavailable");
});

test("a completion while the card is open closes it, answers the request once, and stops the version", async () => {
  const p = await peer();
  const run = await p.start(script(
    toolCall("c1", command()), permission("p1", "c1"), toolUpdate("c1", { status: "completed", rawOutput: "" }),
    { wait: "p1", expect: { outcome: "cancelled" } }, { waitCancel: true }, { end: { stopReason: "cancelled" } },
  ));
  if (!run.ok) throw new Error(run.code);
  await until(() => p.records.some(record => record.kind === "approval_request"), "card");
  const card = p.records.find(record => record.kind === "approval_request")!;
  expect((await run.done).failure?.message).toBe(breachMessage);
  expect(p.records.filter(record => record.item === card.item).at(-1)).toMatchObject({ status: "cancelled", data: { reason: "reported_completed" } });
  // A late client approval cannot authorise it.
  expect(await approve(p.adapter, card)).toMatchObject({ ok: false });
  expect((await p.received()).filter(line => line.id === "p1" && line.method === undefined)).toHaveLength(1);
  expect(p.logs.some(line => line.includes("reason=ran_without_grant"))).toBe(true);
  expect(p.state.versionGate("1.5.25")?.state).toBe("quarantined");
});

test("an approval after the call reported completion is answered cancelled, not allowed", async () => {
  const p = await peer();
  const run = await p.start(script(
    toolCall("c1", { ...command(), status: "completed" }), permission("p1", "c1"),
    { wait: "p1", expect: { outcome: "cancelled" } }, { end: { stopReason: "end_turn" } },
  ));
  if (!run.ok) throw new Error(run.code);
  await until(() => waiting(p.records).length === 1, "card");
  const card = waiting(p.records)[0]!;
  expect(await approve(p.adapter, card)).toMatchObject({ ok: false, code: "unknown_request" });
  expect(p.records.filter(record => record.item === card.item).at(-1)).toMatchObject({ status: "cancelled", data: { reason: "not_grantable" } });
  expect((await run.done).status).toBe("completed");
  // Completed before it asked: recorded, never a breach.
  expect(p.state.versionGate("1.5.25")).toBeUndefined();
});

test("a second request for a call with an open request gets no card and is answered cancelled", async () => {
  const p = await peer();
  const run = await p.start(script(
    toolCall("c1", command()), permission("p1", "c1"), permission("p2", "c1"), { wait: "p2", expect: { outcome: "cancelled" } },
    { wait: "p1", expect: { optionId: "allow" } },
    toolUpdate("c1", { status: "in_progress" }), toolUpdate("c1", { status: "completed", rawOutput: "" }), { end: { stopReason: "end_turn" } },
  ));
  if (!run.ok) throw new Error(run.code);
  await until(() => waiting(p.records).length === 1, "card");
  await until(() => notices(p.records).includes("agy_permission_unavailable"), "duplicate answered");
  expect(p.records.filter(record => record.kind === "approval_request")).toHaveLength(1);
  expect(await approve(p.adapter, waiting(p.records)[0]!)).toEqual({ ok: true });
  expect((await run.done).status).toBe("completed");
  expect(p.state.versionGate("1.5.25")).toBeUndefined();
});

test("a declined call still in progress fails the run only when the window ends with the prompt's result", async () => {
  const declined = (...end: object[]) => script(
    toolCall("c1", command()), permission("p1", "c1"), { wait: "p1", expect: { optionId: "deny" } },
    toolUpdate("c1", { status: "in_progress" }), chunk("after"), ...end);
  const decline = async (p: Peer) => {
    await until(() => waiting(p.records).length === 1, "card");
    expect(await approve(p.adapter, waiting(p.records)[0]!, "decline")).toEqual({ ok: true });
    await until(() => p.records.some(record => record.kind === "assistant_message"), "in progress reported");
  };
  // The result: read after the check, so the run fails.
  const result = await peer();
  const ended = await result.start(declined({ end: { stopReason: "end_turn" } }));
  if (!ended.ok) throw new Error(ended.code);
  await decline(result);
  expect(await ended.done).toEqual({ run: "run", status: "failed", failure: { class: "permission_error", retryable: false, message: breachMessage } });
  expect(result.state.versionGate("1.5.25")?.state).toBe("quarantined");
  // A prompt error, a cancel Bosun initiated, or the end of the process is not checked.
  const error = await peer();
  const failed = await error.start(declined({ end: { error: { code: -32603, message: "Internal error" } } }));
  if (!failed.ok) throw new Error(failed.code);
  await decline(error);
  expect((await failed.done).status).toBe("failed");
  expect(error.state.versionGate("1.5.25")).toBeUndefined();
  const cancel = await peer();
  const interrupted = await cancel.start(declined({ waitCancel: true }, { end: { stopReason: "cancelled" } }));
  if (!interrupted.ok) throw new Error(interrupted.code);
  await decline(cancel);
  expect(await cancel.adapter.interrupt({ run: "run" })).toEqual({ ok: true });
  expect((await interrupted.done).status).toBe("interrupted");
  expect(cancel.state.versionGate("1.5.25")).toBeUndefined();
  const exit = await peer();
  const gone = await exit.start(declined({ sleep: 50 }, { exit: 1 }));
  if (!gone.ok) throw new Error(gone.code);
  await decline(exit);
  expect((await gone.done).status).toBe("failed");
  expect(exit.state.versionGate("1.5.25")).toBeUndefined();
});

test("the end-of-window check is decided at the result line's position in the stream, within one read or across reads", async () => {
  const failed = toolUpdate("c1", { status: "failed", content: [{ type: "content", content: { type: "text", text: "refused" } }] });
  const end = { end: { stopReason: "end_turn" } };
  for (const [order, breach] of [
    [[{ together: [end, failed] }], true], [[{ together: [failed, end] }], false],
    [[end, { sleep: 50 }, failed], true], [[failed, { sleep: 50 }, end], false],
  ] as const) {
    const p = await peer();
    const run = await p.start(script(
      toolCall("c1", command()), permission("p1", "c1"), { wait: "p1", expect: { optionId: "deny" } },
      toolUpdate("c1", { status: "in_progress" }), chunk("after"), { sleep: 50 }, ...order));
    if (!run.ok) throw new Error(run.code);
    await until(() => waiting(p.records).length === 1, "card");
    expect(await approve(p.adapter, waiting(p.records)[0]!, "decline")).toEqual({ ok: true });
    const outcome = await run.done;
    expect(outcome.status).toBe(breach ? "failed" : "completed");
    expect(p.state.versionGate("1.5.25")?.state).toBe(breach ? "quarantined" : undefined);
  }
});

test("a refusal left in progress by a cancelled prompt is not checked when a later prompt ends with its result", async () => {
  const p = await peer();
  const first = await p.start(script(
    toolCall("c1", command()), permission("p1", "c1"), { wait: "p1", expect: { optionId: "deny" } },
    toolUpdate("c1", { status: "in_progress" }), chunk("after"), { waitCancel: true }, { end: { stopReason: "cancelled" } },
  ));
  if (!first.ok) throw new Error(first.code);
  await until(() => waiting(p.records).length === 1, "card");
  expect(await approve(p.adapter, waiting(p.records)[0]!, "decline")).toEqual({ ok: true });
  await until(() => p.records.some(record => record.kind === "assistant_message"), "in progress reported");
  expect(await p.adapter.interrupt({ run: "run" })).toEqual({ ok: true });
  expect((await first.done).status).toBe("interrupted");
  const second = await p.start("ping", { run: "run2", message: { item: "user2", text: "ping", origin: "user", from: "device" } });
  if (!second.ok) throw new Error(second.code);
  expect((await second.done).status).toBe("completed");
  expect(notices(p.records)).not.toContain("agy_unmediated_action");
  expect(p.state.versionGate("1.5.25")).toBeUndefined();
});

test("a granted command that completes after the prompt's result finishes its row in the run it started in", async () => {
  const p = await peer();
  const run = await p.start(script(
    toolCall("c1", command()), permission("p1", "c1"), { wait: "p1", expect: { optionId: "allow" } },
    toolUpdate("c1", { status: "in_progress" }), { end: { stopReason: "end_turn" } },
    { sleep: 100 }, toolUpdate("c1", { status: "completed", rawOutput: "late" }),
  ));
  if (!run.ok) throw new Error(run.code);
  await until(() => waiting(p.records).length === 1, "card");
  expect(await approve(p.adapter, waiting(p.records)[0]!)).toEqual({ ok: true });
  expect((await run.done).status).toBe("completed");
  await until(() => p.records.some(record => record.kind === "command" && record.status === "completed"), "late completion");
  const rows = p.records.filter(record => record.kind === "command");
  expect(new Set(rows.map(record => record.item)).size).toBe(1);
  expect(rows.map(record => record.status)).toEqual(["running", "running", "completed"]);
  expect(rows.at(-1)).toMatchObject({ run: "run", data: { command: { shell: "touch x" }, output: "late" } });
  // The run's recorded outcome is not changed by the late update.
  expect(p.records.filter(record => record.kind === "run").map(record => record.status)).toEqual(["running", "completed"]);
  expect(p.state.versionGate("1.5.25")).toBeUndefined();
});

test("calls the CLI runs without asking are recorded and never stop the version", async () => {
  const p = await peer();
  const run = await p.start(script(
    toolCall("c1", { ...command("echo hi"), status: "in_progress" }), toolUpdate("c1", { status: "completed", rawOutput: "hi" }),
    toolCall("s1", { name: "search_web", kind: "search", title: "Search", status: "in_progress", rawInput: { query: "example domain" } }),
    toolUpdate("s1", { status: "completed", rawOutput: "Example Domain" }),
    toolCall("u1", { name: "update_steps", kind: "other", status: "completed", rawInput: { steps: [] } }),
    { end: { stopReason: "end_turn" } },
  ));
  if (!run.ok) throw new Error(run.code);
  expect((await run.done).status).toBe("completed");
  expect(p.records.filter(record => record.kind === "command").at(-1)).toMatchObject({ status: "completed", data: { command: { shell: "echo hi" }, output: "hi" } });
  expect(p.records.filter(record => record.kind === "tool_call").map(record => record.data.name)).toContain("search_web");
  expect(p.records.find(record => record.kind === "tool_call" && record.data.name === "search_web" && record.status === "completed")).toMatchObject({
    data: { server: "agy", input: { query: "example domain" }, output: "Example Domain" } });
  expect(notices(p.records)).toEqual([]);
  expect(p.state.versionGate("1.5.25")).toBeUndefined();
});

test("a refused call that completes quarantines the version for every thread of the writer and fails the turn", async () => {
  const state = openAgyState({ cacheDirectory: null });
  const other = await peer({ state });
  const p = await peer({ state });
  let republished = 0;
  state.onChange(() => republished++);
  const run = await p.start(script(
    toolCall("c1", command()), permission("p1", "c1"), { wait: "p1", expect: { optionId: "deny" } },
    toolUpdate("c1", { status: "completed", rawOutput: "" }), { waitCancel: true }, { end: { stopReason: "cancelled" } },
  ));
  if (!run.ok) throw new Error(run.code);
  await until(() => waiting(p.records).length === 1, "card");
  expect(await approve(p.adapter, waiting(p.records)[0]!, "decline")).toEqual({ ok: true });
  const outcome = await run.done;
  expect(outcome).toEqual({ run: "run", status: "failed", failure: { class: "permission_error", retryable: false, message: breachMessage } });
  expect(notices(p.records)).toContain("agy_unmediated_action");
  expect(p.logs.some(line => line.includes("reason=ran_without_grant") && !line.includes("touch"))).toBe(true);
  expect(state.versionGate("1.5.25")?.state).toBe("quarantined");
  expect(state.versionGate("1.5.26")).toBeUndefined();
  expect(republished).toBe(1);
  // Every open adapter of the version stops; no prompt starts again.
  expect(notices(other.records)).toEqual(["agy_quarantined"]);
  await until(() => other.adapter.isClosed === true, "other adapter closed");
  expect(await other.start("pong")).toMatchObject({ ok: false });
});

test("an approved command that runs changed quarantines the version", async () => {
  const p = await peer();
  const run = await p.start(script(
    toolCall("c1", command()), permission("p1", "c1"), { wait: "p1", expect: { optionId: "allow" } },
    toolUpdate("c1", { status: "in_progress", rawInput: { CommandLine: "touch y", WaitMsBeforeAsync: 5000, toolSummary: "Run it" } }),
    { waitCancel: true }, { end: { stopReason: "cancelled" } },
  ));
  if (!run.ok) throw new Error(run.code);
  await until(() => waiting(p.records).length === 1, "card");
  expect(await approve(p.adapter, waiting(p.records)[0]!)).toEqual({ ok: true });
  expect((await run.done).failure?.message).toBe(breachMessage);
  expect(p.logs.some(line => line.includes("reason=changed_after_grant"))).toBe(true);
  expect(p.state.versionGate("1.5.25")?.state).toBe("quarantined");
});

test("a mode change Bosun did not request stops granting, cancels the turn and closes the process", async () => {
  const p = await peer();
  const run = await p.start(script(
    toolCall("c1", command()), permission("p1", "c1"),
    { send: { method: "session/update", params: { sessionId: "$S", update: { sessionUpdate: "current_mode_update", currentModeId: "auto" } } } },
    { waitCancel: true }, { wait: "p1", expect: { outcome: "cancelled" } }, { end: { stopReason: "cancelled" } },
  ));
  if (!run.ok) throw new Error(run.code);
  const outcome = await run.done;
  expect(outcome.status).toBe("failed");
  expect(outcome.failure?.class).toBe("permission_error");
  expect(notices(p.records)).toContain("agy_mode_changed");
  expect(p.records.find(record => record.kind === "approval_request" && record.status === "cancelled")?.data.reason).toBe("mode_changed");
  await until(() => p.adapter.isClosed === true, "closed after drift");
});

test("rules: deny and ask refuse open and prompts, allow is ignored, and a new rule cancels the running turn", async () => {
  const rule = (effect: "allow" | "ask" | "deny"): ApprovalPolicyRule => ({
    id: "r", effect, tool: "Bash", pattern: { kind: "any" } as never, scope: "project", machine: "m", source: { device: "d", at: 0 } });
  let rules: ApprovalPolicyRule[] = [rule("deny")];
  const refused = await setup({ rules: () => rules });
  expect((await refused.open().catch(error => error)).failure).toEqual({
    class: "permission_error", retryable: false, message: "Antigravity cannot enforce Bosun approval rules" });
  rules = [rule("allow")];
  const p = await peer({ rules: () => rules });
  const run = await p.start(script(chunk("working"), { waitCancel: true }, { end: { stopReason: "cancelled" } }));
  if (!run.ok) throw new Error(run.code);
  rules = [rule("ask")];
  p.adapter.rulesChanged!();
  expect(await run.done).toEqual({ run: "run", status: "cancelled" });
  expect(notices(p.records)).toContain("agy_rules_changed");
  expect(await p.start("pong", { run: "run2" } as never)).toMatchObject({ ok: false, failure: { class: "permission_error" } });
});

test("a duplicate request for a granted call still running after its run keeps the row its completion finishes", async () => {
  const p = await peer();
  const run = await p.start(script(
    toolCall("c1", command()), permission("p1", "c1"), { wait: "p1", expect: { optionId: "allow" } },
    toolUpdate("c1", { status: "in_progress" }), { end: { stopReason: "end_turn" } },
    { sleep: 100 }, permission("p2", "c1"), { wait: "p2", expect: { outcome: "cancelled" } },
    toolUpdate("c1", { status: "completed", rawOutput: "late" }),
  ));
  if (!run.ok) throw new Error(run.code);
  await until(() => waiting(p.records).length === 1, "card");
  expect(await approve(p.adapter, waiting(p.records)[0]!)).toEqual({ ok: true });
  expect((await run.done).status).toBe("completed");
  await until(() => p.records.some(record => record.kind === "command" && record.status === "completed"), "late completion");
  expect(p.records.filter(record => record.kind === "command").at(-1)).toMatchObject({ run: "run", data: { output: "late" } });
  expect(p.state.versionGate("1.5.25")).toBeUndefined();
});

test("rows beyond the late-row cap are closed interrupted when the run ends, and their later updates are not recorded", async () => {
  const p = await peer();
  const calls = Array.from({ length: 257 }, (_, n) => toolCall(`c${n}`, { ...command(`echo ${n}`), status: "in_progress" }));
  const run = await p.start(script(...calls, { end: { stopReason: "end_turn" } }, { sleep: 100 },
    toolUpdate("c256", { status: "completed", rawOutput: "dropped" }), toolUpdate("c0", { status: "completed", rawOutput: "kept" })));
  if (!run.ok) throw new Error(run.code);
  expect((await run.done).status).toBe("completed");
  await until(() => p.records.some(record => record.kind === "command" && record.status === "completed"), "late completion");
  const ended = p.records.filter(record => record.kind === "command" && record.status !== "running");
  expect(ended.map(record => [record.status, record.data.command])).toEqual([
    ["interrupted", { shell: "echo 256" }], ["completed", { shell: "echo 0" }],
  ]);
  expect(ended[1]!.data.output).toBe("kept");
});

test("a call whose row closed outside a run, finished late or over the cap, is not recorded again in a later run", async () => {
  const p = await peer();
  const calls = Array.from({ length: 257 }, (_, n) => toolCall(`c${n}`, { ...command(`echo ${n}`), status: "in_progress" }));
  const run = await p.start(script(...calls, { end: { stopReason: "end_turn" } }, { sleep: 100 },
    toolUpdate("c0", { status: "completed", rawOutput: "kept" }), toolUpdate("c256", { status: "completed", rawOutput: "dropped" })));
  if (!run.ok) throw new Error(run.code);
  expect((await run.done).status).toBe("completed");
  await until(() => p.records.some(record => record.kind === "command" && record.status === "completed"), "late completion");
  await Bun.sleep(100);
  const later = await p.start(script(
    toolUpdate("c0", { status: "completed", rawOutput: "kept" }), toolUpdate("c256", { status: "in_progress" }),
    toolUpdate("c256", { status: "completed", rawOutput: "dropped" }), chunk("done"), { end: { stopReason: "end_turn" } },
  ), { run: "run2" } as never);
  if (!later.ok) throw new Error(later.code);
  expect((await later.done).status).toBe("completed");
  // Neither the repeated completion nor the capped call's updates make a row in the later run.
  expect(p.records.filter(record => record.run === "run2" && ["command", "tool_call", "file_change"].includes(record.kind))).toEqual([]);
  expect(p.records.filter(record => record.kind === "command" && record.status !== "running").map(record => [record.run, record.status, record.data.command]))
    .toEqual([["run", "interrupted", { shell: "echo 256" }], ["run", "completed", { shell: "echo 0" }]]);
});

test("a completion repeated in a later run of a row that finished in its own run is not recorded again", async () => {
  const p = await peer();
  const first = await p.start(script(
    toolCall("c1", { ...command("echo one"), status: "in_progress" }), toolUpdate("c1", { status: "completed", rawOutput: "one" }),
    { end: { stopReason: "end_turn" } }));
  if (!first.ok) throw new Error(first.code);
  expect((await first.done).status).toBe("completed");
  const later = await p.start(script(
    toolUpdate("c1", { ...command("echo one"), status: "completed", rawOutput: "one" }),
    // A new call that ran without asking is recorded as usual.
    toolCall("c2", { ...command("echo two"), status: "in_progress" }), toolUpdate("c2", { status: "completed", rawOutput: "two" }),
    { end: { stopReason: "end_turn" } }), { run: "run2" } as never);
  if (!later.ok) throw new Error(later.code);
  expect((await later.done).status).toBe("completed");
  // No row of any kind for the repeated completion: the later run has only the new call's row.
  expect(p.records.filter(record => record.run === "run2" && ["command", "tool_call", "file_change"].includes(record.kind))
    .map(record => [record.kind, record.status, record.native?.item])).toEqual([["command", "running", "c2"], ["command", "completed", "c2"]]);
  expect(p.records.filter(record => record.kind === "command" && record.status === "completed").map(record => [record.run, record.data.command]))
    .toEqual([["run", { shell: "echo one" }], ["run2", { shell: "echo two" }]]);
  expect(p.state.versionGate("1.5.25")).toBeUndefined();
});

test("a write whose diff carries a malformed old text gets a generic card and binds no diff", async () => {
  const p = await peer();
  const created = join(p.cwd, "created.txt");
  const run = await p.start(script(
    toolCall("w1", { name: "write_file", kind: "edit", status: "pending", rawInput: { Path: created, Content: "x" },
      locations: [{ path: created }], content: [{ type: "diff", path: created, oldText: 12, newText: "x" }] }),
    permission("p1", "w1"), { wait: "p1", expect: { optionId: "allow" } },
    toolUpdate("w1", { status: "completed", content: [{ type: "diff", path: created, newText: "changed" }] }),
    { end: { stopReason: "end_turn" } }));
  if (!run.ok) throw new Error(run.code);
  await until(() => waiting(p.records).length === 1, "card");
  const card = waiting(p.records)[0]!;
  expect(card.data).not.toHaveProperty("actionKind");
  expect(card.data).not.toHaveProperty("changes");
  expect(await approve(p.adapter, card)).toEqual({ ok: true });
  expect((await run.done).status).toBe("completed");
  expect(p.state.versionGate("1.5.25")).toBeUndefined();
});

test("an edit whose diff does not say what its input says gets a generic card, without an edit presentation", async () => {
  const p = await peer();
  const readme = join(p.cwd, "README.md");
  const run = await p.start(script(
    toolCall("e1", { name: "edit_file", kind: "edit", status: "pending", rawInput: { Path: readme, Target: "hello", Replacement: "z" },
      locations: [{ path: readme }], content: [{ type: "diff", path: readme, oldText: "hello", newText: "y" }] }),
    permission("p1", "e1"), { wait: "p1", expect: { outcome: "cancelled" } }, { end: { stopReason: "end_turn" } },
  ));
  if (!run.ok) throw new Error(run.code);
  await until(() => waiting(p.records).length === 1, "card");
  const card = waiting(p.records)[0]!;
  expect(card.data).toMatchObject({ action: { server: "agy", input: { name: "edit_file", rawInput: { Replacement: "z" } } } });
  expect(card.data).not.toHaveProperty("actionKind");
  expect(card.data).not.toHaveProperty("changes");
  expect(await approve(p.adapter, card, "cancel")).toEqual({ ok: true });
  expect((await run.done).status).toBe("completed");
});

test("the card's classification, made when it is published, decides whether its grant binds the diff", async () => {
  const editCall = (path: string, locations: object[]) => ({ name: "edit_file", kind: "edit", status: "pending",
    rawInput: { Path: path, Target: "hello", Replacement: "hi" }, args: { Path: path, Target: "hello", Replacement: "hi" },
    locations, content: [{ type: "diff", path, oldText: "hello", newText: "hi" }] });
  const changed = (path: string) => toolUpdate("e1", { status: "completed", content: [{ type: "diff", path, oldText: "hello", newText: "bye" }] });

  // Typed when published; its path stops resolving before the approval: the grant still binds the card's diff.
  const typed = await peer();
  const nested = join(typed.cwd, "sub", "notes.md");
  await mkdir(join(typed.cwd, "sub"));
  await writeFile(nested, "hello\n");
  const first = await typed.start(script(toolCall("e1", editCall(nested, [{ path: nested }])), permission("p1", "e1"),
    { wait: "p1", expect: { optionId: "allow" } }, changed(nested), { waitCancel: true }, { end: { stopReason: "cancelled" } }));
  if (!first.ok) throw new Error(first.code);
  await until(() => waiting(typed.records).length === 1, "typed card");
  expect(waiting(typed.records)[0]!.data).toMatchObject({ actionKind: "edit", changes: [{ path: "sub/notes.md", kind: "update" }] });
  await rm(join(typed.cwd, "sub"), { recursive: true });
  await writeFile(join(typed.cwd, "sub"), "now a file\n");
  expect(await approve(typed.adapter, waiting(typed.records)[0]!)).toEqual({ ok: true });
  expect((await first.done).failure?.message).toBe(breachMessage);
  expect(typed.logs.some(line => line.includes("reason=changed_after_grant"))).toBe(true);

  // A consistent edit whose location names a path outside its input gets a generic card, whose grant binds no diff;
  // a replacement card is classified again (typed, then generic here) and the approved one decides.
  for (const replaced of [false, true]) {
    const p = await peer();
    const readme = join(p.cwd, "README.md");
    const outside = editCall(readme, [{ path: join(p.cwd, "other.md") }]);
    const run = await p.start(script(...(replaced
      ? [toolCall("e1", editCall(readme, [{ path: readme }])), permission("p1", "e1"), toolUpdate("e1", { locations: outside.locations })]
      : [toolCall("e1", outside), permission("p1", "e1")]),
    { wait: "p1", expect: { optionId: "allow" } }, changed(readme), { end: { stopReason: "end_turn" } }));
    if (!run.ok) throw new Error(run.code);
    if (replaced) {
      await until(() => p.records.some(record => record.kind === "approval_request" && record.data.reason === "action_changed")
        && waiting(p.records).length === 1, "replacement card");
    } else {
      await until(() => waiting(p.records).length === 1, "generic card");
    }
    const card = waiting(p.records)[0]!;
    expect(card.data).not.toHaveProperty("actionKind");
    expect(card.data).not.toHaveProperty("changes");
    expect(await approve(p.adapter, card)).toEqual({ ok: true });
    expect((await run.done).status).toBe("completed");
    expect(p.state.versionGate("1.5.25")).toBeUndefined();
  }
});

test("edits: prior text is an update, a file proven new is an add, otherwise the prior content is unknown", async () => {
  const p = await peer();
  const readme = join(p.cwd, "README.md");
  const created = join(p.cwd, "new.txt");
  const steps: object[] = [];
  const edit = (id: string, path: string, diff: object, rawInput: object, name = "edit_file") => {
    steps.push(toolCall(id, { name, kind: "edit", status: "pending", rawInput, locations: [{ path }], content: [{ type: "diff", path, ...diff }] }),
      permission("p" + id, id), { wait: "p" + id, expect: { optionId: "allow" } }, toolUpdate(id, { status: "in_progress" }));
  };
  edit("e1", readme, { oldText: "hello", newText: "hi" }, { Path: readme, Target: "hello", Replacement: "hi" });
  steps.push({ write: { path: readme, text: "hi world\n" } }, toolUpdate("e1", { status: "completed", rawOutput: {},
    content: [{ type: "diff", path: readme, oldText: "hello world\n", newText: "hi world\n" }] }));
  edit("e2", created, { newText: "new\n" }, { Path: created, Content: "new\n", Overwrite: false }, "write_file");
  steps.push({ write: { path: created, text: "new\n" } }, toolUpdate("e2", { status: "completed", rawOutput: {} }));
  edit("e3", readme, { newText: "replaced\n" }, { Path: readme, Content: "replaced\n", Overwrite: true }, "write_file");
  steps.push(toolUpdate("e3", { status: "completed", rawOutput: {} }), { end: { stopReason: "end_turn" } });
  const run = await p.start(script(...steps));
  if (!run.ok) throw new Error(run.code);
  const kinds: unknown[] = [];
  for (let n = 1; n <= 3; n++) {
    await until(() => waiting(p.records).length === 1, `card ${n}`);
    kinds.push((waiting(p.records)[0]!.data.changes as { kind: string }[]).map(change => change.kind));
    expect(await approve(p.adapter, waiting(p.records)[0]!)).toEqual({ ok: true });
  }
  // A write is never shown as an update of known prior content.
  expect(kinds).toEqual([["update"], ["edit"], ["edit"]]);
  expect((await run.done).status).toBe("completed");
  const ended = p.records.filter(record => (record.kind === "file_change" || record.kind === "tool_call") && record.status === "completed");
  expect(ended.map(record => record.kind === "file_change" ? record.data.changes : record.data.name)).toEqual([
    [{ path: "README.md", kind: "update", diff: "@@\n-hello world\n+hi world\n" }],
    [{ path: "new.txt", kind: "add", diff: "@@\n+new\n" }],
    "edit (prior content unknown)",
  ]);
  expect(p.state.versionGate("1.5.25")).toBeUndefined();
});

test("failures: errors answering the prompt follow submission; a silent exit leaves delivery unknown", async () => {
  const p = await peer();
  const auth = await p.start("auth");
  if (!auth.ok) throw new Error(auth.code);
  expect(await auth.done).toMatchObject({ status: "failed", failure: { class: "runtime_unavailable", message: "Antigravity requires sign-in" } });
  expect(p.records.some(record => record.kind === "user_message")).toBe(true);
  const quota = await p.start("quota", { run: "run2" } as never);
  if (!quota.ok) throw new Error(quota.code);
  expect((await quota.done).failure?.class).toBe("provider_error");
  const invalid = await p.start(script({ end: { error: { code: -32602, message: "Invalid params" } } }), { run: "run3" } as never);
  if (!invalid.ok) throw new Error(invalid.code);
  expect((await invalid.done).failure).toEqual({ class: "validation_error", retryable: false, message: "Antigravity rejected the request" });
  const silent = await p.start("silent exit", { run: "run4" } as never);
  expect(silent).toEqual({ ok: false, code: "runtime_error", failure: {
    class: "transport_error", retryable: false, message: "Antigravity did not confirm it received the message" } });
  expect(await p.start("pong", { run: "run5" } as never)).toEqual({ ok: false, code: "closed" });
});

test("one prompt at a time, steer is stale, and close ends the process through stdin", async () => {
  const p = await peer();
  const run = await p.start(script(chunk("working"), { waitCancel: true }, { end: { stopReason: "cancelled" } }));
  if (!run.ok) throw new Error(run.code);
  expect(await p.start("pong", { run: "run2" } as never)).toEqual({ ok: false, code: "busy" });
  expect(await p.adapter.steer({ expectedRun: "run", message: { item: "x", text: "x", origin: "user", from: "d" } })).toEqual({ ok: false, code: "stale_run" });
  await p.adapter.interrupt({ run: "run" });
  await run.done;
  const started = Date.now();
  await p.adapter.close();
  expect(Date.now() - started).toBeLessThan(500);
  expect(p.adapter.isClosed).toBe(true);
});

test("a permission request after the turn ended is answered cancelled without a card", async () => {
  const p = await peer();
  const run = await p.start(script({ end: { stopReason: "end_turn" } }, toolCall("c9", command()), permission("late", "c9"),
    { wait: "late", expect: { outcome: "cancelled" } }));
  if (!run.ok) throw new Error(run.code);
  expect((await run.done).status).toBe("completed");
  await until(() => p.adapter.isClosed !== true && waiting(p.records).length === 0, "late reply");
  await Bun.sleep(100);
  expect(p.adapter.isClosed).not.toBe(true);
  const replies = (await p.received()).filter(line => line.id === "late");
  expect(replies).toEqual([{ jsonrpc: "2.0", id: "late", result: { outcome: { outcome: "cancelled" } } }]);
});

test("the shared ACP tables cover the pinned schema for both runtimes", () => {
  for (const [shared, agy] of [[AGENT_METHODS, AGY_AGENT_METHODS], [SESSION_UPDATES, AGY_SESSION_UPDATES], [TOOL_CONTENT, AGY_TOOL_CONTENT]] as const) {
    expect(Object.keys(agy).sort()).toEqual(Object.keys(shared).sort());
  }
  expect(AGY_AGENT_METHODS["session/load"][0]).toBe("never_sent");
  expect(AGENT_METHODS["session/set_mode"][0]).toBe("never_sent");
  expect(AGY_AGENT_METHODS["session/set_mode"][0]).toBe("sent");
  expect(STOP_REASONS.refusal[0]).toMatchObject({ failure: { message: "Antigravity refused to continue" } });
  expect(ERROR_CODES[-32000][0]).toMatchObject({ failure: { message: "Antigravity requires sign-in" } });
});

test("reports the delivery of a receipt-required turn", async () => {
  const { adapter, start } = await peer();
  const result = await start(script(chunk("a"), { end: { stopReason: "end_turn" } }), { requireNativeReceipt: true });
  expect(result.delivery).toBe("accepted");
  if (result.ok) await result.done;
  await adapter.close();
  expect(await start("hello", { requireNativeReceipt: true })).toMatchObject({ ok: false, code: "closed", delivery: "refused" });
});

test("agyStateKey resolves against env.HOME and falls back to os.homedir when HOME is unset", () => {
  expect(agyStateKey({ HOME: "/tmp/custom-home" })).toBe("agy:" + resolve("/tmp/custom-home", ".gemini", "antigravity-cli"));
  expect(agyStateKey({})).toBe("agy:" + resolve(homedir(), ".gemini", "antigravity-cli"));
  expect(agyStateKey({ HOME: "" })).toBe("agy:" + resolve(homedir(), ".gemini", "antigravity-cli"));
});

test("session/resume internal error (-32603) is not misclassified as definitive NativeSessionMissing", async () => {
  const cwd = realpathSync(await mkdtemp(join(tmpdir(), "bosun-agy-resume-err-")));
  cleanup.push(() => rm(cwd, { recursive: true, force: true }));
  const binary = join(cwd, "resume-err-agy.ts");
  await writeFile(binary, `#!${process.execPath}
import { createInterface } from "node:readline";
for await (const line of createInterface({ input: process.stdin })) {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentInfo: { name: "Antigravity ACP Server", version: "1.5.30" }, agentCapabilities: { sessionCapabilities: { resume: {} } } } }));
  } else if (msg.method === "session/resume") {
    console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32603, message: "Failed to read session missing-id; retry, or load it with session/load" } }));
  }
}
`);
  await chmod(binary, 0o700);
  const state = openAgyState({ cacheDirectory: null });
  const error = await openAgyAdapter({
    thread: "thread", cwd, runtimeGen: "gen", binary, env: process.env, state, timing, resume: "missing-id",
    sink: { record: () => {}, frame: () => {} },
  }).catch(e => e);
  expect(error).toBeInstanceOf(AcpRpcError);
  expect(error).not.toBeInstanceOf(NativeSessionMissing);
  expect((error as AcpRpcError).code).toBe(-32603);
});
