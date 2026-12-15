// A run of tool calls as data (#578): what each call carries, the run's sentence and marks, which run is live, and the
// end-of-turn rollup of changed files. No UI.
//   nsh test ToolRunModel.test.ts
import { expect, test } from "nsh/test";
import type { RecordBody } from "@bosun/protocol";
import { patchText } from "./src/data/diff-text";
import { timelineItem } from "./src/data/record-view";
import { callState, formatDuration, liveRuns, runClauses, runHeader, runMarks, sameLiveRuns, toolKind } from "./src/data/tool-run";
import type { TimelineItem, ToolCall, WorkLogItem } from "./src/data/types";
import { workGrouper } from "./src/data/work-groups";

const record = (kind: RecordBody["kind"], item: string, data: RecordBody["data"], status: RecordBody["status"] = "completed"): RecordBody =>
  ({ item, kind, data, status, ts: 100, run: "run_1" }) as RecordBody;
const row = (body: RecordBody) => timelineItem(body) as WorkLogItem;
const call = (body: RecordBody) => row(body).call!;
const builtin = (item: string, name: string, input: Record<string, unknown>, status: RecordBody["status"] = "completed", extra: RecordBody["data"] = {}) =>
  record("tool_call", item, { server: "claude", name, input, ...extra }, status);
const shell = (item: string, command: string, extra: RecordBody["data"] = {}, status: RecordBody["status"] = "completed") =>
  record("command", item, { command: { shell: command }, ...extra }, status);
const fold = (items: TimelineItem[], rollup?: Parameters<ReturnType<typeof workGrouper>>[2]) =>
  workGrouper()(items, () => false, rollup);

test("a built-in tool is a verb and its target; every other server's tool is an MCP call", () => {
  expect(toolKind("claude", "Read")).toBe("read");
  expect(toolKind("claude", "MultiEdit")).toBe("edit");
  expect(toolKind("claude", "Bash")).toBe("shell");
  expect(toolKind("claude", "Glob")).toBe("search");
  expect(toolKind("claude", "LS")).toBe("list");
  expect(toolKind("claude", "WebFetch")).toBe("web");
  expect(toolKind("claude", "Task")).toBe("agent");
  expect(toolKind("claude", "TodoWrite")).toBe("todo");
  expect(toolKind("claude", "SomethingNew")).toBe("other");
  expect(toolKind("berth", "deploy")).toBe("mcp");
  const read = call(builtin("c1", "Read", { file_path: "/work/pay/src/sign.py" }));
  expect(read).toMatchObject({ kind: "read", verb: "读取", target: "sign.py", path: "/work/pay/src/sign.py", status: "ok", duration: "" });
  expect(call(record("tool_call", "c2", { server: "berth", name: "deploy", input: { service: "relay" } }))).toMatchObject({ kind: "mcp" });
});

test("a command carries its exit code, only the duration the record has, and says when its output was cut", () => {
  const failed = call(shell("c1", "curl -sf https://pay.example/health", { exitCode: 7, output: "curl: (7) boom", outputTruncated: true, durationMs: 2100 }));
  expect(failed).toMatchObject({ kind: "shell", status: "failed", exitCode: 7, duration: "2.1s", output: "curl: (7) boom", outputTruncated: true });
  expect(failed.after).toBeUndefined();
  const fine = call(shell("c2", "pytest", { exitCode: 0, output: "12 passed" }));
  expect(fine).toMatchObject({ status: "ok", exitCode: 0, duration: "" });
  expect(fine.outputTruncated).toBeUndefined();
  // A stop is neither a failure nor a success.
  expect(call(shell("c3", "sleep 60", {}, "interrupted")).status).toBe("interrupted");
  expect(call(shell("c4", "sleep 60", {}, "cancelled")).status).toBe("interrupted");
  // Long output is kept whole (up to the record's 64 KiB); the row draws its head.
  expect(call(shell("c5", "yes", { output: "x".repeat(30_000) })).output).toHaveLength(30_000);
});

test("durations read as the board's: 0.4s, 12s, 2m 3s; none when the record has none", () => {
  expect(formatDuration(40)).toBe("40ms");
  expect(formatDuration(340)).toBe("0.3s");
  expect(formatDuration(400)).toBe("0.4s");
  expect(formatDuration(12_000)).toBe("12s");
  expect(formatDuration(123_000)).toBe("2m 3s");
  expect(formatDuration(undefined)).toBe("");
  expect(formatDuration(-1)).toBe("");
  expect(formatDuration(Number.NaN)).toBe("");
});

const calls = (...bodies: RecordBody[]): ToolCall[] => bodies.map(call);
const readThree = [
  builtin("r1", "Read", { file_path: "a.ts" }), builtin("r2", "Read", { file_path: "b.ts" }),
  shell("s1", "bun test"), builtin("r3", "Read", { file_path: "c.ts" }), shell("s2", "bun run typecheck"),
  builtin("e1", "Edit", { file_path: "a.ts" }),
];

test("the sentence counts calls by what they did, in the order the kinds first appear", () => {
  const list = calls(...readThree);
  expect(runClauses(list)).toEqual([{ kind: "read", count: 3 }, { kind: "shell", count: 2 }, { kind: "edit", count: 1 }]);
  expect(runHeader(list, { live: false }).sentence).toBe("读取 3 个文件、运行 2 个命令、修改 1 个文件");
  // Present tense while live, said once at the front.
  expect(runHeader(list, { live: true }).sentence).toBe("正在读取 3 个文件、运行 2 个命令、修改 1 个文件");
  // The runtime's thinking is not a call and adds no clause.
  const thought: ToolCall = { id: "t", status: "ok", summary: "思考过程", duration: "", thought: true };
  expect(runHeader([thought, ...list], { live: false }).sentence).toBe("读取 3 个文件、运行 2 个命令、修改 1 个文件");
  expect(runHeader([thought, ...list], { live: false }).count).toBe(6);
});

test("a lone settled command is the command itself; live it is still counted", () => {
  const one = calls(shell("s1", "pytest tests/test_sign.py"));
  expect(runHeader(one, { live: false }).sentence).toBe("运行 pytest tests/test_sign.py");
  expect(runHeader(one, { live: true }).sentence).toBe("正在运行 1 条命令");
});

test("failed and interrupted calls are marked apart; a quiet check only when everything settled well", () => {
  const ok = calls(builtin("r1", "Read", { file_path: "a.ts" }), shell("s1", "bun test", { exitCode: 0 }));
  expect(runHeader(ok, { live: false })).toMatchObject({ failed: 0, interrupted: 0, succeeded: true });
  const mixed = calls(shell("s1", "bun test", { exitCode: 1 }), shell("s2", "sleep 9", {}, "interrupted"), builtin("r1", "Read", { file_path: "a.ts" }));
  const header = runHeader(mixed, { live: false });
  expect(header).toMatchObject({ failed: 1, interrupted: 1, succeeded: false });
  expect(runMarks(header)).toBe("1 个失败、1 个已中断");
  expect(runMarks(runHeader(ok, { live: false }))).toBe("");
  // Never a check while live.
  expect(runHeader(ok, { live: true }).succeeded).toBe(false);
});

test("a call that still says running once its turn is over is unknown, never running or a success", () => {
  const orphan = call(shell("s1", "bun test", {}, "running"));
  expect(orphan.status).toBe("running");
  expect(callState(orphan, true)).toBe("running");
  expect(callState(orphan, false)).toBe("unknown");
  // A streaming thought is running whatever the run says.
  expect(callState({ status: "ok" }, false, true)).toBe("running");
  const header = runHeader([orphan, call(builtin("r1", "Read", { file_path: "a.ts" }))], { live: false });
  expect(header).toMatchObject({ live: false, succeeded: false, failed: 0, interrupted: 0, latest: null });
});

test("a call paused on approval is not counted as running; completed calls and pending count are shown accurately", () => {
  const list = calls(
    shell("s1", "git status", { exitCode: 0 }),
    shell("s2", "du -sh ~/.codex", { exitCode: 0 }),
    shell("s3", "rm -rf /tmp/demo", {}, "running"),
  );
  const header = runHeader(list, { live: false, turn: false, waiting: true });
  expect(header).toMatchObject({ sentence: "已运行 2 条命令", waiting: 1, live: false, succeeded: false, latest: null });
  expect(runMarks(header)).toBe("1 条待审批");
  const singlePending = runHeader(calls(shell("s3", "rm -rf /tmp/demo", {}, "running")), { live: false, turn: false, waiting: true });
  expect(singlePending).toMatchObject({ sentence: "1 条命令待审批", waiting: 1, live: false, succeeded: false });
});

test("while live the header names the newest call", () => {
  const list = calls(builtin("r1", "Read", { file_path: "/w/src/sign.py" }), shell("s1", "pytest tests/test_sign.py -x", {}, "running"));
  expect(runHeader(list, { live: true }).latest).toBe("运行 pytest tests/test_sign.py -x");
  expect(runHeader(calls(builtin("r1", "Read", { file_path: "/w/src/sign.py" })), { live: true }).latest).toBe("读取 sign.py");
});

const user = (id: string, steer = false) => ({ kind: "user", id, md: "go", steer }) as TimelineItem;
const prose = { kind: "assistant", id: "a1", md: "done", streaming: false } as TimelineItem;

test("liveness comes from the turn: the runs after the message that started it, the trailing one is where the agent is", () => {
  const folded = fold([user("u1"), row(shell("s1", "a", {}, "running")), row(shell("s2", "b", {}, "running"))]);
  expect(liveRuns(folded, true)).toMatchObject({ trailing: "s1" });
  expect([...liveRuns(folded, true).ids]).toEqual(["s1"]);
  // An idle thread has no live run, whatever its records say.
  expect(liveRuns(folded, false).ids.size).toBe(0);
  expect(liveRuns(folded, false).trailing).toBeNull();
  // A pending approval or the working row between does not end it.
  const approval = { kind: "approval", id: "ap" } as TimelineItem;
  expect(liveRuns([...folded, approval, { kind: "working", id: "working" } as TimelineItem], true).trailing).toBe("s1");
  // A message that starts the next turn makes the earlier runs orphans.
  expect(liveRuns([...folded, user("u2")], true).ids.size).toBe(0);
});

test("a steering message or prose after a running command does not end the turn; a background command outliving prose stays live", () => {
  const first = row(shell("s1", "npm run dev", {}, "running"));
  // Steer: the user talks to the agent mid-turn; the command is still running.
  const steered = fold([user("u1"), first, user("u2", true)]);
  expect(liveRuns(steered, true).ids.has("s1")).toBe(true);
  expect(callState(call(shell("s1", "npm run dev", {}, "running")), liveRuns(steered, true).ids.has("s1"))).toBe("running");
  // Prose, then a second run: both runs belong to the turn, the second is where the agent is.
  const later = fold([user("u1"), first, prose, row(shell("s3", "ls")), prose]);
  expect([...liveRuns(later, true).ids].sort()).toEqual(["s1", "s3"]);
  expect(liveRuns(later, true).trailing).toBe("s3");
  // A file change placed after a running call is not a boundary either, and its records are the turn's.
  const afterEdit = fold([user("u1"), first, row(edit("f1", "a.ts", 1))]);
  expect(liveRuns(afterEdit, true).ids.has("s1")).toBe(true);
  expect(liveRuns(afterEdit, true).files.has("f1")).toBe(true);
  // A message that did not steer starts a new turn.
  expect(liveRuns(fold([user("u1"), first, user("u2")]), true).ids.size).toBe(0);
});

test("the live runs of a stream's next frame are the same value, so no run is woken by it", () => {
  const items = fold([user("u1"), row(shell("s1", "a", {}, "running"))]);
  const a = liveRuns(items, true);
  const b = liveRuns([...items], true);
  expect(a).not.toBe(b);
  expect(sameLiveRuns(a, b)).toBe(true);
  expect(sameLiveRuns(a, liveRuns(fold([user("u1"), row(shell("s1", "a", {}, "running")), row(shell("s2", "b"))]), true))).toBe(true);
  expect(sameLiveRuns(a, liveRuns([...items, user("u2")], true))).toBe(false);
});

const change = (item: string, changes: Record<string, unknown>[], status: RecordBody["status"] = "completed") =>
  record("file_change", item, { changes }, status);
const patch = (path: string, added: number, removed = 0) =>
  `--- a/${path}\n+++ b/${path}\n@@ -1,${removed + 1} +1,${added + 1} @@\n${"-old\n".repeat(removed)}${"+new\n".repeat(added)} keep\n`;
const edit = (item: string, path: string, added: number, removed = 0) =>
  change(item, [{ path, kind: "update", diff: patch(path, added, removed) }]);
const quiet = { working: false, older: false, newer: false };
const rollupOf = (items: TimelineItem[]) => items.filter((item): item is WorkLogItem => item.kind === "worklog" && !!item.rollup);

test("a turn that changed several files ends with a rollup in front of the next message", () => {
  const items = fold([
    user("u1"), row(edit("f1", "src/a.ts", 2, 1)), row(edit("f2", "src/b.ts", 3)), row(edit("f3", "src/a.ts", 1)),
    user("u2"), row(edit("f4", "src/c.ts", 1)),
  ], quiet);
  const [turn] = rollupOf(items);
  expect(turn).toBeDefined();
  expect(items.indexOf(turn!)).toBe(items.findIndex(item => item.id === "u2") - 1);
  // One entry per path, in the order they were first changed; edits of one path add up and stay in order.
  expect(turn!.rollup).toMatchObject({ added: 6, removed: 1, partial: false });
  expect(turn!.rollup!.files.map(file => [file.path, file.added, file.removed, file.rows.map(r => r.item)])).toEqual([
    ["src/a.ts", 3, 1, ["f1", "f3"]], ["src/b.ts", 3, 0, ["f2"]],
  ]);
  expect(turn!.summary).toBe("2 个文件已修改");
  // The next turn changed one file: nothing to roll up.
  expect(rollupOf(items)).toHaveLength(1);
});

test("a turn still working has no rollup yet; none without a window to fold in; partial where the window cuts the turn", () => {
  const items = [user("u1"), row(edit("f1", "a.ts", 1)), row(edit("f2", "b.ts", 1))];
  expect(rollupOf(fold(items, { ...quiet, working: true }))).toHaveLength(0);
  expect(rollupOf(fold(items))).toHaveLength(0);
  expect(rollupOf(fold(items, { ...quiet, newer: true }))[0]!.rollup!.partial).toBe(true);
  // A window that starts inside a turn: the part before the first message is only part of that turn.
  expect(rollupOf(fold(items.slice(1), { ...quiet, older: true }))[0]!.rollup!.partial).toBe(true);
  expect(rollupOf(fold(items.slice(1), quiet))[0]!.rollup!.partial).toBe(false);
});

test("a cut-off diff adds no counts and makes the totals partial; a failed change is not counted", () => {
  const items = fold([
    user("u1"), row(edit("f1", "a.ts", 2)),
    row(change("f2", [{ path: "b.ts", kind: "update", diff: "@@ -1 +1 @@\n-old", diffTruncated: true }])),
    row(change("f3", [{ path: "c.ts", kind: "update", diff: patch("c.ts", 1) }], "failed")),
  ], quiet);
  const [turn] = rollupOf(items);
  expect(turn!.rollup!.files.map(file => file.path)).toEqual(["a.ts", "b.ts"]);
  expect(turn!.rollup).toMatchObject({ added: 2, removed: 0, partial: true });
  expect(turn!.rollup!.files[1]).toMatchObject({ added: 0, removed: 0, partial: true });
  expect(row(change("f2", [{ path: "b.ts", kind: "update", diff: "@@ -1 +1 @@\n-old", diffTruncated: true }])).files![0]).toMatchObject({ truncated: true });
});

test("the rollup keeps its object while the turn's records do, so a streamed frame does not redraw it", () => {
  const fold2 = workGrouper();
  const records = [user("u1"), row(edit("f1", "a.ts", 1)), row(edit("f2", "b.ts", 1)), user("u2")];
  const first = rollupOf(fold2(records, () => false, quiet))[0];
  const again = rollupOf(fold2([...records, row(shell("s1", "x"))], () => false, quiet))[0];
  expect(again).toBe(first);
});

const source = (body: RecordBody, index = 0) => {
  const file = row(body).files![index]!;
  return { path: file.path, kind: file.kind, diff: file.diff!.diff, patch: file.diff!.patch };
};

test("copy diff: the signed patch as recorded, so rename headers and the no-newline marker survive", () => {
  const body = edit("f1", "src/sign.py", 2, 1);
  expect(patchText(source(body))).toBe("--- a/src/sign.py\n+++ b/src/sign.py\n@@ -1,2 +1,3 @@\n-old\n+new\n+new\n keep\n");
  const noNewline = "--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-one\n\\ No newline at end of file\n+two\n\\ No newline at end of file\n";
  expect(patchText(source(change("f2", [{ path: "a.txt", kind: "update", diff: noNewline }])))).toBe(noNewline);
  const rename = "--- a/old.ts\n+++ b/new.ts\n@@ -1 +1 @@\n-a\n+b\n";
  expect(patchText(source(change("f3", [{ path: "old.ts", kind: "update", movePath: "new.ts", diff: rename }])))).toBe(rename);
});

test("copy diff: a patch without file headers gets them, from /dev/null for a new file and to it for a deleted one", () => {
  const added = source(change("f1", [{ path: "t.ts", kind: "add", diff: "@@ -0,0 +1,2 @@\n+one\n+two\n" }]));
  expect(patchText(added)).toBe("--- /dev/null\n+++ b/t.ts\n@@ -0,0 +1,2 @@\n+one\n+two\n");
  const removed = source(change("f2", [{ path: "gone.ts", kind: "delete", diff: "@@ -1,2 +0,0 @@\n-one\n-two\n" }]));
  expect(patchText(removed)).toBe("--- a/gone.ts\n+++ /dev/null\n@@ -1,2 +0,0 @@\n-one\n-two\n");
  // A header the record already wrote is kept as it is.
  const headed = source(change("f3", [{ path: "t.ts", kind: "add", diff: "--- /dev/null\n+++ b/t.ts\n@@ -0,0 +1,2 @@\n+one\n+two\n" }]));
  expect(patchText(headed)).toBe("--- /dev/null\n+++ b/t.ts\n@@ -0,0 +1,2 @@\n+one\n+two\n");
});

test("copy diff: with no patch text the rows are written as one; a pure-add hunk starts after the last old row, never at 0", () => {
  const rows = (lines: { type: "add" | "del" | "context"; oldLine?: number; newLine?: number; text: string }[]) =>
    ({ path: "m.ts", kind: "update" as const, diff: { file: "m.ts", lines } });
  expect(patchText(rows([
    { type: "context", oldLine: 4, newLine: 4, text: "a" }, { type: "add", newLine: 5, text: "b" }, { type: "context", oldLine: 5, newLine: 6, text: "c" },
    { type: "add", newLine: 20, text: "far" },
  ]))).toBe("--- a/m.ts\n+++ b/m.ts\n@@ -4,2 +4,3 @@\n a\n+b\n c\n@@ -5,0 +20,1 @@\n+far\n");
  // A bare Codex addition is all new rows: from /dev/null.
  const bare = patchText({ path: "n.txt", kind: "add", diff: { file: "n.txt", lines: [{ type: "add", newLine: 1, text: "x" }, { type: "add", newLine: 2, text: "y" }] } });
  expect(bare).toBe("--- /dev/null\n+++ b/n.txt\n@@ -0,0 +1,2 @@\n+x\n+y\n");
});

test("a tool output cut by the row says so; a command's output is the record's own string", () => {
  const long = "k".repeat(6_000);
  const cut = call(record("tool_call", "t1", { server: "berth", name: "dump", input: {}, output: long }));
  expect(cut.output).toHaveLength(4_000);
  expect(cut.outputTruncated).toBe(true);
  const short = call(record("tool_call", "t2", { server: "berth", name: "dump", input: {}, output: { a: "b" } }));
  expect(short.output).toBe("a: b");
  expect(short.outputTruncated).toBeUndefined();
  const out = "o".repeat(50_000);
  expect(call(shell("c1", "yes", { output: out })).output).toBe(out);
});
