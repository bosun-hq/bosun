#!/usr/bin/env bun
// Scripted `codex`, `claude` and `agy` for rust-daemon-quota.test.ts, named by the first argument.
// They report the numbers in ~/quota.json, and never call a model.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

/** `asked` answers a question about the quota, or null fails it. For `codex`, "no account" is a provider of the
 * person's own, and for `claude`, "rate limited" is what the provider answers. `turn` is what the agent reports during a turn.
 * For `agy`, `says` is what a failed `agy usage` writes, and `signedOut` is when `agy acp` asks for a sign-in. */
export type Numbers = Record<"codex" | "claude" | "agy", { asked: unknown; turn?: object[]; says?: string; signedOut?: "session" | "prompt" | null }>;

const [agent, ...args] = process.argv.slice(2) as [keyof Numbers, ...string[]];
const numbers = () => (JSON.parse(readFileSync(join(homedir(), "quota.json"), "utf8")) as Numbers)[agent];
const send = (frame: object) => process.stdout.write(`${JSON.stringify(frame)}\n`);
const lines = async function* () {
  for await (const line of createInterface({ input: process.stdin })) yield JSON.parse(line);
};

async function codex() {
  let turn = 0;
  let threadId = `codex_${process.pid}`;
  for await (const { id, method, params } of lines()) {
    const reply = (result: object) => send({ id, result });
    if (method === "initialize") reply({ userAgent: "fake" });
    else if (method === "account/read" && numbers().asked === "no account") reply({ account: null, requiresOpenaiAuth: false });
    else if (method === "account/read")
      reply({
        account: { type: "chatgpt", email: "fake@example.test", planType: "pro" }, requiresOpenaiAuth: true,
        userId: "user_1", workspaceRouting: { chatgptAccountId: "ws_1" },
      });
    else if (method === "account/rateLimits/read") {
      const { asked } = numbers();
      if (asked) reply({ accountId: "ws_1", ordinaryUsageAllowed: true, ...asked });
      else send({ id, error: { code: -32000, message: "offline" } });
    } else if (method === "model/list") reply({ data: [{ id: "gpt-fake", model: "gpt-fake", displayName: "GPT Fake", isDefault: true }] });
    else if (method === "thread/start" || method === "thread/resume") {
      threadId = params?.threadId ?? threadId;
      reply({ thread: { id: threadId }, model: "gpt-fake" });
    } else if (method === "turn/start") {
      const turnId = `turn_${++turn}`;
      reply({ turn: { id: turnId } });
      send({ method: "turn/started", params: { threadId, turn: { id: turnId } } });
      const last = { inputTokens: 47_000, cachedInputTokens: 40_000, outputTokens: 1_000, reasoningOutputTokens: 0, totalTokens: 48_000 };
      send({ method: "thread/tokenUsage/updated", params: { threadId, turnId, tokenUsage: { total: last, last, modelContextWindow: 258_400 } } });
      for (const rateLimits of numbers().turn ?? []) send({ method: "account/rateLimits/updated", params: { rateLimits } });
      send({ method: "item/completed", params: { threadId, turnId, item: { id: `msg_${turn}`, type: "agentMessage", text: "好了" } } });
      send({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: "completed" } } });
    } else if (id !== undefined && method) reply({ data: [], nextCursor: null, config: {} });
  }
}

async function claude() {
  if (args.includes("auth")) return console.log(JSON.stringify({ loggedIn: true, authMethod: "claude.ai", apiProvider: "firstParty" }));
  const session_id = crypto.randomUUID();
  for await (const message of lines()) {
    if (message.type === "control_request") {
      const reply = (response: object) =>
        send({ type: "control_response", response: { subtype: "success", request_id: message.request_id, response } });
      if (message.request.subtype === "get_usage") {
        const { asked } = numbers();
        if (asked === "rate limited")
          send({ type: "control_response", response: { subtype: "error", request_id: message.request_id, error: "429 rate limited" } });
        else reply(asked ? { subscription_type: "max", rate_limits_available: true, rate_limits: asked } : {});
      } else
        reply({
          models: [{ value: "default", displayName: "Claude Fake" }],
          account: { email: "fake@example.test", apiProvider: "firstParty", subscriptionType: "max" },
        });
    } else if (message.type === "user") {
      send({ type: "system", subtype: "init", session_id, model: "claude-fake" });
      for (const rate_limit_info of numbers().turn ?? []) send({ type: "rate_limit_event", rate_limit_info });
      const usage = { input_tokens: 2_000, cache_read_input_tokens: 60_000, cache_creation_input_tokens: 500, output_tokens: 10 };
      send({ type: "assistant", message: { id: "msg_1", role: "assistant", model: "claude-fake", content: [{ type: "text", text: "好了" }], usage }, session_id });
      send({
        type: "result", subtype: "success", is_error: false, result: "好了", session_id, usage,
        modelUsage: { "claude-fake": { contextWindow: 200_000 } },
      });
    }
  }
}

async function agy() {
  const { asked, says = "", signedOut } = numbers();
  if (args[0] === "usage") {
    if (!asked || signedOut) {
      console.error(says);
      process.exit(1);
    }
    const usage = { input_tokens: 0, output_tokens: 0, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 0 };
    return console.log(JSON.stringify({ status: "SUCCESS", num_turns: 0, usage, command: { name: "usage", data: { groups: asked } } }));
  }
  const update = (update: object) => send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "agy_1", update } });
  for await (const { id, method } of lines()) {
    const reply = (result: object) => send({ jsonrpc: "2.0", id, result });
    const signIn = () => send({ jsonrpc: "2.0", id, error: { code: -32000, message: "Authentication required" } });
    if (method === "initialize")
      reply({ protocolVersion: 1, agentInfo: { name: "agy", version: "1.5.30" }, agentCapabilities: { sessionCapabilities: { resume: {} } } });
    else if (method === "session/new" && signedOut === "session") signIn();
    else if (method === "session/prompt") {
      if (numbers().signedOut) signIn();
      else {
        update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "好了" } });
        reply({ stopReason: "end_turn" });
      }
    } else if (id !== undefined && method) reply({ sessionId: "agy_1", modes: { currentModeId: "default", availableModes: [] } });
  }
}

if (import.meta.main) {
  if (args.includes("--version")) console.log({ codex: "codex-cli 0.180.0", claude: "2.1.358 (Claude Code)", agy: "1.5.30" }[agent]);
  else await { codex, claude, agy }[agent]();
}
