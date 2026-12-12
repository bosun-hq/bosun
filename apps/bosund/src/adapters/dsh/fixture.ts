// Hermetic ACP peer launched through the same stdio path as DSH.
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { taskGuidance } from "../task-guidance.ts";

const patch = process.argv.at(-1)!;
if (process.env.DSH_TELEMETRY_DISABLED !== "1" ||
    !(await Bun.file(patch).text()).includes("enabled: false")) process.exit(1);

const expectedHome = (globalThis as { expectedDshHome?: string }).expectedDshHome;
if (expectedHome) {
  const forbidden = ["DEEPSEEK_API_KEY", "DSH_AUTH_TOKEN", "OPENAI_API_KEY", "ANTHROPIC_API_KEY",
    "CLAUDE_CODE_SESSION_ID", "CODEX_THREAD_ID", "BOSUN_RELAY_TOKEN", "NODE_OPTIONS",
    "CUSTOM_GATEWAY_TOKEN", "DEEPSEEK_BASE_URL", "DEEPSEEK_SEARCH_BASE_URL"];
  const [, , mode, patchFlag] = process.argv;
  if (mode !== "acp" || patchFlag !== "--patch" || process.argv.length !== 5 ||
      process.env.HOME !== expectedHome || process.env.DSH_HOME !== expectedHome + "/.dsh" ||
      forbidden.some(name => name in process.env)) process.exit(2);
}

const mcp = (globalThis as { expectedTaskMcp?: { url: string; headers: { Authorization: string } } }).expectedTaskMcp;
const mcpEnabled = process.env.BOSUN_DSH_TEST_MCP === "supported";
const expectedMcpServers = mcpEnabled && mcp ? [{ type: "http", name: "bosun", url: mcp.url,
  headers: [{ name: "Authorization", value: mcp.headers.Authorization }],
}] : [];
const sessionId = "native-session";
const send = (message: object) => console.log(JSON.stringify({ jsonrpc: "2.0", ...message }));
const update = (fields: object) => send({ method: "session/update", params: { sessionId, update: fields } });
let promptId: number | undefined;
let waitForPermission = false;
let cancelSeen = false;
let guidanceReceived = false;
// A scripted turn: `script:` + JSON { send, await, end }. `send` holds messages, or raw stdout lines as strings;
// `await` lists ids of requests in `send` whose replies must be -32601 before `end` answers the prompt;
// `answer` lists ids whose replies may be anything.
type Script = { send?: (object | string)[]; await?: string[]; answer?: string[]; end?: { stopReason: string } | { error: object } };
let script: { pending: Set<string>; refused: Set<string>; end: Script["end"] } | undefined;
// When set, every line received from the client is appended to this file.
const catalogFixture = (globalThis as { catalogFixture?: { result?: object; hang?: boolean } }).catalogFixture;
const received = (globalThis as { receivedLines?: string }).receivedLines;
const finish = (end: Script["end"] = { stopReason: "end_turn" }) =>
  send({ id: promptId, ...("error" in end ? { error: end.error } : { result: end }) });
for await (const line of createInterface({ input: process.stdin })) {
  if (received) appendFileSync(received, line + "\n");
  const message = JSON.parse(line);
  const { id, method, params } = message;
  const result = (value: object) => send({ id, result: value });
  switch (method) {
    case "initialize":
      result({ protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {}, ...(catalogFixture && { delete: {} }) },
        ...(mcpEnabled && { mcpCapabilities: { http: true } }),
      } });
      break;
    case "session/new": {
      if (JSON.stringify(params.mcpServers) !== JSON.stringify(expectedMcpServers)) process.exit(9);
      if (!catalogFixture?.hang) result({ sessionId, ...catalogFixture?.result });
      break;
    }
    case "session/delete":
      if (params.sessionId !== sessionId) process.exit(9);
      result({});
      break;
    case "session/resume":
      if (params.sessionId === "removed") {
        send({ id, error: { code: -32002, message: "Resource not found" } });
        break;
      }
      if (params.sessionId !== sessionId) {
        send({ id, error: { code: -32602, message: "Unknown session" } });
        break;
      }
      if (JSON.stringify(params.mcpServers) !== JSON.stringify(expectedMcpServers)) process.exit(9);
      result({});
      break;
    case "session/prompt": {
      promptId = id;
      const text = params.prompt[0].text;
      const guidance = params.prompt.filter((part: { text?: string }) => part.text?.startsWith("[Bosun daemon guidance]"));
      if (mcpEnabled && mcp && !guidanceReceived) {
        if (guidance.length !== 1 || guidance[0]?.text !== "[Bosun daemon guidance]\n" + taskGuidance()) process.exit(10);
        if (text !== "429") guidanceReceived = true;
      } else if (guidance.length) process.exit(10);
      if (text.startsWith("script:")) {
        const steps: Script = JSON.parse(text.slice("script:".length));
        for (const step of steps.send ?? []) {
          if (typeof step === "string") console.log(step);
          else send(step);
        }
        const pending = [...steps.await ?? [], ...steps.answer ?? []];
        if (pending.length) script = { pending: new Set(pending), refused: new Set(steps.await), end: steps.end };
        else finish(steps.end);
        break;
      }
      if (text === "429") {
        send({ id, error: { code: -32603, message: "synthetic HTTP error", data: { statusCode: 429, headers: { "Retry-After": "60" } } } });
        break;
      }
      if (text === "cancel") break;
      if (text === "exit") process.exit(3);
      if (text === "cancel approval") {
        waitForPermission = true;
        update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Before approval" } });
        update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Thinking" } });
        send({ id: "cancel-approval", method: "session/request_permission", params: {
          sessionId, toolCall: { toolCallId: "own", rawInput: { command: "echo example" } },
          options: [{ kind: "allow_once", optionId: "once" }, { kind: "allow_always", optionId: "always" }],
        } });
        break;
      }
      if (text === "approval") {
        update({ sessionUpdate: "tool_call", toolCallId: "t", title: "Example", rawInput: { command: "echo first" } });
        send({ id: "approval", method: "session/request_permission", params: {
          sessionId, toolCall: { toolCallId: "t" }, options: [{ kind: "allow_once", optionId: "once" }],
        } });
        update({ sessionUpdate: "tool_call_update", toolCallId: "t", rawInput: { command: "echo changed" } });
        break;
      }
      if (text === "question" || text === "secret") {
        send({ id: text, method: "session/request_elicitation",
          params: { sessionId, prompt: "Example input", ...(text === "secret" ? { requestedSchema: { format: "password" } } : {}) } });
        break;
      }
      if (text === "usage") {
        update({ sessionUpdate: "usage_update", used: 900, size: 1000 });
        update({ sessionUpdate: "usage_update", used: 30, size: 1000 });
        update({ sessionUpdate: "usage_update", used: -1, size: 1000 });
      }
      update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Thinking" } });
      for (const text of ["first\nline", "second"]) {
        update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
      }
      result({ stopReason: "end_turn", ...(text === "usage" && {usage: {inputTokens: 400, outputTokens: 17, cachedReadTokens: 70}}) });
      break;
    }
    case "session/cancel":
      cancelSeen = true;
      if (waitForPermission) break;
      send({ id: promptId, result: { stopReason: "cancelled" } });
      break;
    default:
      if (script?.pending.has(id)) {
        if (script.refused.has(id) && message.error?.code !== -32601) process.exit(11);
        script.pending.delete(id);
        if (!script.pending.size) {
          finish(script.end);
          script = undefined;
        }
        break;
      }
      if (id === "cancel-approval") {
        if (!cancelSeen || message.result?.outcome?.outcome !== "cancelled") process.exit(8);
        waitForPermission = false;
        send({ id: promptId, result: { stopReason: "cancelled" } });
        break;
      }
      if (id === "approval" && message.result?.outcome?.optionId !== "once") process.exit(4);
      if (id === "question" && !message.error) process.exit(5);
      if (id === "secret" && !message.error) process.exit(6);
      if (!["approval", "question", "secret"].includes(id)) process.exit(7);
      send({ id: promptId, result: { stopReason: "end_turn" } });
  }
}
