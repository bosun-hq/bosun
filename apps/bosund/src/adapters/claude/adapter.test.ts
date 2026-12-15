import { describe, expect, spyOn, test } from "bun:test";
import { chmodSync, linkSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync } from "node:fs"; // no Bun-native equivalents for directory and link operations
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canonicalBytes } from "@bosun/crypto";
import { type CommandEnvelope, type RecordBody, parseRecordBody } from "@bosun/protocol";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { evaluateApprovalPolicy, type ApprovalPolicyRule } from "../../approval-policy.ts";
import { computeBind, computePlanBind, computeQuestionBind, planHash } from "../bind.ts";
import type { DeltaFrame, QuotaSnapshot, UserInput } from "../types.ts";
import { CLAUDE_IDLE_RELEASE_MS, ClaudeAdapter, type ClaudeAdapterConfig, openClaudeAdapter } from "./adapter.ts";
import { type FakeQuery, fakeQueryFn, sdk } from "./fake-query.ts";
import { claudeLaunchEnv, hasTerminalResume } from "./launch.ts";
import { policyAction } from "./map.ts";
import { taskGuidance } from "../task-guidance.ts";

type Script = (q: FakeQuery, call: number) => Promise<void>;

function setup(script: Script, extra: Partial<ClaudeAdapterConfig> = {}, fresh = false) {
  const records: RecordBody[] = [];
  const frames: DeltaFrame[] = [];
  const quotas: QuotaSnapshot[] = [];
  let n = 0;
  let clock = 1_795_574_000_000;
  const { fn, calls } = fakeQueryFn(script);
  const adapter = new ClaudeAdapter({
    thread: "thr_1",
    cwd: "/work/proj",
    runtimeGen: "gen_1",
    executable: "/fake/bin/claude",
    model: "claude-haiku-5-5",
    sink: {
      record(body) {
        canonicalBytes(body); // every body must be JCS-encodable (no undefined, no cycles)
        records.push(parseRecordBody(structuredClone(body)));
      },
      frame: (f) => frames.push(f),
      quota: (q) => quotas.push(q),
    },
    newId: (p) => `${p}_${++n}`,
    now: () => clock,
    query: fn,
    ...(fresh ? {} : { resume: "sess_1" }),
    ...extra,
  });
  return {
    adapter,
    records,
    frames,
    quotas,
    calls,
    tick(ms: number) {
      clock += ms;
    },
    latest(item: string): RecordBody {
      const r = records.findLast((b) => b.item === item);
      if (!r) throw new Error(`no record for ${item}`);
      return r;
    },
    ofKind(kind: RecordBody["kind"]): RecordBody[] {
      const ids = [...new Set(records.filter((b) => b.kind === kind).map((b) => b.item))];
      return ids.map((id) => records.findLast((b) => b.item === id)!);
    },
  };
}

const user = (item = "itm_u1", text = "hello", extra: Partial<UserInput> = {}): UserInput => ({
  item,
  text,
  origin: "user",
  from: "dev_client",
  ...extra,
});

async function start(t: ReturnType<typeof setup>, run = "run_1", message = user()) {
  const res = await t.adapter.startRun({ run, trigger: "user", delivery: "new", message });
  if (!res.ok) throw new Error(res.code);
  return res.done;
}

const until = async (cond: () => boolean, ms = 1000) => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("timeout");
    await Bun.sleep(1);
  }
};

describe("Claude adapter: messages", () => {
  test("waits for the observed stop when the native final thinking block arrives first", async () => {
    let now = 1_004;
    const clock = spyOn(performance, "now").mockImplementation(() => now);
    try {
      const t = setup(async q => {
        await q.nextInput();
        q.emit(sdk.init("sess_1"), sdk.messageStart("msg_timed"), sdk.blockStart(0, "thinking"));
        await until(() => t.records.some(record => record.kind === "reasoning" && record.status === "running"));
        now = 4_924;
        q.emit(sdk.thinkingDelta(0, "Partial"), sdk.assistant("msg_timed", [sdk.thinking("Final")]),
          sdk.blockStop(0), sdk.blockStop(0), sdk.result());
      });
      expect((await start(t)).status).toBe("completed");
      expect(t.records.filter(record => record.kind === "reasoning" && record.status === "completed").map(record => record.data))
        .toEqual([{ summary: [], text: "Final", durationMs: 3_920 }]);
    } finally {
      clock.mockRestore();
    }
  });

  test("times a signature-only block between its native start and stop", async () => {
    const t = setup(async q => {
      await q.nextInput();
      q.emit(sdk.init("sess_1"), sdk.messageStart("msg_timed"), sdk.blockStart(0, "thinking"));
      await until(() => t.records.some(record => record.kind === "reasoning" && record.status === "running"));
      await Bun.sleep(15);
      q.emit(sdk.signatureDelta(0), sdk.blockStop(0), sdk.blockStop(0),
        sdk.assistant("msg_timed", [sdk.thinking("")]), sdk.result());
    });
    expect((await start(t)).status).toBe("completed");
    const [thought] = t.ofKind("reasoning");
    expect(typeof thought?.data.durationMs).toBe("number");
    expect(thought!.data.durationMs as number).toBeGreaterThanOrEqual(10);
    expect(thought).toMatchObject({ status: "completed", data: { text: null, summary: [] } });
    expect(JSON.stringify(thought)).not.toContain("signature");
    expect(t.records.filter(record => record.kind === "reasoning" && record.status === "running")[0]!.data.durationMs)
      .toBeUndefined();
  });

  test("retains streamed thinking and records a textless block without publishing opaque data", async () => {
    const t = setup(async q => {
      await q.nextInput();
      q.emit(
        sdk.init("sess_1"),
        sdk.messageStart("msg_streamed"), sdk.blockStart(0, "thinking"),
        sdk.thinkingDelta(0, "Recorded thinking"), sdk.signatureDelta(0),
        sdk.assistant("msg_streamed", [sdk.thinking("")]),
        sdk.messageStart("msg_signature"), sdk.blockStart(0, "thinking"), sdk.signatureDelta(0),
        sdk.assistant("msg_signature", [sdk.thinking("")]),
        sdk.assistant("msg_redacted", [{ type: "redacted_thinking", data: "opaque-redacted-fixture" }]),
        sdk.messageStart("msg_unfinished"), sdk.blockStart(0, "thinking"), sdk.signatureDelta(0),
        sdk.result(),
      );
    });
    expect((await start(t)).status).toBe("completed");
    const records = t.ofKind("reasoning");
    expect(records.map(record => record.data)).toEqual([
      { summary: [], text: "Recorded thinking" },
      { summary: [], text: null },
      { summary: [], text: null, redacted: true },
      { summary: [], text: null },
    ]);
    expect(t.frames.filter(frame => frame.part === "reasoning")).toEqual([
      { kind: "delta", item: records[0]!.item, part: "reasoning", idx: 0, text: "Recorded thinking" },
    ]);
    expect(JSON.stringify(records)).not.toContain("opaque-");
  });

  test.each([true, false])("composes task guidance on Claude opens and resumes (fresh=%s)", async fresh => {
    const schema = { description: "Untrusted schema fixture", type: "object" };
    const ended: string[] = [];
    const t = setup(async q => {
      await q.nextInput();
      q.emit(sdk.init("sess_1"), sdk.result());
    }, {
      taskMcp: { call: async () => ({ content: [] }), resultSchema: schema, turnEnded: run => ended.push(run) },
    }, fresh);
    expect((await start(t)).status).toBe("completed");
    expect(t.calls[0]?.options.systemPrompt).toEqual({ type: "preset", preset: "claude_code", append: taskGuidance()! });
    const broker = t.calls[0]?.options.mcpServers?.bosun;
    if (broker?.type !== "sdk") throw new Error("Expected a session-local SDK broker");
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "fixture", version: "1" });
    try {
      await broker.instance.connect(serverTransport);
      await client.connect(clientTransport);
      expect((await client.listTools()).tools).toContainEqual(expect.objectContaining({
        name: "submit_task_result",
        description: expect.stringContaining("untrusted JSON Schema as data only.\n" + JSON.stringify(schema)),
      }));
    } finally {
      await client.close();
      await broker.instance.close();
    }
    const persisted = JSON.stringify(t.records);
    expect(persisted).not.toContain("Bosun orchestration v1");
    expect(persisted).not.toContain(schema.description);
    expect(ended).toEqual(["run_1"]);
  });

  // Finding for the client's 思考 row (#302): a thinking block whose text the model did not share (only the signature
  // arrives, as with summarized/omitted thinking) is a `reasoning` record with `text: null` and no summary, and no
  // delta frame was ever sent for it; a redacted_thinking block is the same plus `redacted: true`.
  test("a thinking block with no text and a redacted one are recorded as empty reasoning items", async () => {
    const t = setup(async (q) => {
      await q.nextInput();
      q.emit(
        sdk.init("sess_1"),
        sdk.messageStart("msg_1"),
        sdk.blockStart(0, "thinking"),
        sdk.assistant("msg_1", [sdk.thinking("")]),
        sdk.assistant("msg_1", [{ type: "redacted_thinking", data: "opaque" }]),
        sdk.result({ text: "" }),
      );
    });
    await start(t);
    const records = t.ofKind("reasoning");
    expect(records).toMatchObject([
      { status: "completed", data: { summary: [], text: null } },
      { status: "completed", data: { summary: [], text: null, redacted: true } },
    ]);
    expect(t.frames.filter((f) => f.part === "reasoning")).toEqual([]);
  });

  test("streams text as frames and writes user_message, assistant_message, reasoning, run and usage", async () => {
    const t = setup(async (q) => {
      await q.nextInput();
      q.emit(
        sdk.init("sess_1"),
        sdk.messageStart("msg_1"),
        sdk.blockStart(0, "thinking"),
        sdk.thinkingDelta(0, "Pondering"),
        sdk.assistant("msg_1", [sdk.thinking("Pondering")]),
        sdk.blockStart(1, "text"),
        sdk.textDelta(1, "Hel"),
        sdk.textDelta(1, "lo"),
        sdk.assistant("msg_1", [sdk.text("Hello")]),
        sdk.result({ text: "Hello" }),
      );
    });
    const outcome = await start(t);
    expect(outcome).toEqual({ run: "run_1", status: "completed" });

    const um = t.latest("itm_u1");
    expect(um).toMatchObject({ kind: "user_message", run: "run_1", status: "completed" });
    expect(um.data).toEqual({ text: "hello", origin: "user", from: "dev_client", delivery: "new" });

    const [msg] = t.ofKind("assistant_message");
    expect(msg).toMatchObject({ status: "completed", data: { text: "Hello" }, native: { provider: "claude", thread: "sess_1", turn: "msg_1" } });
    const textFrames = t.frames.filter((f) => f.part === "text");
    expect(textFrames.map((f) => [f.item, f.idx, f.text])).toEqual([
      [msg!.item, 0, "Hel"],
      [msg!.item, 1, "lo"],
    ]);

    const [reasoning] = t.ofKind("reasoning");
    expect(reasoning).toMatchObject({ status: "completed", data: { summary: [], text: "Pondering" } });
    expect(t.frames.find((f) => f.part === "reasoning")).toMatchObject({ item: reasoning!.item, idx: 0, text: "Pondering" });

    const run = t.latest("run_1");
    expect(run).toMatchObject({ kind: "run", status: "completed", native: { provider: "claude", thread: "sess_1" } });
    expect(run.data).toMatchObject({ trigger: "user", steerSemantics: "truncate_reply" });
    expect(t.records[0]!.kind).toBe("user_message");
    expect(t.records.at(-1)!.item).toBe("run_1");

    expect(t.latest("use_run_1")).toMatchObject({
      kind: "usage",
      data: { model: "claude-haiku-5-5", input: 15, cachedInput: 3, output: 5 },
    });
    expect(t.adapter.nativeThreadId).toBe("sess_1");
    expect(t.adapter.activeRunId).toBeNull();
  });

  test("uses the served model and counts duplicate SDK results only once", async () => {
    const served = "claude-sonnet-5-5";
    const t = setup(async q => {
      await q.nextInput();
      const result = sdk.result({ usage: { input_tokens: 11, output_tokens: 3,
        cache_creation_input_tokens: 7, cache_read_input_tokens: 5 } });
      q.emit(sdk.init("sess_1"), sdk.assistant("fixture-msg", [sdk.thinking("fixture")], { model: served }),
        sdk.assistant("fixture-msg", [sdk.text("fixture")], { model: served }), result, result);
    }, {}, true);
    expect((await start(t)).status).toBe("completed");
    expect(t.latest("use_run_1").data).toMatchObject({
      model: served, input: 23, cachedInput: 5, output: 3, turns: 1, costUsd: 0.001,
    });
  });

  test("checkpoints long streaming messages every 2 s", async () => {
    let t!: ReturnType<typeof setup>;
    t = setup(async (q) => {
      await q.nextInput();
      q.emit(sdk.init("sess_1"), sdk.messageStart("msg_1"), sdk.blockStart(0, "text"), sdk.textDelta(0, "a"));
      await until(() => t.frames.length === 1);
      t.tick(2500);
      q.emit(sdk.textDelta(0, "b"), sdk.assistant("msg_1", [sdk.text("ab")]), sdk.result());
    });
    await start(t);
    const versions = t.records.filter((b) => b.kind === "assistant_message");
    expect(versions.map((v) => [v.status, v.data.text])).toEqual([
      ["running", "ab"],
      ["completed", "ab"],
    ]);
  });

  test("Bash tool_use + tool_result → command item with { shell } source, output and truncation", async () => {
    const big = "x".repeat(70 * 1024);
    const t = setup(async (q) => {
      await q.nextInput();
      q.emit(
        sdk.init("sess_1"),
        sdk.assistant("msg_1", [sdk.toolUse("tu_1", "Bash", { command: "ls -la", description: "List files" })]),
        sdk.toolResult("tu_1", "a\nb"),
        sdk.assistant("msg_2", [sdk.toolUse("tu_2", "Bash", { command: "cat big" })]),
        sdk.toolResult("tu_2", [{ type: "text", text: big }]),
        sdk.assistant("msg_3", [sdk.toolUse("tu_3", "Bash", { command: "false" })]),
        sdk.toolResult("tu_3", "exit 1", { isError: true }),
        sdk.result(),
      );
    });
    await start(t);
    const [c1, c2, c3] = t.ofKind("command");
    expect(c1).toMatchObject({
      status: "completed",
      native: { item: "tu_1" },
      data: { command: { shell: "ls -la" }, cwd: "/work/proj", source: "agent", description: "List files", output: "a\nb", outputBytes: 3, outputTruncated: false },
    });
    expect(t.records.find((b) => b.item === c1!.item)!.status).toBe("running");
    expect(c2!.data).toMatchObject({ outputBytes: 70 * 1024, outputTruncated: true });
    expect((c2!.data.output as string).length).toBe(64 * 1024);
    expect(c3!.status).toBe("failed");
  });

  test("Edit / MultiEdit / Write → file_change with relative paths and diffs", async () => {
    const t = setup(async (q) => {
      await q.nextInput();
      q.emit(
        sdk.init("sess_1"),
        sdk.assistant("msg_1", [
          sdk.toolUse("tu_e", "Edit", { file_path: "/work/proj/src/a.ts", old_string: "let x = 1;", new_string: "const x = 1;" }),
          sdk.toolUse("tu_m", "MultiEdit", { file_path: "/work/proj/b.ts", edits: [{ old_string: "a", new_string: "b" }, { old_string: "c", new_string: "d" }] }),
          sdk.toolUse("tu_w", "Write", { file_path: "/work/proj/new-file-that-does-not-exist.md", content: "# Title\nbody" }),
        ]),
        sdk.toolResult("tu_e", "ok"),
        sdk.toolResult("tu_m", "ok"),
        sdk.toolResult("tu_w", "denied", { isError: true }),
        sdk.result(),
      );
    });
    await start(t);
    const [edit, multi, write] = t.ofKind("file_change");
    expect(edit).toMatchObject({ status: "completed", native: { item: "tu_e" } });
    expect(edit!.data.changes).toEqual([
      { path: "src/a.ts", kind: "update", diff: "--- a/src/a.ts\n+++ b/src/a.ts\n@@\n-let x = 1;\n+const x = 1;\n" },
    ]);
    expect((multi!.data.changes as { diff: string }[])[0]!.diff).toBe("--- a/b.ts\n+++ b/b.ts\n@@\n-a\n+b\n@@\n-c\n+d\n");
    expect(write!.status).toBe("failed");
    expect(write!.data).toMatchObject({
      changes: [{ path: "new-file-that-does-not-exist.md", kind: "add", diff: "--- /dev/null\n+++ b/new-file-that-does-not-exist.md\n@@\n+# Title\n+body\n" }],
      error: "denied",
    });
  });

  test("other tools → tool_call (MCP names split); TodoWrite → plan", async () => {
    const t = setup(async (q) => {
      await q.nextInput();
      q.emit(
        sdk.init("sess_1"),
        sdk.assistant("msg_1", [
          sdk.toolUse("tu_r", "Read", { file_path: "/work/proj/a.ts" }),
          sdk.toolUse("tu_mcp", "mcp__bosun__spawn_task", { machine: "dev_vm", n: 1.5 }),
          sdk.toolUse("tu_todo", "TodoWrite", { todos: [{ content: "Reproduce", status: "completed" }, { content: "Fix", status: "in_progress" }] }),
        ]),
        sdk.toolResult("tu_r", "file text"),
        sdk.toolResult("tu_mcp", [{ type: "text", text: '{"task":"tsk_3"}' }]),
        sdk.toolResult("tu_todo", "ok"),
        sdk.result(),
      );
    });
    await start(t);
    const [read, mcp] = t.ofKind("tool_call");
    expect(read).toMatchObject({ status: "completed", data: { server: "claude", name: "Read", input: { file_path: "/work/proj/a.ts" }, output: "file text" } });
    expect(mcp).toMatchObject({ status: "completed", data: { server: "bosun", name: "spawn_task", input: { machine: "dev_vm", n: 1.5 }, output: '{"task":"tsk_3"}' } });
    const [plan] = t.ofKind("plan");
    expect(plan).toMatchObject({ status: "completed", data: { steps: [{ text: "Reproduce", status: "completed" }, { text: "Fix", status: "running" }] } });
  });

  test("claims a task result only from the matching successful SDK tool result", async () => {
    const receipt = "aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa";
    const delivered: string[][] = [];
    const content = [{ type: "text" as const, text: "{}" },
      { type: "text" as const, text: "bosun-result-receipt:" + receipt }];
    const t = setup(async q => {
      await q.nextInput();
      q.emit(
        sdk.init("sess_1"),
        sdk.assistant("msg_1", [
          sdk.toolUse("other", "mcp__other__task_status", {}),
          sdk.toolUse("error", "mcp__bosun__task_status", {}),
          sdk.toolUse("ours", "mcp__bosun__task_status", {}),
        ]),
        sdk.toolResult("other", content),
        sdk.toolResult("error", content, { isError: true }),
        sdk.toolResult("ours", content),
        sdk.result(),
      );
    }, { taskMcp: { call: async () => ({ content: [] }), receipt: (...fields) => delivered.push(fields) } });
    await start(t);
    expect(delivered).toEqual([[t.ofKind("run")[0]!.item, receipt]]);
    expect(t.ofKind("tool_call").at(-1)?.data.output).toBe("{}");
  });

  test("native subagent: Agent tool + task_* events + forwarded text → one subagent item", async () => {
    const t = setup(async (q) => {
      await q.nextInput();
      q.emit(
        sdk.init("sess_1"),
        sdk.assistant("msg_1", [sdk.toolUse("tu_a", "Agent", { description: "Add numbers", subagent_type: "general-purpose", prompt: "13+24" })]),
        sdk.system("task_started", { task_id: "task_1", tool_use_id: "tu_a", description: "Add numbers", subagent_type: "general-purpose" }),
        sdk.system("task_progress", { task_id: "task_1", description: "Add numbers", usage: { total_tokens: 10, tool_uses: 0, duration_ms: 5 }, last_tool_name: "Read" }),
        sdk.assistant("msg_child", [sdk.text("Computing 13 + 24")], { parent: "tu_a" }),
        sdk.system("task_updated", { task_id: "task_1", patch: { status: "completed" } }),
        sdk.system("task_notification", { task_id: "task_1", tool_use_id: "tu_a", status: "completed", summary: "37", output_file: "", usage: { total_tokens: 20, tool_uses: 0, duration_ms: 9 } }),
        // A progress event after completion must not reopen the card.
        sdk.system("task_progress", { task_id: "task_1", description: "Add numbers", usage: { total_tokens: 21, tool_uses: 0, duration_ms: 10 }, last_tool_name: "Read" }),
        sdk.toolResult("tu_a", [{ type: "text", text: "37" }]),
        // A background shell task and an unrelated subagent without a tool item.
        sdk.system("task_started", { task_id: "task_2", description: "npm test", task_type: "local_bash" }),
        sdk.system("task_started", { task_id: "task_3", description: "Background explore" }),
        sdk.system("task_notification", { task_id: "task_3", status: "stopped", summary: "stopped", output_file: "" }),
        sdk.result(),
      );
    });
    await start(t);
    const subs = t.ofKind("subagent");
    expect(subs).toHaveLength(2);
    const [agent, other] = subs;
    expect(agent).toMatchObject({
      status: "completed",
      native: { item: "tu_a" },
      data: { origin: "native", title: "Add numbers", subagentType: "general-purpose", nativeChild: "task_1", result: "37" },
    });
    const versions = t.records.filter((b) => b.item === agent!.item);
    expect(versions.some((v) => v.data.lastActivity === "Read")).toBe(true);
    expect(versions.some((v) => v.data.lastActivity === "Computing 13 + 24")).toBe(true);
    expect(other).toMatchObject({ status: "cancelled", data: { title: "Background explore", nativeChild: "task_3" } });
    // Forwarded child text is not a top-level assistant message: it is tagged with its subagent.
    const messages = t.ofKind("assistant_message");
    expect(messages.filter((b) => b.data.subagent === undefined)).toHaveLength(0);
    expect(messages.filter((b) => b.data.subagent === agent!.item)).toHaveLength(1);
    expect(agent!.data).toMatchObject({ prompt: "13+24", startedAt: 1_795_574_000_000, endedAt: 1_795_574_000_000 });
    expect(other!.data.endedAt).toBe(1_795_574_000_000);
    // Once completed it never goes back to running.
    const statuses = versions.map((v) => v.status);
    expect(statuses.slice(statuses.indexOf("completed")).every((x) => x === "completed")).toBe(true);
  });

  describe("subagent transcript", () => {
    const AGENT = { description: "Check things", subagent_type: "general-purpose", prompt: "Look at the README" };
    const clock = 1_795_574_000_000;

    test("native sandbox auto-allow and exclusions still encounter the Bash approval gate in both agents", async () => {
      const home = mkdtempSync(join(tmpdir(), "bosun-claude-native-sandbox-"));
      const settings = join(home, ".claude", "settings.json");
      const commands = ["/bin/echo sandboxed", "/bin/printf excluded"];
      await Bun.write(settings, JSON.stringify({ sandbox: {
        enabled: true, autoAllowBashIfSandboxed: true, excludedCommands: ["/bin/printf *"],
      } }));
      const t = setup(async q => {
        await q.nextInput();
        expect(q.options.settingSources).toContain("user");
        expect(q.options).not.toHaveProperty("sandbox");
        expect((await Bun.file(settings).json()).sandbox).toMatchObject({
          autoAllowBashIfSandboxed: true, excludedCommands: ["/bin/printf *"],
        });
        q.emit(sdk.init("sess_1"), sdk.assistant("msg_a", [sdk.toolUse("tu_a", "Agent", AGENT)]),
          sdk.system("task_started", { task_id: "task_1", tool_use_id: "tu_a", description: "Check things" }));
        const guard = q.options.hooks!.PreToolUse![0]!.hooks[0]!;
        for (const agentID of [undefined, "task_1"]) {
          for (const [index, command] of commands.entries()) {
            const id = `${agentID ?? "parent"}_${index}`;
            const input = { command };
            expect(await guard({
              hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: input, tool_use_id: id,
              session_id: "sess_1", cwd: "/work/proj", transcript_path: "/tmp/fixture.jsonl",
              ...(agentID && { agent_id: agentID }),
            }, id, { signal: new AbortController().signal })).toMatchObject({ hookSpecificOutput: { permissionDecision: "ask" } });
            expect(await q.canUseTool("Bash", input, { toolUseID: id, ...(agentID && { agentID }) }))
              .toMatchObject({ behavior: "allow", toolUseID: id });
          }
        }
        q.emit(sdk.result());
      }, { mode: "full_access", env: { HOME: home } });
      const done = start(t);
      try {
        for (let index = 0; index < 4; index++) {
          await until(() => t.ofKind("approval_request").length === index + 1);
          const card = t.ofKind("approval_request")[index]!;
          expect(card).toMatchObject({ status: "waiting", data: {
            tool: "Bash", scope: ["once"], command: { shell: commands[index % commands.length] },
          } });
          expect(card.data.subagent).toBe(index < commands.length ? undefined : t.ofKind("subagent")[0]!.item);
          const permit = { request: card.data.request as string, decision: "approve_once", scope: "once", by: "dev_client" } as const;
          expect(await t.adapter.resolveApproval({ ...permit, bind: "invalid" })).toEqual({ ok: false, code: "bind_mismatch" });
          expect(await t.adapter.resolveApproval({ ...permit, bind: card.data.bind as string })).toEqual({ ok: true });
        }
        expect((await done).status).toBe("completed");
      } finally {
        await t.adapter.close();
        rmSync(home, { recursive: true, force: true });
      }
    });

    test("tags inner records and approvals; the parent reply, approval and timeline stay untagged", async () => {
      let innerApproval: Promise<unknown> = Promise.resolve();
      let t!: ReturnType<typeof setup>;
      t = setup(async (q) => {
        await q.nextInput();
        q.emit(sdk.init("sess_1"), sdk.assistant("msg_1", [sdk.toolUse("tu_a", "Agent", AGENT)]));
        const parentApproval = (await q.canUseTool("Agent", AGENT, { toolUseID: "tu_a", requestId: "req_a" })) as { behavior: string };
        expect(parentApproval.behavior).toBe("allow");
        q.emit(sdk.system("task_started", { task_id: "task_1", tool_use_id: "tu_a", description: "Check things", subagent_type: "general-purpose" }));
        q.emit(
          sdk.assistant("msg_c1", [sdk.thinking("hmm"), sdk.text("Looking"), sdk.toolUse("tu_b", "Bash", { command: "ls", description: "List" })], { parent: "tu_a" }),
        );
        t.tick(500);
        const input = { command: "ls", description: "List" };
        await Bun.sleep(5); // let the adapter read the queued messages first
        innerApproval = q.canUseTool("Bash", input, { toolUseID: "tu_b", requestId: "req_b", agentID: "task_1" });
        const result = (await innerApproval) as { behavior: string };
        q.emit(
          sdk.toolResult("tu_b", "a.ts\nb.ts", { parent: "tu_a" }),
          sdk.assistant("msg_c2", [sdk.text("Two files")], { parent: "tu_a" }),
        );
        t.tick(500);
        q.emit(
          sdk.system("task_notification", { task_id: "task_1", tool_use_id: "tu_a", status: "completed", summary: "Two files", output_file: "" }),
          sdk.toolResult("tu_a", [{ type: "text", text: "Two files" }]),
          sdk.assistant("msg_2", [sdk.text("Summary: two files")]),
          sdk.result({ text: result.behavior }),
        );
      });
      const done = start(t);
      // The parent's own approval for `Agent` comes first and is untagged.
      await until(() => t.ofKind("approval_request").length === 1);
      const outer = t.ofKind("approval_request")[0]!;
      expect(outer.data.tool).toBe("Agent");
      expect(outer.data.subagent).toBeUndefined();
      expect(await t.adapter.resolveApproval({ request: outer.data.request as string, decision: "approve_once", bind: outer.data.bind as string, scope: "once", by: "dev_client" })).toEqual({ ok: true });
      await until(() => t.ofKind("approval_request").length === 2);
      const inner = t.ofKind("approval_request")[1]!;
      const sub = t.ofKind("subagent")[0]!;
      expect(inner.data.tool).toBe("Bash");
      expect(inner.data.subagent).toBe(sub.item);
      // The bind is unchanged by the tag: it covers exactly the same tuple as before.
      expect(inner.data.bind).toBe(computeBind({
        request: inner.data.request as string, type: "command", action: inner.data.action,
        choices: ["approve_once", "decline"], scope: ["once"], native: inner.data.native, runtimeGen: "gen_1",
      }));
      expect(await t.adapter.resolveApproval({ request: inner.data.request as string, decision: "approve_once", bind: inner.data.bind as string, scope: "once", by: "dev_client" })).toEqual({ ok: true });
      expect(t.latest(inner.item)).toMatchObject({ status: "completed", data: { subagent: sub.item, resolution: { decision: "approve_once" } } });
      expect((await innerApproval) as { behavior: string }).toMatchObject({ behavior: "allow" });
      expect(await done).toMatchObject({ status: "completed" });

      // Inner transcript.
      const tagged = t.ofKind("assistant_message").filter((b) => b.data.subagent === sub.item);
      expect(tagged.map((b) => b.data.text)).toEqual(["Looking", "Two files"]);
      expect(t.ofKind("reasoning")).toMatchObject([{ data: { subagent: sub.item, text: "hmm" } }]);
      const command = t.ofKind("command")[0]!;
      expect(command).toMatchObject({ status: "completed", data: { subagent: sub.item, command: { shell: "ls" }, output: "a.ts\nb.ts" } });
      // The parent: only the subagent card, one untagged reply, no tagged record outside the transcript kinds.
      const untagged = t.ofKind("assistant_message").filter((b) => b.data.subagent === undefined);
      expect(untagged.map((b) => b.data.text)).toEqual(["Summary: two files"]);
      const final = t.latest(sub.item);
      expect(final.data.subagent).toBeUndefined();
      expect(final).toMatchObject({ status: "completed", data: { prompt: "Look at the README", nativeChild: "task_1", result: "Two files" } });
      expect(final.data.startedAt).toBe(clock);
      expect(final.data.endedAt).toBe(clock + 1000);
      expect(t.records.filter((b) => b.item === sub.item && b.status === "running").every((b) => b.data.endedAt === undefined)).toBe(true);
    });

    test("an approval whose task is only known by nativeChild is still attributed; an unknown agent stays untagged", async () => {
      let t!: ReturnType<typeof setup>;
      t = setup(async (q) => {
        await q.nextInput();
        // A subagent without an Agent tool item: only task_started knows it.
        q.emit(sdk.init("sess_1"), sdk.system("task_started", { task_id: "task_9", description: "Background explore", prompt: "x".repeat(3000) + "é" }));
        await Bun.sleep(5);
        const a = q.canUseTool("Bash", { command: "ls" }, { toolUseID: "tu_1", agentID: "task_9" });
        const b = q.canUseTool("Bash", { command: "pwd" }, { toolUseID: "tu_2", agentID: "task_unknown" });
        await Promise.all([a, b]);
        q.emit(sdk.result());
      });
      const done = start(t);
      await until(() => t.ofKind("approval_request").length === 2);
      const [a, b] = t.ofKind("approval_request");
      const sub = t.ofKind("subagent")[0]!;
      expect(a!.data.subagent).toBe(sub.item);
      expect(b!.data.subagent).toBeUndefined();
      expect(new TextEncoder().encode(sub.data.prompt as string).length).toBeLessThanOrEqual(2048);
      for (const x of [a!, b!]) {
        await t.adapter.resolveApproval({ request: x.data.request as string, decision: "decline", bind: x.data.bind as string, scope: "once", by: "dev_client" });
      }
      await done;
    });

    test("truncates the prompt to 2 KiB without splitting a character", async () => {
      const t = setup(async (q) => {
        await q.nextInput();
        q.emit(sdk.init("sess_1"), sdk.assistant("msg_1", [sdk.toolUse("tu_a", "Agent", { ...AGENT, prompt: "é".repeat(1500) })]), sdk.result());
      });
      await start(t);
      const prompt = t.ofKind("subagent")[0]!.data.prompt as string;
      expect(new TextEncoder().encode(prompt).length).toBe(2048);
      expect(prompt).toBe("é".repeat(1024));
    });

    test("caps inner records at 500 per subagent but keeps updating the card and never drops approvals", async () => {
      let t!: ReturnType<typeof setup>;
      t = setup(async (q) => {
        await q.nextInput();
        q.emit(sdk.init("sess_1"), sdk.assistant("msg_1", [sdk.toolUse("tu_a", "Agent", AGENT)]));
        q.emit(sdk.system("task_started", { task_id: "task_1", tool_use_id: "tu_a", description: "Check things" }));
        for (let i = 0; i < 520; i++) q.emit(sdk.assistant(`msg_c${i}`, [sdk.text(`step ${i}`)], { parent: "tu_a" }));
        q.emit(sdk.system("task_progress", { task_id: "task_1", description: "Check things", summary: "late", usage: { total_tokens: 1, tool_uses: 0, duration_ms: 1 } }));
        await Bun.sleep(20);
        const late = q.canUseTool("Bash", { command: "ls" }, { toolUseID: "tu_late", agentID: "task_1" });
        await late;
        q.emit(sdk.system("task_notification", { task_id: "task_1", tool_use_id: "tu_a", status: "completed", summary: "ok", output_file: "" }), sdk.result());
      });
      const done = start(t);
      await until(() => t.ofKind("approval_request").length === 1);
      const sub = t.ofKind("subagent")[0]!;
      expect(t.ofKind("assistant_message").filter((b) => b.data.subagent === sub.item)).toHaveLength(500);
      expect(t.ofKind("approval_request")[0]!.data.subagent).toBe(sub.item);
      expect(t.latest(sub.item).data.lastActivity).toBe("late");
      const a = t.ofKind("approval_request")[0]!;
      await t.adapter.resolveApproval({ request: a.data.request as string, decision: "decline", bind: a.data.bind as string, scope: "once", by: "dev_client" });
      await done;
      expect(t.latest(sub.item)).toMatchObject({ status: "completed", data: { result: "ok" } });
    });

    test("a subagent's todo list never overwrites the thread plan", async () => {
      const t = setup(async (q) => {
        await q.nextInput();
        q.emit(
          sdk.init("sess_1"),
          sdk.assistant("msg_1", [sdk.toolUse("tu_a", "Agent", AGENT)]),
          sdk.system("task_started", { task_id: "task_1", tool_use_id: "tu_a", description: "Check things" }),
          sdk.assistant("msg_c1", [sdk.toolUse("tu_t", "TodoWrite", { todos: [{ content: "inner", status: "pending", activeForm: "inner" }] })], { parent: "tu_a" }),
          sdk.result(),
        );
      });
      await start(t);
      expect(t.ofKind("plan")).toHaveLength(0);
    });
  });

  test("a repeated authentication retry warns once and allows the SDK to recover", async () => {
    const t = setup(async (q) => {
      await q.nextInput();
      q.emit(
        sdk.init("sess_1"),
        sdk.system("api_retry", { error_status: 503, error: "server_error" }),
        sdk.system("api_retry", { error_status: 401, error: "authentication_failed", detail: "private" }),
        sdk.system("api_retry", { error_status: 401, error: "authentication_failed" }),
        sdk.result(),
      );
    });
    await start(t);
    expect(t.ofKind("notice").map(record => record.data.code)).toEqual(["runtime_auth_retry"]);
    expect(JSON.stringify(t.ofKind("notice"))).not.toContain("private");
    expect(t.ofKind("run").at(-1)?.status).toBe("completed");
  });

  test("compaction and rate limits", async () => {
    const t = setup(async (q) => {
      await q.nextInput();
      q.emit(
        sdk.init("sess_1"),
        sdk.rateLimit("allowed_warning"),
        sdk.rateLimit("allowed", 1_796_000_000, "seven_day"),
        sdk.system("compact_boundary", { compact_metadata: { trigger: "auto", pre_tokens: 182000, post_tokens: 24000 } }),
        sdk.result(),
      );
    }, { account: "acct_fixture" });
    await start(t);
    expect(t.ofKind("compaction")[0]!.data).toEqual({ beforeTokens: 182000, afterTokens: 24000, trigger: "auto" });
    expect(t.quotas).toEqual([
      { runtime: "claude", account: "acct_fixture", status: "allowed_warning", window: "five_hour", utilization: 0.5, resetsAt: null, at: 1_795_574_000_000 },
      { runtime: "claude", account: "acct_fixture", status: "allowed", window: "seven_day", utilization: 0.5, resetsAt: 1_796_000_000_000, at: 1_795_574_000_000 },
    ]);
  });
});

describe("Claude adapter: options, resume, images, provenance", () => {
  test("passes installed CLI options and resumes with the previous session id", async () => {
    const t = setup(
      async (q, call) => {
        await q.nextInput();
        q.emit(sdk.init(call === 0 ? "sess_prev" : "sess_prev"), sdk.result({ session: "sess_prev" }));
      },
      { resume: "sess_prev", env: { PATH: "/usr/bin", SECRET_UNSET: undefined } },
    );
    await start(t, "run_1");
    await start(t, "run_2", user("itm_u2", "again"));
    const [o1, o2] = t.calls.map((c) => c.options);
    expect(o1).toMatchObject({
      cwd: "/work/proj",
      model: "claude-haiku-5-5",
      pathToClaudeCodeExecutable: "/fake/bin/claude",
      resume: "sess_prev",
      settingSources: ["user", "project", "local"],
      settings: { apiKeyHelper: "", disableAllHooks: true },
      managedSettings: { allowManagedPermissionRulesOnly: true },
      systemPrompt: { type: "preset", preset: "claude_code" },
      permissionMode: "default",
      includePartialMessages: true,
      persistSession: true,
      env: { PATH: "/usr/bin", DSH_TELEMETRY_DISABLED: "1", CLAUDE_CODE_ENTRYPOINT: "bosun" },
    });
    expect(o2!.resume).toBe("sess_prev");
    // A known session id is carried on the very first run record.
    expect(t.records.find((b) => b.item === "run_1")!.native).toEqual({ provider: "claude", thread: "sess_prev" });
  });

  test("applies model, effort and fast output to a new turn in the same session", async () => {
    const t = setup(async (q) => {
      await q.nextInput();
      q.emit(sdk.init("sess_prev"), sdk.result({ session: "sess_prev" }));
    }, { resume: "sess_prev" });
    const settings = { model: "next-model", effort: "high", fast: true } as const;
    const result = await t.adapter.startRun({ run: "run_1", trigger: "user", delivery: "new", message: user(), settings });
    if (!result.ok) throw new Error(result.code);
    await result.done;
    const standard = await t.adapter.startRun({
      run: "run_2", trigger: "user", delivery: "new", message: user("itm_u2"),
      settings: { ...settings, effort: "low", fast: false },
    });
    if (!standard.ok) throw new Error(standard.code);
    await standard.done;
    expect(t.calls.map(call => call.options)).toMatchObject([
      { resume: "sess_prev", model: "next-model", effort: "high", settings: { fastMode: true } },
      { resume: "sess_prev", model: "next-model", effort: "low", settings: { fastMode: false } },
    ]);
  });

  test("new thread: a session id is chosen up front, then resumed by the next run", async () => {
    const t = setup(
      async (q) => {
        await q.nextInput();
        const session = q.options.sessionId ?? q.options.resume!;
        q.emit(sdk.init(session), sdk.result({ session }));
      },
      {},
      true,
    );
    const session = t.adapter.nativeThreadId;
    expect(session).toMatch(/^[0-9a-f-]{36}$/);
    await start(t, "run_1");
    expect(t.calls[0]!.options).toMatchObject({ sessionId: session });
    expect(t.calls[0]!.options.resume).toBeUndefined();
    await start(t, "run_2", user("itm_u2"));
    expect(t.calls[1]!.options.resume).toBe(session);
    expect(t.calls[1]!.options.sessionId).toBeUndefined();
    // Every run_1 version carries the session id; no re-write was needed.
    expect(t.records.filter((b) => b.item === "run_1").map((b) => b.native?.thread)).toEqual([session, session]);
  });

  test("a session id reported by the runtime that differs (fork) is adopted and the run re-written", async () => {
    const t = setup(async (q) => {
      await q.nextInput();
      q.emit(sdk.init("sess_forked"), sdk.result({ session: "sess_forked" }));
    });
    await start(t);
    expect(t.adapter.nativeThreadId).toBe("sess_forked");
    expect(t.records.filter((b) => b.item === "run_1").map((b) => b.native?.thread)).toEqual(["sess_1", "sess_forked", "sess_forked"]);
  });

  test("a first run that never started the session does not resume a missing session", async () => {
    const t = setup(
      async (q, call) => {
        await q.nextInput();
        if (call === 0) throw new Error("socket hang up");
        q.emit(sdk.init(q.options.sessionId!), sdk.result());
      },
      {},
      true,
    );
    await start(t, "run_1");
    await start(t, "run_2", user("itm_u2"));
    expect(t.calls[1]!.options.resume).toBeUndefined();
    expect(t.calls[1]!.options.sessionId).toBe(t.calls[0]!.options.sessionId!);
  });

  test("images become base64 image blocks; attachments stay metadata in the record", async () => {
    const png = new Uint8Array([137, 80, 78, 71]);
    const dir = mkdtempSync(join(tmpdir(), "bosun-claude-img-"));
    const path = join(dir, "img.png");
    await Bun.write(path, png);
    const t = setup(async (q) => {
      await q.nextInput();
      q.emit(sdk.init("sess_1"), sdk.result());
    });
    await start(
      t,
      "run_1",
      user("itm_u1", "What color?", {
        images: [{ mime: "image/png", path }],
        attachments: [{ id: "att_1", name: "IMG.png", mime: "image/png", size: 4, blob: "abc", fileKey: "key" }],
      }),
    );
    const sent = t.calls[0]!.inputs[0]!;
    expect(sent.message.content).toEqual([
      { type: "image", source: { type: "base64", media_type: "image/png", data: Buffer.from(png).toString("base64") } },
      { type: "text", text: "What color?" },
    ]);
    expect(sent.priority).toBeUndefined();
    expect(t.latest("itm_u1").data.attachments).toEqual([{ id: "att_1", name: "IMG.png", mime: "image/png", size: 4, blob: "abc", fileKey: "key" }]);
    expect(JSON.stringify(t.records)).not.toContain(path);
    rmSync(dir, { recursive: true, force: true });
    // An unreadable image is a pre-dispatch rejection: nothing written, the queue item stays pending.
    const before = t.records.length;
    expect(await t.adapter.startRun({ run: "run_2", trigger: "queue", delivery: "queue", message: user("itm_u2", "x", { images: [{ mime: "image/png", path }] }) })).toEqual({
      ok: false,
      code: "runtime_error",
      message: "image not readable",
    });
    expect(t.records.length).toBe(before);
  });

  test("provenance: child threads carry a header for the runtime, never in the record text", async () => {
    const top = setup(async (q) => {
      await q.nextInput();
      q.emit(sdk.init("sess_1"), sdk.result());
    });
    await start(top, "run_1", user("itm_u1", "plain"));
    expect(top.calls[0]!.inputs[0]!.message.content).toBe("plain");

    const t = setup(
      async (q) => {
        await q.nextInput();
        q.emit(sdk.init("sess_1"), sdk.result());
      },
      { childThread: true, ceiling: "approval_required" },
    );
    await start(t, "run_1", user("itm_u1", "Do X", { origin: "agent", from: "thr_parent" }));
    expect(t.calls[0]!.inputs[0]!.message.content).toBe("[from the parent agent in thr_parent]\n\nDo X");
    expect(t.latest("itm_u1").data).toMatchObject({ text: "Do X", origin: "agent", from: "thr_parent" });

    const child = setup(
      async (q) => {
        await q.nextInput();
        q.emit(sdk.init("sess_1"), sdk.result());
      },
      { childThread: true, ceiling: "approval_required" },
    );
    await start(child, "run_1", user("itm_u1", "Yes, go ahead", { from: "dev_iphone" }));
    expect(child.calls[0]!.inputs[0]!.message.content).toBe("[from the user via dev_iphone]\n\nYes, go ahead");
  });

  test("one run at a time; closed adapters refuse new runs", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const t = setup(async (q) => {
      await q.nextInput();
      await gate;
      q.emit(sdk.init("sess_1"), sdk.result());
    });
    const done = start(t);
    expect(await t.adapter.startRun({ run: "run_2", trigger: "user", delivery: "new", message: user("itm_u2") })).toEqual({ ok: false, code: "busy" });
    release();
    await done;
    await t.adapter.close();
    expect(await t.adapter.startRun({ run: "run_3", trigger: "user", delivery: "new", message: user("itm_u3") })).toEqual({ ok: false, code: "closed" });
  });
});

describe("Claude adapter: approvals", () => {
  test("offers exact file scopes, skips a matching prompt, and reapplies a changed deny rule", async () => {
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), "bosun-claude-remembered-")));
    try {
      const file = join(cwd, "a.txt");
      await Bun.write(file, "old");
      const input = { file_path: file, old_string: "old", new_string: "new" };
      const authorization = {} as CommandEnvelope;
      const rules: ApprovalPolicyRule[] = [];
      const outcomes: string[] = [];
      let storedBind: string | undefined;
      const t = setup(async q => {
        await q.nextInput();
        for (const toolUseID of ["first", "repeated", "policy-check"]) {
          const outcome = await q.canUseTool("Edit", input, { toolUseID, requestId: toolUseID });
          outcomes.push(outcome?.behavior ?? "missing");
          if (toolUseID === "repeated") {
            rules.push({
              id: "ask", machine: "mac", scope: "machine", source: { device: "dev", at: 0 },
              tool: "Edit", effect: "ask", pattern: { kind: "path_glob", glob: "a.txt" },
            });
          }
        }
        q.emit(sdk.result());
      }, {
        cwd,
        approvalRules: () => rules,
        rememberApproval: (signed, binding, session) => {
          expect(signed).toBe(authorization);
          expect(session).toBe("sess_1");
          storedBind = computeBind(binding);
          return "exact_fixture";
        },
        matchesRememberedApproval: ({ type }, session) => storedBind !== undefined && type === "file_change" && session === "sess_1",
      });

      const done = start(t);
      await until(() => t.ofKind("approval_request").length === 1);
      const first = t.ofKind("approval_request")[0]!;
      expect(first.data.scope).toEqual(["once", "session", "project", "machine"]);
      expect(first.data.actionKind).toBe("edit");
      const approve = (approval: RecordBody) => ({
        request: approval.data.request as string, bind: approval.data.bind as string,
        by: "dev_client", decision: "approve_once" as const,
      });
      expect(await t.adapter.resolveApproval({ ...approve(first), scope: "project" })).toEqual({ ok: false, code: "scope_not_offered" });
      expect(await t.adapter.resolveApproval({ ...approve(first), authorization, scope: "project" })).toEqual({ ok: true });
      expect(storedBind).toBe(first.data.bind as string);
      expect(t.latest(first.item).data.resolution).toMatchObject({ rule: "exact_fixture" });

      await until(() => t.ofKind("approval_request").length === 2);
      const second = t.ofKind("approval_request")[1]!;
      expect(second.native?.item).toBe("policy-check");
      rules[0] = { ...rules[0]!, effect: "deny" };
      expect(await t.adapter.resolveApproval({ ...approve(second), scope: "once" })).toEqual({ ok: false, code: "choice_not_offered" });
      expect((await done).status).toBe("completed");
      expect(outcomes).toEqual(["allow", "allow", "deny"]);
      expect(t.latest(second.item)).toMatchObject({ status: "cancelled", data: { reason: "permission_policy_changed" } });
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  async function pendingApproval(
    input: Record<string, unknown> = { command: "touch marker.txt", description: "Create marker" },
    config: Partial<ClaudeAdapterConfig> = {},
  ) {
    let decision: Promise<unknown> = Promise.resolve();
    let t!: ReturnType<typeof setup>;
    t = setup(async (q) => {
      await q.nextInput();
      q.emit(sdk.init("sess_1"), sdk.assistant("msg_1", [sdk.toolUse("tu_1", "Bash", input)]));
      decision = q.canUseTool("Bash", input, { toolUseID: "tu_1", requestId: "req_9", description: "Create marker" });
      const result = (await decision) as { behavior: string };
      q.emit(sdk.toolResult("tu_1", result.behavior === "allow" ? "" : "The user declined this action.", { isError: result.behavior !== "allow" }), sdk.result());
    }, config);
    const done = start(t);
    await until(() => t.records.some((b) => b.kind === "approval_request"));
    const approval = t.ofKind("approval_request")[0]!;
    return { t, done, approval, decision: () => decision };
  }

  test("writes a waiting approval_request with full action, choices, scope, native ids and bind", async () => {
    const { t, done, approval } = await pendingApproval();
    expect(approval.status).toBe("waiting");
    const d = approval.data;
    expect(d).toMatchObject({
      request: "apr_1",
      type: "command",
      command: { shell: "touch marker.txt" },
      cwd: ".",
      tool: "Bash",
      reason: "Create marker",
      choices: ["approve_once", "decline"],
      scope: ["once"],
      runtimeGen: "gen_1",
      action: { command: { shell: "touch marker.txt" }, cwd: "/work/proj", options: {} },
      native: { provider: "claude", thread: "sess_1", item: "tu_1", requestId: "req_9" },
    });
    const expected = computeBind({
      request: "apr_1",
      type: "command",
      action: d.action,
      choices: ["approve_once", "decline"],
      scope: ["once"],
      native: d.native,
      runtimeGen: "gen_1",
    });
    expect(d.bind).toBe(expected);
    expect(approval.native).toEqual({ provider: "claude", thread: "sess_1", item: "tu_1", requestId: "req_9" });
    expect(await t.adapter.resolveApproval({ request: "apr_1", decision: "decline", bind: expected, scope: "once", by: "dev_client" })).toEqual({ ok: true });
    await done;
  });

  test("accepts a decision only when the recomputed bind matches", async () => {
    const { t, done, approval, decision } = await pendingApproval();
    const bind = approval.data.bind as string;
    const base = { request: "apr_1", decision: "approve_once" as const, scope: "once" as const, by: "dev_iphone" };
    const forged = (patch: Record<string, unknown>) =>
      computeBind({
        request: "apr_1",
        type: "command",
        action: approval.data.action,
        choices: ["approve_once", "decline"],
        scope: ["once"],
        native: approval.data.native,
        runtimeGen: "gen_1",
        ...patch,
      });

    // A bind for a different command, a different native request or an old runtime generation is refused.
    const otherAction = forged({ action: { command: { shell: "rm -rf /" }, cwd: "/work/proj", options: {} } });
    expect(await t.adapter.resolveApproval({ ...base, bind: otherAction })).toEqual({ ok: false, code: "bind_mismatch" });
    expect(await t.adapter.resolveApproval({ ...base, bind: forged({ native: { provider: "claude", thread: "sess_1", item: "tu_other", requestId: "req_9" } }) })).toEqual({ ok: false, code: "bind_mismatch" });
    expect(await t.adapter.resolveApproval({ ...base, bind: forged({ runtimeGen: "gen_0" }) })).toEqual({ ok: false, code: "bind_mismatch" });
    expect(await t.adapter.resolveApproval({ ...base, bind: "AAAA" })).toEqual({ ok: false, code: "bind_mismatch" });
    expect(await t.adapter.resolveApproval({ ...base, request: "apr_nope", bind })).toEqual({ ok: false, code: "unknown_request" });
    expect(await t.adapter.resolveApproval({ ...base, decision: "approve_session", bind })).toEqual({ ok: false, code: "choice_not_offered" });
    expect(await t.adapter.resolveApproval({ ...base, scope: "session", bind })).toEqual({ ok: false, code: "scope_not_offered" });
    // Still waiting after all the rejected attempts.
    expect(t.latest(approval.item).status).toBe("waiting");

    expect(await t.adapter.resolveApproval({ ...base, bind })).toEqual({ ok: true });
    expect(await decision()).toEqual({
      behavior: "allow",
      updatedInput: { command: "touch marker.txt", description: "Create marker" },
      toolUseID: "tu_1",
    });
    // A replay of the same signed decision finds nothing to resolve.
    expect(await t.adapter.resolveApproval({ ...base, bind })).toEqual({ ok: false, code: "unknown_request" });
    await done;
    const final = t.latest(approval.item);
    expect(final.status).toBe("completed");
    expect(final.data.resolution).toEqual({ decision: "approve_once", by: "dev_iphone", at: 1_795_574_000_000 });
    expect(t.ofKind("command")[0]!.status).toBe("completed");
  });

  test("decline → deny result, approval declined, command declined", async () => {
    const { t, done, approval, decision } = await pendingApproval();
    await t.adapter.resolveApproval({ request: "apr_1", decision: "decline", bind: approval.data.bind as string, scope: "once", by: "dev_client" });
    expect(await decision()).toMatchObject({ behavior: "deny", interrupt: false, toolUseID: "tu_1" });
    expect((await done).status).toBe("completed");
    expect(t.latest(approval.item).status).toBe("declined");
    expect(t.ofKind("command")[0]!.status).toBe("declined");
  });

  test("an aborted native request cancels the approval", async () => {
    let t!: ReturnType<typeof setup>;
    t = setup(async (q) => {
      await q.nextInput();
      q.emit(sdk.init("sess_1"));
      const d = q.canUseTool("Write", { file_path: "/work/proj/a.txt", content: "x" }, { toolUseID: "tu_1" });
      await until(() => t.records.some((b) => b.kind === "approval_request"));
      q.abortTool("tu_1");
      expect(await d).toMatchObject({ behavior: "deny" });
      q.emit(sdk.result());
    });
    await start(t);
    const approval = t.ofKind("approval_request")[0]!;
    expect(approval).toMatchObject({ status: "cancelled", data: { type: "file_change", reason: "aborted", changes: [{ path: "a.txt", kind: "add", additions: 1, deletions: 0 }] } });
  });

  test("close() cancels pending approvals as runtime_restarted and the run as cancelled", async () => {
    const { t, done, approval, decision } = await pendingApproval();
    await t.adapter.close();
    expect(await decision()).toMatchObject({ behavior: "deny" });
    expect(await done).toEqual({ run: "run_1", status: "cancelled" });
    expect(t.latest(approval.item)).toMatchObject({ status: "cancelled", data: { reason: "runtime_restarted" } });
    expect(t.latest("run_1")).toMatchObject({ status: "cancelled", data: { forced: true } });
    expect(await t.adapter.resolveApproval({ request: "apr_1", decision: "approve_once", bind: approval.data.bind as string, scope: "once", by: "dev_client" })).toEqual({
      ok: false,
      code: "unknown_request",
    });
  });

  test("requires a fresh approval for the same shell command after restart", async () => {
    const old = await pendingApproval();
    await old.t.adapter.close();
    expect(await old.decision()).toMatchObject({ behavior: "deny" });
    const current = await pendingApproval(undefined, { runtimeGen: "gen_2" });
    try {
      expect(current.approval.data.action).toEqual(old.approval.data.action);
      expect(current.approval.native).toEqual(old.approval.native);
      expect(current.approval.data.request).toBe(old.approval.data.request as string);
      const approve = { request: "apr_1", decision: "approve_once", scope: "once", by: "dev_client" } as const;
      expect(await current.t.adapter.resolveApproval({ ...approve, bind: old.approval.data.bind as string }))
        .toEqual({ ok: false, code: "bind_mismatch" });
      expect(current.t.latest(current.approval.item).status).toBe("waiting");
      expect(await current.t.adapter.resolveApproval({ ...approve, bind: current.approval.data.bind as string }))
        .toEqual({ ok: true });
      expect(await current.decision()).toMatchObject({ behavior: "allow" });
      expect((await current.done).status).toBe("completed");
    } finally {
      await current.t.adapter.close();
    }
  });

  test("keeps a background Bash command outside remembered and prefix grants", async () => {
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), "bosun-claude-shell-")));
    try {
      const { t, done, approval, decision } = await pendingApproval({ command: "/bin/echo fixture", run_in_background: true }, {
        cwd, mode: "full_access",
        approvalRules: () => [{
          id: "allow-shell", machine: "mac", scope: "machine", source: { device: "dev", at: 0 },
          tool: "Bash", effect: "allow", pattern: { kind: "argv_prefix", argv: ["/bin/echo"] },
        }],
        rememberApproval: () => { throw new Error("Bash cannot be remembered"); },
        matchesRememberedApproval: () => { throw new Error("Bash cannot match a remembered grant"); },
      });
      try {
        expect(approval.data).toMatchObject({ scope: ["once"], action: { options: { run_in_background: true } } });
        const approve = { request: "apr_1", bind: approval.data.bind as string, decision: "approve_once", by: "dev_client" } as const;
        expect(await t.adapter.resolveApproval({ ...approve, scope: "machine" })).toEqual({ ok: false, code: "scope_not_offered" });
        expect(await t.adapter.resolveApproval({ ...approve, scope: "once" })).toEqual({ ok: true });
        expect(await decision()).toMatchObject({ behavior: "allow", updatedInput: { run_in_background: true } });
        expect((await done).status).toBe("completed");
      } finally {
        await t.adapter.close();
      }
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  test("answers native sandbox network requests through the one-time approval callback", async () => {
    const t = setup(async q => {
      await q.nextInput();
      const input = { host: "fixture.example:443" };
      for (const decision of ["approve_once", "decline"] as const) {
        const result = await q.options.canUseTool!("SandboxNetworkAccess", input, {
          signal: new AbortController().signal, toolUseID: decision, requestId: `req_${decision}`,
          suggestions: [{
            type: "addRules", behavior: "allow", destination: "session",
            rules: [{ toolName: "Bash", ruleContent: "domain:fixture.example" }],
          }],
        });
        if (decision === "approve_once") {
          expect(result).toEqual({ behavior: "allow", updatedInput: input, toolUseID: decision });
        } else {
          expect(result).toMatchObject({ behavior: "deny", toolUseID: decision });
        }
      }
      q.emit(sdk.result());
    }, { mode: "full_access" });
    const done = start(t);
    try {
      for (const [index, decision] of (["approve_once", "decline"] as const).entries()) {
        await until(() => t.ofKind("approval_request").length === index + 1);
        const { data } = t.ofKind("approval_request")[index]!;
        expect(data).toMatchObject({
          type: "tool", tool: "SandboxNetworkAccess", scope: ["once"],
          action: { server: "claude", name: "SandboxNetworkAccess", input: { host: "fixture.example:443" } },
        });
        expect(await t.adapter.resolveApproval({
          request: data.request as string, bind: data.bind as string,
          decision, scope: "once", by: "dev_client",
        })).toEqual({ ok: true });
      }
      expect((await done).status).toBe("completed");
    } finally {
      await t.adapter.close();
    }
  });
});

describe("Claude adapter: questions, plan review, restart", () => {
  const askInput = {
    questions: [
      {
        question: "Which environment?",
        header: "Env",
        multiSelect: false,
        options: [
          { label: "staging", description: "Safe" },
          { label: "prod", description: "Live", preview: "deploy prod" },
        ],
      },
      { question: "Which checks?", header: "Checks", multiSelect: true, options: [{ label: "lint", description: "" }, { label: "test", description: "" }] },
    ],
  };

  async function pendingQuestion() {
    let decision: Promise<unknown> = Promise.resolve();
    let t!: ReturnType<typeof setup>;
    t = setup(async (q) => {
      await q.nextInput();
      q.emit(sdk.init("sess_1"), sdk.assistant("msg_1", [sdk.toolUse("tu_q", "AskUserQuestion", askInput)]));
      decision = q.canUseTool("AskUserQuestion", askInput, { toolUseID: "tu_q", requestId: "req_q" });
      await decision;
      q.emit(sdk.toolResult("tu_q", "answered"), sdk.result());
    });
    const done = start(t);
    await until(() => t.records.some((b) => b.kind === "question"));
    return { t, done, question: t.ofKind("question")[0]!, decision: () => decision };
  }

  test("AskUserQuestion → structured question item; a verified answer resolves it", async () => {
    const { t, done, question, decision } = await pendingQuestion();
    const questions = [
      {
        id: "q1",
        header: "Env",
        prompt: "Which environment?",
        multiSelect: false,
        allowOther: true,
        options: [
          { label: "staging", description: "Safe", recommended: false, preview: null },
          { label: "prod", description: "Live", recommended: false, preview: "deploy prod" },
        ],
      },
      {
        id: "q2",
        header: "Checks",
        prompt: "Which checks?",
        multiSelect: true,
        allowOther: true,
        options: [
          { label: "lint", description: null, recommended: false, preview: null },
          { label: "test", description: null, recommended: false, preview: null },
        ],
      },
    ];
    expect(question).toMatchObject({ status: "waiting", native: { item: "tu_q", requestId: "req_q" } });
    expect(question.data).toEqual({
      request: "qst_1",
      questions,
      answer: null,
      bind: computeQuestionBind({ request: "qst_1", questions, runtimeGen: "gen_1" }),
      runtimeGen: "gen_1",
    });
    // No tool_call item for the question tool itself.
    expect(t.ofKind("tool_call")).toHaveLength(0);

    const bind = question.data.bind as string;
    const ok = { item: question.item, request: "qst_1", bind, origin: "user" as const, by: "dev_iphone" };
    const answer = { q1: { selected: ["prod"], other: null, note: "carefully" }, q2: { selected: ["lint"], other: "typecheck", note: null } };
    // Approvals and answers do not cross.
    expect(await t.adapter.resolveApproval({ request: "qst_1", decision: "approve_once", bind, scope: "once", by: "dev_iphone" })).toEqual({ ok: false, code: "unknown_request" });
    expect(await t.adapter.answer({ ...ok, item: "itm_other", answer })).toEqual({ ok: false, code: "stale_question" });
    expect(await t.adapter.answer({ ...ok, bind: computeQuestionBind({ request: "qst_1", questions, runtimeGen: "gen_0" }), answer })).toEqual({ ok: false, code: "stale_question" });
    expect(await t.adapter.answer({ ...ok, answer: { q1: answer.q1 } })).toMatchObject({ ok: false, code: "invalid_answer" });
    expect(await t.adapter.answer({ ...ok, answer: { ...answer, q1: { selected: ["staging", "prod"], other: null, note: null } } })).toMatchObject({ ok: false, code: "invalid_answer" });
    expect(await t.adapter.answer({ ...ok, answer: { ...answer, q1: { selected: ["qa"], other: null, note: null } } })).toMatchObject({ ok: false, code: "invalid_answer" });
    expect(t.latest(question.item).status).toBe("waiting");

    expect(await t.adapter.answer({ ...ok, answer })).toEqual({ ok: true });
    expect(await decision()).toEqual({
      behavior: "allow",
      toolUseID: "tu_q",
      updatedInput: {
        ...askInput,
        answers: { "Which environment?": "prod", "Which checks?": "lint, typecheck" },
        annotations: { "Which environment?": { notes: "carefully" } },
      },
    });
    expect(await t.adapter.answer({ ...ok, answer })).toEqual({ ok: false, code: "stale_question" });
    await done;
    expect(t.latest(question.item)).toMatchObject({ status: "completed", data: { answer, resolution: { by: "dev_iphone" } } });
  });

  test("a steer never resolves a question; a question left open at run end is cancelled as skipped", async () => {
    const { t, done, question } = await pendingQuestion();
    expect(await t.adapter.steer({ expectedRun: "run_1", message: user("itm_s1", "prod") })).toEqual({ ok: true });
    expect(t.latest(question.item).status).toBe("waiting");
    await t.adapter.interrupt({ run: "run_1", force: true });
    await done;
    expect(t.latest(question.item)).toMatchObject({ status: "cancelled", data: { reason: "skipped" } });
  });

  async function pendingPlan(extra: Partial<ClaudeAdapterConfig> = {}) {
    let decision: Promise<unknown> = Promise.resolve();
    let t!: ReturnType<typeof setup>;
    const plan = "## Plan\n1. Reproduce\n2. Fix";
    t = setup(
      async (q, call) => {
        await q.nextInput();
        if (call > 0) {
          q.emit(sdk.init("sess_1"), sdk.result());
          return;
        }
        q.emit(sdk.init("sess_1"), sdk.assistant("msg_1", [sdk.toolUse("tu_p", "ExitPlanMode", { plan })]));
        decision = q.canUseTool("ExitPlanMode", { plan }, { toolUseID: "tu_p", requestId: "req_p" });
        await decision;
        q.emit(sdk.result());
      },
      { permissionMode: "plan", mode: "approval_required", modeCap: "approval_required", ...extra },
    );
    const done = start(t);
    await until(() => t.records.some((b) => b.kind === "plan_review"));
    return { t, done, plan, review: t.ofKind("plan_review")[0]!, decision: () => decision };
  }

  function planFixture(home: string, name: string) {
    const session = crypto.randomUUID();
    const config = join(home, ".claude");
    const project = join(config, "projects", "-work-proj");
    const transcript = join(project, `${session}.jsonl`);
    const path = join(config, "plans", `${name}.md`);
    mkdirSync(project, { recursive: true });
    mkdirSync(join(config, "plans"), { recursive: true });
    const attachment = (file: string, sessionId = session) => JSON.stringify({
      type: "attachment", sessionId, isSidechain: false,
      attachment: { type: "plan_mode", isSubAgent: false, planFilePath: file, planExists: false },
    }) + "\n";
    const run = async (input = {}, transcriptPath = transcript) => {
      let result: ReturnType<FakeQuery["canUseTool"]> | undefined;
      const t = setup(async (q) => {
        await q.nextInput();
        q.emit(sdk.init(session), sdk.assistant("msg_1", [sdk.toolUse("tu_p", "ExitPlanMode", input)]));
        const guard = q.options.hooks!.PreToolUse![0]!.hooks[0]!;
        await guard({
          hook_event_name: "PreToolUse", session_id: session, transcript_path: transcriptPath, cwd: home,
          permission_mode: "plan", tool_use_id: "tu_p", tool_name: "ExitPlanMode", tool_input: input,
        }, "tu_p", { signal: new AbortController().signal });
        result = q.canUseTool("ExitPlanMode", input, { toolUseID: "tu_p" });
        await result;
        q.emit(sdk.result());
      }, { resume: session, env: { HOME: home }, permissionMode: "plan" });
      const done = start(t);
      await until(() => result !== undefined);
      return { t, done, result: result!, review: t.ofKind("plan_review")[0] };
    };
    return { path, transcript, session, attachment, run };
  }

  async function approvePlan(t: ReturnType<typeof setup>, review: RecordBody) {
    return t.adapter.resolveApproval({
      request: review.data.request as string, decision: "approve_once", scope: "once", mode: "read_only", by: "dev_client",
      bind: review.data.bind as string, planHash: review.data.planHash as string,
    });
  }

  test("file-backed plans are read-only and concurrent sessions bind their own complete markdown", async () => {
    const home = mkdtempSync(join(tmpdir(), "bosun-plan-fixture-"));
    try {
      const first = planFixture(home, "first-session");
      const second = planFixture(home, "second-session");
      const a = "# First session\r\n\r\n1. Measure café.\r\n";
      const b = "# Second session\n\n1. Verify scope.\n";
      await Promise.all([
        Bun.write(first.path, a), Bun.write(second.path, b),
        Bun.write(first.transcript, first.attachment(first.path) + first.attachment(second.path, second.session)),
        Bun.write(second.transcript, second.attachment(second.path)),
      ]);
      const [one, two] = await Promise.all([first.run({ plan: " " }), second.run()]);
      try {
        for (const [call, markdown, path] of [[one, a, first.path], [two, b, second.path]] as const) {
          expect(call.review?.data).toMatchObject({ markdown, planHash: planHash(markdown) });
          expect(JSON.stringify(call.review)).not.toContain(path);
          expect(await approvePlan(call.t, call.review!)).toEqual({ ok: true });
          expect(await call.result).toMatchObject({ behavior: "allow" });
          expect(await Bun.file(path).text()).toBe(markdown);
          await call.done;
        }
      } finally {
        await Promise.all([one.t.adapter.close(), two.t.adapter.close()]);
      }
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("inline plan wins even when the file in the native attachment is missing", async () => {
    const home = mkdtempSync(join(tmpdir(), "bosun-plan-inline-"));
    try {
      const f = planFixture(home, "missing");
      await Bun.write(f.transcript, f.attachment(f.path));
      const inline = "## Inline\n\nKeep trailing line endings.\n";
      const call = await f.run({ plan: inline, file_path: f.path });
      try {
        expect(call.review?.data).toMatchObject({ markdown: inline, planHash: planHash(inline) });
        expect(await approvePlan(call.t, call.review!)).toEqual({ ok: true });
        expect(await call.result).toMatchObject({ behavior: "allow" });
        await call.done;
      } finally { await call.t.adapter.close(); }
    } finally { rmSync(home, { recursive: true, force: true }); }
  });

  test("missing, redirected, ambiguous and oversized plan files produce a path-free notice", async () => {
    const home = mkdtempSync(join(tmpdir(), "bosun-plan-refusal-"));
    try {
      const outside = join(home, "unrelated.md");
      await Bun.write(outside, "unrelated material");
      const f = planFixture(home, "private-plan-name");
      const other = join(home, ".claude", "plans", "another.md");
      const check = async (reason: string, transcript = f.transcript, input = {}) => {
        const call = await f.run(input, transcript);
        try {
          expect(await call.result).toMatchObject({ behavior: "deny" });
          expect(call.review).toBeUndefined();
          const notice = call.t.ofKind("notice").find(item => item.data.code === reason);
          expect(notice?.data.code).toBe(reason);
          expect(JSON.stringify(notice)).not.toContain(f.path);
          expect(JSON.stringify(notice)).not.toContain(outside);
          await call.done;
        } finally { await call.t.adapter.close(); }
      };
      await Bun.write(f.transcript, f.attachment(f.path));
      await check("plan_unavailable"); // missing file
      symlinkSync(outside, f.path);
      await check("plan_unavailable");
      rmSync(f.path);
      linkSync(outside, f.path);
      await check("plan_unavailable");
      rmSync(f.path);
      await Bun.write(f.path, "# A local plan");
      await Bun.write(f.transcript, f.attachment(outside)); // the attachment itself points outside
      await check("plan_unavailable");
      await Bun.write(f.transcript, f.attachment(f.path) + f.attachment(other));
      await check("plan_unavailable");
      await Bun.write(f.transcript, f.attachment(f.path));
      await check("plan_unavailable", join(home, `${f.session}.jsonl`));
      await check("plan_unavailable", f.transcript, { planFilePath: outside, plan: "# A local plan" });
      await check("plan_unavailable", f.transcript, { planFilePath: f.path, plan: "# Different plan" });
      await Bun.write(f.path, "\u0001".repeat(150_000)); // escaped JSON exceeds the envelope budget
      await check("record_too_large");
    } finally { rmSync(home, { recursive: true, force: true }); }
  });

  test("content changes and same-content replacements invalidate a pending plan approval", async () => {
    const home = mkdtempSync(join(tmpdir(), "bosun-plan-changed-"));
    try {
      const f = planFixture(home, "changed-plan");
      const markdown = "## Review this plan\n";
      await Bun.write(f.transcript, f.attachment(f.path));
      for (const replace of [false, true]) {
        await Bun.write(f.path, markdown);
        const call = await f.run(replace ? { plan: markdown, planFilePath: f.path } : {});
        try {
          expect(call.review?.data.markdown).toBe(markdown);
          if (replace) {
            const replacement = join(home, "replacement.md");
            await Bun.write(replacement, markdown);
            renameSync(replacement, f.path);
          } else {
            await Bun.write(f.path, "## A different plan\n");
          }
          expect(await approvePlan(call.t, call.review!)).toEqual({ ok: false, code: "bind_mismatch" });
          expect(await call.result).toMatchObject({ behavior: "deny" });
          expect(call.t.latest(call.review!.item)).toMatchObject({ status: "cancelled", data: { reason: "plan_changed" } });
          expect(await approvePlan(call.t, call.review!)).toEqual({ ok: false, code: "unknown_request" });
          expect(call.t.ofKind("notice").some(item => item.data.code === "plan_changed")).toBe(true);
          await call.done;
        } finally { await call.t.adapter.close(); }
      }
    } finally { rmSync(home, { recursive: true, force: true }); }
  });

  test("ExitPlanMode → plan_review; approve applies the chosen mode, narrowed to the cap", async () => {
    const { t, done, plan, review, decision } = await pendingPlan();
    const hash = planHash(plan);
    expect(t.calls[0]!.options.permissionMode).toBe("plan");
    expect(review).toMatchObject({ status: "waiting", native: { item: "tu_p", requestId: "req_p" } });
    expect(review.data).toEqual({
      request: "pln_1",
      markdown: plan,
      planHash: hash,
      modes: ["read_only", "approval_required"],
      currentMode: "approval_required",
      choices: ["approve_once", "decline"],
      scope: ["once"],
      bind: computePlanBind({ request: "pln_1", planHash: hash, modes: ["read_only", "approval_required"], runtimeGen: "gen_1" }),
      runtimeGen: "gen_1",
    });
    const bind = review.data.bind as string;
    const base = { request: "pln_1", decision: "approve_once" as const, bind, scope: "once" as const, by: "dev_mac", planHash: hash };
    expect(await t.adapter.resolveApproval({ ...base, planHash: planHash("other plan") })).toEqual({ ok: false, code: "bind_mismatch" });
    expect(await t.adapter.resolveApproval({ ...base, bind: computePlanBind({ request: "pln_1", planHash: hash, modes: ["read_only", "approval_required"], runtimeGen: "gen_0" }) })).toEqual({
      ok: false,
      code: "bind_mismatch",
    });
    // A bind over a wider offer (e.g. one that included `auto`) does not match the bound modes.
    expect(
      await t.adapter.resolveApproval({ ...base, bind: computePlanBind({ request: "pln_1", planHash: hash, modes: ["read_only", "approval_required", "auto"], runtimeGen: "gen_1" }) }),
    ).toEqual({ ok: false, code: "bind_mismatch" });
    // `auto` is above the cap, so it is not offered; approving needs a mode.
    expect(await t.adapter.resolveApproval({ ...base, mode: "auto" })).toMatchObject({ ok: false, code: "choice_not_offered" });
    expect(await t.adapter.resolveApproval(base)).toMatchObject({ ok: false, code: "choice_not_offered", message: "mode is required to approve a plan" });
    expect(await t.adapter.answer({ item: review.item, request: "pln_1", bind, answer: {}, origin: "user", by: "dev_mac" })).toEqual({ ok: false, code: "stale_question" });

    expect(await t.adapter.resolveApproval({ ...base, mode: "read_only" })).toEqual({ ok: true });
    expect(await decision()).toEqual({
      behavior: "allow",
      updatedInput: { plan },
      updatedPermissions: [{ type: "setMode", mode: "default", destination: "session" }],
      toolUseID: "tu_p",
    });
    await done;
    expect(t.latest(review.item)).toMatchObject({ status: "completed", data: { resolution: { decision: "approve_once", by: "dev_mac", mode: "read_only", effectiveMode: "read_only" } } });
    // The next run starts in the approved mode.
    await start(t, "run_2", user("itm_u2"));
    expect(t.calls[1]!.options.permissionMode).toBe("default");
  });

  test("a plan binds canonical modes and accepts the legacy auto alias within the offer", async () => {
    const { t, done, plan, review, decision } = await pendingPlan({ mode: "auto", modeCap: "full_access" });
    expect(review.data).toMatchObject({
      modes: ["read_only", "approval_required", "auto_edit", "full_access"], currentMode: "auto_edit",
    });
    expect(await t.adapter.resolveApproval({
      request: String(review.data.request), bind: String(review.data.bind), decision: "approve_once",
      scope: "once", by: "dev_mac", planHash: planHash(plan), mode: "auto",
    })).toEqual({ ok: true });
    expect(await decision()).toMatchObject({ updatedPermissions: [{ type: "setMode", mode: "acceptEdits", destination: "session" }] });
    expect((await done).status).toBe("completed");
    expect(t.latest(review.item).data.resolution).toMatchObject({ mode: "auto_edit", effectiveMode: "auto_edit" });
  });

  test("plan_review decline delivers the feedback as a user message and keeps planning", async () => {
    const { t, done, plan, review, decision } = await pendingPlan();
    const res = await t.adapter.resolveApproval({
      request: "pln_1",
      decision: "decline",
      bind: review.data.bind as string,
      scope: "once",
      by: "dev_mac",
      planHash: planHash(plan),
      feedback: "Add a test step",
    });
    expect(res).toEqual({ ok: true });
    expect(await decision()).toMatchObject({ behavior: "deny", message: "The user declined the plan and asked for changes: Add a test step" });
    await done;
    expect(t.latest(review.item).status).toBe("declined");
    const feedback = t.ofKind("user_message").find((b) => b.data.text === "Add a test step");
    expect(feedback).toMatchObject({ run: "run_1", data: { origin: "user", from: "dev_mac", delivery: "steer" } });
  });

  test("child ceiling: a read_only child on an auto writer is offered and runs only read_only", async () => {
    const { t, done, plan, review, decision } = await pendingPlan({ mode: "auto", modeCap: "auto", ceiling: "read_only" });
    // The effective mode is read_only from the start; planning is still allowed.
    expect(t.calls[0]!.options.permissionMode).toBe("plan");
    expect(review.data).toMatchObject({ modes: ["read_only"], currentMode: "read_only" });
    expect(review.data.bind).toBe(computePlanBind({ request: "pln_1", planHash: planHash(plan), modes: ["read_only"], runtimeGen: "gen_1" }));
    const base = { request: "pln_1", decision: "approve_once" as const, bind: review.data.bind as string, scope: "once" as const, by: "dev_mac", planHash: planHash(plan) };
    expect(await t.adapter.resolveApproval({ ...base, mode: "auto" })).toMatchObject({ ok: false, code: "choice_not_offered" });
    expect(await t.adapter.resolveApproval({ ...base, mode: "approval_required" })).toMatchObject({ ok: false, code: "choice_not_offered" });
    expect(await t.adapter.resolveApproval({ ...base, mode: "read_only" })).toEqual({ ok: true });
    expect(await decision()).toMatchObject({ updatedPermissions: [{ type: "setMode", mode: "default", destination: "session" }] });
    await done;
    expect(t.latest(review.item).data.resolution).toMatchObject({ mode: "read_only", effectiveMode: "read_only" });
    await start(t, "run_2", user("itm_u2"));
    expect(t.calls[1]!.options.permissionMode).toBe("default");
  });

  test("child ceiling: the initial mode and permission mode can never exceed it", async () => {
    const make = (extra: Partial<ClaudeAdapterConfig>) =>
      openClaudeAdapter({ thread: "thr_c", cwd: "/w", runtimeGen: "gen_1", resume: "sess_1", query: fakeQueryFn(async () => {}).fn, sink: { record: () => {}, frame: () => {} }, ...extra });
    // No override: the permission mode follows the strictest of mode, cap and ceiling.
    const t = setup(
      async (q) => {
        await q.nextInput();
        q.emit(sdk.init("sess_1"), sdk.result());
      },
      { mode: "auto", modeCap: "auto", ceiling: "read_only" },
    );
    await start(t);
    expect(t.calls[0]!.options.permissionMode).toBe("default");
    const capped = setup(
      async (q) => {
        await q.nextInput();
        q.emit(sdk.init("sess_1"), sdk.result());
      },
      { mode: "auto", modeCap: "approval_required" },
    );
    await start(capped);
    expect(capped.calls[0]!.options.permissionMode).toBe("default");
    // An explicit override wider than the effective mode is refused; plan entry and narrower modes are fine.
    await expect(make({ mode: "auto", modeCap: "auto", ceiling: "read_only", permissionMode: "acceptEdits" })).rejects.toThrow(RangeError);
    await expect(make({ mode: "approval_required", permissionMode: "bypassPermissions" })).rejects.toThrow(RangeError);
    await expect(make({ mode: "approval_required", permissionMode: "auto" })).rejects.toThrow(RangeError);
    await expect(make({ ceiling: "read_only", permissionMode: "plan" })).resolves.toBeDefined();
    await expect(make({ mode: "auto", modeCap: "auto", permissionMode: "default" })).resolves.toBeDefined();
  });

  test("child ceiling: a child thread without its inherited ceiling refuses to open or resume", async () => {
    const sink = { record: () => {}, frame: () => {} };
    const base = { thread: "thr_c", cwd: "/w", runtimeGen: "gen_1", sink, childThread: true, query: fakeQueryFn(async () => {}).fn } as const;
    // The #89 review case: an auto-capped plan-mode child whose writer forgot the ceiling must not be able
    // to approve its plan into acceptEdits.
    await expect(openClaudeAdapter({ ...base, mode: "read_only", modeCap: "auto", permissionMode: "plan" })).rejects.toThrow(
      "child thread requires its inherited ceiling",
    );
    await expect(openClaudeAdapter({ ...base, resume: "sess_1", mode: "read_only", modeCap: "auto" })).rejects.toThrow(RangeError);
    expect(() => new ClaudeAdapter({ ...base, mode: "read_only" })).toThrow(RangeError);
    // A refused open has no side effects: stale cards of the earlier generation stay untouched.
    const records: RecordBody[] = [];
    const stale: RecordBody = { item: "itm_old", kind: "approval_request", run: "run_0", ts: 1, status: "waiting", data: { request: "apr_0", runtimeGen: "gen_0" } };
    await expect(openClaudeAdapter({ ...base, resume: "sess_1", previousPending: [stale], sink: { record: (b) => records.push(b), frame: () => {} } })).rejects.toThrow(RangeError);
    expect(records).toHaveLength(0);
    // With the ceiling the same child opens, and the plan offer stays within it.
    await expect(openClaudeAdapter({ ...base, mode: "read_only", modeCap: "auto", permissionMode: "plan", ceiling: "read_only" })).resolves.toBeDefined();
    // Top-level threads need no ceiling.
    await expect(openClaudeAdapter({ ...base, childThread: false, mode: "auto", modeCap: "auto" })).resolves.toBeDefined();
  });

  test("child ceiling: with the ceiling given, a read_only plan-mode child under an auto cap is offered only read_only", async () => {
    const { t, done, plan, review } = await pendingPlan({ childThread: true, mode: "read_only", modeCap: "auto", ceiling: "read_only" });
    expect(review.data).toMatchObject({ modes: ["read_only"], currentMode: "read_only" });
    const base = { request: "pln_1", decision: "approve_once" as const, bind: review.data.bind as string, scope: "once" as const, by: "dev_mac", planHash: planHash(plan) };
    expect(await t.adapter.resolveApproval({ ...base, mode: "auto" })).toMatchObject({ ok: false, code: "choice_not_offered" });
    expect(await t.adapter.resolveApproval({ ...base, mode: "read_only" })).toEqual({ ok: true });
    await done;
  });

  test("plan_review decline needs no mode", async () => {
    const { t, done, plan, review } = await pendingPlan();
    expect(
      await t.adapter.resolveApproval({ request: "pln_1", decision: "decline", bind: review.data.bind as string, scope: "once", by: "dev_mac", planHash: planHash(plan) }),
    ).toEqual({ ok: true });
    await done;
    expect(t.latest(review.item).status).toBe("declined");
    expect(t.ofKind("user_message")).toHaveLength(1);
  });

  test("file_change approval binds the native tool and its options", async () => {
    let decision: Promise<unknown> = Promise.resolve();
    const input = { file_path: "/work/proj/b.ts", edits: [{ old_string: "a", new_string: "b", replace_all: true }] };
    const t = setup(async (q) => {
      await q.nextInput();
      q.emit(sdk.init("sess_1"), sdk.assistant("msg_1", [sdk.toolUse("tu_m", "MultiEdit", input)]));
      decision = q.canUseTool("MultiEdit", input, { toolUseID: "tu_m", requestId: "req_m" });
      await decision;
      q.emit(sdk.toolResult("tu_m", "ok"), sdk.result());
    });
    const done = start(t);
    await until(() => t.records.some((b) => b.kind === "approval_request"));
    const approval = t.ofKind("approval_request")[0]!;
    expect(approval.data).toMatchObject({
      type: "file_change",
      tool: "MultiEdit",
      changes: [{ path: "b.ts", kind: "update", additions: 1, deletions: 1 }],
      action: { tool: "MultiEdit", grantRoot: "/work/proj", options: { edits: [{ replace_all: true }] }, changes: [{ path: "/work/proj/b.ts", kind: "update" }] },
    });
    expect(approval.data.bind).toBe(
      computeBind({ request: "apr_1", type: "file_change", action: approval.data.action, choices: ["approve_once", "decline"], scope: ["once"], native: approval.data.native, runtimeGen: "gen_1" }),
    );
    // A bind over the same action without the nested replace_all does not match.
    const dropped = { ...(approval.data.action as Record<string, unknown>), options: { edits: [{ replace_all: null }] } };
    const forged = computeBind({ request: "apr_1", type: "file_change", action: dropped, choices: ["approve_once", "decline"], scope: ["once"], native: approval.data.native, runtimeGen: "gen_1" });
    expect(await t.adapter.resolveApproval({ request: "apr_1", decision: "approve_once", bind: forged, scope: "once", by: "dev_mac" })).toEqual({ ok: false, code: "bind_mismatch" });
    expect(await t.adapter.resolveApproval({ request: "apr_1", decision: "approve_once", bind: approval.data.bind as string, scope: "once", by: "dev_mac" })).toEqual({ ok: true });
    expect(await decision).toMatchObject({ behavior: "allow" });
    await done;
  });

  test("file paths: the approval binds the exact native path, the card shows the symlink target, .. is declined", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "bosun-card-")));
    try {
      const proj = join(root, "proj");
      mkdirSync(join(root, "other", "sub"), { recursive: true });
      mkdirSync(proj);
      await Bun.write(join(proj, "a.ts"), "a\n");
      await Bun.write(join(root, "other", "a.ts"), "a\n");
      await Bun.write(join(root, "other", "sub", "b.ts"), "a\n");
      symlinkSync(join(root, "other", "sub"), join(proj, "link"));
      const viaLink = { file_path: join(proj, "link", "b.ts"), old_string: "a", new_string: "b" };
      const traversal = { file_path: `${proj}/link/../a.ts`, old_string: "a", new_string: "b" };
      const results: unknown[] = [];
      const t = setup(
        async (q) => {
          await q.nextInput();
          q.emit(sdk.init("sess_1"), sdk.assistant("msg_1", [sdk.toolUse("tu_l", "Edit", viaLink), sdk.toolUse("tu_d", "Edit", traversal)]));
          results.push(await q.canUseTool("Edit", traversal, { toolUseID: "tu_d", requestId: "req_d" }));
          results.push(await q.canUseTool("Edit", viaLink, { toolUseID: "tu_l", requestId: "req_l" }));
          q.emit(sdk.result());
        },
        { cwd: proj },
      );
      const done = start(t);
      await until(() => t.records.some((b) => b.kind === "approval_request"));
      expect(results[0]).toMatchObject({ behavior: "deny", toolUseID: "tu_d" });
      expect(t.ofKind("notice")[0]!.data.text).toContain("file_path must be normalized");
      const approval = t.ofKind("approval_request")[0]!;
      expect(approval.data.action).toMatchObject({ changes: [{ path: viaLink.file_path }] });
      expect(approval.data.changes).toEqual([expect.objectContaining({ path: "link/b.ts", target: join(root, "other", "sub", "b.ts") })]);
      expect(await t.adapter.resolveApproval({ request: approval.data.request as string, decision: "decline", bind: approval.data.bind as string, scope: "once", by: "dev_mac" })).toEqual({ ok: true });
      await done;
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a file approval is cancelled when its displayed target changes", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "bosun-target-")));
    try {
      const original = join(root, "original");
      const replacement = join(root, "replacement");
      const path = join(root, "file");
      await Bun.write(original, "a");
      await Bun.write(replacement, "a");
      symlinkSync(original, path);
      const input = { file_path: path, old_string: "a", new_string: "b" };
      let result: unknown;
      const t = setup(async (q) => {
        await q.nextInput();
        q.emit(sdk.init("sess_1"), sdk.assistant("msg_1", [sdk.toolUse("tu_file", "Edit", input)]));
        result = await q.canUseTool("Edit", input, { toolUseID: "tu_file", requestId: "req_file" });
        q.emit(sdk.toolResult("tu_file", "cancelled", { isError: true }), sdk.result());
      }, { cwd: root });

      const done = start(t);
      await until(() => t.ofKind("approval_request").length > 0);
      const approval = t.ofKind("approval_request")[0]!;
      expect(approval.data.changes).toEqual([expect.objectContaining({ path: "file", target: original })]);
      rmSync(path);
      symlinkSync(replacement, path);
      expect(await t.adapter.resolveApproval({
        request: approval.data.request as string, decision: "approve_once",
        bind: approval.data.bind as string, scope: "once", by: "dev_mac",
      })).toEqual({ ok: false, code: "bind_mismatch" });
      await done;
      expect(result).toMatchObject({ behavior: "deny", toolUseID: "tu_file" });
      expect(t.ofKind("approval_request").at(-1)).toMatchObject({
        status: "cancelled", data: { reason: "file_target_changed" },
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a file tool input with an unknown field is declined by policy and never shown for approval", async () => {
    let result: unknown;
    const input = { file_path: "/work/proj/a.ts", edits: [{ old_string: "a", new_string: "b", occurrence: 2 }] };
    const t = setup(async (q) => {
      await q.nextInput();
      q.emit(sdk.init("sess_1"), sdk.assistant("msg_1", [sdk.toolUse("tu_x", "MultiEdit", input)]));
      result = await q.canUseTool("MultiEdit", input, { toolUseID: "tu_x", requestId: "req_x" });
      q.emit(sdk.toolResult("tu_x", "denied", { isError: true }), sdk.result());
    });
    await start(t);
    expect(result).toMatchObject({ behavior: "deny", toolUseID: "tu_x" });
    expect(t.ofKind("approval_request")).toHaveLength(0);
    expect(t.ofKind("notice")).toEqual([
      expect.objectContaining({ status: "completed", native: expect.objectContaining({ item: "tu_x" }), data: expect.objectContaining({ level: "warning", code: "unsupported_tool_input" }) }),
    ]);
    expect(t.ofKind("notice")[0]!.data.text).toContain('unsupported field "occurrence" in edits[0]');
    expect(t.ofKind("file_change")[0]!.status).toBe("declined");
  });

  test("an already-aborted native request never publishes a card", async () => {
    const t = setup(async (q) => {
      await q.nextInput();
      q.emit(sdk.init("sess_1"));
      const cb = q.options.canUseTool!;
      const abort = new AbortController();
      abort.abort();
      expect(await cb("Bash", { command: "ls" }, { signal: abort.signal, toolUseID: "tu_1", requestId: "req_1" })).toMatchObject({ behavior: "deny" });
      q.emit(sdk.result());
    });
    await start(t);
    expect(t.ofKind("approval_request")).toHaveLength(0);
  });

  test("open() cancels waiting cards of an earlier generation, and only those", async () => {
    const records: RecordBody[] = [];
    const old = (item: string, kind: RecordBody["kind"], status: RecordBody["status"], runtimeGen: string): RecordBody => ({
      item,
      kind,
      run: "run_0",
      ts: 1,
      status,
      data: { request: `r_${item}`, runtimeGen, bind: "x" },
    });
    const adapter = await openClaudeAdapter({
      query: fakeQueryFn(async () => {}).fn,
      thread: "thr_1",
      cwd: "/w",
      runtimeGen: "gen_2",
      resume: "sess_1",
      now: () => 5,
      sink: { record: (b) => records.push(b), frame: () => {} },
      previousPending: [
        old("itm_a", "approval_request", "waiting", "gen_1"),
        old("itm_q", "question", "waiting", "gen_1"),
        old("itm_p", "plan_review", "waiting", "gen_1"),
        old("itm_done", "approval_request", "waiting", "gen_1"),
        { ...old("itm_done", "approval_request", "completed", "gen_1"), ts: 2 },
        old("itm_cur", "approval_request", "waiting", "gen_2"),
        old("itm_cmd", "command", "running", "gen_1"),
      ],
    });
    expect(records.map((b) => [b.item, b.status, b.data.reason, b.ts])).toEqual([
      ["itm_a", "cancelled", "runtime_restarted", 5],
      ["itm_q", "cancelled", "runtime_restarted", 5],
      ["itm_p", "cancelled", "runtime_restarted", 5],
    ]);
    expect(adapter.nativeThreadId).toBe("sess_1");
    expect(adapter.runtimeGen).toBe("gen_2");
    expect(adapter.activeRunId).toBeNull();
    expect(adapter.steerSemantics).toBe("truncate_reply");
  });
});

describe("Claude adapter: steer, interrupt, failures", () => {
  test("steer pushes priority now into the active run; stale run ids are rejected", async () => {
    let t!: ReturnType<typeof setup>;
    let closedAfter = false;
    t = setup(async (q) => {
      const first = await q.nextInput();
      q.emit(sdk.init("sess_1"), sdk.messageStart("msg_1"), sdk.blockStart(0, "text"), sdk.textDelta(0, "1\n2\n"));
      const second = await q.nextInput();
      expect(second!.priority).toBe("now");
      q.emit(sdk.assistant("msg_1", [sdk.text("1\n2\n")]), sdk.result({ uuids: [first!.uuid!] }));
      await Bun.sleep(5);
      // The steered message is still unanswered, so the input stays open.
      expect(t.adapter.activeRunId).toBe("run_1");
      q.emit(sdk.assistant("msg_2", [sdk.text("MARKER")]), sdk.result({ uuids: [second!.uuid!] }));
      closedAfter = (await q.nextInput()) === null;
    });
    const done = start(t);
    await until(() => t.frames.length > 0);
    expect(await t.adapter.steer({ expectedRun: "run_0", message: user("itm_s0", "nope") })).toEqual({ ok: false, code: "stale_run" });
    expect(await t.adapter.steer({ expectedRun: "run_1", message: user("itm_s1", "Stop and say MARKER") })).toEqual({ ok: true });
    expect(await done).toMatchObject({ status: "completed" });
    expect(closedAfter).toBe(true);
    expect(t.latest("itm_s1")).toMatchObject({ kind: "user_message", run: "run_1", data: { delivery: "steer", text: "Stop and say MARKER" } });
    expect(t.records.some((b) => b.item === "itm_s0")).toBe(false);
    expect(t.ofKind("assistant_message").map((b) => b.data.text)).toEqual(["1\n2\n", "MARKER"]);
    // Usage sums both results.
    expect(t.latest("use_run_1").data).toMatchObject({ input: 30, output: 10, turns: 2 });
    // No active run any more.
    expect(await t.adapter.steer({ expectedRun: "run_1", message: user("itm_s2") })).toEqual({ ok: false, code: "stale_run" });
  });

  test("interrupt: error result + throw after a requested interrupt → interrupted, partial text kept", async () => {
    const t = setup(async (q) => {
      await q.nextInput();
      q.emit(sdk.init("sess_1"), sdk.messageStart("msg_1"), sdk.blockStart(0, "text"), sdk.textDelta(0, "Lighthouses are"));
      await new Promise(() => {}); // keeps streaming until interrupted
    });
    const done = start(t);
    await until(() => t.frames.length > 0);
    expect(await t.adapter.interrupt({ run: "run_0" })).toEqual({ ok: false, code: "stale_run" });
    expect(await t.adapter.interrupt({ run: "run_1" })).toEqual({ ok: true });
    expect(await t.adapter.steer({ expectedRun: "run_1", message: user("itm_s1") })).toEqual({ ok: false, code: "stale_run" });
    expect(await done).toEqual({ run: "run_1", status: "interrupted" });
    expect(t.calls[0]!.interrupts).toBe(1);
    expect(t.ofKind("notice")[0]).toMatchObject({ run: "run_1", data: { code: "interrupt_requested" } });
    expect(t.ofKind("assistant_message")[0]).toMatchObject({ status: "interrupted", data: { text: "Lighthouses are" } });
    expect(t.ofKind("error")).toHaveLength(0);
    const run = t.latest("run_1");
    expect(run.status).toBe("interrupted");
    expect(run.data.failure).toBeUndefined();
    expect(run.data.forced).toBeUndefined();
    // The notice comes before the terminal run record (two steps, protocol §5.2).
    const order = t.records.map((b) => b.kind);
    expect(order.indexOf("notice")).toBeLessThan(order.lastIndexOf("run"));
  });

  test("interrupt: the partial reply the CLI flushes after the interrupt is recorded as interrupted", async () => {
    const t = setup(async (q) => {
      await q.nextInput();
      q.onInterrupt = () => {
        setTimeout(() => {
          q.emit(sdk.assistant("msg_1", [sdk.text("Lighthouses are tall")]), sdk.result({ subtype: "error_during_execution", isError: true }));
          setTimeout(() => q.fail(new Error("aborted")), 1);
        }, 1);
      };
      q.emit(sdk.init("sess_1"), sdk.messageStart("msg_1"), sdk.blockStart(0, "text"), sdk.textDelta(0, "Lighthouses are"));
      await new Promise(() => {});
    });
    const done = start(t);
    await until(() => t.frames.length > 0);
    await t.adapter.interrupt({ run: "run_1" });
    expect((await done).status).toBe("interrupted");
    const versions = t.records.filter((b) => b.kind === "assistant_message");
    expect(versions.map((v) => [v.status, v.data.text])).toEqual([["interrupted", "Lighthouses are tall"]]);
    expect(versions[0]!.item).toBe(t.frames[0]!.item);
  });

  test("the same error result + throw without an interrupt is a failure, not interrupted", async () => {
    const t = setup(async (q) => {
      await q.nextInput();
      q.emit(sdk.init("sess_1"), sdk.result({ subtype: "error_during_execution", isError: true, errors: ["tool crashed"] }));
      await Bun.sleep(2);
      throw new Error("Claude Code process exited with code 1");
    });
    const outcome = await start(t);
    expect(outcome).toEqual({ run: "run_1", status: "failed", failure: { class: "provider_error", retryable: true, message: "Claude returned an error result" } });
    expect(t.ofKind("error")[0]).toMatchObject({ status: "failed", data: { class: "provider_error", message: "Claude returned an error result", retryable: true } });
    expect(t.latest("run_1")).toMatchObject({ status: "failed", data: { failure: { class: "provider_error" } } });
  });

  test("an interrupt in one run does not turn a later run's error into interrupted", async () => {
    const t = setup(async (q, call) => {
      await q.nextInput();
      q.emit(sdk.init("sess_1"));
      if (call === 0) await new Promise(() => {});
      throw new Error("socket hang up");
    });
    const first = start(t, "run_1");
    await until(() => (t.calls[0]?.inputs.length ?? 0) > 0);
    await t.adapter.interrupt({ run: "run_1" });
    expect((await first).status).toBe("interrupted");
    const second = await start(t, "run_2", user("itm_u2"));
    expect(second).toMatchObject({ status: "failed", failure: { class: "transport_error", retryable: true } });
  });

  test("a run that completes before the interrupt takes effect stays completed", async () => {
    const t = setup(async (q) => {
      await q.nextInput();
      q.onInterrupt = () => {};
      q.emit(sdk.init("sess_1"));
      await until(() => q.interrupts > 0);
      q.emit(sdk.assistant("msg_1", [sdk.text("done")]), sdk.result());
    });
    const done = start(t);
    await until(() => (t.calls[0]?.inputs.length ?? 0) > 0);
    await t.adapter.interrupt({ run: "run_1" });
    expect(await done).toEqual({ run: "run_1", status: "completed" });
  });

  test("force-stop after the timeout when the runtime does not stop", async () => {
    const t = setup(
      async (q) => {
        await q.nextInput();
        q.onInterrupt = () => {}; // acks but never ends the run
        q.emit(sdk.init("sess_1"), sdk.assistant("msg_1", [sdk.toolUse("tu_1", "Bash", { command: "sleep 999" })]));
        await new Promise(() => {});
      },
      { forceStopMs: 30 },
    );
    const done = start(t);
    await until(() => t.ofKind("command").length > 0);
    const started = Date.now();
    expect(await t.adapter.interrupt({ run: "run_1" })).toEqual({ ok: true });
    expect(await done).toEqual({ run: "run_1", status: "interrupted" });
    expect(Date.now() - started).toBeGreaterThanOrEqual(25);
    expect(t.calls[0]!.closed).toBe(true);
    expect(t.latest("run_1").data.forced).toBe(true);
    expect(t.ofKind("command")[0]!.status).toBe("interrupted");
  });

  test("interrupt with force stops immediately", async () => {
    const t = setup(async (q) => {
      await q.nextInput();
      q.emit(sdk.init("sess_1"));
      await new Promise(() => {});
    });
    const done = start(t);
    await until(() => (t.calls[0]?.inputs.length ?? 0) > 0);
    expect(await t.adapter.interrupt({ run: "run_1", force: true })).toEqual({ ok: true });
    expect(await done).toEqual({ run: "run_1", status: "interrupted" });
    expect(t.calls[0]!.interrupts).toBe(0);
    expect(t.calls[0]!.closed).toBe(true);
  });

  test("failure classes: auth error, usage limit with resetAt, spawn failure", async () => {
    const auth = setup(async (q) => {
      await q.nextInput();
      q.emit(
        sdk.init("sess_1"),
        sdk.assistant("msg_1", [sdk.text("Invalid API key · Please run /login")], { error: "authentication_failed" }),
        sdk.result({ isError: true, text: "Invalid API key" }),
      );
    });
    expect(await start(auth)).toMatchObject({ status: "failed", failure: { class: "runtime_unavailable", retryable: false } });
    expect(auth.ofKind("assistant_message")).toHaveLength(0);

    const limit = setup(async (q) => {
      await q.nextInput();
      q.emit(
        sdk.init("sess_1"),
        sdk.rateLimit("rejected", 1_795_580_000),
        sdk.assistant("msg_1", [sdk.text("Limit reached")], { error: "rate_limit" }),
        sdk.result({ isError: true }),
      );
    });
    expect(await start(limit)).toMatchObject({ status: "failed", failure: { class: "usage_limit", retryable: true, resetAt: 1_795_580_000_000 } });
    expect(limit.quotas[0]).toMatchObject({ status: "rejected", resetsAt: 1_795_580_000_000 });

    const spawn = setup(async () => {}, {
      query: () => {
        throw Object.assign(new Error("spawn /fake/bin/claude ENOENT"), { code: "ENOENT" });
      },
    });
    expect(await start(spawn)).toMatchObject({ status: "failed", failure: { class: "runtime_unavailable" } });

    const silent = setup(async (q) => {
      await q.nextInput();
      q.emit(sdk.init("sess_1"));
    });
    expect(await start(silent)).toMatchObject({ status: "failed", failure: { class: "transport_error" } });
  });
});

describe("Claude launch policy", () => {
  test("subscription mode ignores alternate credentials, provider routing and parent-session variables", () => {
    const removed = [
      "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN", "AWS_BEARER_TOKEN_BEDROCK",
      "ANTHROPIC_CUSTOM_HEADERS", "ANTHROPIC_CUSTOM_HEADERS_B64", "ANTHROPIC_BASE_URL",
      "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY", "CLAUDE_CODE_USE_MANTLE",
      "ANTHROPIC_UNIX_SOCKET", "CLAUDE_CODE_USE_ANTHROPIC_AWS", "CLAUDE_CODE_USE_GATEWAY", "CLAUDE_CODE_HOST_AUTH_ENV_VAR",
      "CLAUDE_CODE_HOST_CREDS_FILE", "CLAUDE_CODE_HOST_GATEWAY_LINEAGE", "CLAUDE_SECURESTORAGE_CONFIG_DIR",
      "CLAUDECODE", "CLAUDE_CODE_SESSION_ID", "CLAUDE_CODE_MESSAGING_SOCKET",
      "CLAUDE_CODE_CHILD_SESSION", "CLAUDE_CODE_EXECPATH", "CLAUDE_CODE_DESKTOP_APP_VERSION", "CLAUDE_EFFORT",
      "CLAUDE_CODE_HOST_SESSION_ID", "CLAUDE_AGENT_SDK_VERSION", "CLAUDE_PID",
      "ELECTRON_RUN_AS_NODE", "NODE_OPTIONS", "CLAUDE_CONFIG_DIR", "CLAUDE_CODE_PROJECT_DIR_NAME",
      "OPENAI_API_KEY", "CODEX_THREAD_ID", "DEEPSEEK_API_KEY", "BOSUN_RELAY_TOKEN",
    ];
    const inherited: Record<string, string> = {
      ...Object.fromEntries(removed.map((key) => [key, "fixture"])), HOME: "/host/home",
      CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST: "1",
    };
    const subscription = claudeLaunchEnv(inherited);
    expect(subscription).toEqual({
      HOME: "/host/home", CLAUDE_CODE_ENTRYPOINT: "bosun", DSH_TELEMETRY_DISABLED: "1",
      DISABLE_TELEMETRY: "1", DISABLE_ERROR_REPORTING: "1",
    });
    const explicit = claudeLaunchEnv(inherited, { allowApiKey: true, configDir: "/host/second-account" });
    expect(explicit).toEqual({ ...subscription, ANTHROPIC_API_KEY: "fixture", CLAUDE_CONFIG_DIR: "/host/second-account",
      CLAUDE_CODE_PROJECT_DIR_NAME: "fixture" });
    expect(inherited.CLAUDE_CONFIG_DIR).toBe("fixture");
    expect(() => claudeLaunchEnv(inherited, { configDir: "relative" })).toThrow(RangeError);
  });

  test("refuses to launch the SDK fallback and leaves user settings files untouched", async () => {
    const config = { thread: "thr_1", cwd: "/work", runtimeGen: "gen_1", sink: { record() {}, frame() {} } };
    await expect(openClaudeAdapter(config)).rejects.toThrow("installed Claude Code executable");
    await expect(openClaudeAdapter({ ...config, executable: "/path-missing/claude" })).rejects.toThrow("installed Claude Code executable");

    const home = mkdtempSync(join(tmpdir(), "bosun-claude-settings-"));
    try {
      const path = join(home, ".claude", "settings.json");
      await Bun.write(path, JSON.stringify({ permissions: { deny: ["Bash"] } }));
      const before = await Bun.file(path).text();
      const t = setup(async (q) => { await q.nextInput(); q.emit(sdk.result()); }, { env: { HOME: home } });
      await start(t);
      expect(t.calls[0]!.options.env?.HOME).toBe(home);
      expect(await Bun.file(path).text()).toBe(before);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test.each([false, true])("the SDK child keeps CLI-equivalent argv with native sandbox settings present=%s", async nativeSandbox => {
    const home = mkdtempSync(join(tmpdir(), "bosun-claude-launch-"));
    try {
      const binary = join(home, "claude");
      const settings = join(home, ".claude", "settings.json");
      const originalSettings = JSON.stringify({
        apiKeyHelper: "fixture-helper",
        env: { ANTHROPIC_API_KEY: "fixture-settings-key" },
        hooks: { PermissionRequest: [{ hooks: [{ type: "command", command: "fixture-permission-helper" }] }] },
        ...(nativeSandbox && { sandbox: { enabled: true, network: { allowedDomains: ["fixture.example"] } } }),
      }) + "\n";
      await Bun.write(settings, originalSettings);
      await Bun.write(binary, [
        '#!/bin/sh',
        'printf "%s\\n" "$@" > "$HOME/received-argv"',
        'if [ "$CLAUDE_CODE_ENTRYPOINT" = bosun ] && [ "$DISABLE_TELEMETRY" = 1 ] &&',
        '   [ -z "${CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST+x}" ] &&',
        '   [ -z "${ANTHROPIC_API_KEY+x}${OPENAI_API_KEY+x}${BOSUN_RELAY_TOKEN+x}${CLAUDECODE+x}${CLAUDE_EFFORT+x}" ]; then',
        '  echo safe > "$HOME/received-env"',
        'fi',
        'exit 7',
        '',
      ].join("\n"));
      chmodSync(binary, 0o700);
      const adapter = await openClaudeAdapter({
        thread: "thr_launch", cwd: home, runtimeGen: "gen_launch", executable: binary,
        env: { HOME: home, PATH: "/bin:/usr/bin", ANTHROPIC_API_KEY: "fixture", OPENAI_API_KEY: "fixture",
          BOSUN_RELAY_TOKEN: "fixture", CLAUDECODE: "fixture", CLAUDE_EFFORT: "fixture",
          CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST: "1" },
        sink: { record: () => {}, frame: () => {} },
      });
      try {
        const run = await adapter.startRun({ run: "run_launch", trigger: "user", delivery: "new", message: user() });
        if (!run.ok) throw new Error(run.code);
        await run.done;
        const argv = (await Bun.file(join(home, "received-argv")).text()).trim().split("\n");
        expect(argv.map(arg => arg.startsWith("--session-id=") ? "--session-id=<fixture>" : arg)).toEqual([
          "--output-format", "stream-json", "--verbose", "--input-format", "stream-json",
          "--permission-prompt-tool=stdio", "--setting-sources=user,project,local",
          "--permission-mode=default", "--include-partial-messages", "--session-id=<fixture>",
          "--managed-settings", '{"allowManagedPermissionRulesOnly":true}',
          "--settings", JSON.stringify({ apiKeyHelper: "", disableAllHooks: true }),
        ]);
        expect(argv).not.toContain("hello");
        expect(await Bun.file(join(home, "received-env")).text()).toBe("safe\n");
        expect(await Bun.file(settings).text()).toBe(originalSettings);
      } finally {
        await adapter.close();
      }
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("escalates a write to a prompt before native allow rules", async () => {
    const write = { file_path: "/work/proj/marker.txt", content: "fixture" };
    const t = setup(async (q) => {
      await q.nextInput();
      const guard = q.options.hooks?.PreToolUse?.[0];
      expect(guard?.onFailure).toBe("block");
      const result = await guard!.hooks[0]!({
        hook_event_name: "PreToolUse", tool_name: "Write", tool_input: write, tool_use_id: "tu_1",
        session_id: "sess_1", cwd: "/work/proj", transcript_path: "/tmp/fixture.jsonl",
      }, "tu_1", { signal: new AbortController().signal });
      expect(result).toMatchObject({ hookSpecificOutput: { permissionDecision: "ask" } });
      const decision = await q.canUseTool("Write", write, { toolUseID: "tu_1" });
      expect(decision).toMatchObject({ behavior: "allow", updatedInput: write });
      q.emit(sdk.result());
    });
    const done = start(t);
    await until(() => t.records.some((b) => b.kind === "approval_request"));
    const approval = t.ofKind("approval_request")[0]!;
    expect(approval.status).toBe("waiting");
    expect(await t.adapter.resolveApproval({
      request: approval.data.request as string, bind: approval.data.bind as string,
      by: "dev_client", decision: "approve_once", scope: "once",
    })).toEqual({ ok: true });
    expect((await done).status).toBe("completed");
  });

  test("enforces each permission mode, child ceiling and machine cap without a sandbox override", async () => {
    const home = mkdtempSync(join(tmpdir(), "bosun-claude-permissions-"));
    try {
      const cwd = join(home, "workspace");
      const outside = join(home, "outside");
      mkdirSync(cwd);
      mkdirSync(outside);
      mkdirSync(join(cwd, ".claude"));
      symlinkSync(outside, join(cwd, "linked"));
      await Bun.write(join(cwd, "a.txt"), "fixture");
      const modes = [
        { config: { mode: "read_only" }, edit: "deny", bash: "deny" },
        { config: { mode: "approval_required" }, edit: "ask", bash: "ask" },
        { config: { mode: "auto_edit" }, edit: "allow", bash: "ask" },
        { config: { mode: "full_access" }, edit: "allow", bash: "ask" },
        { config: { mode: "auto_edit", childThread: true, ceiling: "read_only" }, edit: "deny", bash: "deny" },
        { config: { mode: "full_access", childThread: true, ceiling: "auto_edit", modeCap: "approval_required" }, edit: "ask", bash: "ask" },
      ] as const;
      for (const { config, edit, bash } of modes) {
        const t = setup(async (q) => {
          await q.nextInput();
          expect(q.options).not.toHaveProperty("sandbox");
          const guard = q.options.hooks!.PreToolUse![0]!.hooks[0]!;
          const invoke = (tool: string, input: Record<string, unknown>) => guard({
            hook_event_name: "PreToolUse", tool_name: tool, tool_input: input, tool_use_id: `guard_${tool}`,
            session_id: "sess_1", cwd, transcript_path: join(home, "fixture.jsonl"),
          }, `guard_${tool}`, { signal: new AbortController().signal });
          const write = (path: string) => ({ file_path: join(cwd, path), content: "fixture" });
          const command = { command: "/bin/echo fixture", run_in_background: true };
          expect(await invoke("Read", { file_path: join(cwd, "a.txt") })).toMatchObject({ hookSpecificOutput: { permissionDecision: "allow" } });
          expect(await invoke("Write", write("a.txt"))).toMatchObject({ hookSpecificOutput: { permissionDecision: edit } });
          expect(await invoke("Write", write("linked/a.txt"))).toMatchObject({ hookSpecificOutput: { permissionDecision: bash } });
          expect(await invoke("Write", write(".claude/settings.json"))).toMatchObject({ hookSpecificOutput: { permissionDecision: bash } });
          expect(await invoke("Bash", command)).toMatchObject({ hookSpecificOutput: { permissionDecision: bash } });
          expect(await invoke("Agent", {})).toMatchObject({ hookSpecificOutput: { permissionDecision: bash } });
          if (bash === "deny") {
            expect(await invoke("mcp__fixture__write", {})).toMatchObject({ hookSpecificOutput: { permissionDecision: "deny" } });
            expect(await q.canUseTool("Write", write("a.txt"), { toolUseID: "direct_write" })).toMatchObject({ behavior: "deny" });
            expect(await q.canUseTool("Bash", command, { toolUseID: "direct_bash" })).toMatchObject({ behavior: "deny" });
            expect(await q.canUseTool("SandboxNetworkAccess", { host: "fixture.example:443" }, { toolUseID: "direct_network" }))
              .toMatchObject({ behavior: "deny" });
          }
          q.emit(sdk.result());
        }, { cwd, ...config });
        expect((await start(t)).status).toBe("completed");
        expect(t.ofKind("approval_request")).toHaveLength(0);
      }
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("matches project rules from the verified checkout without widening intrinsic reads", async () => {
    const checkout = realpathSync(mkdtempSync(join(tmpdir(), "bosun-claude-checkout-")));
    try {
      const cwd = join(checkout, "nested");
      mkdirSync(cwd);
      const publicFile = join(cwd, "public.txt");
      const restrictedFile = join(cwd, "restricted.txt");
      const siblingFile = join(checkout, "sibling.txt");
      await Promise.all([publicFile, restrictedFile, siblingFile].map(path => Bun.write(path, "fixture")));
      expect(policyAction("Grep", { path: "public.txt", pattern: "fixture" }, cwd, undefined, [], checkout))
        .toMatchObject({ projectRuleTarget: { paths: ["nested/public.txt"], lexicalPaths: ["nested/public.txt"] } });
      const settings = join(checkout, ".claude");
      mkdirSync(settings);
      expect(policyAction("Write", { file_path: join(settings, "fixture.txt"), content: "fixture" }, settings, undefined, [], checkout))
        .toMatchObject({ protectedEdit: true });
      const projectRule: ApprovalPolicyRule = {
        id: "fixture", effect: "deny", tool: "Read", scope: "project", machine: "dev_machine", project: "prj_fixture",
        pattern: { kind: "path_glob", glob: "nested/restricted.txt" }, source: { device: "dev_client", at: 0 },
      };
      const restricted = policyAction("Read", { file_path: restrictedFile }, cwd, undefined, [], checkout)!;
      for (const scope of ["session", "machine"] as const) {
        expect(evaluateApprovalPolicy("approval_required", restricted, [{ ...projectRule, scope }])).toBe("deny");
      }
      const t = setup(async q => {
        await q.nextInput();
        const guard = q.options.hooks!.PreToolUse![0]!.hooks[0]!;
        const invoke = (tool_name: string, tool_input: Record<string, unknown>, tool_use_id: string) => guard({
          hook_event_name: "PreToolUse", tool_name, tool_input, tool_use_id,
          session_id: "sess_1", cwd, transcript_path: join(checkout, "fixture.jsonl"),
        }, tool_use_id, { signal: new AbortController().signal });
        const read = (file_path: string) => invoke("Read", { file_path }, file_path);
        expect(await read(publicFile)).toMatchObject({ hookSpecificOutput: { permissionDecision: "allow" } });
        expect(await read(restrictedFile)).toMatchObject({ hookSpecificOutput: { permissionDecision: "deny" } });
        expect(await read(siblingFile)).toMatchObject({ hookSpecificOutput: { permissionDecision: "ask" } });
        expect(await invoke("Grep", { path: "public.txt", pattern: "fixture" }, "grep_public"))
          .toMatchObject({ hookSpecificOutput: { permissionDecision: "ask" } });
        expect(await invoke("Grep", { path: "restricted.txt", pattern: "fixture" }, "grep_restricted"))
          .toMatchObject({ hookSpecificOutput: { permissionDecision: "deny" } });
        q.emit(sdk.result());
      }, { cwd, mode: "approval_required", approvalProjectRoot: () => checkout, approvalRules: () => [projectRule] });
      expect((await start(t)).status).toBe("completed");
    } finally {
      rmSync(checkout, { recursive: true, force: true });
    }
  });

  test("offers only one-time approval inside a protected checkout directory", async () => {
    const checkout = realpathSync(mkdtempSync(join(tmpdir(), "bosun-claude-protected-checkout-")));
    try {
      const cwd = join(checkout, ".claude");
      mkdirSync(cwd);
      const t = setup(async q => {
        await q.nextInput();
        const result = await q.canUseTool("Write", { file_path: join(cwd, "fixture.txt"), content: "fixture" }, { toolUseID: "protected" });
        expect(result?.behavior).toBe("deny");
        q.emit(sdk.result());
      }, {
        cwd, approvalProjectRoot: () => checkout,
        rememberApproval: () => { throw new Error("Protected writes must not be remembered"); },
        matchesRememberedApproval: () => true,
      });
      const done = start(t);
      await until(() => t.ofKind("approval_request").length === 1);
      const approval = t.ofKind("approval_request")[0]!;
      expect(approval.data.scope).toEqual(["once"]);
      expect(await t.adapter.resolveApproval({
        request: approval.data.request as string, bind: approval.data.bind as string, by: "dev_client", decision: "decline", scope: "once",
      })).toEqual({ ok: true });
      expect((await done).status).toBe("completed");
    } finally {
      rmSync(checkout, { recursive: true, force: true });
    }
  });

  test("rejects a sandbox override and keeps opaque Bash on the one-time approval path", async () => {
    const t = setup(async (q) => {
      await q.nextInput();
      const hook = q.options.hooks!.PreToolUse![0]!.hooks[0]!;
      const probe = (toolUseId: string, tool_input: Record<string, unknown>) => hook({
        hook_event_name: "PreToolUse", tool_name: "Bash", tool_input, tool_use_id: toolUseId,
        session_id: "sess_1", cwd: "/work/proj", transcript_path: "/fixture.jsonl",
      }, toolUseId, { signal: new AbortController().signal });
      const command = { command: "printf foo; printf bar" };
      expect(await probe("unsafe", { ...command, dangerouslyDisableSandbox: true }))
        .toMatchObject({ hookSpecificOutput: { permissionDecision: "deny" } });
      // A follow-up native callback cannot reopen a call denied by PreToolUse.
      expect(await q.canUseTool("Bash", command, { toolUseID: "unsafe" })).toMatchObject({ behavior: "deny" });
      expect(await probe("opaque", command)).toMatchObject({ hookSpecificOutput: { permissionDecision: "ask" } });
      q.emit(sdk.result());
    }, { mode: "full_access" });
    expect((await start(t)).status).toBe("completed");
    expect(t.ofKind("approval_request")).toHaveLength(0);
  });

  test("detects an exact interactive resume and does not dispatch against that session", async () => {
    const executable = "/fake/login bin/claude";
    const commands = [
      "claude --resume sess_other",
      "/bin/claude --print --resume sess_1",
      "claude -- --resume sess_1",
      "other --resume sess_1",
      executable + ".bak --resume sess_1",
      executable + " --print --resume sess_1",
    ];
    const probe = (lines: string[]) => hasTerminalResume("sess_1", executable, "/nonexistent", async (argv) => {
      expect(argv).toEqual(["/bin/ps", "-axo", "uid=,pid=,lstart=,args="]);
      const stdout = lines.map((line, index) => `${process.getuid!()} ${index + 1} Mon Jan  1 00:00:00 2024 ${line}`).join("\n");
      return { exitCode: 0, stdout, stderr: "", timedOut: false };
    });
    expect(await probe(commands)).toBe(false);
    expect(await probe(["/opt/bin/claude -r sess_1"])).toBe(true);
    expect(await probe([executable + " --resume=sess_1"])).toBe(true);
    const t = setup(async () => {}, {
      inspectTerminalResume: async (session, path) => {
        expect(session).toBe("sess_1");
        expect(path).toBe("/fake/bin/claude");
        return true;
      },
    });
    expect(await t.adapter.startRun({ run: "run_1", trigger: "user", delivery: "new", message: user() }))
      .toMatchObject({ ok: false, code: "busy" });
    expect(t.calls).toHaveLength(0);
    expect(t.records).toHaveLength(0);
  });

  test("uses the effective profile's live foreground session after a terminal switch", async () => {
    const profile = mkdtempSync(join(tmpdir(), "bosun-claude-active-"));
    try {
      const registry = join(profile, "sessions");
      mkdirSync(registry);
      const pid = 4242;
      const entry = join(registry, `${pid}.json`);
      const write = (startedAt: number, kind = "interactive") =>
        Bun.write(entry, JSON.stringify({ pid, kind, entrypoint: "cli", sessionId: "sess_current", startedAt }));
      const executable = "/fake/login bin/claude";
      const probe = (session: string, uid = process.getuid!()) => hasTerminalResume(session, executable, profile, async () => ({
        exitCode: 0, stdout: `${uid} ${pid} Mon Jan  1 00:00:00 2024 ${executable} --resume sess_previous`, stderr: "", timedOut: false,
      }));
      const start = Date.UTC(2024, 0, 1);
      await write(start + 1);
      expect(await probe("sess_current")).toBe(true);
      expect(await probe("sess_previous")).toBe(false);
      expect(await probe("sess_current", process.getuid!() + 1)).toBe(false);
      await write(start - 1);
      expect(await probe("sess_current")).toBe(false);
      expect(await probe("sess_previous")).toBe(true);
      await write(start + 1, "background");
      expect(await probe("sess_current")).toBe(false);
      renameSync(entry, join(profile, "detached"));
      symlinkSync(join(profile, "detached"), entry);
      expect(await probe("sess_current")).toBe(false);
    } finally {
      rmSync(profile, { recursive: true, force: true });
    }
  });

  test("rechecks dispatch authority and the expected account after Claude preflight", async () => {
    let authorized = true;
    const t = setup(async () => {}, {
      activeAccount: async () => {
        authorized = false;
        return "fixture-account";
      },
      expectedSession: { account: "fixture-account", state: "/fixture" },
    });
    const input = { run: "run_1", trigger: "user", delivery: "new", message: user() } as const;
    expect(await t.adapter.startRun({ ...input, canDispatch: () => authorized })).toEqual({ ok: false, code: "closed" });
    expect(t.calls).toHaveLength(0);
    authorized = true;
    expect(await t.adapter.startRun({ ...input, canDispatch: () => authorized || "unavailable" }))
      .toEqual({ ok: false, code: "unavailable" });
    expect(t.calls).toHaveLength(0);
    const switched = setup(async () => {}, {
      activeAccount: async () => "other-fixture-account",
      expectedSession: { account: "fixture-account", state: "/fixture" },
    });
    expect(await switched.adapter.startRun(input)).toMatchObject({
      ok: false, code: "runtime_error", failure: { class: "runtime_unavailable" },
    });
    expect(switched.calls).toHaveLength(0);
  });
});

test.each([
  ["Cannot resume this session", "resume_failed"],
  ["Session history is too large", "session_size"],
  ["Cannot change model in this session", "model_changed"],
] as const)("classifies a pre-turn native resume rejection (%s)", async (detail, sessionFailure) => {
  const t = setup(async q => {
    await q.nextInput();
    q.emit(sdk.result({ subtype: "error_during_execution", isError: true, errors: [detail] }));
  });
  try {
    expect(await t.adapter.startRun({ run: "run_1", trigger: "user", delivery: "new",
      requireNativeReceipt: true, message: user() })).toEqual({ ok: false, code: "runtime_error", sessionFailure, delivery: "refused" });
    expect(t.ofKind("user_message")).toHaveLength(0);
  } finally {
    await t.adapter.close();
  }
});

test("does not classify a session diagnostic after an assistant reply as pre-delivery", async () => {
  const t = setup(async q => {
    await q.nextInput();
    q.emit(sdk.assistant("reply", [sdk.text("Started work")]));
    q.emit(sdk.result({ subtype: "error_during_execution", isError: true, errors: ["Cannot resume this session"] }));
  });
  try {
    const result = await t.adapter.startRun({ run: "run_1", trigger: "user", delivery: "new",
      requireNativeReceipt: true, message: user() });
    expect(result.ok).toBe(true);
    if (result.ok) expect(await result.done).toMatchObject({ status: "failed" });
    expect(t.ofKind("user_message")).toHaveLength(1);
  } finally {
    await t.adapter.close();
  }
});

test("pinned Claude SDK delivers background start, promotion, inventory and terminal frames", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bosun-claude-progress-wire-"));
  const path = join(dir, "claude");
  const observations: import("../../run-progress.ts").ChildObservation[] = [];
  const fixtureFrames = [
    sdk.init("sess_1"),
    sdk.assistant("fixture", [sdk.toolUse("tool-agent", "Agent", { prompt: "fixture content" })]),
    sdk.system("task_started", { task_id: "agent", tool_use_id: "tool-agent", task_type: "local_agent", description: "fixture description" }),
    sdk.system("task_notification", { task_id: "agent", status: "failed", output_file: "/fixture", summary: "fixture content" }),
    sdk.system("task_started", { task_id: "shell", task_type: "local_bash", is_backgrounded: true, description: "fixture command" }),
    sdk.system("task_started", { task_id: "promoted", task_type: "local_bash", is_backgrounded: false }),
    sdk.system("task_updated", { task_id: "promoted", patch: { is_backgrounded: true } }),
    sdk.system("task_started", { task_id: "foreground", task_type: "local_bash", is_backgrounded: false }),
    sdk.system("background_tasks_changed", { tasks: [
      { task_id: "inventory", task_type: "monitor_mcp", description: "fixture description" },
      { task_id: "ambient", task_type: "monitor_mcp", ambient: true },
    ] }),
    sdk.system("background_tasks_changed", { tasks: [] }),
    sdk.system("task_updated", { task_id: "shell", patch: { status: "completed", end_time: 200 } }),
    sdk.system("task_notification", { task_id: "promoted", status: "stopped", output_file: "/fixture", summary: "fixture content" }),
    sdk.system("task_notification", { task_id: "inventory", status: "failed", output_file: "/fixture", summary: "fixture content" }),
    sdk.result(),
  ];
  await Bun.write(path, `#!${process.execPath}
import { createInterface } from "node:readline";
const input = createInterface({ input: process.stdin });
for await (const line of input) {
  const m = JSON.parse(line);
  if (m.type === "control_request") {
    console.log(JSON.stringify({ type: "control_response", response: {
      subtype: "success", request_id: m.request_id, response: {
        hook_on_failure_supported: true, commands: [], output_style: "default", available_output_styles: ["default"], models: [], account: {},
      },
    }}));
  } else if (m.type === "user") {
    const frames = ${JSON.stringify(fixtureFrames)};
    for (const frame of frames) console.log(JSON.stringify(frame));
    input.close();
    process.stdin.destroy();
    break;
  }
}`);
  chmodSync(path, 0o700);
  const adapter = new ClaudeAdapter({
    thread: "thr_sdk_fixture", cwd: dir, executable: path, runtimeGen: "gen_fixture", resume: "sess_1", now: () => 150,
    inspectTerminalResume: async () => false,
    sink: { record() {}, frame() {}, childProgress(event) { observations.push(event); } },
  });
  try {
    const result = await adapter.startRun({ run: "run_fixture", trigger: "user", delivery: "new", message: user() });
    if (!result.ok) throw new Error(result.code);
    expect(await result.done).toEqual({ run: "run_fixture", status: "completed" });
    expect(observations.filter(event => !event.existingOnly).map(({ nativeId, spawnId, status }) => [nativeId, spawnId, status])).toEqual([
      [undefined, "tool-agent", "pending"], ["agent", "tool-agent", "running"], ["shell", undefined, "running"],
      ["promoted", undefined, "running"], ["inventory", undefined, "running"],
    ]);
    expect(observations.find(event => event.type === "background" && event.nativeId === "inventory")).toMatchObject({ name: "Monitor" });
    expect(observations.find(event => event.type === "background" && event.nativeId === "shell" && event.status === "completed"))
      .toMatchObject({ at: 200, existingOnly: true });
    expect(observations.filter(event => event.status === "completed" && event.type === "background").map(event => event.nativeId)).toEqual([
      "shell", "promoted", "inventory",
    ]);
    expect(JSON.stringify(observations)).not.toContain("fixture content");
  } finally {
    await adapter.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("refuses to queue behind a Claude reply while the model is still writing", async () => {
  const received = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const t = setup(async q => {
    await q.nextInput();
    received.resolve();
    await finish.promise;
    q.emit(sdk.result());
  });
  try {
    const started = await t.adapter.startRun({ run: "run_1", trigger: "user", delivery: "new", message: user() });
    expect(started.ok).toBe(true);
    await received.promise;
    expect(await t.adapter.steer({ expectedRun: "run_1", message: user("itm_result"), behind: true }))
      .toMatchObject({ ok: false, code: "busy" });
    expect(t.calls[0]!.inputs).toHaveLength(1);
    if (started.ok) {
      finish.resolve();
      await started.done;
    }
  } finally {
    finish.resolve();
    await t.adapter.close();
  }
});

test("billing refusal from the initialized Claude query never releases a prompt", async () => {
  const proof = Promise.withResolvers<void>();
  const waiting = Promise.withResolvers<void>();
  let prompt: unknown;
  let checked: unknown;
  const t = setup(async q => {
    waiting.resolve();
    prompt = await q.nextInput();
  }, {
    authorizeBilling: evidence => {
      checked = evidence;
      return false;
    },
    attestBilling: async request => {
      expect(request.query).toBe(t.calls[0]!);
      expect(request.cwd).toBe("/work/proj");
      expect(request.operation).toBe("start");
      await proof.promise;
      return { mode: "subscription", account: "acct_" + "a".repeat(26), provider: "firstParty",
        endpoint: "https://project-endpoint.example.test" };
    },
  });
  try {
    const start = t.adapter.startRun({ run: "run_1", trigger: "user", delivery: "new", message: user() });
    await waiting.promise;
    expect(prompt).toBeUndefined();
    expect(t.records).toHaveLength(0);
    proof.resolve();
    expect(await start).toMatchObject({ ok: false, code: "runtime_unavailable" });
    expect(checked).toMatchObject({ endpoint: "https://project-endpoint.example.test" });
    expect(t.records).toHaveLength(0);
  } finally {
    await t.adapter.close();
  }
});

test("command-kind tool results seal image blocks and data URIs as attachments while stripping raw base64 and rejecting invalid payloads", async () => {
  const png1x1 = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
    "base64",
  );
  const png2x1 = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAYAAAD0In+KAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
    "base64",
  );
  const b64One = png1x1.toString("base64");
  const b64Two = png2x1.toString("base64");
  const fakeHtml = Buffer.from("<html><script>alert(1)</script></html>").toString("base64");
  const uploads: Uint8Array[] = [];

  const t = setup(async (q) => {
    await q.nextInput();
    q.emit(
      sdk.init("sess_cmd_img"),
      sdk.assistant("msg_1", [
        { type: "tool_use", id: "tu_bash_ok", name: "Bash", input: { command: "screenshot.sh" } },
        { type: "tool_use", id: "tu_bash_bad", name: "Bash", input: { command: "echo bad" } },
      ]),
      {
        type: "user",
        parent_tool_use_id: null,
        message: {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "tu_bash_ok",
              content: [
                { type: "text", text: `captured data:image/png;base64,${b64Two}` },
                { type: "image", source: { type: "base64", media_type: "image/png", data: b64One } },
              ],
            },
            {
              type: "tool_result",
              tool_use_id: "tu_bash_bad",
              content: [
                { type: "image", source: { type: "base64", media_type: "image/png", data: fakeHtml } },
              ],
            },
          ],
        },
      },
      sdk.result(),
    );
  }, {
    uploadAttachment: async (bytes) => {
      const idx = uploads.length + 1;
      uploads.push(new Uint8Array(bytes));
      return {
        blob: `${idx}`.padStart(64, "a"),
        fileKey: `${idx}`.padStart(64, "b"),
        size: bytes.length,
      };
    },
  });

  try {
    await start(t, "run_cmd_img", user("itm_u1", "take screenshot"));
    const commands = t.ofKind("command");
    const okCmd = commands.filter((r) => r.native?.item === "tu_bash_ok").at(-1);
    const badCmd = commands.filter((r) => r.native?.item === "tu_bash_bad").at(-1);
    expect(okCmd).toBeDefined();
    expect(badCmd).toBeDefined();

    const attachments = okCmd!.data.attachments as Array<Record<string, unknown>> | undefined;
    expect(Array.isArray(attachments)).toBe(true);
    expect(attachments).toHaveLength(2);
    expect(attachments!.map((a) => ({ mime: a.mime, width: a.width, height: a.height }))).toEqual([
      { mime: "image/png", width: 2, height: 1 },
      { mime: "image/png", width: 1, height: 1 },
    ]);
    expect(uploads).toHaveLength(2);
    expect(Buffer.from(uploads[0]!)).toEqual(png2x1);
    expect(Buffer.from(uploads[1]!)).toEqual(png1x1);

    // Invalid HTML-disguised-as-PNG must not upload or attach.
    expect(badCmd!.data.attachments).toBeUndefined();

    // Raw base64 must never leak into stored record text.
    const serialized = JSON.stringify(t.records);
    expect(serialized).not.toContain(b64One);
    expect(serialized).not.toContain(b64Two);
    expect(serialized).not.toContain(fakeHtml);
    expect(okCmd!.data.output).toContain("[image]");
  } finally {
    await t.adapter.close();
  }
});

describe("delivery of a receipt-required turn", () => {
  const turn = { run: "run_1", trigger: "user", delivery: "new", requireNativeReceipt: true } as const;
  const outcome = async (script: Script, extra: Partial<ClaudeAdapterConfig> = {}) => {
    const t = setup(script, extra);
    try {
      const result = await t.adapter.startRun({ ...turn, message: user() });
      return { delivery: result.delivery, failure: result.ok ? undefined : result.failure?.class, messages: t.ofKind("user_message").length };
    } finally {
      await t.adapter.close();
    }
  };

  test("a receipt is accepted, even when the turn then fails", async () => {
    expect(await outcome(async q => {
      await q.nextInput();
      q.emit(sdk.assistant("msg_1", [sdk.text("working")]), sdk.result({ isError: true, text: "boom" }));
    })).toEqual({ delivery: "accepted", failure: undefined, messages: 1 });
  });

  test("the runtime's own refusal of the turn is refused", async () => {
    expect(await outcome(async q => {
      await q.nextInput();
      q.emit(sdk.rateLimit("rejected", 1_795_580_000), sdk.assistant("msg_1", [sdk.text("Limit reached")], { error: "rate_limit" }),
        sdk.result({ isError: true }));
    })).toEqual({ delivery: "refused", failure: "usage_limit", messages: 0 });
  });

  test("a process that never started is refused", async () => {
    expect(await outcome(async () => {}, {
      query: () => { throw Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" }); },
    })).toMatchObject({ delivery: "refused", messages: 0 });
  });

  test("an unavailable runtime reported after the write is unknown", async () => {
    expect(await outcome(async q => {
      await q.nextInput();
      q.emit(sdk.assistant("msg_1", [sdk.text("Invalid API key")], { error: "authentication_failed" }),
        sdk.result({ isError: true, text: "Invalid API key" }));
    })).toEqual({ delivery: "unknown", failure: "transport_error", messages: 0 });
  });

  test("a turn that ends with no receipt is unknown", async () => {
    expect(await outcome(async q => {
      await q.nextInput();
      q.emit(sdk.init("sess_1"));
    })).toEqual({ delivery: "unknown", failure: "transport_error", messages: 0 });
  });

  test("a refusal before the prompt is written is refused", async () => {
    const t = setup(async () => {});
    try {
      expect(await t.adapter.startRun({ ...turn, message: user(), canDispatch: () => false }))
        .toEqual({ ok: false, code: "closed", delivery: "refused" });
    } finally {
      await t.adapter.close();
    }
  });
});

test("exposes 5-min default idleReleaseMs (configurable), closes cleanly on idle, and passes --resume on reopen", async () => {
  expect(CLAUDE_IDLE_RELEASE_MS).toBe(5 * 60_000);
  const first = setup(async (q) => {
    await q.nextInput();
    q.emit(sdk.init("sess_idle"), sdk.assistant("msg_1", [sdk.text("ok")], { session: "sess_idle" }), sdk.result({ session: "sess_idle" }));
  }, {}, true);
  try {
    expect(first.adapter.idleReleaseMs).toBe(5 * 60_000);
    expect((await (await start(first, "run_idle_1")).status)).toBe("completed");
    const sessionId = first.adapter.nativeThreadId;
    expect(sessionId).toBe("sess_idle");
    await first.adapter.close();
    expect(first.adapter.isClosed).toBe(true);
    expect(first.calls[0]!.closed).toBe(true);

    const resumed = setup(async (q) => {
      await q.nextInput();
      q.emit(sdk.init(sessionId), sdk.assistant("msg_2", [sdk.text("resumed")], { session: sessionId }), sdk.result({ session: sessionId }));
    }, { resume: sessionId, idleReleaseMs: 2_000 });
    try {
      expect(resumed.adapter.idleReleaseMs).toBe(2_000);
      expect((await (await start(resumed, "run_idle_2")).status)).toBe("completed");
      expect(resumed.calls[0]!.options.resume).toBe(sessionId);
    } finally {
      await resumed.adapter.close();
    }
  } finally {
    await first.adapter.close();
  }
});
