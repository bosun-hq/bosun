// Records of the thread page that are not messages: a runtime's reasoning becomes a collapsed
// 思考过程 row (never a raw "reasoning" row) and token usage stays out of the conversation.
import { expect, test } from "bun:test";
import { parseRecordBody, type RecordBody } from "@bosun/protocol";
import { batchGroups } from "../../apps/client/src/data/approval-batch.ts";
import { timelineItem } from "../../apps/client/src/data/record-view.ts";
import { dedupeApprovals, executionReceipts, workGrouper } from "../../apps/client/src/data/work-groups.ts";

function body(item: string, kind: RecordBody["kind"], data: RecordBody["data"]) {
  return parseRecordBody({ item, kind, data, status: "completed", ts: 1, run: "run_1" });
}

function operation(provider: string, tool = false) {
  const native = { provider, thread: "thread", ...(provider === "codex" && { turn: "turn" }), item: "tool-id" };
  const command = { shell: "git status" };
  const action = { server: provider, name: tool ? "list" : "bash", input: tool ? { path: "." } : { command: command.shell } };
  const approval = body("itm_request", "approval_request", {
    request: "apr_request", type: !tool && ["codex", "claude"].includes(provider) ? "command" : "tool",
    action, ...(!tool && { command, actionKind: "command" }), choices: ["approve_once", "decline"], scope: ["once"],
    resolution: { decision: "approve_once", by: "dev_test", at: 1 },
  });
  const call = tool ? body("itm_call", "tool_call", { ...action, output: "ok" }) : body("itm_call", "command", { command, exitCode: 0 });
  return { call: { ...call, native }, approval: { ...approval, native } };
}

test.each(["codex", "claude", "opencode", "pi", "agy", "grok", "dsh", "cursor", "kiro", "muse", "fx"])("%s folds only the matching once receipt into a command or tool", provider => {
  const link = executionReceipts();
  for (const tool of [true, false]) {
    const { call, approval } = operation(provider, tool);
    const row = timelineItem(call)!;
    const receipt = timelineItem(approval)!;
    expect(receipt).toMatchObject({ kind: "approval", state: "approved" });
    const linked = link([receipt, row]);
    expect(linked).toHaveLength(1);
    expect(linked[0]).toMatchObject({ id: call.item, members: [call.item, approval.item], call: { receipt } });
    expect(link([row, receipt])[0]).toBe(linked[0]!);
    expect(link([row, receipt], receipt.id)).toEqual([row, receipt]);
  }
});

test("a generic ACP tool with a matching execute receipt shows the command on the row", () => {
  const { call, approval } = operation("grok");
  const shell = "echo ready > a-long-filename-which-used-to-be-clipped.txt";
  const action = { server: "grok", name: "tool", input: { kind: "execute", rawInput: { command: shell } } };
  const receipt = timelineItem({ ...approval, data: { ...approval.data, action, command: { shell } } })!;
  const tool = (command: string, server = "grok") => timelineItem({
    ...call, kind: "tool_call", data: { server, name: "tool", input: { command, description: "Write" }, output: "done" },
  })!;
  const row = tool(shell);
  const link = executionReceipts();
  const [linked] = link([row, receipt]);
  expect(linked).toMatchObject({ call: { kind: "shell", code: shell, output: "done", receipt } });
  expect(linked).not.toHaveProperty("call.after");
  expect(row).toMatchObject({ call: { kind: "mcp" } });
  for (const other of [tool("git status"), tool(shell, "other")]) {
    expect(link([other, receipt])[0]).toMatchObject({ call: { kind: "mcp" } });
  }
  // Matching uses the entire input, never the visible first line or redacted arguments.
  const request = (line: string, actual = line) => timelineItem({
    ...approval, data: { ...approval.data, command: { shell: line },
      action: { ...action, input: { kind: "execute", rawInput: { command: actual } } } },
  })!;
  for (const prefix of ["echo " + "a".repeat(130), "echo password=", "echo first\\necho "]) {
    expect(link([tool(prefix + "a"), request(prefix + "b")])[0]).toMatchObject({ call: { kind: "mcp" } });
  }
  expect(link([row, request(shell, "git status")])[0]).toMatchObject({ call: { kind: "mcp" } });
  const secret = "echo password=hiddenvalue";
  expect(link([tool(secret), request(secret)])[0]).toMatchObject({ call: { kind: "shell", code: "echo password=已隐藏" } });
  expect(JSON.stringify(tool(secret))).not.toContain("hiddenvalue");
  const crossing = "echo " + "w".repeat(100) + " GUEST00000000000000000000";
  expect(link([tool(crossing), request(crossing)])[0]).toMatchObject({ call: { code: "echo " + "w".repeat(100) + " …" } });
});

test("ambiguous, cross-run, unbound, pending and declined receipts never disappear from the timeline", () => {
  const link = executionReceipts();
  const { call, approval } = operation("codex");
  const row = timelineItem(call)!;
  const receipt = timelineItem(approval)!;
  for (const other of [
    { ...approval, run: "run_2" }, { ...approval, native: {} },
    ...["provider", "thread", "turn", "item"].map(key => ({ ...approval, native: { ...approval.native, [key]: "different" } })),
    { ...approval, status: "waiting" as const }, { ...approval, status: "cancelled" as const },
    { ...approval, status: "failed" as const }, { ...approval, data: { ...approval.data, subagent: "itm_child" } },
    { ...approval, data: { ...approval.data, resolution: { decision: "approve_session", by: "dev_test" } } },
  ]) {
    const separate = timelineItem(other)!;
    expect(link([row, separate])).toEqual([row, separate]);
  }
  expect(link([receipt, row, row])).toHaveLength(3);
  expect(link([receipt, row, receipt])).toHaveLength(3);
  expect(link([receipt])).toEqual([receipt]);
});

test("only an empty single ripgrep search is a no-match result", () => {
  const search = (command: string, extra: RecordBody["data"] = {}) =>
    timelineItem(withStatus("itm_search", "command", "failed", { command: { shell: command }, exitCode: 1, outputBytes: 0,
      commandActions: [{ type: "search", command, query: "a|b" }], ...extra }));
  expect(search("rg 'a|b' file")).toMatchObject({ call: { status: "ok", exitCode: 1, noMatches: true } });
  for (const result of [search("rg a | sort"), search("rg a && false"), search("rg a", { outputBytes: 5 }),
    search("rg a", { outputTruncated: true }), search("rg a", { exitCode: 2 }), search("other a")]) {
    expect(result).toMatchObject({ call: { status: "failed" } });
  }
});

test("a reasoning record is a 思考过程 row that carries its text", () => {
  expect(timelineItem(body("itm_r1", "reasoning", { summary: ["Looking at the signature path", "Checking the log"], text: null }))).toEqual({
    kind: "worklog", id: "itm_r1", summary: "思考过程", steps: [],
    reasoning: "Looking at the signature path\n\nChecking the log",
  });
  expect(timelineItem(body("itm_r2", "reasoning", { summary: [], text: "先看日志。" }))).toMatchObject({ summary: "思考过程", reasoning: "先看日志。" });
  expect(timelineItem(body("itm_array", "reasoning", { summary: [], text: ["First", "Second"] }))).toMatchObject({ reasoning: "First\n\nSecond" });
  expect(timelineItem(body("itm_blank", "reasoning", { summary: ["Readable summary"], text: " " }))).toMatchObject({ reasoning: "Readable summary" });
});

test("a reasoning record with nothing to open is not a row", () => {
  expect(timelineItem(body("itm_r3", "reasoning", { summary: [], text: null }))).toBeUndefined();
  expect(timelineItem(body("itm_r4", "reasoning", { summary: [" "], text: "" }))).toBeUndefined();
});

test("token usage is not a conversation row", () => {
  expect(timelineItem(body("use_run7", "usage", { model: "gpt-6-luna", input: 18000, cachedInput: 12000, output: 900, reasoning: 300 }))).toBeUndefined();
});

function withStatus(item: string, kind: RecordBody["kind"], status: RecordBody["status"], data: RecordBody["data"]) {
  return parseRecordBody({ item, kind, data, status, ts: 1, run: "run_1" });
}

test("thread batches pin request and bind and include only pending thread approvals that offer once", () => {
  const request = { request: "apr_batch", bind: "fixture_bind", type: "command", tool: "Bash", command: { shell: "git status" },
    choices: ["approve_once", "decline"], scope: ["once"] };
  const items = [
    withStatus("itm_batch_one", "approval_request", "waiting", request),
    withStatus("itm_batch_agent", "approval_request", "waiting", { ...request, subagent: "itm_agent" }),
    withStatus("itm_batch_two", "approval_request", "waiting", request),
    withStatus("itm_batch_decline", "approval_request", "waiting", { ...request, choices: ["decline"] }),
    withStatus("itm_batch_permissions", "approval_request", "waiting", { ...request, type: "permissions" }),
    withStatus("itm_batch_no_command", "approval_request", "waiting", { ...request, command: { shell: "" } }),
    withStatus("itm_batch_no_bind", "approval_request", "waiting", { ...request, bind: undefined }),
  ].map((record) => timelineItem({ ...record, data: { ...record.data, request: `apr_${record.item}` } }))
    .flatMap((item) => item?.kind === "approval" ? [{ item, owner: "thread" }] : []);
  expect(items.find(({ item }) => item.id === "itm_batch_one")).toMatchObject({ item: { request: "apr_itm_batch_one", approvalBind: "fixture_bind" } });
  expect(batchGroups(items).map((group) => group.entries.map(({ item }) => item.id)))
    .toEqual([["itm_batch_one", "itm_batch_two"]]);
});

test("a command is a tool-call row: status, the command, the exit code", () => {
  const ok = timelineItem(body("itm_c1", "command", { command: ["pytest", "tests/test_sign.py"], exitCode: 0, output: "12 passed" }));
  expect(ok).toMatchObject({ kind: "worklog", toolCall: true, terminalOutput: true, summary: "pytest tests/test_sign.py",
    call: { id: "itm_c1", status: "ok", summary: "运行 ", code: "pytest tests/test_sign.py", output: "12 passed", terminalOutput: true } });
  const failed = timelineItem(body("itm_c2", "command", { command: { shell: "curl -sf https://pay.example/health" }, exitCode: 7, output: "curl: (7) Failed" }));
  // The exit code is its own field (shown on the right, only when it is not zero), not text in the summary.
  expect(failed).toMatchObject({ call: { status: "failed", kind: "shell", exitCode: 7 } });
  expect((failed as { call: { after?: string } }).call.after).toBeUndefined();
  expect(timelineItem(withStatus("itm_c3", "command", "running", { command: ["sleep", "9"] })))
    .toMatchObject({ call: { status: "running" }, summary: "sleep 9" });
  expect((timelineItem(withStatus("itm_c4", "command", "interrupted", { command: ["sleep", "9"] })) as { call: { status: string } }).call)
    .toMatchObject({ status: "interrupted" });
});

test("a tool call is a row with its name and two short arguments, never raw JSON", () => {
  const row = timelineItem(body("itm_t1", "tool_call", {
    server: "berth", name: "list_services", input: { project: "pay", region: "hk", extra: "x", nested: { a: 1 } }, output: { count: 4, items: [1] },
  })) as { summary: string; call: { summary: string; after: string; output: string; status: string } };
  expect(row.summary).toBe("berth.list_services");
  expect(row.call).toMatchObject({ status: "ok", after: " · project: pay，region: hk", output: "count: 4" });
});

test("notice, error and compaction records are status lines", () => {
  expect(timelineItem(body("itm_n1", "notice", { level: "info", code: "server_restarted", text: "bosund restarted; the run was cancelled." })))
    .toEqual({ kind: "notice", id: "itm_n1", run: "run_1", tone: "neutral", icon: "stop", title: "守护进程已重启", body: "进行中的运行已停止。" });
  expect(timelineItem(body("itm_n2", "notice", { level: "warn", code: "something_new", text: "Heads up" })))
    .toMatchObject({ tone: "warning", icon: "alert", title: "Heads up", body: "" });
  // The limit rows (§5.7) say a usage limit; the notice and an error of that class would repeat them.
  expect(timelineItem(body("itm_n3", "notice", { level: "info", code: "usage_limited", text: "limit" }))).toBeUndefined();
  expect(timelineItem(withStatus("itm_e1", "error", "failed", { class: "usage_limit", message: "limit", retryable: true }))).toBeUndefined();
  expect(timelineItem(withStatus("itm_e2", "error", "failed", { class: "transport_error", message: "codex app-server exited", retryable: true })))
    .toEqual({ kind: "notice", id: "itm_e2", tone: "danger", icon: "alert", title: "与运行时的连接中断", body: "codex app-server exited" });
  const message = "无法启动运行时，请检查工作目录和运行时安装状态后重试。";
  expect(timelineItem(withStatus("itm_start", "error", "completed", { class: "runtime_unavailable", message, retryable: true })))
    .toEqual({ kind: "notice", id: "itm_start", tone: "danger", icon: "alert", title: "运行时不可用", body: message });
  expect(timelineItem(body("itm_k1", "compaction", { beforeTokens: 182000, afterTokens: 24000 })))
    .toMatchObject({ kind: "notice", title: "上下文已压缩", body: "上下文从约 182,000 个 token 压缩到 24,000，原始记录仍可查看。" });
  expect(timelineItem(body("itm_k2", "compaction", {}))).toMatchObject({ title: "上下文已压缩", body: "原始记录仍可查看。" });
  expect(timelineItem(withStatus("itm_k3", "compaction", "running", {}))).toMatchObject({ icon: "spinner", title: "正在压缩上下文" });
});

test("a question record is the question card with the options it lists, and invents none", () => {
  const data = { request: "qst_1", questions: [{ id: "q1", header: "安装方式", prompt: "怎么装？", multiSelect: false, allowOther: true,
    options: [{ label: "发预发布", description: "推 tag", recommended: true, preview: null }, { label: "给我 SSH 手动装" }] }] };
  expect(timelineItem(withStatus("itm_q1", "question", "waiting", data))).toEqual({
    kind: "question", id: "itm_q1", machine: "", runtime: "", state: "waiting",
    questions: [{ id: "q1", header: "安装方式", prompt: "怎么装？", multiSelect: false, allowOther: true,
      options: [{ label: "发预发布", description: "推 tag", recommended: true }, { label: "给我 SSH 手动装" }] }],
  });
  expect(timelineItem(withStatus("itm_q2", "question", "completed", { ...data, answer: { q1: { selected: ["发预发布"], other: null, note: null } } })))
    .toMatchObject({ state: "answered", answer: { q1: { selected: ["发预发布"], other: null } } });
  expect(timelineItem(withStatus("itm_q3", "question", "cancelled", { ...data, reason: "expired" }))).toMatchObject({ state: "skipped", note: "提问已过期，没有收到回答。" });
  // No options in the record: the question text only, with nothing to pick.
  expect(timelineItem(withStatus("itm_q4", "question", "waiting", { request: "qst_2", questions: [{ prompt: "保留 L94 的日志级别吗？" }] })))
    .toMatchObject({ kind: "question", questions: [{ id: "q1", prompt: "保留 L94 的日志级别吗？", multiSelect: false, allowOther: false, options: [] }] });
});

test("a completed question with no recorded answer stays readable and non-interactive", () => {
  const questions = [{ id: "q1", prompt: "Which operation?", options: [{ label: "Addition" }, { label: "Multiplication" }] }];
  for (const answer of [undefined, null, {}, { q1: { selected: [], other: " " } }, { foreign: { selected: ["Addition"] } }]) {
    const item = timelineItem(withStatus("itm_q", "question", "completed", { questions, answer }));
    expect(item).toMatchObject({ kind: "question", state: "unanswered", questions });
    expect(item).not.toHaveProperty("answer");
  }
  expect(timelineItem(withStatus("itm_q", "question", "completed", { questions, answer: null, delivery: "follow_up" })))
    .toMatchObject({ state: "unanswered", note: "这不是答题卡：在输入框发送的内容会作为一条新消息发给智能体。" });
});

test("only settled T3 import records recover a stored answer by its exact question text", () => {
  const item = `itm_t3${"a".repeat(26)}`;
  const request = `req_t3${"b".repeat(26)}`;
  const questions = [{ id: "a", prompt: "Which?", options: ["A", "B"] }];
  const data = { request, questions, answer: { "Which?": "A" } };
  expect(timelineItem(withStatus(item, "question", "completed", data)))
    .toMatchObject({ state: "answered", answer: { a: { selected: ["A"], other: null } } });
  expect(timelineItem(withStatus(item, "question", "completed", { ...data, answer: { "Which?": "A custom reply" } })))
    .toMatchObject({ state: "answered", answer: { a: { selected: [], other: "A custom reply" } } });
  expect(timelineItem(withStatus(item, "question", "completed", {
    ...data, answer: { "Which?": "A", a: { selected: ["B"] } },
  }))).toMatchObject({ state: "answered", answer: { a: { selected: ["B"], other: null } } });

  for (const unrelated of [
    withStatus("itm_native", "question", "completed", data),
    withStatus(item, "question", "completed", { ...data, request: "qst_native" }),
    withStatus(item, "question", "completed", { ...data, bind: "live-bind" }),
    withStatus(item, "question", "completed", { ...data, questions: [...questions, { ...questions[0]!, id: "b" }] }),
  ]) {
    expect(timelineItem(unrelated)).toMatchObject({ state: "unanswered" });
  }
});

test("consecutive calls and thoughts fold into one 工作记录 line; a lone thought stays a row", () => {
  const item = (id: string, kind: RecordBody["kind"], data: RecordBody["data"]) => timelineItem(body(id, kind, data))!;
  const think = item("r1", "reasoning", { summary: [], text: "先看日志。" });
  const cmd = item("c1", "command", { command: ["pytest"], exitCode: 0, output: "ok" });
  const tool = item("t1", "tool_call", { server: "berth", name: "deploy", input: {} });
  const text = { kind: "assistant" as const, id: "a1", md: "好", streaming: false };
  const fold = workGrouper();
  const out = fold([think, cmd, tool, text, item("r2", "reasoning", { summary: [], text: "再想想。" })], row => row.reasoning !== undefined);
  expect(out.map(row => row.id)).toEqual(["r1", "a1", "r2"]);
  expect(out[0]).toMatchObject({ kind: "worklog", toolCall: true, members: ["r1", "c1", "t1"],
    summary: "工作记录 · 3 步（思考、pytest、berth.deploy）",
    calls: [{ id: "r1", thought: true, output: "先看日志。" }, { id: "c1", status: "ok" }, { id: "t1" }] });
  expect(out[2]).toMatchObject({ id: "r2", reasoning: "再想想。" });
  // Same records, same line: a streaming frame does not make the row draw again.
  expect(fold([think, cmd, tool, text], row => row.reasoning !== undefined)[0]).toBe(out[0]!);
  // A streaming thought that has no record yet is a step too; the line keeps the first record's id.
  const placeholder = { kind: "worklog" as const, id: "live", summary: "思考", steps: [] };
  const live = workGrouper()([placeholder, cmd], row => row.id === "live");
  expect(live).toHaveLength(1);
  expect(live[0]).toMatchObject({ id: "live", members: ["live", "c1"], calls: [{ thought: true }, { id: "c1" }] });
});

// The records the Claude adapter writes for two parallel Read calls (apps/bosund adapter.ts canUseTool):
// two requests, two items, two native tool-use ids, and the same generic reason.
const READ_OF = (file: string) => ({
  request: `apr_${file}`, type: "tool", tool: "Read", reason: "Bosun requires approval for this action.", title: null,
  choices: ["approve_once", "decline"], action: { server: "claude", name: "Read", input: { file_path: `/work/demo/${file}` } }, scope: ["once"],
});

test("a built-in tool approval names the tool and its target; the generic daemon reason is no line", () => {
  const readme = timelineItem(withStatus("itm_a1", "approval_request", "waiting", READ_OF("README.md")));
  expect(readme).toMatchObject({
    kind: "approval", type: "tool", state: "pending", request: "apr_README.md", reason: "", command: "读取 README.md", scopes: [],
    tool: { server: "claude", name: "Read", scopeNote: "", writes: false, args: [["文件", "/work/demo/README.md"]] },
  });
  expect(timelineItem(withStatus("itm_a2", "approval_request", "waiting", { ...READ_OF("math.ts"), reason: "Network access" })))
    .toMatchObject({ command: "读取 math.ts", reason: "Network access" });
});

test("a command approval carries its command line and cwd; an MCP tool approval its server.tool and arguments", () => {
  expect(timelineItem(withStatus("itm_a3", "approval_request", "waiting", {
    request: "apr_c", type: "command", command: { shell: "git log --oneline" }, cwd: "/work/demo", tool: "Bash",
    reason: "Bosun requires approval for this action.", action: { command: { shell: "git log --oneline" }, cwd: "/work/demo", options: {} },
  }))).toMatchObject({ kind: "approval", command: "git log --oneline", cwd: "/work/demo", reason: "", state: "pending" });
  expect(timelineItem(withStatus("itm_a4", "approval_request", "waiting", {
    request: "apr_m", type: "tool", tool: "mcp__berth__deploy", reason: null,
    action: { server: "berth", name: "deploy", input: { service: "relay", env: "production" } },
  }))).toMatchObject({ type: "tool", command: "调用 MCP 工具 berth.deploy",
    tool: { server: "berth", name: "deploy", args: [["service", "relay"], ["env", "production"]] } });
});

test("a file edit approval is a diff card with its title", () => {
  const edit = timelineItem(withStatus("itm_a5", "approval_request", "waiting", {
    request: "apr_f", type: "file_change", tool: "Edit", reason: null, cwd: "/work/demo",
    changes: [{ path: "math.ts", kind: "update", diff: "--- a/math.ts\n+++ b/math.ts\n@@ -1,1 +1,2 @@\n a\n+b\n" }],
  }));
  expect(edit).toMatchObject({ type: "file_change", command: "编辑 math.ts", counts: { added: 1, removed: 0 }, diff: { file: "math.ts" } });
  const created = timelineItem(withStatus("itm_a6", "approval_request", "waiting", {
    request: "apr_n", type: "file_change", tool: "Write", reason: null,
    changes: [{ path: "math.test.ts", kind: "add", diff: "--- /dev/null\n+++ b/math.test.ts\n@@\n+a\n+b\n" }],
  }));
  expect(created).toMatchObject({ command: "新建 math.test.ts", counts: { added: 2, removed: 0 } });
  // The daemon's own counts and project-relative path are used as published (#388); the diff is counted only without them.
  expect(timelineItem(withStatus("itm_a7", "approval_request", "waiting", {
    request: "apr_s", type: "file_change", tool: "Edit", reason: null, cwd: ".", actionKind: "edit",
    choices: ["approve_once", "decline"], scope: ["once", "session", "project", "machine"],
    changes: [{ path: "src/math.ts", kind: "update", additions: 5, deletions: 4, diff: "--- a/src/math.ts\n+++ b/src/math.ts\n@@ -1,1 +1,2 @@\n a\n+b\n" }],
  }))).toMatchObject({
    command: "编辑 src/math.ts", cwd: ".", counts: { added: 5, removed: 4 },
    actionKind: "edit", path: "src/math.ts", fileChanges: [{ path: "src/math.ts", additions: 5, deletions: 4 }],
    offeredScopes: ["once", "project", "machine"],
  });
});

test("a decided approval keeps its request and says who decided by id only; offered scopes come from the record", () => {
  const decided = timelineItem(withStatus("itm_d1", "approval_request", "completed", {
    ...READ_OF("README.md"), resolution: { decision: "approve_once", by: "dev_hnyccfuco4y7l3maun36zswrpd", at: 1700000000000 },
  }));
  expect(decided).toMatchObject({ state: "approved", who: "", request: "apr_README.md",
    decision: { by: "dev_hnyccfuco4y7l3maun36zswrpd", decision: "approve_once" } });
  // Nothing offered beyond once: the daemon's Claude records list approve_once and decline only.
  expect(timelineItem(withStatus("itm_d2", "approval_request", "waiting", READ_OF("a.ts")))).toMatchObject({ scopes: [] });
  // A choice counts only when both `choices` and `scope` list it.
  expect(timelineItem(withStatus("itm_d3", "approval_request", "waiting", {
    ...READ_OF("a.ts"), choices: ["approve_once", "approve_session", "decline"], scope: ["once", "session"],
  }))).toMatchObject({ scopes: ["session"] });
  expect(timelineItem(withStatus("itm_d4", "approval_request", "waiting", {
    ...READ_OF("a.ts"), choices: ["approve_once", "approve_session", "decline"], scope: ["once"],
  }))).toMatchObject({ scopes: [] });
  // A remembered approval is `approve_once` with scope project or machine; the writer derives the rule from the bound action.
  // The card's choices read `offeredScopes`; the older `scopes` list stays the narrower one.
  expect(timelineItem(withStatus("itm_d5", "approval_request", "waiting", {
    ...READ_OF("a.ts"), choices: ["approve_once", "approve_session", "decline"], scope: ["once", "session", "project", "machine"],
  }))).toMatchObject({ scopes: ["session"], offeredScopes: ["once", "session", "project", "machine"] });
  // Shell text, network grants, permission requests and policy amendments never offer a remembered scope.
  const never = { choices: ["approve_once", "approve_session", "decline"], scope: ["once", "session", "project", "machine"] };
  expect(timelineItem(withStatus("itm_d5a", "approval_request", "waiting", {
    request: "apr_s", type: "command", tool: "Bash", reason: null, command: { shell: "ls" }, action: {}, ...never,
  }))).toMatchObject({ scopes: [], offeredScopes: ["once"] });
  expect(timelineItem(withStatus("itm_d5b", "approval_request", "waiting", {
    request: "apr_n", type: "network", reason: null, action: { hosts: ["a.com"] }, ...never,
  }))).toMatchObject({ scopes: [], offeredScopes: ["once"] });
  expect(timelineItem(withStatus("itm_d5c", "approval_request", "waiting", {
    request: "apr_p", type: "permissions", reason: null, action: {}, ...never,
  }))).toMatchObject({ scopes: [], offeredScopes: ["once"] });
  // A registered MCP tool: "machine" and a read-classified "server_readonly" are signed as approve_once with that scope.
  const mcp = (risk: string) => timelineItem(withStatus(`itm_m_${risk}`, "approval_request", "waiting", {
    request: "apr_m", type: "tool", tool: "mcp__berth__list", reason: null, choices: ["approve_once", "approve_session", "decline"],
    scope: ["once", "session", "machine", "server_readonly"],
    action: { server: "berth", registration: "mcp_berth", risk, name: "list", input: { service: "relay" } },
  }));
  expect(mcp("read")).toMatchObject({ scopes: ["session", "machine", "server_readonly"],
    offeredScopes: ["once", "session", "machine", "server_readonly"], tool: { server: "berth", risk: "read", writes: false } });
  expect(mcp("write")).toMatchObject({ scopes: ["session", "machine"], offeredScopes: ["once", "session", "machine"], tool: { writes: true } });
  // The decision label indicates that the decision was remembered, and rule management gets its opaque id.
  const remembered = timelineItem(withStatus("itm_d6", "approval_request", "completed", {
    ...READ_OF("a.ts"), resolution: { decision: "approve_once", by: "dev_x", at: 1, rule: "rul_secret" },
  })) as { decision?: Record<string, unknown> };
  expect(remembered.decision).toEqual({ by: "dev_x", decision: "approve_once", at: 1, remembered: true });
  expect(remembered).toMatchObject({ rule: "rul_secret" });
  // The adapter's actionKind names the action.
  expect(timelineItem(withStatus("itm_d7", "approval_request", "waiting", {
    request: "apr_k", type: "file_change", actionKind: "create", reason: null,
    changes: [{ path: "a.ts", kind: "add", additions: 3, deletions: 0 }],
  }))).toMatchObject({ command: "新建 a.ts", counts: { added: 3, removed: 0 } });
});

test("two requests with the same look stay two cards; one request written twice is one card", () => {
  const a = timelineItem(withStatus("itm_p1", "approval_request", "waiting", READ_OF("README.md")))!;
  const b = timelineItem(withStatus("itm_p2", "approval_request", "waiting", READ_OF("math.ts")))!;
  expect(dedupeApprovals([a, b]).map(row => row.id)).toEqual(["itm_p1", "itm_p2"]);
  const again = timelineItem(withStatus("itm_p3", "approval_request", "waiting", READ_OF("README.md")))!;
  const note = { kind: "assistant" as const, id: "n", md: "x", streaming: false };
  expect(dedupeApprovals([a, note, again, b]).map(row => row.id)).toEqual(["n", "itm_p3", "itm_p2"]);
});

test("built-in tool calls read as a verb and a target, MCP tools by server.tool", () => {
  const row = (name: string, input: Record<string, unknown>, server = "claude") =>
    (timelineItem(body("itm_t", "tool_call", { server, name, input, output: null })) as { summary: string; call: { summary: string; after?: string } });
  expect(row("Read", { file_path: "/work/demo/README.md" }).call).toEqual(expect.objectContaining({ summary: "读取 README.md" }));
  expect(row("Read", { file_path: "/work/demo/README.md" }).call.after).toBeUndefined();
  expect(row("Grep", { pattern: "TODO", path: "src" }).summary).toBe("搜索 「TODO」");
  expect(row("Glob", { pattern: "**/*.ts" }).summary).toBe("查找 **/*.ts");
  expect(row("Write", { file_path: "/a/b/c.ts", content: "x" }).summary).toBe("修改 c.ts");
  expect(row("WebFetch", { url: "https://example.com/a?b=1" }).summary).toBe("访问 example.com");
  expect(row("deploy", { service: "relay" }, "berth").call).toMatchObject({ summary: "berth.deploy", after: " · service: relay" });
  const fold = workGrouper()([timelineItem(body("itm_t1", "tool_call", { server: "claude", name: "Read", input: { file_path: "/w/README.md" } }))!], () => false);
  expect(fold[0]).toMatchObject({ summary: "工作记录 · 1 步（读取 README.md）" });
});
