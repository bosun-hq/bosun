// A stand-in for `codex app-server` that a real daemon can start. A prompt line `RUN [...]` is a script, and every
// other prompt is echoed. Tool calls go over HTTP to the daemon's own Bosun tools, as the real Codex makes them.
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

export type Step =
  | { call: string; args: Record<string, unknown>; as?: string }
  | { say: string }
  /** Begin a message that never ends. */
  | { write: string }
  /** Wait until the test releases this name. */
  | { hold: string }
  /** Stop at the usage limit unless the test has released this name. */
  | { limit: string }
  | { sleep: number }
  /** Wait for a steer, whose text becomes `$steer`. */
  | { steer: true }
  /** Ask the user about a command. The decision becomes `$decision`. */
  | { approve: string }
  /** Read a file, whose SHA-256 becomes `$digest`. */
  | { digest: string }
  /** Run a command in the folder of the thread. What it prints becomes `$out`. */
  | { sh: string }
  /** Start a command that outlives this process unless its whole group is stopped. */
  | { background: true };

export const run = (...steps: Step[]) => "RUN " + JSON.stringify(steps);

if (import.meta.main) {
  const control = process.argv[2]!;
  if (process.argv.includes("--version")) {
    console.log("codex-cli 0.177.0");
    process.exit(0);
  }
  const log = (entry: object) => appendFileSync(join(control, "turns.jsonl"), JSON.stringify({ pid: process.pid, ...entry }) + "\n");
  const send = (message: object) => process.stdout.write(JSON.stringify(message) + "\n");
  let tools: { url: string; headers: Record<string, string> } | undefined;
  let thread = "";
  let folder = process.cwd();
  let turns = 0;
  let active: { id: string; steers: string[]; interrupted: boolean } | undefined;
  let requests = 0;
  const replies = new Map<number, (result: any) => void>();

  const callTool = async (name: string, args: unknown) => {
    const response = await fetch(tools!.url, {
      method: "POST", headers: { ...tools!.headers, "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++requests, method: "tools/call", params: { name, arguments: args } }),
      signal: AbortSignal.timeout(170_000),
    });
    const reply = await response.json() as any;
    const text = reply.result?.content?.[0]?.text;
    let value: unknown = typeof text === "string" ? text : reply;
    // Some tools answer in plain words.
    if (typeof text === "string") try { value = JSON.parse(text); } catch { /* keep the words */ }
    return { value: reply.result?.isError ? { error: value } : value, content: reply.result?.content ?? [] };
  };

  /** Splits the line that tells a subtask who wrote its message from the message. */
  const signed = (text: string): [string | undefined, string] => {
    const from = /^\[from the ([^\n]+)\]\n/.exec(text);
    return from ? [from[1], text.slice(from[0].length)] : [undefined, text];
  };

  async function turn(input: string, id: string) {
    const [from, prompt] = signed(input);
    // Like a real model, it goes on with the work that the conversation asked for last.
    const memory = join(control, `${thread}.txt`);
    const goesOn = prompt.startsWith("Continue where you left off.") && existsSync(memory);
    const work = goesOn ? readFileSync(memory, "utf8") : prompt;
    writeFileSync(memory, work);
    const live = active!;
    const vars: Record<string, unknown> = {};
    const fill = (value: unknown): unknown => {
      if (typeof value === "string") {
        const whole = /^\$([\w.]+)$/.exec(value);
        const read = (path: string) => path.split(".").reduce<any>((at, key) => at?.[key], vars);
        if (whole && whole[1]!.split(".")[0]! in vars) return read(whole[1]!);
        // A nested script keeps its own variables.
        if (value.startsWith("RUN ")) return value;
        return value.replace(/\$\{([\w.]+)\}/g, (_, path) => {
          const found = read(path);
          return typeof found === "string" ? found : JSON.stringify(found);
        });
      }
      if (Array.isArray(value)) return value.map(fill);
      if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, fill(v)]));
      return value;
    };
    const wait = async (done: () => boolean) => { while (!done() && !live.interrupted) await Bun.sleep(10); };
    const say = (text: string) => {
      const item = { type: "agentMessage", id: `msg_${crypto.randomUUID()}`, text };
      send({ method: "item/started", params: { threadId: thread, turnId: id, item: { ...item, text: "" } } });
      send({ method: "item/completed", params: { threadId: thread, turnId: id, item } });
    };
    const files = /^Read the attached local files as needed: (\[.*\])$/m.exec(prompt);
    log({ event: "turn", thread, prompt, from, ...(files && { files: JSON.parse(files[1]!).map((path: string) => readFileSync(path, "utf8")) }) });
    // Context from an earlier attempt comes first and may quote its script.
    const script = work.split("\n").findLast(line => line.startsWith("RUN "));
    let steps: Step[] = [{ say: "ok: " + prompt }];
    if (script) steps = JSON.parse(script.slice(4));
    let error: object | undefined;
    for (const step of steps) {
      if (live.interrupted) break;
      if ("limit" in step) {
        if (existsSync(join(control, step.limit))) continue;
        error = { message: "You've hit your usage limit", codexErrorInfo: "usageLimitExceeded" };
        break;
      }
      if ("call" in step) {
        const args = fill(step.args);
        const item = { type: "mcpToolCall", id: `call_${crypto.randomUUID()}`, server: "bosun", tool: step.call, arguments: args,
          environmentId: null, pluginId: null };
        send({ method: "item/started", params: { threadId: thread, turnId: id, item: { ...item, status: "inProgress" } } });
        const { value: result, content } = await callTool(step.call, args).catch(error => ({ value: { error: String(error) }, content: [] }));
        log({ event: "tool", thread, name: step.call, args, result });
        if (step.as) vars[step.as] = result;
        send({ method: "item/completed", params: { threadId: thread, turnId: id, item: { ...item, status: "completed",
          result: { content } } } });
      } else if ("say" in step) say(fill(step.say) as string);
      else if ("write" in step) {
        const item = { type: "agentMessage", id: `msg_${crypto.randomUUID()}`, text: "" };
        send({ method: "item/started", params: { threadId: thread, turnId: id, item } });
        send({ method: "item/agentMessage/delta", params: { threadId: thread, turnId: id, itemId: item.id, delta: step.write } });
      } else if ("hold" in step) await wait(() => existsSync(join(control, step.hold)));
      else if ("digest" in step) {
        vars.digest = new Bun.CryptoHasher("sha256").update(readFileSync(fill(step.digest) as string)).digest("hex");
      } else if ("sh" in step) {
        const who = ["-c", "user.name=Child", "-c", "user.email=child@example.test"];
        const done = Bun.spawnSync(["sh", "-ec", `git() { command git ${who.join(" ")} "$@"; }\n${step.sh}`], { cwd: folder });
        vars.out = done.stdout.toString().trim();
        log({ event: "sh", thread, text: step.sh, result: { code: done.exitCode, out: vars.out, err: done.stderr.toString() } });
        if (done.exitCode) { error = { message: done.stderr.toString() || "command failed" }; break; }
      } else if ("sleep" in step) await Bun.sleep(step.sleep);
      else if ("steer" in step) {
        await wait(() => live.steers.length > 0);
        vars.steer = live.steers.shift();
      } else if ("background" in step) {
        const child = Bun.spawn(["sleep", "300"], { stdio: ["ignore", "ignore", "ignore"] });
        log({ event: "background", child: child.pid });
      } else {
        const item = { type: "commandExecution", id: `cmd_${crypto.randomUUID()}`, command: step.approve, cwd: process.cwd(), status: "inProgress" };
        send({ method: "item/started", params: { threadId: thread, turnId: id, item } });
        const request = 10_000 + ++requests;
        const answer = new Promise<any>(resolve => replies.set(request, resolve));
        send({ id: request, method: "item/commandExecution/requestApproval", params: { threadId: thread, turnId: id, itemId: item.id,
          command: step.approve, cwd: process.cwd(), reason: null } });
        vars.decision = (await answer)?.decision;
        log({ event: "decision", thread, decision: vars.decision });
        send({ method: "item/completed", params: { threadId: thread, turnId: id, item: { ...item, status: "completed", exitCode: 0 } } });
      }
    }
    active = undefined;
    log({ event: "end", thread, interrupted: live.interrupted });
    send({ method: "turn/completed", params: { threadId: thread, turn: { id, status: live.interrupted ? "interrupted" : error ? "failed" : "completed",
      ...(error && { error }) } } });
  }

  for await (const line of createInterface({ input: process.stdin })) {
    const message = JSON.parse(line);
    if (message.method === undefined) {
      replies.get(message.id)?.(message.result);
      replies.delete(message.id);
      continue;
    }
    const params = message.params ?? {};
    const reply = (result: unknown) => send({ id: message.id, result });
    switch (message.method) {
      case "initialized": break;
      case "thread/start":
      case "thread/resume": {
        // How many more starts the test wants refused.
        const refusals = join(control, "refuse-starts");
        const left = existsSync(refusals) ? Number(readFileSync(refusals, "utf8")) : 0;
        if (left > 0) {
          writeFileSync(refusals, String(left - 1));
          log({ event: "refused" });
          send({ id: message.id, error: { code: -32600, message: "start refused" } });
          break;
        }
        const server = params.config?.["mcp_servers.bosun"];
        if (server) tools = { url: server.url, headers: server.http_headers };
        folder = params.cwd ?? folder;
        thread = params.threadId ?? "native-" + crypto.randomUUID();
        log({ event: message.method, thread });
        reply({ thread: { id: thread } });
        break;
      }
      case "turn/start": {
        const id = `turn-${process.pid}-${++turns}`;
        active = { id, steers: [], interrupted: false };
        reply({ turn: { id, status: "inProgress" } });
        send({ method: "turn/started", params: { threadId: thread, turn: { id } } });
        void turn(params.input.map((block: any) => block.text ?? "").join("\n"), id);
        break;
      }
      case "turn/steer": {
        const [from, text] = signed(params.input[0].text);
        log({ event: "steer", thread, text, from });
        active?.steers.push(text);
        reply({ turnId: active?.id });
        break;
      }
      case "turn/interrupt":
        if (active) active.interrupted = true;
        reply({});
        break;
      case "config/read": reply({ config: {} }); break;
      case "model/list": reply({ data: [{ id: "gpt-test", model: "gpt-test", displayName: "Test", isDefault: true }] }); break;
      case "account/read": reply({ account: { type: "chatgpt", email: "fixture@example.test", planType: "pro" }, userId: "u",
        workspaceRouting: { chatgptAccountId: "w" } }); break;
      case "account/rateLimits/read":
        reply({ rateLimits: { limitId: "codex", primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: Math.floor(Date.now() / 1000) + 3600 } } });
        break;
      default: if (message.id !== undefined) reply({ data: [] });
    }
  }
}
