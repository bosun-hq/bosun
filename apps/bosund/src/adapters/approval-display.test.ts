import { expect, test } from "bun:test";
import { approvalAddition, approvalCommand, approvalDiffStats, approvalPath } from "./approval-display.ts";

test("approval display preserves argv boundaries, keeps shell newlines, and exposes other control characters", () => {
  expect(approvalCommand(["printf", "a b", "a\nb", ""])).toEqual({ shell: '"printf" "a b" "a\\\\u{a}b" ""' });
  expect(approvalCommand({ shell: "first\nsecond\r\u202e" })).toEqual({ shell: "first\nsecond\\u{d}\\u{202e}" });
  expect(approvalCommand({ shell: "echo '\\u{a}'\ngit status" })).toEqual({ shell: "echo '\\u{a}'\ngit status" });
});

test("approval paths retain external targets and resolve relative paths from the provider cwd", () => {
  expect(approvalPath("file.ts", "/project", "/project/sub")).toBe("sub/file.ts");
  expect(approvalPath("../project-other/file.ts", "/project")).toBe("/project-other/file.ts");
});

test("approval diff statistics skip headers and count header-like content inside hunks", () => {
  const diff = "--- a/file\n+++ b/file\n@@ -1 +1 @@\n---old\n+++new\n\\ No newline at end of file";
  expect(approvalDiffStats(diff)).toEqual({ additions: 1, deletions: 1 });
});

test("native new-file content treats diff-like lines as literal additions and exposes controls", () => {
  expect(approvalAddition("@@ -1 +1 @@\n\n+++ title\r\nlast\u202e")).toEqual({
    additions: 4, deletions: 0,
    diff: "@@ -0,0 +1,4 @@\n+@@ -1 +1 @@\n+\n++++ title\\u{d}\n+last\\u{202e}\n\\ No newline at end of file\n",
  });
  expect(approvalAddition("\n")).toEqual({ additions: 1, deletions: 0, diff: "@@ -0,0 +1,1 @@\n+\n" });
  expect(approvalAddition("")).toEqual({ additions: 0, deletions: 0 });
});
