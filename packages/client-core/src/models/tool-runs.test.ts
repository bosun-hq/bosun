import { expect, test } from "bun:test";
import type { RecordBody } from "@bosun/protocol";

import type { TimelineItem } from "../types.ts";
import { groupToolRuns, toolRunOf } from "./tool-runs.ts";

const record = (item: string, kind: string, data: Record<string, unknown>, status = "completed") =>
  toolRunOf({ item, kind, status, run: "run_1", ts: 1, data } as RecordBody, 1);
const command = (item: string, shell: string, status?: string, more = {}) => record(item, "command", { command: { shell }, ...more }, status)!;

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
});

test("the tools of other servers are shown, and Bosun's own have their own cards", () => {
  expect(record("a", "tool_call", { server: "docs", name: "find", input: { q: 1 }, output: { hits: 2 } })).toMatchObject({
    summary: "docs · find", steps: [{ kind: "mcp", code: '{"q":1}' }],
  });
  expect(record("a", "tool_call", { server: "bosun", name: "spawn_task" })).toBeNull();
  expect(record("a", "command", { command: "ls", subagent: "itm_s" })).toBeNull();
});

test("commands that follow each other share a card, and empty thinking does not part them", () => {
  const thinking = (text: string): TimelineItem => ({ kind: "reasoning", id: "r", summary: "思考过程", text, durationMs: 0, ts: 1 });
  const items = [command("a", "ls"), thinking(" "), command("b", "pwd", "running"), thinking("计划"), command("c", "id")];
  const shown = groupToolRuns(items, true);
  expect(shown.map(i => i.kind)).toEqual(["tool_run", "reasoning", "tool_run"]);
  expect(shown[0]).toMatchObject({ id: "a", summary: "执行了 2 步", steps: [{ status: "ok" }, { status: "running" }] });
  expect(groupToolRuns(items, false)[0]).toMatchObject({ steps: [{ status: "ok" }, { status: "interrupted" }] });
  // The items themselves stay as they are.
  expect(items[0]).toEqual(command("a", "ls"));
});
