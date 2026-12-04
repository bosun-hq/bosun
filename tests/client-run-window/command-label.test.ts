// A command row's one line (data/record-rows.ts): the runtime's own description of the step when it gives one (Claude's Bash
// `description`, what Codex parsed the command to), else the command's first line; a heredoc or a script over several lines is
// never drawn whole. The description is agent text: one plain line, cut. Pure: apps/client is ignored by `bun test`.
import { expect, test } from "bun:test";
import type { RecordBody } from "@bosun/protocol";
import { commandDescription, commandLine, commandRow } from "../../apps/client/src/data/record-rows";

const body = (data: RecordBody["data"], status: RecordBody["status"] = "completed"): RecordBody =>
  ({ item: "c1", kind: "command", data, status, ts: 1, run: "run_1" }) as RecordBody;

test("a one-line command is itself; a heredoc is its first line, marked, never its body", () => {
  expect(commandLine("bun test")).toBe("bun test");
  expect(commandLine("  git status --short  ")).toBe("git status --short");
  const heredoc = "cat <<'EOF' > notes.txt\nline one of the note\nline two\nEOF";
  expect(commandLine(heredoc)).toBe("cat <<'EOF' > notes.txt …");
  expect(commandLine(heredoc)).not.toContain("line one");
  // Blank lines and CRLF do not make a line of their own.
  expect(commandLine("\n\r\nls -la\r\n\r\npwd")).toBe("ls -la …");
  expect(commandLine("")).toBe("");
});

test("a long first line is cut with an ellipsis and not marked twice", () => {
  const long = `echo ${"x".repeat(300)}`;
  const line = commandLine(long);
  expect(line.length).toBe(120);
  expect(line.endsWith("…")).toBe(true);
  expect(commandLine(`${long}\nsecond`).endsWith("… …")).toBe(false);
  expect(commandLine(`${long}\nsecond`).length).toBe(120);
});

test("invisible and direction-changing characters in a command line are removed", () => {
  expect(commandLine(`echo ${String.fromCharCode(0x202e)}evil${String.fromCharCode(0x200b)}`)).toBe("echo evil");
});

test("Claude's Bash description is the row's line, as one plain cut line", () => {
  expect(commandDescription({ description: "Run the signature tests" })).toBe("Run the signature tests");
  expect(commandDescription({ description: `  First\nsecond${String.fromCharCode(0x202e)} line ` })).toBe("First second line");
  expect(commandDescription({ description: "x".repeat(300) })!.length).toBe(120);
  expect(commandDescription({ description: "   " })).toBeUndefined();
  expect(commandDescription({ description: 7 })).toBeUndefined();
  expect(commandDescription({})).toBeUndefined();
});

test("what Codex parsed a command to is a description; several actions or an unknown one is none", () => {
  expect(commandDescription({ commandActions: [{ type: "read", name: "sign.py", path: "/work/pay/sign.py" }] })).toBe("读取 sign.py");
  expect(commandDescription({ commandActions: [{ type: "read", path: "/work/pay/src/health.py" }] })).toBe("读取 health.py");
  expect(commandDescription({ commandActions: [{ type: "search", query: "SignatureMismatch", path: "src" }] })).toBe("搜索「SignatureMismatch」");
  expect(commandDescription({ commandActions: [{ type: "search" }] })).toBe("搜索");
  expect(commandDescription({ commandActions: [{ type: "listFiles", path: "/work/pay/src" }] })).toBe("列出 src");
  expect(commandDescription({ commandActions: [{ type: "listFiles" }] })).toBe("列出 当前目录");
  expect(commandDescription({ commandActions: [{ type: "unknown", command: "make" }] })).toBeUndefined();
  expect(commandDescription({ commandActions: [{ type: "read", name: "a" }, { type: "read", name: "b" }] })).toBeUndefined();
  expect(commandDescription({ commandActions: [] })).toBeUndefined();
  // The runtime's own description wins over the parse.
  expect(commandDescription({ description: "Check", commandActions: [{ type: "read", name: "a" }] })).toBe("Check");
});

test("the command row carries the description and the one-line command, and no body", () => {
  const row = commandRow(body({ command: { shell: "cat <<'EOF' > a\nbody\nEOF" }, description: "Write the note", exitCode: 0 }), "cat <<'EOF' > a\nbody\nEOF");
  expect(row.call).toMatchObject({ summary: "运行 ", code: "cat <<'EOF' > a …", description: "Write the note", status: "ok" });
  const plain = commandRow(body({ command: { shell: "ls" }, exitCode: 0 }), "ls");
  expect(plain.call?.description).toBeUndefined();
  expect(plain.call?.code).toBe("ls");
});
