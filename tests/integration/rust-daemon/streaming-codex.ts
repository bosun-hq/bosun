// A stand-in for `codex app-server` that streams its reply. `STREAM [pieces, ms]` sends the pieces that far apart,
// `WAIT` never ends, `SILENT` never says anything, `ASK` wants a command approved,
// `SERVE` starts a web server on this machine, `LIMIT` ends at the usage limit, `LARGE n` answers with n characters,
// `IMAGE base64` generates that picture, and every other prompt is echoed.
// A file `version` in the Codex home sets the version it claims to be.
import { appendFileSync, existsSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

const home = realpathSync(process.env.CODEX_HOME ?? join(process.env.HOME!, ".codex"));
const version = existsSync(join(home, "version")) ? readFileSync(join(home, "version"), "utf8").trim() : "0.177.0";
if (process.argv.includes("--version")) {
  console.log(`codex-cli ${version}`);
  process.exit(0);
}

/** A session file as `thread/read` shows it. */
function saved(id: string) {
  const name = readdirSync(join(home, "sessions"), { recursive: true }).map(String).find(name => name.endsWith(`${id}.jsonl`))!;
  const path = join(home, "sessions", name);
  const head = JSON.parse(readFileSync(path, "utf8").split("\n", 1)[0]!).payload;
  return { id, path, cwd: head.cwd, cliVersion: version, status: { type: "notLoaded" }, ephemeral: false,
    forkedFromId: head.forked_from_id ?? null, attachedToThreadId: null };
}

/** A new session file that refers to the lines of `source`. */
function branch(source: ReturnType<typeof saved>) {
  const id = crypto.randomUUID();
  const lines = readFileSync(source.path, "utf8");
  const ordinal = lines.split("\n").length - 1;
  const payload = { id, cwd: source.cwd, originator: "Bosun", history_mode: "paginated", forked_from_id: source.id,
    history_base: { thread_id: source.id, end_ordinal_exclusive: ordinal, end_byte_offset: Buffer.byteLength(lines) } };
  writeFileSync(source.path.replace(source.id, id), JSON.stringify({ timestamp: new Date().toISOString(), ordinal, type: "session_meta", payload }) + "\n");
  return saved(id);
}
const send = (message: object) => process.stdout.write(JSON.stringify(message) + "\n");
let thread = "";
let active: { id: string; stopped: boolean } | undefined;
let turns = 0;
let answered = () => {};

async function turn(prompt: string, live: NonNullable<typeof active>) {
  if (prompt.includes("SILENT")) return;
  if (prompt.includes("LIMIT")) {
    active = undefined;
    const error = { message: "You've hit your usage limit", codexErrorInfo: "usageLimitExceeded" };
    return send({ method: "turn/completed", params: { threadId: thread, turn: { id: live.id, status: "failed", error } } });
  }
  if (prompt.includes("SERVE")) {
    const serve = `Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("Bosun HTTP fixture") }); await Bun.stdin.text(); process.exit()`;
    Bun.spawn([process.execPath, "-e", serve], { stdin: "pipe", stdout: "ignore", stderr: "ignore" });
  }
  const item = { type: "agentMessage", id: `msg_${crypto.randomUUID()}`, text: "" };
  const at = { threadId: thread, turnId: live.id };
  const stream = /STREAM (\[.*\])/.exec(prompt);
  const large = /LARGE (\d+)/.exec(prompt);
  const [pieces, gap] = stream ? JSON.parse(stream[1]!) as [string[], number] : [[large ? "x".repeat(Number(large[1])) : `ok: ${prompt}`], 0];
  send({ method: "item/started", params: { ...at, item } });
  let text = "";
  for (const piece of pieces) {
    if (live.stopped) break;
    text += piece;
    send({ method: "item/agentMessage/delta", params: { ...at, itemId: item.id, delta: piece } });
    await Bun.sleep(gap);
  }
  const image = /IMAGE (\S+)/.exec(prompt);
  if (image) {
    const picture = { type: "imageGeneration", id: `ig_${crypto.randomUUID()}`, revisedPrompt: "a picture", status: "completed", result: image[1] };
    send({ method: "item/started", params: { ...at, item: { ...picture, status: "inProgress", result: null } } });
    send({ method: "item/completed", params: { ...at, item: picture } });
  }
  const context = /CONTEXT (\d+)/.exec(prompt);
  if (context) {
    const last = { inputTokens: Number(context[1]), cachedInputTokens: 0, outputTokens: 1, reasoningOutputTokens: 0, totalTokens: Number(context[1]) + 1 };
    send({ method: "thread/tokenUsage/updated", params: { ...at, tokenUsage: { last, total: last, modelContextWindow: 1000 } } });
  }
  if (prompt.includes("ASK")) {
    send({ id: 900, method: "item/commandExecution/requestApproval", params: { ...at, itemId: "cmd_1", command: "make deploy", cwd: process.cwd() } });
    await new Promise<void>(resolve => { answered = resolve; });
  }
  while (prompt.includes("WAIT") && !live.stopped) await Bun.sleep(10);
  if (!live.stopped) send({ method: "item/completed", params: { ...at, item: { ...item, text } } });
  active = undefined;
  send({ method: "turn/completed", params: { threadId: thread, turn: { id: live.id, status: live.stopped ? "interrupted" : "completed" } } });
}

for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (id === 900 && method === undefined) { answered(); continue; }
  const reply = (result: unknown) => send({ id, result });
  switch (method) {
    case "thread/start":
    case "thread/resume":
      thread = params.threadId ?? "native-" + crypto.randomUUID();
      reply({ thread: { id: thread } });
      break;
    case "turn/start": {
      const prompt = params.input.map((block: { text?: string }) => block.text ?? "").join("\n");
      appendFileSync(process.env.TURNS_LOG!, JSON.stringify({ thread, prompt }) + "\n");
      active = { id: `turn-${process.pid}-${++turns}`, stopped: false };
      reply({ turn: { id: active.id, status: "inProgress" } });
      void turn(prompt, active);
      break;
    }
    case "turn/steer": reply({ turnId: active?.id }); break;
    case "turn/interrupt": if (active) active.stopped = true; reply({}); break;
    case "account/rateLimits/read":
      reply({ rateLimits: { limitId: "codex", primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: Math.floor(Date.now() / 1000) + 3600 } } });
      break;
    case "initialize": reply({ userAgent: `Bosun/${version} (test)`, codexHome: home }); break;
    case "thread/read": reply({ thread: saved(params.threadId) }); break;
    case "thread/goal/get": reply({ goal: null }); break;
    case "thread/fork": reply({ thread: branch(saved(params.threadId)), model: params.model, modelProvider: params.modelProvider, cwd: params.cwd,
      approvalPolicy: params.approvalPolicy, approvalsReviewer: params.approvalsReviewer, activePermissionProfile: { id: params.permissions, extends: null },
      sandbox: { type: "readOnly", networkAccess: false }, runtimeWorkspaceRoots: [params.cwd] }); break;
    case "config/read": reply({ config: {} }); break;
    case "model/list": reply({ data: [{ id: "gpt-test", model: "gpt-test", displayName: "Test", isDefault: true,
      defaultReasoningEffort: "low", supportedReasoningEfforts: ["low", "high"].map(reasoningEffort => ({ reasoningEffort, description: "" })) }] }); break;
    case "account/read": reply({ account: { type: "chatgpt", email: "fixture@example.test", planType: "pro" },
      userId: "fixture", workspaceRouting: { chatgptAccountId: "fixture" } }); break;
    default: if (id !== undefined) reply({ data: [] });
  }
}
process.exit();
