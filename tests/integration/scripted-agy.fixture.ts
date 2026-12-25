#!/usr/bin/env bun
// A scripted `agy acp`, started by the Rust daemon in rust-daemon-projects.test.ts. It never calls a model.
import { createInterface } from "node:readline";
import { agyTurn, USES_TOKENS } from "./usage-logs.fixture.ts";

if (process.argv.includes("--version")) {
  console.log("1.5.25");
  process.exit(0);
}
if (!process.argv.includes("acp")) process.exit(1);
let sessionId = `agy_${process.pid}`;
const send = (frame: object) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...frame })}\n`);
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined || !method) continue;
  if (method === "initialize") send({ id, result: { protocolVersion: 1, agentInfo: { version: "1.5.25" }, agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {} } } } });
  else if (method.startsWith("session/") && method !== "session/prompt") {
    sessionId = params?.sessionId ?? sessionId;
    const options = [{ value: "gemini-4-neon", name: "Gemini 4 Neon" }];
    send({ id, result: { sessionId, modes: { currentModeId: "default", availableModes: [] }, configOptions: [{ id: "model", name: "Model", category: "model", type: "select", currentValue: "gemini-4-neon", options }] } });
  } else if (method === "session/prompt") {
    const text = params.prompt.map((part: { text?: string }) => part.text ?? "").join("\n");
    send({ method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `收到：${text.trim().split("\n").at(-1)}` } } } });
    const counts = text.includes(USES_TOKENS);
    if (counts) agyTurn(process.env.HOME!, sessionId);
    // The answer names the same tokens as Antigravity's own log.
    send({ id, result: { stopReason: "end_turn", ...(counts && { usage: { inputTokens: 500, cachedReadTokens: 200, outputTokens: 30, totalTokens: 530 } }) } });
  } else send({ id, result: {} });
}
