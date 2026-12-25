import { expect, test } from "bun:test";
import { locateDiffNote, withDiffNotes, type DiffNote } from "./diff-notes.ts";
import { parseUnifiedDiffText } from "./diff-parser.ts";

const { lines } = parseUnifiedDiffText("@@ -10,3 +10,4 @@\n keep\n-old\n+new\n+more\n }\n@@ -40,1 +41,2 @@\n }\n+tail\n");
const diff = { path: "src/a.ts", kind: "update" as const, added: 3, removed: 1, lines };
const note = (from: number, to: number, text = "改短一点"): DiffNote =>
  ({ id: "n", path: "src/a.ts", at: from, lines: lines.slice(from, to), text });

test("a note becomes text with its file, line numbers, lines and words", () => {
  expect(withDiffNotes(" 看一下 ", [note(1, 5)])).toBe(
    "看一下\n\n批注 `src/a.ts` 第 10–12 行\n\n```diff\n keep\n-old\n+new\n+more\n```\n\n改短一点",
  );
  expect(withDiffNotes("", [note(2, 3)])).toStartWith("批注 `src/a.ts` 旧文件第 11 行\n\n```diff\n-old\n```");
  expect(withDiffNotes("只有文字", [])).toBe("只有文字");
});

test("quoted code cannot end its block, and a long one is cut", () => {
  const fenced = { ...note(3, 4), lines: [{ type: "add" as const, newLine: 1, text: "```ts" }] };
  expect(withDiffNotes("", [fenced])).toContain("````diff\n+```ts\n````");
  const long = { ...note(3, 4), lines: Array.from({ length: 70 }, (_, i) => ({ type: "add" as const, newLine: i + 1, text: `${i}` })) };
  const text = withDiffNotes("", [long]);
  expect(text).toContain("第 1–70 行");
  expect(text).toContain("（还有 10 行没有引用）");
});

test("a note is found again in another diff that shows its lines", () => {
  const written = note(3, 5);
  expect(locateDiffNote(diff, written)).toBe(3);
  expect(locateDiffNote({ ...diff, lines: lines.slice(2) }, written)).toBe(1);
  expect(locateDiffNote({ ...diff, lines: lines.slice(4) }, written)).toBe(-1);
  expect(locateDiffNote({ ...diff, path: "src/b.ts" }, written)).toBe(-1);
});

test("without line numbers, equal code elsewhere is not taken for the same place", () => {
  const bare = parseUnifiedDiffText("@@\n }\n+a\n }\n").lines;
  const written: DiffNote = { id: "n", path: "src/a.ts", at: 3, lines: bare.slice(3, 4), text: "x" };
  expect(locateDiffNote({ ...diff, lines: bare }, written)).toBe(3);
  expect(locateDiffNote({ ...diff, lines: bare.slice(0, 3) }, written)).toBe(-1);
  expect(withDiffNotes("", [written])).toStartWith("批注 `src/a.ts`\n\n");
});
