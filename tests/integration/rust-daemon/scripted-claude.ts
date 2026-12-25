// A stand-in for Claude Code's stream-json mode. A prompt `ASK <command>` requests that command and reports the
// decision, `CALL <tool> <arguments>` calls one of the daemon's own Bosun tools, and `HOLD` never ends. Like a busy Claude, it does not leave when its input closes.
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { claudeTurn, USES_TOKENS } from "../usage-logs.fixture.ts";

const control = process.argv[2]!;
if (process.argv.includes("--version")) {
  console.log("2.1.0 (Claude Code)");
  process.exit(0);
}
if (process.argv.includes("auth")) {
  console.log(JSON.stringify({ loggedIn: true, authMethod: "claude.ai" }));
  process.exit(0);
}
const log = (entry: object) => appendFileSync(join(control, "turns.jsonl"), JSON.stringify({ pid: process.pid, ...entry }) + "\n");
const send = (message: object) => process.stdout.write(JSON.stringify(message) + "\n");
const resume = process.argv.indexOf("--resume");
const session_id = resume > 0 ? process.argv[resume + 1]! : crypto.randomUUID();
const finish = (text: string) => {
  send({ type: "assistant", message: { id: "msg_" + crypto.randomUUID(), role: "assistant", content: [{ type: "text", text }] }, session_id });
  send({ type: "result", subtype: "success", is_error: false, result: text, session_id, usage: { input_tokens: 1, output_tokens: 1 } });
};
// The daemon's usage check does leave, or a killed daemon would leave it running after the tests.
if (!process.argv.includes("--no-session-persistence")) setInterval(() => {}, 1_000);
for await (const line of createInterface({ input: process.stdin })) {
  const message = JSON.parse(line);
  if (message.type === "control_response") {
    log({ event: "decision", decision: JSON.stringify(message.response) });
    finish("decided");
  } else if (message.type === "user") {
    const content = message.message.content;
    const prompt = typeof content === "string" ? content : content.map((block: any) => block.text ?? "").join("\n");
    log({ event: "turn", prompt, ...(resume > 0 && { resume: session_id }) });
    send({ type: "system", subtype: "init", session_id, model: "claude-test" });
    if (prompt.startsWith("ASK ")) {
      send({ type: "control_request", request_id: "req_" + crypto.randomUUID(),
        request: { subtype: "can_use_tool", tool_name: "Bash", input: { command: prompt.slice(4) }, tool_use_id: "toolu_1" } });
    } else if (prompt.startsWith("CALL ")) {
      const [, name, args] = /^CALL (\w+) (.*)$/.exec(prompt)!;
      const { url, headers } = JSON.parse(process.argv[process.argv.indexOf("--mcp-config") + 1]!).mcpServers.bosun;
      const response = await fetch(url, {
        method: "POST", headers: { ...headers, "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: crypto.randomUUID(), method: "tools/call", params: { name, arguments: JSON.parse(args!) } }),
      });
      const { result } = await response.json() as any;
      const value = JSON.parse(result.content[0].text);
      log({ event: "tool", name, result: result.isError ? { error: value } : value });
      finish("called");
    } else if (!prompt.startsWith("HOLD")) {
      finish("ok: " + prompt);
      // This one saves its session a moment after it answers, and leaves.
      if (prompt.includes(USES_TOKENS)) setTimeout(() => { claudeTurn(join(process.env.HOME!, ".claude"), session_id); process.exit(0); }, 300);
    }
  }
}
