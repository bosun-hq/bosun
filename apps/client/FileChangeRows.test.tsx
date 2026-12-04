// File-change rows in the thread: icon, file name, +added −removed, folded into "修改了 N 个文件",
// each opening the diff or the file. Headless: `nsh test FileChangeRows.test.tsx`.
import { expect, open, test } from "nsh/test";

const start = async () => {
  const app = await open("./testing/FileChangeRowsApp.tsx", { platform: "macos", width: 1440, height: 900, clock: {} });
  await app.waitFor("id:file-row:fc_add:0");
  return app;
};

test("a new file reads 新建 with its name and +added −removed, never the raw record kind", async () => {
  const app = await start();
  const text = app.texts().join("\n");
  expect(text).toContain("新建 test_sign.py");
  expect(text).toContain("+2");
  expect(text).toContain("−0");
  for (const raw of ["file change", "file_change", "patch", "› file"]) expect(text).not.toContain(raw);
  // The row names the file, not the directory it is in.
  expect(app.shows("id:file-row:fc_add:0 >> text:新建 test_sign.py")).toBe(true);
});

test("consecutive changes are one collapsed line that opens to the rows", async () => {
  const app = await start();
  await app.waitFor("id:file-group:fc_sign");
  expect(app.texts().join("\n")).toContain("修改了 3 个文件");
  expect(app.shows("id:file-group:fc_sign >> text:+3")).toBe(false);
  expect(app.shows("id:file-group:fc_sign >> text:−2")).toBe(false);
  expect(app.shows("id:file-row:fc_sign:0")).toBe(false);
  expect(app.shows("id:file-row:fc_doc:0")).toBe(false);
  await app.press("id:file-group:fc_sign");
  await app.waitFor("id:file-row:fc_doc:0");
  const text = app.texts().join("\n");
  for (const name of ["sign.py", "README.md", "callbacks.md"]) expect(text).toContain(name);
  expect(text).toContain("+2");
  expect(text).toContain("−1");
  await app.press("id:file-group:fc_sign");
  expect(app.shows("id:file-row:fc_doc:0")).toBe(false);
});

test("在差异面板中查看 opens the diff at that file beside the thread", async () => {
  const app = await start();
  await app.press("id:file-open:fc_add:0");
  await app.waitFor("id:diff-review");
  expect(app.texts().join("\n")).toContain("tests/test_sign.py");
  expect(app.shows("id:files-panel")).toBe(false);
  // Another row replaces the diff with its own file.
  await app.press("id:file-group:fc_sign");
  await app.press("id:file-open:fc_doc:0");
  await app.waitFor("id:diff-review >> text:docs/callbacks.md");
  expect(app.shows("id:diff-review >> text:tests/test_sign.py")).toBe(false);
});

test("a file is a collapsed card whose diff is mounted only when the row opens", async () => {
  const app = await start();
  expect(app.shows("id:file-diff:fc_add:0")).toBe(false);
  await app.press("id:file-row:fc_add:0");
  await app.waitFor("id:file-diff:fc_add:0");
  // The rows scroll in a box that takes the keyboard's focus; the card has its own header, so the block has none.
  expect(app.shows("id:file-diff:fc_add:0:scroll")).toBe(true);
  expect(app.shows("id:file-diff:fc_add:0 >> text:def test_signature():")).toBe(true);
  expect(app.shows("id:diff-review")).toBe(false);
  await app.press("id:file-row:fc_add:0");
  expect(app.shows("id:file-diff:fc_add:0")).toBe(false);
});

test("复制 diff puts the unified diff of that file on the clipboard", async () => {
  const app = await start();
  await app.press("id:file-group:fc_sign");
  await app.press("id:file-copy:fc_sign:0");
  await app.waitFor("id:file-copy:fc_sign:0 >> text:已复制");
  expect(app.clipboard()).toBe(
    "--- a/src/pay_core/sign.py\n+++ b/src/pay_core/sign.py\n@@ -1,2 +1,3 @@\n-raw = json.dumps(body)\n+raw = request.get_data()\n+if raw is None: raise BadRequest()\n keep\n");
});

test("a diff the signed record says was cut off is named, has no counts, no copy and nothing to open in place", async () => {
  const app = await start();
  await app.press("id:file-group:fc_sign");
  expect(app.shows("id:file-cut:fc_readme:0")).toBe(true);
  expect(app.texts()).toContain("diff 已截断");
  expect(app.shows("id:file-copy:fc_readme:0")).toBe(false);
  expect(app.shows("id:file-open:fc_readme:0")).toBe(false);
  expect(app.shows("id:file-row:fc_readme:0 >> text:/^[+−]\\d/")).toBe(false);
});

test("a turn that changed several files ends with a rollup of totals and one row per file", async () => {
  const app = await start();
  await app.waitFor("id:rollup:rollup:fc_add");
  const rollup = (text: string) => app.shows(`id:rollup:rollup:fc_add >> text:${text}`);
  expect(rollup("4 个文件已修改")).toBe(true);
  // Added 2 + 2 + 1 and removed 0 + 1 + 1; the cut-off README adds no counts and says the totals are partial.
  expect(rollup("+5")).toBe(true);
  expect(rollup("−2")).toBe(true);
  expect(app.shows("id:rollup-partial:rollup:fc_add")).toBe(true);
  expect(app.shows("id:rollup-file:rollup:fc_add:src/pay_core/sign.py")).toBe(true);
  // A file opens to its edit's card, which opens to the diff.
  await app.press("id:rollup-file:rollup:fc_add:src/pay_core/sign.py");
  await app.waitFor("id:file-row:fc_sign:0");
  expect(app.shows("id:file-diff:fc_sign:0")).toBe(false);
  await app.press("id:file-row:fc_sign:0");
  await app.waitFor("id:file-diff:fc_sign:0");
});

test("a change with no diff to show opens the files panel at its file", async () => {
  const app = await start();
  await app.press("id:file-group:fc_sign");
  await app.press("id:file-row:fc_readme:0");
  await app.waitFor("id:files-panel");
  await app.waitFor("id:file-preview-title");
  await app.waitFor("id:file-preview");
  // The README's own text is on screen, which the file tree alone does not show.
  expect(app.texts().join("\n")).toContain("Payments");
  expect(app.shows("id:diff-review")).toBe(false);
});

test("the files tab badges the files this thread changed: M modified, A new, nothing on the others", async () => {
  const app = await start();
  await app.press("id:file-group:fc_sign");
  await app.press("id:file-row:fc_readme:0");
  await app.waitFor("id:files-panel");
  await app.waitFor("id:files-panel >> id:file-node:src");
  // The default chrome is the board's: folder and file rows, no search field and no 文件名 / 内容 switch.
  expect(app.shows("id:file-search")).toBe(false);
  expect(app.shows("id:file-search-names")).toBe(false);
  expect(app.shows("id:file-search-contents")).toBe(false);
  expect(app.shows("id:file-status:M:README.md")).toBe(true);
  // A folder carries no badge; its files do, once it is open.
  expect(app.shows("id:file-status:M:src")).toBe(false);
  for (const folder of ["src", "src/pay_core", "tests", "docs"]) await app.press(`id:file-node:${folder}`);
  expect(app.shows("id:file-status:M:src/pay_core/sign.py")).toBe(true);
  expect(app.shows("id:file-status:M:docs/callbacks.md")).toBe(true);
  expect(app.shows("id:file-status:A:tests/test_sign.py")).toBe(true);
  expect(app.shows("id:file-status:M:tests/test_sign.py")).toBe(false);
  // Only what the thread's records name is badged.
  expect(app.shows("id:file-status:M:docs/callback-checklist.pdf")).toBe(false);
  expect(app.shows("id:file-status:A:docs/callback-checklist.pdf")).toBe(false);
});
