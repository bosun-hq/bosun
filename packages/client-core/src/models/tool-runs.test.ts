import { expect, test } from "bun:test";
import type { RecordBody } from "@bosun/protocol";

import { toolRunOf } from "./tool-runs.ts";
import { redact, stepArgs, stepFailure, stepResult } from "./tool-steps.ts";

const record = (item: string, kind: string, data: Record<string, unknown>, status = "completed") =>
  toolRunOf({ item, kind, status, run: "run_1", ts: 1, data } as RecordBody, 1);
const command = (item: string, shell: string, status?: string, more = {}) => record(item, "command", { command: { shell }, ...more }, status)!;

test("browser screenshots sent as long text stay hidden without formatting their payload", () => {
  const image = "A/bC".repeat(196_201);
  const output = { content: [{ type: "text", text: image }] };
  const run = record("shot", "tool_call", { server: "chrome-devtools", name: "take_screenshot", output });
  expect(run?.steps[0]?.output).toBe("结果已隐藏（784804 个字符）");
  expect(stepResult("navigate", output)).toBe("结果已隐藏（784804 个字符）");
  expect(stepFailure(output)).toBe("步骤失败（错误信息已隐藏，784804 个字符）");
  expect(stepArgs({ code: "🌊灯塔" })).toEqual([["code", "（脚本，3 个字符）"]]);
  expect(stepResult("evaluate_script", "🌊灯塔")).toBe("结果已隐藏（3 个字符）");
});

test("only short browser statuses are eligible for display and their URL details stay private", () => {
  expect(stepResult("navigate", "x".repeat(160))).toBe("x".repeat(160));
  expect(stepResult("navigate", "x".repeat(161))).toBe("结果已隐藏（161 个字符）");
  expect(stepResult("click", "https://example.org/a?next=/b#fragment")).toBe("https://example.org/a");
  expect(redact("go a.test?q=/a.b?x=1 then /docs#part")).toBe("go a.test then /docs");
  expect(redact("a/bc".repeat(1024), 12)).toBe("a/bca/bca/b…");
});

test("a command shows what ran, its output and how it ended", () => {
  expect(command("a", "/bin/zsh -lc 'ls -la'", "completed", { output: "x\n", exitCode: 0, durationMs: 40 })).toMatchObject({
    kind: "tool_run", summary: "ls -la",
    steps: [{ kind: "shell", status: "ok", code: "ls -la", output: "x\n", exitCode: 0, duration: "40ms" }],
  });
  expect(command("a", "/bin/bash -lc ls").summary).toBe("ls");
  // Taking the shell off here would show another command.
  for (const shell of [`bash -lc 'echo '"'"'x'"'"''`, `bash -c "echo \\$HOME"`, "bash -c ls -la"]) {
    expect(command("a", shell).steps[0]!.code).toBe(shell);
  }
  expect(record("b", "command", { command: ["git", "status"] }, "failed")!.steps[0]).toMatchObject({ code: "git status", status: "failed" });
  expect(command("b", "make", "declined").steps[0]!.status).toBe("declined");
});

test("the tools of other servers are shown, and Bosun's own have their own cards", () => {
  expect(record("a", "tool_call", { server: "docs", name: "find", input: { q: 1 }, output: { hits: 2 } })).toMatchObject({
    summary: "docs.find", steps: [{ kind: "mcp", code: '{"q":1}' }],
  });
  expect(record("a", "tool_call", { server: "bosun", name: "spawn_task" })).toBeNull();
  expect(record("a", "command", { command: "ls", subagent: "itm_s" })).toBeNull();
});

test("a command that found nothing did not fail, and one that ended with an error did", () => {
  const search = (command: string, more = {}) => record("a", "command", {
    command, exitCode: 1, outputBytes: 0, commandActions: [{ type: "search", query: "TODO", command }], ...more,
  }, "failed")!.steps[0]!;
  expect(search("rg TODO src")).toMatchObject({ status: "ok", call: { noMatches: true, description: "搜索「TODO」" } });
  expect(search("rg TODO src | head").status).toBe("failed");
  expect(search("rg TODO src", { output: "bad pattern" }).status).toBe("failed");
  expect(command("a", "make", "completed", { exitCode: 2 }).steps[0]!.status).toBe("failed");
});

test("a built-in tool is a verb and its target, and the row opens to no raw arguments", () => {
  const read = record("a", "tool_call", { server: "claude", name: "Read", input: { file_path: "/p/src/sign.py" } })!.steps[0]!;
  expect(read).toMatchObject({ kind: "read", call: { kind: "read", verb: "读取", target: "sign.py", path: "/p/src/sign.py" } });
  expect(read.code).toBeUndefined();
  expect(record("a", "tool_call", { server: "docs", name: "find", input: { q: "x" } })!.steps[0]!.call).toMatchObject({ kind: "mcp", summary: "docs.find", after: " · q: x" });
});

test("a browser step never shows what was typed or what the page said", () => {
  const step = record("a", "tool_call", {
    server: "Claude_Browser", name: "preview_fill", input: { selector: "input[name=password]", value: "hunter2" }, output: "typed hunter2",
  })!.steps[0]!;
  expect(step.call).toMatchObject({ kind: "step", app: "browser" });
  expect(JSON.stringify(step)).not.toContain("hunter2");
});

test("hides secrets in time, also in text full of repeated marks", () => {
  for (const piece of ["ab-", "a.", "a/"]) {
    const started = performance.now();
    redact(piece.repeat(40_000 * 3 / piece.length), 500);
    expect(performance.now() - started, piece).toBeLessThan(1_000);
  }
});
