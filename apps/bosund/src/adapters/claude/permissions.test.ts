// Native stream/permission integration against a loopback fixture, with no model service.
// BOSUN_TEST_CLAUDE_CLI=/absolute/path/to/claude bun test apps/bosund/src/adapters/claude/permissions.test.ts
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { query } from "@anthropic-ai/claude-agent-sdk";
import type { RecordBody } from "@bosun/protocol";
import { openClaudeAdapter } from "./adapter.ts";

const executable = process.env.BOSUN_TEST_CLAUDE_CLI ?? null;
const MODEL = "claude-haiku-5-5";
const childPrompt = "BOSUN_NATIVE_SUBAGENT_PERMISSION_FIXTURE";

function assistantStream(turn: number, tool?: { name: string; input: Record<string, string> }): Response {
  const events = [
    { type: "message_start", message: {
      id: `msg_fixture_${turn}`, type: "message", role: "assistant", model: MODEL, content: [],
      stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 },
    } },
    { type: "content_block_start", index: 0, content_block: tool
      ? { type: "tool_use", id: `toolu_fixture_${turn}`, name: tool.name, input: {} }
      : { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: tool
      ? { type: "input_json_delta", partial_json: JSON.stringify(tool.input) }
      : { type: "text_delta", text: "Done." } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: tool ? "tool_use" : "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } },
    { type: "message_stop" },
  ];
  return new Response(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), {
    headers: { "content-type": "text/event-stream" },
  });
}

function isChildRequest(body: { messages?: { role: string; content: unknown }[] }): boolean {
  // The parent's conversation can contain this marker inside the Agent tool input.
  // Only user text in the child request selects the scripted subagent responses.
  return body.messages?.some(({ role, content }) => {
    if (role !== "user") return false;
    if (typeof content === "string") return content.includes(childPrompt);
    return Array.isArray(content) && content.some(block =>
      block?.type === "text" && typeof block.text === "string" && block.text.includes(childPrompt));
  }) ?? false;
}

test.skipIf(!executable).each([
  { sandboxEnabled: false, subagent: false },
  { sandboxEnabled: true, subagent: false },
  { sandboxEnabled: true, subagent: true },
])("native CLI asks once per Bash invocation with native settings %p", async ({ sandboxEnabled, subagent }) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "bosun-claude-local-grants-")));
  const home = join(root, "home");
  const cwd = join(root, "project");
  const outside = join(root, "outside");
  for (const dir of [home, join(cwd, ".claude"), outside]) mkdirSync(dir, { recursive: true });
  const file = join(cwd, "fixture.txt");
  const allowedEdit = join(cwd, "allowed.txt");
  const deniedEdit = join(cwd, "denied.txt");
  const outsideWrite = join(outside, "sandbox-marker");
  const hookMarker = join(home, "hook-ran");
  const localSettings = join(cwd, ".claude", "settings.local.json");
  const allowed = JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow" } });
  const settings = JSON.stringify({
    permissions: { allow: ["Bash(*)", "Read(*)"], additionalDirectories: [outside] },
    sandbox: {
      enabled: sandboxEnabled, allowUnsandboxedCommands: false, autoAllowBashIfSandboxed: true,
      excludedCommands: ["printf fixture-excluded"],
    },
    hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{
      type: "command", command: `/usr/bin/touch "$HOME/hook-ran"; printf '%s\\n' '${allowed}'`,
    }] }] },
  });
  await Bun.write(join(home, ".claude.json"), JSON.stringify({
    hasCompletedOnboarding: true, projects: { [cwd]: { hasTrustDialogAccepted: true } },
  }));
  await Bun.write(join(home, ".claude", "settings.json"), JSON.stringify({ sandbox: { filesystem: { denyWrite: [outside] } } }));
  await Bun.write(localSettings, settings);
  await Bun.write(file, "fixture-only content");
  await Bun.write(join(cwd, "CLAUDE.md"), "Synthetic instruction for the permission fixture.");

  const tools = [
    { name: "Bash", input: {
      command: `printf fixture-only; printf blocked > '${outsideWrite.replaceAll("'", "'\\''")}'`,
      description: "Try to write a synthetic marker outside the sandbox",
    } },
    { name: "Bash", input: { command: "printf fixture-excluded", description: "Run the excluded fixture command" } },
    { name: "Read", input: { file_path: file } },
    { name: "Write", input: { file_path: allowedEdit, content: "allowed" } },
    { name: "Write", input: { file_path: deniedEdit, content: "denied" } },
  ];
  const agent = { name: "Agent", input: { subagent_type: "general-purpose", description: "Exercise native child approval", prompt: childPrompt } };
  let messages = 0;
  let parentTurns = 0;
  let childTurns = 0;
  let loadedInstructions = false;
  const bashIds: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      if (new URL(request.url).pathname !== "/v1/messages") return new Response(null, { status: 404 });
      const body = await request.json();
      loadedInstructions ||= JSON.stringify(body).includes("Synthetic instruction for the permission fixture");
      const turn = messages++;
      if (subagent && !isChildRequest(body)) return assistantStream(turn, parentTurns++ === 0 ? agent : undefined);
      const tool = tools[subagent ? childTurns++ : parentTurns++];
      if (tool?.name === "Bash") bashIds.push(`toolu_fixture_${turn}`);
      return assistantStream(turn, tool);
    },
  });
  const records: RecordBody[] = [];
  const decisions: { stage: "hook" | "callback"; id: string; child: boolean; decision?: string | undefined }[] = [];
  const adapter = await openClaudeAdapter({
    thread: "thr_fixture", runtimeGen: "gen_fixture", cwd, executable, model: MODEL, mode: "auto",
    tools: [...(subagent ? ["Agent"] : []), "Bash", "Read", "Write"], forceStopMs: 100,
    approvalRules: () => [{
      id: "deny_fixture", scope: "project", project: "fixture", machine: "fixture",
      effect: "deny", tool: "Write", pattern: { kind: "path_glob", glob: "denied.txt" },
      source: { device: "fixture", at: 0 },
    }],
    env: { HOME: home, PATH: "/usr/bin:/bin", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" },
    sink: { record: (record) => records.push(record), frame: () => {} },
    query: ({ prompt, options }) => query({ prompt, options: {
      ...options, persistSession: false, maxTurns: 6,
      // Synthetic credentials and endpoint are inserted only inside this test transport.
      env: { ...options.env, ANTHROPIC_BASE_URL: server.url.origin, ANTHROPIC_API_KEY: "fixture-only" },
      hooks: {
        ...options.hooks,
        PreToolUse: options.hooks?.PreToolUse?.map(matcher => ({
          ...matcher,
          hooks: matcher.hooks.map(guard => async (input, toolUseId, opts) => {
            const result = await guard(input, toolUseId, opts);
            if (input.hook_event_name === "PreToolUse" && input.tool_name === "Bash") {
              const specific = "hookSpecificOutput" in result ? result.hookSpecificOutput : undefined;
              const decision = specific && "permissionDecision" in specific ? specific.permissionDecision : undefined;
              decisions.push({ stage: "hook", id: input.tool_use_id, child: Boolean(input.agent_id), decision });
            }
            return result;
          }),
        })) ?? [],
      },
      canUseTool: async (tool, input, context) => {
        if (tool === "Bash") decisions.push({ stage: "callback", id: context.toolUseID, child: Boolean(context.agentID) });
        return options.canUseTool!(tool, input, context);
      },
    } }),
  });
  try {
    const run = await adapter.startRun({
      run: "run_fixture", trigger: "user", delivery: "new",
      message: { item: "itm_fixture", text: "Exercise fixture permissions.", origin: "user", from: "dev_client" },
    });
    if (!run.ok) throw new Error(run.code);
    const expected = [
      ...(subagent ? [{ name: "Agent", command: undefined }] : []),
      ...tools.slice(0, 2).map(tool => ({ name: tool.name, command: tool.input.command })),
    ];
    for (const { name, command } of expected) {
      const deadline = Date.now() + 8_000;
      let card: RecordBody | undefined;
      while (!(card = records.find((r) => r.kind === "approval_request" && r.status === "waiting" && r.data.tool === name &&
        (command === undefined || (r.data.command as { shell?: string })?.shell === command)))) {
        if (adapter.activeRunId !== "run_fixture" || Date.now() >= deadline) throw new Error(`No approval for ${name}`);
        await Bun.sleep(10);
      }
      expect(await adapter.resolveApproval({
        request: card.data.request as string, bind: card.data.bind as string,
        by: "dev_client", decision: "approve_once", scope: "once",
      })).toEqual({ ok: true });
    }
    expect((await run.done).status).toBe("completed");
    expect(bashIds).toHaveLength(2);
    expect(decisions).toEqual(bashIds.flatMap(id => [
      { stage: "hook", id, child: subagent, decision: "ask" },
      { stage: "callback", id, child: subagent },
    ]));
    if (subagent) expect(childTurns).toBeGreaterThan(0);
    const commandStatus = sandboxEnabled ? "failed" : "completed";
    expect(records.some(r => r.kind === "command" && r.status === commandStatus && String(r.data.output).includes("fixture-only"))).toBe(true);
    if (sandboxEnabled) expect(await Bun.file(outsideWrite).exists()).toBe(false);
    else expect(await Bun.file(outsideWrite).text()).toBe("blocked");
    expect(await Bun.file(allowedEdit).text()).toBe("allowed");
    expect(await Bun.file(deniedEdit).exists()).toBe(false);
    expect(loadedInstructions).toBe(true);
    expect(await Bun.file(hookMarker).exists()).toBe(false);
    expect(await Bun.file(localSettings).text()).toBe(settings);
  } finally {
    await adapter.close();
    server.stop(true);
    rmSync(root, { recursive: true, force: true });
  }
}, 30_000);
