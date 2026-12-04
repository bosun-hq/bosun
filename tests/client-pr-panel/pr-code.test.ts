// Pure rules of the PR panel's 代码 view (src/data/pr-code.ts): file rows and the filter, the selected file and its memory, the
// diff pane's states, the rows of a unified patch and their side-by-side alignment, the syntax spans and the paging step. The
// module has no UI imports; apps/client is ignored by `bun test` (bunfig.toml), so this file lives here.
import { describe, expect, test } from "bun:test";
import type { GitHubDiff, GitHubFile } from "@bosun/protocol";
import {
  BODY_COPY, codeBody, diffStep, fileKind, fileRow, fileRows, filesUrl, HIGHLIGHT_LINE_LIMIT, highlightRows, listAfterMode, MAX_DIFF_ROWS, parsePatch,
  pathParts, selectedPath, splitRows, stepFile, type BodyInput, type UnifiedRow,
} from "../../apps/client/src/data/pr-code";
import { BOARD_DIFF, BOARD_FILES, NETWORK_GRANT, STATE_DIFF, bigDiff, patchOf } from "../../apps/client/testing/fixtures/prCode";

const file = (path: string, extra: Partial<GitHubFile> = {}): GitHubFile =>
  ({ path, previousPath: null, status: "modified", additions: 1, deletions: 0, ...extra });
const view = (extra: Partial<BodyInput["diff"]> = {}): BodyInput["diff"] =>
  ({ loaded: true, stale: false, loading: false, more: false, truncated: false, error: null, ...extra });
const input = (extra: Partial<BodyInput> = {}): BodyInput => ({ entry: undefined, file: { kind: "modified" }, diff: view(), canRead: true, refreshing: false, ...extra });
const complete = (patch: string): GitHubDiff => ({ path: "a.ts", state: "complete", patch });
const lines = (rows: UnifiedRow[]) => rows.flatMap((row) => (row.kind === "line" ? [row.line] : []));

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

describe("parsePatch", () => {
  test("the rows of the board's figure 3: hunk headers, numbered lines, nothing before the first hunk", () => {
    const { rows, additions, deletions, capped } = parsePatch(NETWORK_GRANT);
    expect(capped).toBe(false);
    // The two hunks add 18 and delete 4, as the file row says.
    expect([additions, deletions]).toEqual([18, 4]);
    const hunks = rows.filter((row) => row.kind === "hunk");
    expect(hunks.map((row) => row.kind === "hunk" && [row.range, row.context])).toEqual([
      ["@@ -41,10 +41,13 @@", "impl Grant"], ["@@ -88,3 +91,14 @@","pub const STAGING_HOSTS"],
    ]);
    expect(rows[0]).toMatchObject({ kind: "hunk" });
    expect(rows.some((row) => row.kind === "line" && row.line.text?.startsWith("diff --git"))).toBe(false);
    const [first, second, del43, del44, add43] = lines(rows);
    expect(first).toEqual({ type: "context", oldLine: 41, newLine: 41, text: "pub fn network_rules(&self) -> Vec<Rule> {" });
    expect(second).toMatchObject({ type: "context", oldLine: 42, newLine: 42 });
    expect(del43).toEqual({ type: "del", oldLine: 43, text: "    if self.packaged {" });
    expect(del44).toMatchObject({ type: "del", oldLine: 44 });
    expect(add43).toEqual({ type: "add", newLine: 43, text: "    if self.packaged && !self.staging {" });
    // After the five additions the contexts are old 45 / new 48, as the board draws.
    expect(lines(rows).find((line) => line.type === "context" && line.oldLine === 45)).toMatchObject({ newLine: 48 });
    expect(lines(rows).find((line) => line.type === "add" && line.newLine === 50)).toBeDefined();
  });

  test("a new file starts at line 1 and a `\\ No newline` marker is a note, not a line", () => {
    const parsed = parsePatch("diff --git a/x b/x\nnew file mode 100644\n--- /dev/null\n+++ b/x\n@@ -0,0 +1,2 @@\n+a\n+b\n\\ No newline at end of file\n");
    expect(lines(parsed.rows).map((line) => [line.type, line.newLine])).toEqual([["add", 1], ["add", 2]]);
    expect(parsed.rows.at(-1)).toMatchObject({ kind: "note", text: "No newline at end of file" });
  });

  test("text is kept as it is: markup, links and tabs are never interpreted, CRLF loses its CR", () => {
    const parsed = parsePatch("@@ -1 +1,3 @@\n context\r\n+<img src=\"https://evil.example/x.png\">\n+[a](javascript:alert(1))\t\n");
    expect(lines(parsed.rows).map((line) => line.text)).toEqual(["context", "<img src=\"https://evil.example/x.png\">", "[a](javascript:alert(1))\t"]);
  });

  test("a blank context line whose space was stripped is still a context line", () => {
    const parsed = parsePatch("@@ -1,3 +1,3 @@\n a\n\n-b\n+c\n");
    expect(lines(parsed.rows).map((line) => [line.type, line.oldLine, line.newLine])).toEqual([
      ["context", 1, 1], ["context", 2, 2], ["del", 3, undefined], ["add", undefined, 3],
    ]);
  });

  test("a patch with no hunk has no rows; a patch of more than MAX_DIFF_ROWS rows is cut and says so", () => {
    expect(parsePatch("diff --git a/x b/y\nrename from x\nrename to y\n").rows).toEqual([]);
    const big = parsePatch(bigDiff().patch!);
    expect(big.capped).toBe(false);
    expect(big.rows.length).toBeLessThanOrEqual(MAX_DIFF_ROWS);
    const many = parsePatch(patchOf("a.ts", [`@@ -0,0 +1,${MAX_DIFF_ROWS + 50} @@\n${Array.from({ length: MAX_DIFF_ROWS + 50 }, (_, i) => `+${i}`).join("\n")}`]));
    expect(many.capped).toBe(true);
    expect(many.rows).toHaveLength(MAX_DIFF_ROWS);
  });
});

describe("splitRows", () => {
  test("context sits on both sides; a run of deletions pairs by position with the additions after it", () => {
    const rows = splitRows(parsePatch("@@ -1,4 +1,5 @@\n a\n-b\n-c\n+B\n+C\n+D\n d\n").rows);
    const pairs = rows.flatMap((row) => (row.kind === "pair" ? [[row.old?.text ?? null, row.new?.text ?? null]] : []));
    expect(pairs).toEqual([["a", "a"], ["b", "B"], ["c", "C"], [null, "D"], ["d", "d"]]);
    expect(rows[0]).toMatchObject({ kind: "hunk" });
  });

  test("a deletion with no addition leaves the other side empty, and hunks stay between their pairs", () => {
    const rows = splitRows(parsePatch("@@ -1,2 +1 @@\n-x\n y\n@@ -9,1 +8,2 @@\n z\n+w\n").rows);
    expect(rows.map((row) => row.kind)).toEqual(["hunk", "pair", "pair", "hunk", "pair", "pair"]);
    expect(rows[1]).toMatchObject({ old: { text: "x" }, new: undefined });
    expect(new Set(rows.map((row) => row.key)).size).toBe(rows.length);
  });

  test("every added or deleted line of the patch shows once, on its own side", () => {
    const parsed = parsePatch(NETWORK_GRANT);
    const rows = splitRows(parsed.rows);
    const added = rows.flatMap((row) => (row.kind === "pair" && row.new?.type === "add" ? [row.new] : []));
    const removed = rows.flatMap((row) => (row.kind === "pair" && row.old?.type === "del" ? [row.old] : []));
    expect([added.length, removed.length]).toEqual([parsed.additions, parsed.deletions]);
    expect(rows.every((row) => row.kind !== "pair" || row.old?.type !== "add" && row.new?.type !== "del")).toBe(true);
  });
});

describe("highlightRows", () => {
  test("Rust lines of the board get syntax spans that join back to the source text", () => {
    const { rows } = parsePatch(NETWORK_GRANT);
    highlightRows("daemon/src/network_grant.rs", rows);
    const first = lines(rows)[0]!;
    expect(first.spans?.map((span) => span.text).join("")).toBe(first.text!);
    expect(first.spans?.some((span) => span.color !== undefined)).toBe(true);
    for (const line of lines(rows)) if (line.spans) expect(line.spans.map((span) => span.text).join("")).toBe(line.text!);
  });

  test("an unknown language and a patch over the line budget stay plain", () => {
    const plain = parsePatch(NETWORK_GRANT).rows;
    highlightRows("notes.txt", plain);
    expect(lines(plain).every((line) => line.spans === undefined)).toBe(true);
    const long = parsePatch(patchOf("a.ts", [`@@ -0,0 +1,${HIGHLIGHT_LINE_LIMIT + 1} @@\n${Array.from({ length: HIGHLIGHT_LINE_LIMIT + 1 }, (_, i) => `+const a${i} = ${i};`).join("\n")}`])).rows;
    highlightRows("a.ts", long);
    expect(lines(long).every((line) => line.spans === undefined)).toBe(true);
  });

  test("a deletion keeps the old side's spans and a context line the new side's", () => {
    const { rows } = parsePatch("@@ -1,2 +1,2 @@\n const a = 1;\n-const b = 2;\n+const b = 3;\n");
    highlightRows("a.ts", rows);
    const [context, del, add] = lines(rows);
    expect(context!.spans?.map((span) => span.text).join("")).toBe("const a = 1;");
    expect(del!.spans?.map((span) => span.text).join("")).toBe("const b = 2;");
    expect(add!.spans?.map((span) => span.text).join("")).toBe("const b = 3;");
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
