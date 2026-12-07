// Golden transcripts: for each scripted scenario, everything the adapter writes (records, frames, log lines) and
// every JSON-RPC line it sends to the hermetic ACP peer, compared with transcript.golden.json.
// BOSUN_WRITE_GOLDEN=1 rewrites the file instead of comparing.
import { expect, test } from "bun:test";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDshAdapter } from "./adapter.ts";
import type { DeltaFrame, RecordBody, RuntimeAdapter } from "../types.ts";

const golden = join(import.meta.dir, "transcript.golden.json");
const sessionId = "native-session";

interface Context {
  adapter: RuntimeAdapter;
  records: RecordBody[];
  start(text: string): ReturnType<RuntimeAdapter["startRun"]>;
  /** Results of adapter calls the scenario makes, in order. */
  calls: unknown[];
}

const script = (steps: { send?: (object | string)[]; await?: string[]; answer?: string[]; end?: object }) =>
  "script:" + JSON.stringify(steps);
const toolCall = (toolCallId: string, rawInput: object) =>
  ({ method: "session/update", params: { sessionId, update: { sessionUpdate: "tool_call", toolCallId, title: "Run", kind: "execute", rawInput } } });
const permission = (id: string, toolCallId: string, options: object[]) =>
  ({ id, method: "session/request_permission", params: { sessionId, toolCall: { toolCallId }, options } });
const oneTime = [
  { kind: "allow_once", optionId: "yes" }, { kind: "allow_always", optionId: "always" }, { kind: "reject_once", optionId: "no" },
];

async function until(condition: () => boolean) {
  for (let i = 0; i < 300; i++) {
    if (condition()) return;
    await Bun.sleep(10);
  }
  throw new Error("Timed out waiting for ACP record");
}

const waiting = (records: RecordBody[]) =>
  records.filter(record => record.kind === "approval_request" && record.status === "waiting");

async function resolve(context: Context, record: RecordBody, decision: "approve_once" | "decline" | "cancel") {
  context.calls.push(await context.adapter.resolveApproval({
    request: String(record.data.request), bind: String(record.data.bind), by: "dev", decision, scope: "once",
  }));
}

async function turn(context: Context, text: string, during?: (context: Context) => Promise<void>) {
  const run = await context.start(text);
  context.calls.push(run.ok ? { ok: true } : run);
  if (!run.ok) return;
  await during?.(context);
  context.calls.push(await run.done);
}

const scenarios: Record<string, (context: Context) => Promise<void>> = {
  "plain turn": context => turn(context, "stream"),
  "context usage": context => turn(context, "usage"),
  "permission approved": context => turn(context, script({
    send: [toolCall("t1", { command: "echo one" }), permission("p", "t1", oneTime)], answer: ["p"],
  }), async context => {
    await until(() => waiting(context.records).length === 1);
    await resolve(context, waiting(context.records)[0]!, "approve_once");
  }),
  "permission declined": context => turn(context, script({
    send: [toolCall("t1", { command: "echo one" }), permission("p", "t1", oneTime)], answer: ["p"],
  }), async context => {
    await until(() => waiting(context.records).length === 1);
    await resolve(context, waiting(context.records)[0]!, "decline");
  }),
  "permission cancelled from the card": context => turn(context, script({
    send: [toolCall("t1", { command: "echo one" }), permission("p", "t1", oneTime)], answer: ["p"],
  }), async context => {
    await until(() => waiting(context.records).length === 1);
    await resolve(context, waiting(context.records)[0]!, "cancel");
  }),
  "permission superseded by a changed tool call": context => turn(context, "approval", async context => {
    await until(() => waiting(context.records).length === 2);
    const [before, after] = waiting(context.records);
    await resolve(context, before!, "approve_once");
    await resolve(context, after!, "approve_once");
  }),
  "permission without a reviewable option": context => turn(context, script({
    send: [toolCall("t1", { command: "echo one" }), permission("p", "t1", [{ kind: "allow_always", optionId: "always" }])],
    answer: ["p"],
  })),
  "cancel with a pending permission": context => turn(context, "cancel approval", async context => {
    await until(() => waiting(context.records).length === 1);
    context.calls.push(await context.adapter.interrupt({ run: "run" }));
  }),
  "interrupt": context => turn(context, "cancel", async context => {
    context.calls.push(await context.adapter.interrupt({ run: "run" }));
  }),
  "malformed line mid-turn": context => turn(context, script({ send: [
    { method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "before" } } } },
    "plain log line", '{"jsonrpc":"2.0","method":"session/upd', '{"jsonrpc":"1.0","method":"x"}', { id: 999, result: {} },
    { method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "after" } } } },
  ] })),
  "refused requests": context => turn(context, script({ send: [
    { id: "fs", method: "fs/read_text_file", params: { sessionId, path: "/private/file" } },
    { id: "secret", method: "elicitation/create", params: { sessionId, message: "Token" } },
  ], await: ["fs", "secret"] })),
  ...Object.fromEntries(["end_turn", "cancelled", "max_tokens", "max_turn_requests", "refusal", "future_reason"].map(reason =>
    [`stop reason ${reason}`, (context: Context) => turn(context, script({ end: { stopReason: reason } }))])),
  "error usage limit": context => turn(context, "429"),
  "error method not found": context => turn(context, script({ end: { error: { code: -32601, message: "private" } } })),
  "error internal with provider status": context => turn(context, script({
    end: { error: { code: -32603, message: "private", data: { statusCode: 503 } } },
  })),
  "error request cancelled": context => turn(context, script({ end: { error: { code: -32800, message: "private" } } })),
  "error unknown code": context => turn(context, script({ end: { error: { code: -1, message: "private" } } })),
};

async function transcript(scenario: (context: Context) => Promise<void>) {
  const cwd = await mkdtemp(join(tmpdir(), "bosun-dsh-transcript-"));
  try {
    const binary = join(cwd, "fake-dsh.ts");
    const lines = join(cwd, "received.jsonl");
    await writeFile(lines, "");
    await writeFile(binary, `#!${process.execPath}\nObject.assign(globalThis, { receivedLines: ${JSON.stringify(lines)} });\n` +
      `await import(${JSON.stringify(join(import.meta.dir, "fixture.ts"))});\n`);
    await chmod(binary, 0o700);
    const records: RecordBody[] = [];
    const frames: DeltaFrame[] = [];
    const logs: string[] = [];
    const calls: unknown[] = [];
    let ids = 0;
    const adapter = await openDshAdapter({
      thread: "thread", cwd, runtimeGen: "generation", binary, env: { DSH_TELEMETRY_DISABLED: "0" },
      sink: { record: record => records.push(record), frame: frame => frames.push(frame) },
      log: line => logs.push(line), now: () => 1_700_000_000_000, newId: prefix => `${prefix}_${++ids}`,
    });
    try {
      await scenario({ adapter, records, calls, start: text => adapter.startRun({
        run: "run", trigger: "user", delivery: "new", message: { item: "user", text, origin: "user", from: "device" },
      }) });
    } finally {
      await adapter.close();
    }
    const sent = (await readFile(lines, "utf8")).split("\n").filter(Boolean).map(line => JSON.parse(line.replaceAll(cwd, "<cwd>")));
    return { sent, records, frames, logs, calls };
  } finally {
    await rm(cwd, { force: true, recursive: true });
  }
}

test("each scripted scenario sends and writes exactly the golden transcript", async () => {
  const actual: Record<string, unknown> = {};
  for (const [name, scenario] of Object.entries(scenarios)) actual[name] = await transcript(scenario);
  const normalised = JSON.parse(JSON.stringify(actual));
  if (process.env.BOSUN_WRITE_GOLDEN === "1") {
    await writeFile(golden, JSON.stringify(normalised, null, 2) + "\n");
    return;
  }
  expect(normalised).toEqual(JSON.parse(await readFile(golden, "utf8")));
}, 60_000);
