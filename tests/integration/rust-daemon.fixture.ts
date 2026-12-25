#!/usr/bin/env bun
// A scripted `codex app-server`, started by the Rust daemon in rust-daemon-projects.test.ts. It never calls a model.
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { codexTurn, USES_TOKENS } from "./usage-logs.fixture.ts";

if (process.argv.includes("--version")) {
  console.log("codex-cli 0.180.0");
  process.exit(0);
}

const log = process.env.CODEX_HOME ? `${process.env.CODEX_HOME}/fake-codex.log` : null;
const send = (frame: object) => process.stdout.write(`${JSON.stringify(frame)}\n`);
let threadId = `codex_${process.pid}`;
let turn = 0;

function finish(text: string) {
  const turnId = `turn_${turn}`;
  send({ method: "item/completed", params: { threadId, turnId, item: { id: `msg_${process.pid}_${turn}`, type: "agentMessage", text } } });
  send({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: "completed" } } });
}

for await (const line of createInterface({ input: process.stdin })) {
  if (log) appendFileSync(log, `${line}\n`);
  const { id, method, params, result } = JSON.parse(line);
  const reply = (value: object) => send({ id, result: value });
  if (id === 9001 && !method) finish(result?.decision === "accept" ? "命令已运行" : "命令被拒绝");
  else if (method === "initialize") reply({ userAgent: "fake", serverInfo: { name: "fake-codex" } });
  else if (method === "account/read") reply({ account: { type: "chatgpt", email: "fake@example.test", planType: "pro" }, requiresOpenaiAuth: true });
  else if (method === "model/list")
    reply({ data: [{ id: "gpt-fake", model: "gpt-fake", displayName: "GPT Fake", isDefault: true, supportedReasoningEfforts: [{ reasoningEffort: "medium" }], defaultReasoningEffort: "medium" }] });
  else if (method === "thread/start" || method === "thread/resume") {
    threadId = params?.threadId ?? threadId;
    reply({ thread: { id: threadId }, model: "gpt-fake" });
  } else if (method === "turn/start") {
    const turnId = `turn_${++turn}`;
    reply({ turn: { id: turnId } });
    send({ method: "turn/started", params: { threadId, turn: { id: turnId } } });
    const text = (params.input as { text?: string }[]).map(i => i.text ?? "").join("\n");
    if (text.includes("启动网页")) {
      const page = "<title>x</title><h1>开发中的网页</h1>";
      const serve = `Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: r => new URL(r.url).pathname === "/" ? Response.redirect("/zh", 302)
        : new Response(${JSON.stringify(page)}, { headers: { "content-type": "text/html" } }) })`;
      Bun.spawn([process.execPath, "-e", serve], { stdin: "ignore", stdout: "ignore", stderr: "ignore", detached: true });
    }
    if (text.includes(USES_TOKENS)) codexTurn(process.env.CODEX_HOME!, threadId, turnId);
    if (text.includes("需要审批"))
      send({
        id: 9001,
        method: "item/commandExecution/requestApproval",
        params: { threadId, turnId, itemId: `cmd_${turn}`, command: "touch approved.txt", cwd: process.cwd(), availableDecisions: ["accept", "acceptForSession", "decline", "cancel"] },
      });
    else finish(`收到：${text.trim().split("\n").at(-1)}`);
  } else if (id !== undefined && method) reply({ data: [], nextCursor: null, config: {} });
}
