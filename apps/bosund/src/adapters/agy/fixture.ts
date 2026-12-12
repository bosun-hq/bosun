// Hermetic ACP peer that answers like the Antigravity CLI over stdio, launched through the same path as `agy acp`.
// Its shapes follow the recorded behaviour of the CLI: the initialize capabilities, sessions whose resume resets the
// model, thought level and mode, per-model thought levels (none for some models), the error codes, permission
// requests with one-time options, and tool call updates. A prompt either names a built-in turn or carries a script.
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

interface FixtureOptions {
  version?: string;
  loggedOut?: boolean;
  /** Mode a new session and a resumed one report. */
  newMode?: string;
  resumeMode?: string;
  /** `session/set_mode` answers `{}` but never confirms with a mode update. */
  silentModeSet?: boolean;
  /** Every received line is appended here. */
  received?: string;
  /** Exit when `acp` is not the only argument. */
  argv?: true;
}

const options: FixtureOptions = (globalThis as { agyFixture?: FixtureOptions }).agyFixture ?? {};
if (options.argv && (process.argv.length !== 3 || process.argv[2] !== "acp")) process.exit(2);
// Bosun starts every process with the CLI's self-update turned off.
if (process.env.AGY_CLI_DISABLE_AUTO_UPDATE !== "true") process.exit(4);
const version = options.version ?? "1.5.25";

const LEVELS: Record<string, string[] | undefined> = {
  "gemini-4-neon": ["low", "medium", "high", "xhigh"],
  "gemini-4-hydrogen": ["low", "medium", "high", "xhigh"],
  "gemini-4-carbon": ["low", "medium", "high"],
  "claude-opus-5-5": ["low", "medium", "high"],
  "claude-sonnet-5-5": ["low", "medium", "high"],
  "gemini-pro-orchestrator-neon": undefined,
  "gemini-pro-orchestrator": undefined,
  "gemini-pro-orchestrator-argon": undefined,
};
const DEFAULT_LEVEL: Record<string, string> = {
  "gemini-4-neon": "high", "gemini-4-hydrogen": "high", "gemini-4-carbon": "high",
  "claude-opus-5-5": "medium", "claude-sonnet-5-5": "medium",
};
const MODES = ["default", "accept-edits", "auto", "plan"];

const sessionId = "6f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f";
const state = { model: "gemini-4-neon", level: "high" as string | undefined, mode: options.newMode ?? "default", open: false };

const send = (message: object) => console.log(JSON.stringify({ jsonrpc: "2.0", ...message }));
const update = (fields: object, session = sessionId) => send({ method: "session/update", params: { sessionId: session, update: fields } });

function configOptions() {
  const levels = LEVELS[state.model];
  return [
    { id: "model", name: "Model", category: "model", type: "select", currentValue: state.model,
      options: Object.keys(LEVELS).map(value => ({ value, name: value.replace(/-/g, " ") })) },
    ...(levels ? [{ id: "thought_level", name: "Thought level", category: "thought_level", type: "select", currentValue: state.level,
      options: levels.map(value => ({ value, name: value })) }] : []),
    { id: "mode", name: "Mode", category: "mode", type: "select", currentValue: state.mode,
      options: MODES.map(value => ({ value, name: value })) },
  ];
}

function sessionResult() {
  return {
    models: { currentModelId: `${state.model}-${state.level ?? "default"}`, availableModels: [] },
    modes: { currentModeId: state.mode, availableModes: MODES.map(id => ({ id, name: id })) },
    configOptions: configOptions(),
    _meta: { antigravity: { tier: { name: "tier", id: "tier", upgradeUri: "https://example.invalid/upgrade" } } },
  };
}

const capabilities = { resume: {}, close: {}, load: {}, list: {}, additionalDirectories: {}, fork: {} };

// A scripted turn: `script:` + JSON { steps }. A step with a `method` is a message to send; in every sent message the
// string "$S" stands for the session id.
type Step =
  | { method: string }
  | { send: object | string }
  /** `action` and `content` check an elicitation reply, `code` an error one. */
  | { wait: string; expect?: { outcome?: string; optionId?: string; action?: string; content?: object; code?: number } }
  | { waitCancel: true }
  | { sleep: number }
  /** Holds the script until the file exists: the test writes it once it has observed what must come first. */
  | { waitFile: string }
  | { write: { path: string; text: string } }
  | { end: { stopReason: string; usage?: object } | { error: object } }
  /** Several lines in one write, so they reach Bosun in one read: messages, and `end` for the prompt's answer. */
  | { together: object[] }
  | { exit: number }
  | { hang: true };

let promptId: number | string | undefined;
let cancelled: (() => void) | undefined;
let cancelSeen = false;
const replies = new Map<string, (message: Record<string, any>) => void>();
const answered = new Map<string, Record<string, any>>();

const substitute = (value: unknown): unknown => JSON.parse(JSON.stringify(value).replaceAll("$S", sessionId));

async function runScript(steps: Step[]) {
  for (const step of steps) {
    if ("method" in step) {
      send(substitute(step) as object);
    } else if ("send" in step) {
      if (typeof step.send === "string") console.log(step.send);
      else send(substitute(step.send) as object);
    } else if ("wait" in step) {
      const reply = answered.get(step.wait) ?? await new Promise<Record<string, any>>(resolve => replies.set(step.wait, resolve));
      const outcome = reply.result?.outcome;
      // A reply the script did not expect ends the process, and says so where the received lines are kept.
      const mismatch = (code: number) => {
        if (options.received) appendFileSync(options.received, JSON.stringify({ fixtureMismatch: code, wait: step.wait }) + "\n");
        process.exit(code);
      };
      if (step.expect?.outcome !== undefined && outcome?.outcome !== step.expect.outcome) mismatch(11);
      if (step.expect?.optionId !== undefined && outcome?.optionId !== step.expect.optionId) mismatch(12);
      if (step.expect?.action !== undefined && reply.result?.action !== step.expect.action) mismatch(14);
      if (step.expect?.content !== undefined && !Bun.deepEquals(reply.result?.content, step.expect.content, true)) mismatch(15);
      if (step.expect?.code !== undefined && reply.error?.code !== step.expect.code) mismatch(16);
    } else if ("waitCancel" in step) {
      if (!cancelSeen) await new Promise<void>(resolve => { cancelled = resolve; });
    } else if ("sleep" in step) {
      await Bun.sleep(step.sleep);
    } else if ("waitFile" in step) {
      while (!await Bun.file(step.waitFile).exists()) await Bun.sleep(10);
    } else if ("write" in step) {
      await Bun.write(step.write.path, step.write.text);
    } else if ("end" in step) {
      const end = step.end;
      const id = promptId;
      promptId = undefined;
      send({ id, ...("error" in end ? { error: end.error } : { result: end }) });
    } else if ("together" in step) {
      const lines = step.together.map(entry => {
        if (!("end" in entry)) return { jsonrpc: "2.0", ...(substitute(entry) as object) };
        const end = (entry as { end: Record<string, unknown> }).end;
        const id = promptId;
        promptId = undefined;
        return { jsonrpc: "2.0", id, ...("error" in end ? { error: end.error } : { result: end }) };
      });
      process.stdout.write(lines.map(line => JSON.stringify(line) + "\n").join(""));
    } else if ("exit" in step) {
      process.exit(step.exit);
    } else {
      return;
    }
  }
}

for await (const line of createInterface({ input: process.stdin })) {
  if (options.received) appendFileSync(options.received, line + "\n");
  const message = JSON.parse(line);
  const { id, method, params } = message;
  const result = (value: object) => send({ id, result: value });
  const error = (code: number, text: string) => send({ id, error: { code, message: text } });
  if (method === undefined) {
    const key = String(id);
    answered.set(key, message);
    replies.get(key)?.(message);
    replies.delete(key);
    continue;
  }
  switch (method) {
    case "initialize":
      result({
        protocolVersion: 1,
        agentInfo: { name: "Antigravity ACP Server", version },
        agentCapabilities: {
          loadSession: true, load_session: true, sessionCapabilities: capabilities, session_capabilities: capabilities,
          promptCapabilities: { image: true, audio: false, embeddedContext: true }, auth: { logout: {} },
          _meta: { antigravity: { tier: true, systemPrompt: { append: true }, autoReview: true } },
        },
        authMethods: ["oauth-personal", "oauth-business", "gemini-api-key", "agent-platform"].map(id => ({ id, name: id })),
      });
      break;
    case "session/list":
      if (options.loggedOut) error(-32000, "Authentication required");
      else result({ sessions: [{ sessionId, cwd: "/private/example", title: "private title", updatedAt: "2026-12-01T00:00:00Z" }] });
      break;
    case "session/close":
      state.open = false;
      result({});
      break;
    case "session/new":
      if (options.loggedOut) { error(-32000, "Authentication required"); break; }
      if (JSON.stringify(params.mcpServers) !== "[]") process.exit(9);
      Object.assign(state, { model: "gemini-4-neon", level: "high", mode: options.newMode ?? "default", open: true });
      result({ sessionId, ...sessionResult() });
      break;
    case "session/resume":
      if (options.loggedOut) { error(-32000, "Authentication required"); break; }
      if (params.sessionId !== sessionId) { error(-32602, `Session not found: ${params.sessionId}`); break; }
      if (JSON.stringify(params.mcpServers) !== "[]") process.exit(9);
      // A resume resets model, thought level and mode.
      Object.assign(state, { model: "gemini-4-neon", level: "high", mode: options.resumeMode ?? "default", open: true });
      result(sessionResult());
      break;
    case "session/load":
      process.exit(13);
      break;
    case "session/set_mode":
      if (!MODES.includes(params.modeId)) { error(-32602, "Unknown mode"); break; }
      state.mode = params.modeId;
      result({});
      if (!options.silentModeSet) {
        update({ sessionUpdate: "current_mode_update", currentModeId: state.mode });
        update({ sessionUpdate: "config_option_update", configOptions: configOptions() });
      }
      break;
    case "session/set_config_option":
      if (params.configId === "model") {
        if (!(params.value in LEVELS)) { error(-32602, `Unknown model ID: ${params.value}`); break; }
        state.model = params.value;
        state.level = DEFAULT_LEVEL[state.model];
      } else if (params.configId === "thought_level") {
        if (!LEVELS[state.model]?.includes(params.value)) { error(-32602, `Unknown thought level: ${params.value}`); break; }
        state.level = params.value;
      } else {
        error(-32602, "Unknown config option");
        break;
      }
      result({ configOptions: configOptions() });
      update({ sessionUpdate: "config_option_update", configOptions: configOptions() });
      break;
    case "session/cancel":
      cancelSeen = true;
      cancelled?.();
      cancelled = undefined;
      break;
    case "session/prompt": {
      // Bosun sends one prompt at a time; an overlapping prompt ends the peer.
      if (promptId !== undefined) process.exit(20);
      promptId = id;
      cancelSeen = false;
      const text: string = params.prompt[0]?.text ?? "";
      if (text.startsWith("script:")) {
        void runScript(JSON.parse(text.slice("script:".length)).steps);
        break;
      }
      if (text === "auth") {
        promptId = undefined;
        error(-32000, "Authentication required");
        break;
      }
      if (text === "quota") {
        promptId = undefined;
        send({ id, error: { code: -32603, message: "upstream error", data: { statusCode: 429 } } });
        break;
      }
      if (text === "silent exit") process.exit(3);
      update({ sessionUpdate: "available_commands_update", availableCommands: [] });
      update({ sessionUpdate: "usage_update", used: 12_000, size: 1_000_000 });
      update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Thinking" } });
      update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "pong" } });
      update({ sessionUpdate: "session_info_update", title: "private title" });
      promptId = undefined;
      result({ stopReason: "end_turn", usage: {
        inputTokens: 12_780, outputTokens: 23, cachedReadTokens: 0, cachedWriteTokens: 0, thoughtTokens: 21, totalTokens: 12_803,
      } });
      break;
    }
    default:
      error(-32601, "Method not found");
  }
}
