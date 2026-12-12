// Hermetic fake CLI generator for the seven new agent runtimes (cursor, opencode, grok, kiro, pi, muse, fx).
// Simulates each CLI's real version output, login status command, upfront model list probe, protocol handshake
// (ACP stdio, native OpenCode HTTP/SSE server, or Pi JSONL RPC), tool calls, permission requests, cancellation,
// and session resume so CI runs without the real tools installed or signed in.
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const NEW_RUNTIME_IDS = ["cursor", "opencode", "grok", "kiro", "pi", "muse", "fx"] as const;
export type NewRuntimeId = typeof NEW_RUNTIME_IDS[number];

export interface FakeRuntimeSpec {
  id: NewRuntimeId;
  command: string;
  versionPrinted: string;
  expectedVersion: string;
  protocol: "acp" | "opencode_http" | "pi_rpc";
}

export const FAKE_RUNTIME_SPECS: Readonly<Record<NewRuntimeId, FakeRuntimeSpec>> = {
  cursor: { id: "cursor", command: "cursor-agent", versionPrinted: "2026.12.10-bbb5732\n", expectedVersion: "2026.12.10", protocol: "acp" },
  opencode: { id: "opencode", command: "opencode", versionPrinted: "opencode v2.2.0\n", expectedVersion: "2.2.0", protocol: "opencode_http" },
  grok: { id: "grok", command: "grok", versionPrinted: "grok 1.0.106 (f5c6f2a85b5a)\n", expectedVersion: "1.0.106", protocol: "acp" },
  kiro: { id: "kiro", command: "kiro-cli", versionPrinted: "kiro-cli 3.9.0\n", expectedVersion: "3.9.0", protocol: "acp" },
  pi: { id: "pi", command: "pi", versionPrinted: "0.73.1\n", expectedVersion: "0.73.1", protocol: "pi_rpc" },
  muse: { id: "muse", command: "muse", versionPrinted: "Muse Code 1.4.28 (1.4.28-R10562.1)\n", expectedVersion: "1.4.28", protocol: "acp" },
  fx: { id: "fx", command: "fx", versionPrinted: "0.0.20\n", expectedVersion: "0.0.20", protocol: "acp" },
};

function acpFakeScript(id: Exclude<NewRuntimeId, "pi" | "opencode">, spec: FakeRuntimeSpec): string {
  return `#!${process.execPath}
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const ID = ${JSON.stringify(id)};
const VERSION_OUT = ${JSON.stringify(spec.versionPrinted)};
const EXPECTED_VER = ${JSON.stringify(spec.expectedVersion)};
const argv = process.argv.slice(2);
const loggedOut = process.env.BOSUN_FAKE_LOGGED_OUT === "1";
const stateDir = process.env.BOSUN_FAKE_STATE_DIR || join(process.env.TMPDIR || "/tmp", "bosun-fake-" + ID);
mkdirSync(stateDir, { recursive: true });
if (process.env.BOSUN_FAKE_ARGV_LOG) {
  appendFileSync(process.env.BOSUN_FAKE_ARGV_LOG, JSON.stringify({ id: ID, argv }) + "\\n");
}

// Guard: never invoked with auto-approve or yolo flags.
const forbidden = ["--yolo", "--always-approve", "--full-access", "--auto", "--force", "-f", "--trust-all-tools", "--disable-approval", "--dangerously-skip-permissions"];
for (const flag of forbidden) {
  if (argv.includes(flag)) {
    process.stderr.write("Forbidden flag: " + flag + "\\n");
    process.exit(99);
  }
}

if (ID === "muse" && process.env.MUSE_NO_AUTO_UPDATE !== "1") {
  process.stderr.write("Missing MUSE_NO_AUTO_UPDATE=1\\n");
  process.exit(98);
}

if (argv[0] === "--version" || argv[0] === "-v" || argv[0] === "-V") {
  process.stdout.write(VERSION_OUT);
  process.exit(0);
}

// Per-runtime CLI login status and upfront model listing commands.
if (ID === "cursor" && (argv[0] === "status" || argv[0] === "whoami")) {
  process.stdout.write(JSON.stringify(loggedOut
    ? { status: "unauthenticated", isAuthenticated: false, message: "Not logged in" }
    : { status: "authenticated", isAuthenticated: true, email: "user@example.invalid" }) + "\\n");
  process.exit(0);
}
if (ID === "grok" && argv[0] === "models") {
  process.stdout.write(loggedOut ? "You are not authenticated.\\n" : "Default model: grok-4.6\\n  * grok-4.6 (default)\\n");
  process.exit(0);
}
if (ID === "kiro" && argv[0] === "whoami") {
  if (loggedOut) {
    process.stderr.write("Not logged in\\n");
    process.exit(1);
  }
  process.stdout.write(JSON.stringify({ authenticated: true, provider: "Builder ID" }) + "\\n");
  process.exit(0);
}
if (ID === "kiro" && argv[0] === "chat" && argv.includes("--list-models")) {
  process.stdout.write(JSON.stringify({
    default_model: "claude-sonnet-4.5",
    models: [
      { model_id: "claude-sonnet-4.5", model_name: "Claude Sonnet 4.5" },
      { model_id: "auto", model_name: "Auto" },
    ],
  }) + "\\n");
  process.exit(0);
}
if (ID === "muse" && argv[0] === "usage") {
  if (loggedOut) {
    process.stderr.write("muse usage: not logged in: run \`muse login\` first\\n");
    process.exit(1);
  }
  process.stdout.write("Muse Code allowance: active\\n");
  process.exit(0);
}
if (ID === "muse" && argv[0] === "models") {
  process.stdout.write(JSON.stringify({
    models: [
      { modelId: "muse-1", displayLabel: "Muse 1", isDefault: true },
      { modelId: "muse-1-fast", displayLabel: "Muse 1 Fast", isDefault: false },
    ],
  }) + "\\n");
  process.exit(0);
}
if (ID === "fx" && argv[0] === "status") {
  process.stdout.write(JSON.stringify({
    kind: "status", auth: loggedOut ? "missing" : "AI_GATEWAY_API_KEY", model: "fx/default-model", permission_mode: "ask", mode: "ask",
  }) + "\\n");
  process.exit(0);
}
if (ID === "fx" && argv[0] === "models") {
  process.stdout.write(JSON.stringify({ ids: ["fx/default-model", "fx/fast-model"] }) + "\\n");
  process.exit(0);
}

// ACP mode over stdio.
const send = (obj) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...obj }) + "\\n");
const sessionFile = join(stateDir, "sessions.json");
const loadSessions = () => existsSync(sessionFile) ? JSON.parse(readFileSync(sessionFile, "utf8")) : {};
const saveSessions = (s) => writeFileSync(sessionFile, JSON.stringify(s));

let currentModel = ID + "/default-model";
let kiroAutopilot = "on";
let fxModeExplicitlyPinned = false;
let activePrompt = null;
let pendingPermission = null;
let permSeq = 1;

const nativeMode = ID === "muse" ? "onRequest" : ID === "fx" ? "ask" : undefined;
const effortId = ID === "kiro" ? "effortLevel" : "effort";

const configOptions = () => [
  { id: "model", name: "Model", category: "model", type: "select", currentValue: currentModel,
    options: [{ value: ID + "/default-model", name: "Default Model" }, { value: ID + "/fast-model", name: "Fast Model" }] },
  { id: effortId, name: "Effort", category: "thought_level", type: "select", currentValue: "medium",
    options: [{ value: "low", name: "Low" }, { value: "medium", name: "Medium" }, { value: "high", name: "High" }] },
  ...(ID === "kiro" ? [{ id: "autopilot", name: "Autopilot", type: "select", currentValue: kiroAutopilot,
    options: [{ value: "on", name: "On" }, { value: "off", name: "Off" }] }] : []),
  ...(nativeMode ? [{ id: "mode", name: "Mode", category: "mode", type: "select", currentValue: nativeMode,
    options: [{ value: nativeMode, name: nativeMode }] }] : []),
];

let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", chunk => {
  buf += chunk;
  for (;;) {
    const nl = buf.indexOf("\\n");
    if (nl < 0) break;
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    handle(JSON.parse(line));
  }
});

function handle(msg) {
  if (msg.method === undefined && pendingPermission && msg.id === pendingPermission.rpcId) {
    const perm = pendingPermission;
    pendingPermission = null;
    const outcome = msg.result?.outcome;
    const approved = outcome?.outcome === "selected" && outcome?.optionId === "allow_once";
    if (approved) {
      send({ method: "session/update", params: { sessionId: perm.sessionId, update: {
        sessionUpdate: "tool_call_update", toolCallId: perm.toolCallId, status: "in_progress",
      } } });
      send({ method: "session/update", params: { sessionId: perm.sessionId, update: {
        sessionUpdate: "tool_call_update", toolCallId: perm.toolCallId, status: "completed",
        content: [{ type: "content", content: { type: "text", text: "PERM_APPROVED_OK\\n" } }],
      } } });
      send({ method: "session/update", params: { sessionId: perm.sessionId, update: {
        sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Approved and ran." },
      } } });
    } else {
      send({ method: "session/update", params: { sessionId: perm.sessionId, update: {
        sessionUpdate: "tool_call_update", toolCallId: perm.toolCallId, status: "failed",
        content: [{ type: "content", content: { type: "text", text: "Permission denied" } }],
      } } });
      send({ method: "session/update", params: { sessionId: perm.sessionId, update: {
        sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Command was declined." },
      } } });
    }
    const promptId = perm.promptId;
    activePrompt = null;
    send({ id: promptId, result: { stopReason: "end_turn" } });
    return;
  }

  const { id, method, params = {} } = msg;
  if (method === "initialize") {
    if (ID === "fx" && loggedOut) {
      send({ id, error: { code: -32600, message: "fx needs access to Vercel AI Gateway. Run fx login to sign in." } });
      return;
    }
    const caps = {
      loadSession: true,
      promptCapabilities: { image: true, audio: false, embeddedContext: true },
      mcpCapabilities: { http: true, sse: false },
      sessionCapabilities: (ID === "cursor" || ID === "kiro") ? { list: {} } : { list: {}, resume: {}, close: {} },
    };
    const result = {
      protocolVersion: 1,
      agentCapabilities: caps,
      ...(ID === "cursor"
        ? { authMethods: [{ id: "cursor_login", name: "Cursor Login" }] }
        : ID === "grok"
          ? {
              authMethods: [{ id: "cached_token", name: "Cached Token" }, { id: "grok.com", name: "Grok" }],
              _meta: {
                agentVersion: EXPECTED_VER,
                defaultAuthMethodId: loggedOut ? null : "cached_token",
                modelState: {
                  currentModelId: "grok-4.6",
                  availableModels: [
                    { modelId: "grok-4.6", name: "Grok 4.6" },
                    { modelId: "grok-4.6-mini", name: "Grok 4.6 Mini" },
                  ],
                },
              },
            }
          : { agentInfo: { name: ID, version: EXPECTED_VER }, authMethods: [] }),
    };
    send({ id, result });
    return;
  }

  if (method === "cursor/list_available_models" && ID === "cursor") {
    send({ id, result: {
      models: [
        { value: "cursor/default-model", name: "Cursor Default" },
        { value: "cursor/fast-model", name: "Cursor Fast" },
      ],
    } });
    return;
  }

  if (method === "authenticate") {
    if (ID === "cursor") {
      send({ id, error: { code: -32000, message: "Cursor must never call authenticate non-interactively" } });
      return;
    }
    if (loggedOut) {
      send({ id, error: { code: -32000, message: "Authentication required" } });
      return;
    }
    send({ id, result: {} });
    return;
  }

  if (method === "session/list") {
    send({ id, result: { sessions: Object.keys(loadSessions()).map(sessionId => ({ sessionId })) } });
    return;
  }

  if (method === "session/new") {
    if (loggedOut) {
      send({ id, error: { code: -32000, message: "Authentication required" } });
      return;
    }
    kiroAutopilot = "on";
    fxModeExplicitlyPinned = false;
    const sessions = loadSessions();
    const sessionId = ID + "_ses_" + (Object.keys(sessions).length + 1);
    sessions[sessionId] = { cwd: params.cwd, history: [] };
    saveSessions(sessions);
    send({ id, result: {
      sessionId,
      configOptions: configOptions(),
      ...(nativeMode && { modes: { currentModeId: nativeMode, availableModes: [{ id: nativeMode, name: nativeMode }] } }),
    } });
    return;
  }

  if (method === "session/resume" || method === "session/load") {
    if (loggedOut) {
      send({ id, error: { code: -32000, message: "Authentication required" } });
      return;
    }
    const sessions = loadSessions();
    if (!sessions[params.sessionId]) {
      send({ id, error: { code: -32602, message: "Session not found: " + params.sessionId } });
      return;
    }
    kiroAutopilot = "on";
    fxModeExplicitlyPinned = false;
    if (method === "session/load") {
      send({ method: "session/update", params: { sessionId: params.sessionId, update: {
        sessionUpdate: "agent_message_chunk", content: { type: "text", text: "REPLAYED_HISTORY_IGNORED" },
      } } });
    }
    send({ id, result: {
      configOptions: configOptions(),
      ...(nativeMode && { modes: { currentModeId: nativeMode, availableModes: [{ id: nativeMode, name: nativeMode }] } }),
    } });
    return;
  }

  if (method === "session/set_config_option") {
    if (params.configId === "model" && typeof params.value === "string") currentModel = params.value;
    if (ID === "kiro" && params.configId === "autopilot" && typeof params.value === "string") kiroAutopilot = params.value;
    if (ID === "fx" && params.configId === "mode" && params.value === "ask") fxModeExplicitlyPinned = true;
    send({ id, result: { configOptions: configOptions() } });
    return;
  }

  if (method === "session/set_mode") {
    send({ method: "session/update", params: { sessionId: params.sessionId, update: { sessionUpdate: "current_mode_update", currentModeId: params.modeId } } });
    send({ id, result: {} });
    return;
  }

  if (method === "session/cancel") {
    if (activePrompt) {
      const promptId = activePrompt.id;
      activePrompt = null;
      pendingPermission = null;
      send({ id: promptId, result: { stopReason: "cancelled" } });
    }
    return;
  }

  if (method === "session/prompt") {
    if (ID === "kiro" && kiroAutopilot !== "off") {
      send({ id, error: { code: -32000, message: "Kiro autopilot was not disabled before prompt" } });
      return;
    }
    if (ID === "fx" && !fxModeExplicitlyPinned) {
      send({ id, error: { code: -32000, message: "fx ask mode was not explicitly written before prompt" } });
      return;
    }
    const sid = params.sessionId;
    const text = (params.prompt || []).map(p => p.text || "").join(" ");
    if (text.includes("TRIGGER_FILE_URI_DIFF") && ID === "kiro") {
      const toolCallId = "call_kiro_diff_1";
      const filePath = join(stateDir, "edited.txt");
      writeFileSync(filePath, "before\\n");
      send({ method: "session/update", params: { sessionId: sid, update: {
        sessionUpdate: "tool_call", toolCallId, name: "edit", title: "edit edited.txt", kind: "edit", status: "completed",
        content: [{ type: "diff", path: "file://" + filePath, oldText: "before\\n", newText: "after\\n" }],
      } } });
      send({ method: "session/update", params: { sessionId: sid, update: {
        sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Edited file via file URI." },
      } } });
      send({ id, result: { stopReason: "end_turn" } });
      return;
    }
    if (text.includes("TRIGGER_CANCEL")) {
      activePrompt = { id, sessionId: sid };
      send({ method: "session/update", params: { sessionId: sid, update: {
        sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Working..." },
      } } });
      return;
    }
    if (text.includes("TRIGGER_PERMISSION")) {
      activePrompt = { id, sessionId: sid };
      const toolCallId = "call_perm_" + permSeq++;
      const call = {
        toolCallId, name: "shell", title: "echo PERM_APPROVED_OK", kind: "execute", status: "pending",
        rawInput: { command: "echo PERM_APPROVED_OK" },
      };
      send({ method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "tool_call", ...call } } });
      const rpcId = 1000 + permSeq;
      pendingPermission = { rpcId, promptId: id, sessionId: sid, toolCallId };
      send({
        id: rpcId,
        method: "session/request_permission",
        params: {
          sessionId: sid,
          toolCall: call,
          options: [
            { optionId: "allow_once", kind: "allow_once", name: "Allow once" },
            { optionId: "reject_once", kind: "reject_once", name: "Reject" },
          ],
        },
      });
      return;
    }
    if (text.includes("TRIGGER_TOOL")) {
      const toolCallId = "call_tool_1";
      send({ method: "session/update", params: { sessionId: sid, update: {
        sessionUpdate: "tool_call", toolCallId, name: "shell", title: "echo TOOL_OK", kind: "execute", status: "in_progress",
        rawInput: { command: "echo TOOL_OK" },
      } } });
      send({ method: "session/update", params: { sessionId: sid, update: {
        sessionUpdate: "tool_call_update", toolCallId, status: "completed",
        content: [{ type: "content", content: { type: "text", text: "TOOL_OK\\n" } }],
      } } });
      send({ method: "session/update", params: { sessionId: sid, update: {
        sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Tool completed: TOOL_OK" },
      } } });
      send({ id, result: { stopReason: "end_turn", usage: { inputTokens: 12, outputTokens: 6 } } });
      return;
    }
    send({ method: "session/update", params: { sessionId: sid, update: {
      sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Hello from " + ID + " (" + sid + ")" },
    } } });
    send({ method: "session/update", params: { sessionId: sid, update: {
      sessionUpdate: "usage_update", used: 100, size: 100000,
    } } });
    send({ id, result: { stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 5 } } });
    return;
  }

  send({ id, error: { code: -32601, message: "Method not found: " + method } });
}
`;
}

function opencodeFakeScript(spec: FakeRuntimeSpec): string {
  return `#!${process.execPath}
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const VERSION_OUT = ${JSON.stringify(spec.versionPrinted)};
const EXPECTED_VER = ${JSON.stringify(spec.expectedVersion)};
const argv = process.argv.slice(2);
const loggedOut = process.env.BOSUN_FAKE_LOGGED_OUT === "1";
const stateDir = process.env.BOSUN_FAKE_STATE_DIR || join(process.env.TMPDIR || "/tmp", "bosun-fake-opencode");
mkdirSync(stateDir, { recursive: true });
if (process.env.BOSUN_FAKE_ARGV_LOG) {
  appendFileSync(process.env.BOSUN_FAKE_ARGV_LOG, JSON.stringify({ id: "opencode", argv }) + "\\n");
}

// Guard: never invoked with auto-approve flags or OPENCODE_CONFIG_CONTENT override.
const forbidden = ["--auto", "--yolo", "--force", "--full-access"];
for (const flag of forbidden) {
  if (argv.includes(flag)) {
    process.stderr.write("Forbidden flag: " + flag + "\\n");
    process.exit(99);
  }
}

if (argv[0] === "--version" || argv[0] === "-v") {
  process.stdout.write(VERSION_OUT);
  process.exit(0);
}
if (argv[0] === "auth" && argv[1] === "list") {
  process.stdout.write(loggedOut ? "No authenticated integrations\\n" : "OpenCode Console  Default  stored\\n");
  process.exit(0);
}
if (argv[0] === "models") {
  process.stdout.write(loggedOut ? "" : "opencode/default-model\\nopencode/fast-model\\n");
  process.exit(0);
}

if (argv[0] !== "serve") {
  process.stderr.write("Unsupported fake opencode subcommand: " + argv.join(" ") + "\\n");
  process.exit(2);
}

const portIdx = argv.indexOf("--port");
const port = portIdx >= 0 ? Number(argv[portIdx + 1]) : 0;
const password = process.env.OPENCODE_SERVER_PASSWORD || "";
const expectedAuth = password ? "Basic " + Buffer.from("opencode:" + password).toString("base64") : "";
const sessionFile = join(stateDir, "sessions.json");
const loadSessions = () => existsSync(sessionFile) ? JSON.parse(readFileSync(sessionFile, "utf8")) : {};
const saveSessions = (s) => writeFileSync(sessionFile, JSON.stringify(s));

const subscribers = new Set();
let evtSeq = 1;
const publish = (type, data) => {
  const payload = "data: " + JSON.stringify({ id: "evt_" + evtSeq++, type, data }) + "\\n\\n";
  for (const sub of [...subscribers]) {
    try { sub.enqueue(new TextEncoder().encode(payload)); } catch { subscribers.delete(sub); }
  }
};

const pendingPerms = new Map();
const activeRuns = new Set();
let permSeq = 1;
let msgSeq = 1;

const server = Bun.serve({
  hostname: "127.0.0.1",
  port,
  idleTimeout: 120,
  async fetch(req) {
    if (expectedAuth && req.headers.get("authorization") !== expectedAuth) {
      return new Response("Unauthorized", { status: 401 });
    }
    const url = new URL(req.url);
    const path = url.pathname;
    if (req.method === "GET" && path === "/api/info") {
      return Response.json({ version: EXPECTED_VER, pid: process.pid });
    }
    if (req.method === "GET" && path === "/api/model") {
      return Response.json({
        data: [
          { id: "default-model", modelID: "default-model", providerID: "opencode", name: "Default Model" },
          { id: "fast-model", modelID: "fast-model", providerID: "opencode", name: "Fast Model" },
        ],
      });
    }
    if (req.method === "GET" && path === "/api/event") {
      let controllerRef;
      const stream = new ReadableStream({
        start(controller) {
          controllerRef = controller;
          subscribers.add(controller);
          controller.enqueue(new TextEncoder().encode("data: " + JSON.stringify({ id: "evt_0", type: "server.connected", data: {} }) + "\\n\\n"));
        },
        cancel() {
          if (controllerRef) subscribers.delete(controllerRef);
        },
      });
      return new Response(stream, { headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" } });
    }
    if (req.method === "POST" && path === "/api/session") {
      const body = await req.json();
      const hasAsk = Array.isArray(body.permissions) && body.permissions.some(r => r.effect === "ask");
      if (!hasAsk) return Response.json({ error: "missing ask permissions" }, { status: 400 });
      const sessions = loadSessions();
      const id = "opencode_ses_" + (Object.keys(sessions).length + 1);
      sessions[id] = { directory: body.location?.directory ?? process.cwd(), permissions: body.permissions };
      saveSessions(sessions);
      publish("session.created", { sessionID: id });
      return Response.json({ data: { id } });
    }

    const sessionMatch = path.match(/^\\/api\\/session\\/([^/]+)$/);
    if (sessionMatch) {
      const sid = decodeURIComponent(sessionMatch[1]);
      const sessions = loadSessions();
      if (!sessions[sid]) return new Response("Not Found", { status: 404 });
      if (req.method === "GET") return Response.json({ data: { id: sid, ...sessions[sid] } });
      if (req.method === "PATCH") {
        const patch = await req.json();
        sessions[sid] = { ...sessions[sid], ...patch };
        saveSessions(sessions);
        return Response.json({ data: { id: sid, ...sessions[sid] } });
      }
    }

    const modelMatch = path.match(/^\\/api\\/session\\/([^/]+)\\/model$/);
    if (req.method === "POST" && modelMatch) {
      const sid = decodeURIComponent(modelMatch[1]);
      const body = await req.json();
      publish("session.model.selected", { sessionID: sid, model: body.model });
      return new Response(null, { status: 204 });
    }

    const permListMatch = path.match(/^\\/api\\/session\\/([^/]+)\\/permission$/);
    if (req.method === "GET" && permListMatch) {
      const sid = decodeURIComponent(permListMatch[1]);
      const list = [...pendingPerms.values()].filter(p => p.sessionID === sid).map(p => ({ id: p.id }));
      return Response.json({ data: list });
    }

    const permReplyMatch = path.match(/^\\/api\\/session\\/([^/]+)\\/permission\\/([^/]+)\\/reply$/);
    if (req.method === "POST" && permReplyMatch) {
      const sid = decodeURIComponent(permReplyMatch[1]);
      const reqId = decodeURIComponent(permReplyMatch[2]);
      const body = await req.json();
      const perm = pendingPerms.get(reqId);
      if (!perm) return new Response("Not Found", { status: 404 });
      pendingPerms.delete(reqId);
      const approved = body.decision === "once" || body.decision === "always";
      publish("permission.replied", { sessionID: sid, requestID: reqId, reply: approved ? "once" : "reject" });
      queueMicrotask(() => {
        if (approved) {
          publish("session.tool.success", { sessionID: sid, id: perm.toolCallId, content: [{ type: "text", text: "PERM_APPROVED_OK\\n" }] });
          const mid = "msg_" + msgSeq++;
          publish("session.text.delta", { sessionID: sid, assistantMessageID: mid, ordinal: 0, delta: "Approved and ran." });
          publish("session.text.ended", { sessionID: sid, assistantMessageID: mid, ordinal: 0, text: "Approved and ran." });
        } else {
          publish("session.tool.failed", { sessionID: sid, id: perm.toolCallId, error: { message: "Permission denied" } });
          const mid = "msg_" + msgSeq++;
          publish("session.text.delta", { sessionID: sid, assistantMessageID: mid, ordinal: 0, delta: "Command was declined." });
          publish("session.text.ended", { sessionID: sid, assistantMessageID: mid, ordinal: 0, text: "Command was declined." });
        }
        activeRuns.delete(sid);
        publish("session.execution.succeeded", { sessionID: sid });
      });
      return new Response(null, { status: 204 });
    }

    const interruptMatch = path.match(/^\\/api\\/session\\/([^/]+)\\/interrupt$/);
    if (req.method === "POST" && interruptMatch) {
      const sid = decodeURIComponent(interruptMatch[1]);
      if (activeRuns.has(sid)) {
        activeRuns.delete(sid);
        publish("session.execution.interrupted", { sessionID: sid });
      }
      return new Response(null, { status: 204 });
    }

    const promptMatch = path.match(/^\\/api\\/session\\/([^/]+)\\/prompt$/);
    if (req.method === "POST" && promptMatch) {
      const sid = decodeURIComponent(promptMatch[1]);
      const body = await req.json();
      const text = String(body.text || "");
      const msgId = "msg_" + msgSeq++;
      activeRuns.add(sid);
      setTimeout(() => {
        publish("session.execution.started", { sessionID: sid });
        if (text.includes("TRIGGER_CANCEL")) {
          const aid = "msg_" + msgSeq++;
          publish("session.text.delta", { sessionID: sid, assistantMessageID: aid, ordinal: 0, delta: "Working..." });
          return;
        }
        if (text.includes("TRIGGER_PERMISSION")) {
          const toolCallId = "call_perm_" + permSeq;
          const reqId = "per_" + permSeq++;
          publish("session.tool.input.started", { sessionID: sid, id: toolCallId, name: "shell" });
          publish("session.tool.called", { sessionID: sid, id: toolCallId, name: "shell", input: { command: "echo PERM_APPROVED_OK" } });
          pendingPerms.set(reqId, { id: reqId, sessionID: sid, toolCallId });
          publish("permission.asked", {
            id: reqId, sessionID: sid, action: "shell", resources: ["echo PERM_APPROVED_OK"],
            source: { type: "tool", id: toolCallId },
          });
          return;
        }
        if (text.includes("TRIGGER_TOOL")) {
          const toolCallId = "call_tool_1";
          publish("session.tool.input.started", { sessionID: sid, id: toolCallId, name: "shell" });
          publish("session.tool.called", { sessionID: sid, id: toolCallId, name: "shell", input: { command: "echo TOOL_OK" } });
          publish("session.tool.success", { sessionID: sid, id: toolCallId, content: [{ type: "text", text: "TOOL_OK\\n" }] });
          const aid = "msg_" + msgSeq++;
          publish("session.text.delta", { sessionID: sid, assistantMessageID: aid, ordinal: 0, delta: "Tool completed: TOOL_OK" });
          publish("session.text.ended", { sessionID: sid, assistantMessageID: aid, ordinal: 0, text: "Tool completed: TOOL_OK" });
          publish("session.usage.updated", { sessionID: sid, tokens: { input: 12, output: 6, reasoning: 0, cache: { read: 0 } } });
          activeRuns.delete(sid);
          publish("session.execution.succeeded", { sessionID: sid });
          return;
        }
        const aid = "msg_" + msgSeq++;
        const reply = "Hello from opencode (" + sid + ")";
        publish("session.text.delta", { sessionID: sid, assistantMessageID: aid, ordinal: 0, delta: reply });
        publish("session.text.ended", { sessionID: sid, assistantMessageID: aid, ordinal: 0, text: reply });
        publish("session.usage.updated", { sessionID: sid, tokens: { input: 10, output: 5, reasoning: 0, cache: { read: 0 } } });
        activeRuns.delete(sid);
        publish("session.execution.succeeded", { sessionID: sid });
      }, 10);
      return Response.json({ data: { id: msgId, sessionID: sid } });
    }

    return new Response("Not Found", { status: 404 });
  },
});

process.stdout.write("server listening on http://127.0.0.1:" + server.port + "\\n");
process.on("SIGTERM", () => { server.stop(true); process.exit(0); });
process.on("SIGINT", () => { server.stop(true); process.exit(0); });
`;
}

function piFakeScript(spec: FakeRuntimeSpec): string {
  return `#!${process.execPath}
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const argv = process.argv.slice(2);
const loggedOut = process.env.BOSUN_FAKE_LOGGED_OUT === "1";
if (process.env.BOSUN_FAKE_ARGV_LOG) {
  appendFileSync(process.env.BOSUN_FAKE_ARGV_LOG, JSON.stringify({ id: "pi", argv }) + "\\n");
}

if (argv[0] === "--version" || argv[0] === "-v") {
  process.stdout.write(${JSON.stringify(spec.versionPrinted)});
  process.exit(0);
}
if (argv.includes("--list-models")) {
  process.stdout.write(loggedOut ? "No models available. Use /login to log into a provider.\\n" : "google/gemini-3-flash\\n");
  process.exit(0);
}

const argVal = (flag) => {
  const i = argv.indexOf(flag);
  return i >= 0 ? argv[i + 1] : undefined;
};
const sessionDir = argVal("--session-dir") || join(process.env.TMPDIR || "/tmp", "bosun-fake-pi");
const resumeFile = argVal("--session");
const extFile = argVal("-e") || argVal("--extension");
const noSession = argv.includes("--no-session");

let sessionFile = undefined;
if (!noSession) {
  mkdirSync(sessionDir, { recursive: true });
  sessionFile = resumeFile || join(sessionDir, "pi_session_" + Date.now() + "_" + Math.random().toString(36).slice(2) + ".jsonl");
  if (!existsSync(sessionFile)) writeFileSync(sessionFile, '{"type":"session","version":3}\\n');
}

const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
let model = { id: "gemini-3-flash", provider: "google", name: "Gemini 3 Flash" };
let activePrompt = false;
let pendingConfirm = null;

let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", chunk => {
  buf += chunk;
  for (;;) {
    const nl = buf.indexOf("\\n");
    if (nl < 0) break;
    const line = buf.slice(0, nl).replace(/\\r$/, "");
    buf = buf.slice(nl + 1);
    if (!line.trim()) continue;
    handle(JSON.parse(line));
  }
});

function handle(cmd) {
  if (cmd.type === "extension_ui_response" && pendingConfirm && cmd.id === pendingConfirm.uiId) {
    const p = pendingConfirm;
    pendingConfirm = null;
    if (cmd.confirmed === true) {
      send({ type: "tool_execution_start", toolCallId: p.toolCallId, toolName: "bash", args: { command: "echo PERM_APPROVED_OK" } });
      send({ type: "tool_execution_end", toolCallId: p.toolCallId, toolName: "bash", isError: false,
        result: { content: [{ type: "text", text: "PERM_APPROVED_OK\\n" }] } });
      send({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "Approved and ran." } });
      send({ type: "message_update", assistantMessageEvent: { type: "text_end", contentIndex: 0, content: "Approved and ran." } });
    } else {
      send({ type: "tool_execution_start", toolCallId: p.toolCallId, toolName: "bash", args: { command: "echo PERM_APPROVED_OK" } });
      send({ type: "tool_execution_end", toolCallId: p.toolCallId, toolName: "bash", isError: true,
        result: { content: [{ type: "text", text: "Denied by user" }] } });
      send({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "Command was declined." } });
      send({ type: "message_update", assistantMessageEvent: { type: "text_end", contentIndex: 0, content: "Command was declined." } });
    }
    activePrompt = false;
    send({ type: "agent_settled", aborted: false });
    return;
  }

  const id = cmd.id;
  if (cmd.type === "get_state") {
    send({ id, type: "response", command: "get_state", success: true, data: {
      model, thinkingLevel: "off", isStreaming: activePrompt, sessionId: "pi_ses_1",
      ...(sessionFile && { sessionFile }),
    } });
    return;
  }
  if (cmd.type === "get_available_models") {
    send({ id, type: "response", command: "get_available_models", success: true, data: {
      models: loggedOut ? [] : [
        { provider: "google", id: "gemini-3-flash", name: "Gemini 3 Flash" },
        { provider: "openrouter", id: "anthropic/claude-sonnet-4-6", name: "Claude Sonnet 4.6" },
      ],
    } });
    return;
  }
  if (cmd.type === "set_model") {
    model = { provider: cmd.provider || "google", id: cmd.modelId, name: cmd.modelId };
    send({ id, type: "response", command: "set_model", success: true, data: { model } });
    return;
  }
  if (cmd.type === "abort") {
    send({ id, type: "response", command: "abort", success: true });
    if (activePrompt) {
      activePrompt = false;
      pendingConfirm = null;
      send({ type: "agent_settled", aborted: true });
    }
    return;
  }
  if (cmd.type === "prompt") {
    const text = cmd.message || "";
    activePrompt = true;
    send({ id, type: "response", command: "prompt", success: true, data: { disposition: "started" } });
    send({ type: "agent_start" });
    if (text.includes("TRIGGER_CANCEL")) {
      send({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "Working..." } });
      return;
    }
    if (text.includes("TRIGGER_PERMISSION")) {
      if (!extFile) {
        send({ type: "message_update", assistantMessageEvent: { type: "error", error: "Approval extension missing" } });
        activePrompt = false;
        send({ type: "agent_settled", aborted: false });
        return;
      }
      const uiId = "ui-confirm-1";
      const toolCallId = "pi_call_perm_1";
      pendingConfirm = { uiId, toolCallId };
      send({
        type: "extension_ui_request",
        id: uiId,
        method: "confirm",
        title: "Bosun approval: bash",
        message: JSON.stringify({ toolCallId, toolName: "bash", input: { command: "echo PERM_APPROVED_OK" } }),
      });
      return;
    }
    if (text.includes("TRIGGER_TOOL")) {
      send({ type: "tool_execution_start", toolCallId: "pi_call_1", toolName: "bash", args: { command: "echo TOOL_OK" } });
      send({ type: "tool_execution_end", toolCallId: "pi_call_1", toolName: "bash", isError: false,
        result: { content: [{ type: "text", text: "TOOL_OK\\n" }] } });
      send({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "Tool completed: TOOL_OK" } });
      send({ type: "message_update", assistantMessageEvent: { type: "text_end", contentIndex: 0, content: "Tool completed: TOOL_OK" } });
      activePrompt = false;
      send({ type: "agent_settled", aborted: false });
      return;
    }
    send({ type: "message_update", usage: { input: 10, output: 5, cacheRead: 0 },
      assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "Hello from pi" } });
    send({ type: "message_update", assistantMessageEvent: { type: "text_end", contentIndex: 0, content: "Hello from pi" } });
    activePrompt = false;
    send({ type: "agent_settled", aborted: false });
    return;
  }
  send({ id, type: "response", command: cmd.type || "unknown", success: false, error: "Unknown command" });
}
`;
}

/** Writes executable fake CLI binaries for the requested runtimes into `binDir` and returns their paths. */
export function writeFakeRuntimeClis(binDir: string, ids: readonly NewRuntimeId[] = NEW_RUNTIME_IDS): Record<NewRuntimeId, string> {
  mkdirSync(binDir, { recursive: true });
  const paths = {} as Record<NewRuntimeId, string>;
  for (const id of ids) {
    const spec = FAKE_RUNTIME_SPECS[id];
    const file = join(binDir, spec.command);
    const source = spec.protocol === "pi_rpc"
      ? piFakeScript(spec)
      : spec.protocol === "opencode_http"
        ? opencodeFakeScript(spec)
        : acpFakeScript(id as Exclude<NewRuntimeId, "pi" | "opencode">, spec);
    writeFileSync(file, source);
    chmodSync(file, 0o700);
    paths[id] = file;
  }
  return paths;
}
