import { expect, test } from "bun:test";
import { parseApprovalCommandSegments } from "./approval-command-segments.ts";

test("extracts each literal command across supported separators", () => {
  expect(parseApprovalCommandSegments("git status; git push && echo done || echo failed | cat\nls;\n")).toEqual([
    ["git", "status"], ["git", "push"], ["echo", "done"], ["echo", "failed"], ["cat"], ["ls"],
  ]);
  expect(parseApprovalCommandSegments("\n git status &&\n\n git push |\n cat \n")).toEqual([
    ["git", "status"], ["git", "push"], ["cat"],
  ]);
});

test("decodes quotes and escapes without interpreting quoted separators", () => {
  expect(parseApprovalCommandSegments(
    "g'i't pu\\sh 'a; | &&' \"b\\qc\\\"d\" '' a\\ b \\\nfoo\\;bar '$(id) `date` *' \\$HOME",
  )).toEqual([["git", "push", "a; | &&", 'b\\qc"d', "", "a b", "foo;bar", "$(id) `date` *", "$HOME"]]);
  expect(parseApprovalCommandSegments("printf 'a\nb' \"a\\\nb\"")).toEqual([["printf", "a\nb", "ab"]]);
});

test("rejects opaque or malformed input without exposing partial segments", () => {
  for (const source of [
    "", "\n\t", "; git push", "git push &&", "git push |\n", "git push &",
    "git push ;; echo ok", "git push |& cat", "git push; # comment",
    "git push; echo $(id)", "echo \"`id`\"", "echo \"$USER\"", "echo $'word'",
    "echo \\", "echo 'unclosed", "echo \"unclosed", "echo \0", "echo \r",
    "echo *", "echo file?.txt", "echo a[bc]", "echo ~", "echo {a,b}",
    "echo a > output", "cat <(git push)", "(git push)", "{ git push; }",
    "if git push; then echo ok; fi", "A=1 git push", "A+=x git push",
    "/bin/bash -c 'git push'", "'env' git push", "command git push", "sudo git push",
  ]) {
    expect(parseApprovalCommandSegments(source)).toBeUndefined();
  }
});

test("bounds source size, segment count and argument count", () => {
  expect(parseApprovalCommandSegments("echo " + "x".repeat(16_384))).toBeUndefined();
  expect(parseApprovalCommandSegments("true;".repeat(65))).toBeUndefined();
  expect(parseApprovalCommandSegments("echo " + "x ".repeat(256))).toBeUndefined();
});
