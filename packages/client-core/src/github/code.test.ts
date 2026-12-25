// Pure rules of the PR panel's 代码 view (src/data/pr-code.ts): file rows and the filter, the selected file and its memory, the
// diff pane's states, the rows of a unified patch and their side-by-side alignment, the syntax spans and the paging step.
import { describe, expect, test } from "bun:test";
import type { GitHubDiff, GitHubFile } from "@bosun/protocol";
import {
  BODY_COPY, codeBody, diffStep, fileKind, fileRow, fileRows, filesUrl, listAfterMode, pathParts, selectedPath, stepFile, type BodyInput,
} from "./code.ts";
import { BOARD_DIFF, BOARD_FILES, NETWORK_GRANT, STATE_DIFF, bigDiff, patchOf } from "./code.fixtures.ts";

const file = (path: string, extra: Partial<GitHubFile> = {}): GitHubFile =>
  ({ path, previousPath: null, status: "modified", additions: 1, deletions: 0, ...extra });
const view = (extra: Partial<BodyInput["diff"]> = {}): BodyInput["diff"] =>
  ({ loaded: true, stale: false, loading: false, more: false, truncated: false, error: null, ...extra });
const input = (extra: Partial<BodyInput> = {}): BodyInput => ({ entry: undefined, file: { kind: "modified" }, diff: view(), canRead: true, refreshing: false, ...extra });
const complete = (patch: string): GitHubDiff => ({ path: "a.ts", state: "complete", patch });

describe("file rows", () => {
  test("a path splits into the directory (dim in the list) and the name", () => {
    expect(pathParts("daemon/src/nsh.rs")).toEqual({ dir: "daemon/src/", name: "nsh.rs" });
    expect(pathParts("README.md")).toEqual({ dir: "", name: "README.md" });
  });

  test("GitHub's status words map to a kind, anything else is `other`", () => {
    expect(["added", "removed", "modified", "renamed", "copied", "changed", "unchanged", "Modified"].map(fileKind))
      .toEqual(["added", "removed", "modified", "renamed", "copied", "other", "other", "modified"]);
  });

  test("a row says the path, what happened and the counts; a rename says where it came from", () => {
    expect(fileRow(file("a/b.ts", { additions: 3, deletions: 2 })).label).toBe("a/b.ts，修改，新增 3 行，删除 2 行");
    const renamed = fileRow(file("docs/new.md", { status: "renamed", previousPath: "docs/old.md" }));
    expect(renamed.previousPath).toBe("docs/old.md");
    expect(renamed.label).toContain("重命名自 docs/old.md");
    // A previous path equal to the path is no rename.
    expect(fileRow(file("a.ts", { previousPath: "a.ts" })).previousPath).toBeNull();
  });

  test("the filter keeps rows whose path (or previous path) contains the text, ignoring case, and keeps the order", () => {
    expect(fileRows(BOARD_FILES, "").map((row) => row.path)).toEqual(BOARD_FILES.map((row) => row.path));
    expect(fileRows(BOARD_FILES, "  NETWORK ").map((row) => row.path)).toEqual(["daemon/src/network_grant.rs", "daemon/tests/network_grant.rs"]);
    expect(fileRows([file("docs/new.md", { status: "renamed", previousPath: "docs/old.md" })], "old")).toHaveLength(1);
    expect(fileRows(BOARD_FILES, "no such file")).toEqual([]);
  });

  test("the selected file is the remembered one while it is a file of this PR, else the first", () => {
    expect(selectedPath(BOARD_FILES, null)).toBe("daemon/src/network_grant.rs");
    expect(selectedPath(BOARD_FILES, "docs/staging.md")).toBe("docs/staging.md");
    expect(selectedPath(BOARD_FILES, "gone.ts")).toBe("daemon/src/network_grant.rs");
    expect(selectedPath([], "docs/staging.md")).toBeNull();
  });

  test("stepping moves through the visible rows and stops at the ends", () => {
    const rows = fileRows(BOARD_FILES, "");
    expect(stepFile(rows, "daemon/src/nsh.rs", 1)).toBe("daemon/tests/network_grant.rs");
    expect(stepFile(rows, "daemon/src/nsh.rs", -1)).toBe("daemon/src/network_grant.rs");
    expect(stepFile(rows, "daemon/src/network_grant.rs", -1)).toBe("daemon/src/network_grant.rs");
    expect(stepFile(rows, "docs/staging.md", 1)).toBe("docs/staging.md");
    // Nothing selected among the visible rows (it was filtered out): down goes to the first, up to the last.
    expect(stepFile(rows.slice(1), "daemon/src/network_grant.rs", 1)).toBe("daemon/src/nsh.rs");
    expect(stepFile(rows.slice(1), "daemon/src/network_grant.rs", -1)).toBe("docs/staging.md");
    expect(stepFile([], null, 1)).toBeNull();
  });

  test("the GitHub link is the PR's files page", () => {
    expect(filesUrl({ kind: "pr", repo: "bosun-hq/bosun", number: 650 })).toBe("https://github.com/bosun-hq/bosun/pull/650/files");
  });
});

describe("the file list beside a side-by-side diff", () => {
  test("it stays in a wide view and steps aside in a narrow one; 统一 always has it", () => {
    expect(listAfterMode("unified", 400)).toBe(true);
    expect(listAfterMode("split", 640)).toBe(false);
    expect(listAfterMode("split", 0)).toBe(false);
    expect(listAfterMode("split", 900)).toBe(true);
  });
});

describe("codeBody", () => {
  test("a complete patch is drawn; its hunks decide, not its length", () => {
    expect(codeBody(input({ entry: BOARD_DIFF[0]! }))).toEqual({ kind: "patch", patch: NETWORK_GRANT });
    expect(codeBody(input({ entry: complete("diff --git a/x b/y\nrename from x\nrename to y\n"), file: { kind: "renamed" } }))).toEqual({ kind: "empty", renamed: true });
    expect(codeBody(input({ entry: complete("diff --git a/x b/x\nold mode 100644\nnew mode 100755\n") }))).toEqual({ kind: "empty", renamed: false });
    expect(codeBody(input({ entry: { path: "a", state: "complete", patch: null } }))).toEqual({ kind: "unavailable" });
  });

  test("binary, too large and unavailable rows say so and never carry content", () => {
    const state = (path: string) => STATE_DIFF.find((row) => row.path === path)!;
    expect(codeBody(input({ entry: state("app/assets/logo.png") }))).toEqual({ kind: "binary" });
    expect(codeBody(input({ entry: state("daemon/src/generated.rs") }))).toEqual({ kind: "too_large" });
    expect(codeBody(input({ entry: state("scripts/release.sh") }))).toEqual({ kind: "unavailable" });
    expect(BODY_COPY.too_large).toBe("补丁过大，在 GitHub 查看");
  });

  test("no row yet: loading while the pages are being read or more exist, an error after a failed read", () => {
    expect(codeBody(input({ diff: view({ loaded: false }) }))).toEqual({ kind: "loading" });
    expect(codeBody(input({ diff: view({ loaded: false, loading: true }) }))).toEqual({ kind: "loading" });
    expect(codeBody(input({ diff: view({ more: true }) }))).toEqual({ kind: "loading" });
    expect(codeBody(input({ diff: view({ loaded: false, error: { code: "unavailable" } }) }))).toEqual({ kind: "error" });
    expect(codeBody(input({ diff: view({ more: true, error: { code: "unavailable" } }) }))).toEqual({ kind: "error" });
  });

  test("every page read and the file is not in them: too large when the capture left rows out, else unavailable", () => {
    expect(codeBody(input({ diff: view({ truncated: true }) }))).toEqual({ kind: "too_large" });
    expect(codeBody(input({ diff: view() }))).toEqual({ kind: "unavailable" });
  });

  test("offline with nothing cached is its own sentence; a refresh that is on its way is loading", () => {
    expect(codeBody(input({ diff: view({ loaded: false }), canRead: false }))).toEqual({ kind: "uncached" });
    expect(codeBody(input({ diff: view({ loaded: false }), canRead: false, refreshing: true }))).toEqual({ kind: "loading" });
  });

  test("rows of the previous snapshot are not drawn under the new file list", () => {
    expect(codeBody(input({ entry: BOARD_DIFF[0]!, diff: view({ stale: true }) }))).toEqual({ kind: "loading" });
  });
});

describe("diffStep", () => {
  test("the first page, then each next one, until the file turns up", () => {
    expect(diffStep(view({ loaded: false }), false, true)).toBe("show");
    expect(diffStep(view({ more: true }), false, true)).toBe("more");
    expect(diffStep(view({ more: true }), true, true)).toBeNull();
    expect(diffStep(view(), false, true)).toBeNull();
  });

  test("nothing while a page is on its way, after a failure (the retry is the person's), or when the panel cannot read", () => {
    expect(diffStep(view({ loaded: false, loading: true }), false, true)).toBeNull();
    expect(diffStep(view({ loaded: false, error: { code: "unavailable" } }), false, true)).toBeNull();
    expect(diffStep(view({ loaded: false }), false, false)).toBeNull();
  });

  test("rows of the previous snapshot are read again, found or not", () => {
    expect(diffStep(view({ stale: true }), true, true)).toBe("show");
  });
});
