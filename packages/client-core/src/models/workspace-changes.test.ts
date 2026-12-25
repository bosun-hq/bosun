import { expect, test } from "bun:test";
import { readWorkspaceChanges, readWorkspaceDiff } from "./workspace-changes.ts";

test("the changes of a folder come from the codes of git status", () => {
  const entries = [
    { status: "??", path: "new.txt" }, { status: "A ", path: "staged.txt" }, { status: " M", path: "a.txt" },
    { status: " D", path: "gone.txt" }, { status: "D ", path: "kept.txt" }, { status: "??", path: "kept.txt" },
  ];
  expect(readWorkspaceChanges({ entries, truncated: true })).toEqual({
    git: true,
    truncated: true,
    files: [
      { path: "new.txt", kind: "add" }, { path: "staged.txt", kind: "add" }, { path: "a.txt", kind: "update" },
      { path: "gone.txt", kind: "delete" }, { path: "kept.txt", kind: "update" },
    ],
  });
  for (const bad of [undefined, {}, { entries: [null] }, { entries: [{ status: "??" }] }]) {
    expect(() => readWorkspaceChanges(bad)).toThrow();
  }
});

test("a diff of one file keeps its text, and says when there is none", () => {
  const file = { path: "a.txt", kind: "update" as const };
  const read = (diff: unknown, truncated = false) => readWorkspaceDiff({ diff, truncated }, file);
  expect(read("diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-Binary files x differ\n+two\n", true)).toMatchObject({
    path: "a.txt", added: 1, removed: 1, binary: false, truncated: true,
  });
  expect(read("diff --git a/a.txt b/a.txt\nBinary files a/a.txt and b/a.txt differ\n")).toMatchObject({ binary: true, lines: [] });
  expect(read("diff --git a/a.txt b/a.txt\nold mode 100644\nnew mode 100755\n")).toMatchObject({ binary: false, lines: [] });
  expect(() => read(undefined)).toThrow();
});
