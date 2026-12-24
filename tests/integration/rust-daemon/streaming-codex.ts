// A stand-in for `codex app-server` that streams its reply. `STREAM [pieces, ms]` sends the pieces that far apart,
// `WAIT` never ends, `SILENT` never says anything, `ASK` wants a command approved,
// `SERVE` starts a web server on this machine, `LIMIT` ends at the usage limit, `LARGE n` answers with n characters, and every other prompt is echoed.
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

if (process.argv.includes("--version")) {
  console.log("codex-cli 0.177.0");
  process.exit(0);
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
    case "config/read": reply({ config: {} }); break;
    case "model/list": reply({ data: [{ id: "gpt-test", model: "gpt-test", displayName: "Test", isDefault: true,
      defaultReasoningEffort: "low", supportedReasoningEfforts: ["low", "high"].map(reasoningEffort => ({ reasoningEffort, description: "" })) }] }); break;
    case "account/read": reply({ account: { type: "chatgpt", email: "fixture@example.test", planType: "pro" },
      userId: "fixture", workspaceRouting: { chatgptAccountId: "fixture" } }); break;
    default: if (id !== undefined) reply({ data: [] });
  }
}
