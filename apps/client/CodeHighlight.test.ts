// The syntax colours of code blocks in messages (src/ui/code-highlight.ts, #578): which tags colour,
// the labels, and the streaming rules (finished lines are never tokenised again, the unterminated
// last line stays plain, a finished block is remembered, at most 50 KB is coloured).
//   nsh test CodeHighlight.test.ts
import { expect, test } from "nsh/test";
import { codeLanguageLabel, countLines, highlightCode, highlightStats, MAX_HIGHLIGHT_CHARS, MAX_OPEN_CHARS, resetHighlightMemory, resolveLanguage, takeLines, type CodeRun } from "./src/ui/code-highlight";

const text = (runs: CodeRun[]) => runs.map((run) => run.text).join("");
/** The kind of the character where `word` first starts in the runs' text (its last start with `last`). */
const kindAt = (runs: CodeRun[], word: string, last = false) => {
  const source = text(runs);
  let offset = last ? source.lastIndexOf(word) : source.indexOf(word);
  expect(offset).toBeGreaterThanOrEqual(0);
  for (const run of runs) {
    if (offset < run.text.length) return run.kind;
    offset -= run.text.length;
  }
};
const passes = () => ({ ...highlightStats });

const LINES = [
  "import { verify } from \"./sign\";",
  "const limit = 42; // seconds",
  "export function check(body: string): boolean {",
  "  return verify(body) && body.length < limit;",
  "}",
];
const SOURCE = LINES.join("\n") + "\n";

test("fence tags resolve to a grammar, and labels read as people write them", () => {
  for (const tag of ["ts", "tsx", "typescript", "py", "sh", "bash", "yml", "json", "html", "c++", "toml", "diff"]) expect(resolveLanguage(tag)).toBeDefined();
  for (const tag of ["", undefined, "text", "mermaid", "unknown-lang"]) expect(resolveLanguage(tag)).toBeUndefined();
  expect(codeLanguageLabel("ts")).toBe("TypeScript");
  expect(codeLanguageLabel("PY")).toBe("Python");
  expect(codeLanguageLabel("sh")).toBe("Shell");
  expect(codeLanguageLabel("c++")).toBe("C++");
  expect(codeLanguageLabel("mermaid")).toBe("mermaid");
});

test("known languages are coloured by kind and the runs are exactly the source", () => {
  const runs = highlightCode(SOURCE, "ts");
  expect(text(runs)).toBe(SOURCE);
  expect(kindAt(runs, "import")).toBe("keyword");
  expect(kindAt(runs, "\"./sign\"")).toBe("string");
  expect(kindAt(runs, "42")).toBe("number");
  expect(kindAt(runs, "// seconds")).toBe("comment");
  // An unknown language, and an empty block, are plain.
  expect(highlightCode(SOURCE, "mermaid")).toEqual([{ text: SOURCE }]);
  expect(highlightCode("", "ts")).toEqual([]);
  // A diff colours its added and removed lines with the diff tokens.
  const patch = highlightCode("@@ -1 +1 @@\n-old\n+new\n", "diff");
  expect(kindAt(patch, "+new")).toBe("add");
  expect(kindAt(patch, "-old")).toBe("del");
});

test("a block still being written leaves its unterminated last line plain", () => {
  const live = highlightCode(SOURCE + "const next = tru", "ts", { live: true });
  expect(text(live)).toBe(SOURCE + "const next = tru");
  const last = live[live.length - 1]!;
  expect(last.kind).toBeUndefined();
  expect(last.text.endsWith("const next = tru")).toBe(true);
  expect(kindAt(live, "import")).toBe("keyword");
  // Once the line ends it is coloured.
  const done = highlightCode(SOURCE + "const next = true;\n", "ts", { live: true });
  expect(kindAt(done, "const", true)).toBe("keyword");
});

test("a streamed block tokenises each finished line once, not the whole text again for every chunk", () => {
  const big = Array.from({ length: 300 }, (_, i) => `const value${i} = compute(${i}, "text ${i}"); // note ${i}`).join("\n") + "\n";
  const before = passes();
  let seen = "";
  const key = "test-block-incremental";
  for (let at = 0; at < big.length; at += 37) {
    seen = big.slice(0, at + 37);
    const runs = highlightCode(seen, "ts", { live: true, key });
    expect(text(runs)).toBe(seen);
  }
  const live = passes();
  // The stream's own work is about the size of the text, not (text × chunks) / 2.
  expect(live.passChars - before.passChars).toBeLessThan(big.length * 1.2);
  // Ending the stream tokenises the whole block once more, in one pass (what stays on screen is the whole
  // text's colouring, not the preview's).
  const final = highlightCode(big, "ts", { key });
  expect(text(final)).toBe(big);
  expect(kindAt(final, "const", true)).toBe("keyword");
  expect(passes().passes - live.passes).toBe(1);
  expect(passes().passChars - live.passChars).toBe(big.length);
});

/** Streams `code` in chunks as a live block, then ends the stream; returns the final runs. */
function streamed(code: string, tag: string, key: string, size = 41): CodeRun[] {
  for (let at = size; at < code.length; at += size) highlightCode(code.slice(0, at), tag, { live: true, key });
  return highlightCode(code, tag, { key });
}

test("what stays after the stream ends is the whole text's colouring, for grammars whose state is not in a span", () => {
  const yaml = "name: ci\njobs:\n  test:\n    steps:\n      - run: |\n          echo one\n          note: two\n      - run: bun test\n";
  const html = "<div>\n<script>\n  const a = 1; // js\n  if (a) { run(\"x\"); }\n</script>\n<p class=\"x\">text</p>\n</div>\n";
  for (const [code, tag] of [[yaml, "yaml"], [html, "html"]] as const) {
    const live = highlightCode(code, tag, { live: true, key: `ctx-${tag}` });
    expect(text(live)).toBe(code.slice(0, code.lastIndexOf("\n") + 1));
    const final = streamed(code, tag, `ctx2-${tag}`);
    resetHighlightMemory();
    const whole = highlightCode(code, tag);
    expect(final).toEqual(whole);
  }
  // The script body is coloured as JavaScript only by the whole pass; it is the one that stays.
  resetHighlightMemory();
  expect(kindAt(highlightCode(html, "html"), "const", false)).toBe("keyword");
});

test("a live block never commits text of a grammar whose state it cannot read", () => {
  const key = "ctx-commit";
  const code = "a: 1\nb: 2\nc: 3\n";
  const before = passes();
  highlightCode(code.slice(0, 5), "yaml", { live: true, key });
  highlightCode(code.slice(0, 10), "yaml", { live: true, key });
  highlightCode(code, "yaml", { live: true, key });
  // Each call reads all the finished lines again (nothing was committed), none is skipped.
  expect(passes().passChars - before.passChars).toBe(5 + 10 + code.length);
});

test("an open template literal or docstring costs bounded work while it streams", () => {
  for (const [open, tag] of [["const sql = `\n", "ts"], ["def f():\n    \"\"\"\n", "py"]] as const) {
    const key = `open-${tag}`;
    let code = open;
    const before = passes();
    for (let i = 0; code.length < 30_000; i++) {
      code += `select column_${i}, other_${i} from table_${i} where x = ${i}\n`;
      highlightCode(code, tag, { live: true, key });
    }
    const work = passes().passChars - before.passChars;
    // The open tail is read again only while it is under MAX_OPEN_CHARS: far less than text × chunks.
    expect(work).toBeLessThan(MAX_OPEN_CHARS * 40);
    // Past the bound the open lines are one plain run until the construct closes.
    const runs = highlightCode(code, tag, { live: true, key });
    expect(text(runs)).toBe(code.slice(0, code.lastIndexOf("\n") + 1));
    expect(runs[runs.length - 1]!.kind).toBeUndefined();
    // The stream ends: the whole block is read once and the unclosed literal is a string.
    const final = highlightCode(code, tag, { key });
    expect(text(final)).toBe(code);
  }
});

test("a line over 1000 characters is plain on its own; the lines around it are coloured, live or not", () => {
  const wide = `const x = "${"a".repeat(1_200)}";\n`;
  const code = "const before = 1;\n" + wide + "const after = 2;\n";
  const key = "wide-line";
  const live = highlightCode(code + "const next", "ts", { live: true, key });
  expect(kindAt(live, "const", false)).toBe("keyword");
  expect(kindAt(live, "const after")).toBe("keyword");
  expect(kindAt(live, "aaaa")).toBeUndefined();
  const next = highlightCode(code + "const more = 3;\n", "ts", { live: true, key });
  expect(kindAt(next, "const more")).toBe("keyword");
  const final = highlightCode(code, "ts", { key });
  expect(kindAt(final, "const", true)).toBe("keyword");
  expect(kindAt(final, "aaaa")).toBeUndefined();
});

test("a multi-line comment still open is not committed; its lines are read again until it closes", () => {
  const key = "test-block-comment";
  const open = "const a = 1;\n/* one\ntwo\n";
  const runs = highlightCode(open, "ts", { live: true, key });
  expect(text(runs)).toBe(open);
  expect(kindAt(runs, "two")).toBe("comment");
  const more = highlightCode(open + "three */\nconst b = 2;\n", "ts", { live: true, key });
  expect(kindAt(more, "two")).toBe("comment");
  expect(kindAt(more, "three")).toBe("comment");
  expect(kindAt(more, "const b")).toBe("keyword");
  expect(text(more)).toBe(open + "three */\nconst b = 2;\n");
});

test("a finished block is remembered by language and text", () => {
  const code = "def f(x):\n    return x * 2  # twice\n";
  const first = highlightCode(code, "py");
  const before = passes();
  const again = highlightCode(code, "py");
  expect(passes().passes).toBe(before.passes);
  expect(again).toEqual(first);
  // The cache hands out its own array each time: changing one does not change the next.
  again.pop();
  expect(highlightCode(code, "py")).toEqual(first);
});

test("only the first 50 KB of a long block is coloured, and the rest is plain", () => {
  const line = "const answer = compute(1, 2, 3); // a comment that makes the line a little longer\n";
  let big = "";
  while (big.length < MAX_HIGHLIGHT_CHARS * 1.5) big += line;
  const before = passes();
  const runs = highlightCode(big, "ts");
  expect(text(runs)).toBe(big);
  expect(passes().passChars - before.passChars).toBeLessThanOrEqual(MAX_HIGHLIGHT_CHARS);
  const tail = runs[runs.length - 1]!;
  expect(tail.kind).toBeUndefined();
  expect(tail.text.length).toBeGreaterThan(MAX_HIGHLIGHT_CHARS * 0.4);
  expect(runs[0]!.kind).toBe("keyword");
  // A line over 1000 characters keeps its segment plain instead of being tokenised.
  const wide = highlightCode(`const x = "${"a".repeat(1_200)}";\n`, "ts");
  expect(wide.every((run) => run.kind === undefined)).toBe(true);
});

test("the first lines of coloured runs, cut across runs, and the line count", () => {
  const code = "const a = 1; // x\n/* b\nc */\nlet d = 2;\nlast";
  const runs = highlightCode(code, "ts");
  expect(countLines(code)).toBe(5);
  expect(countLines("one")).toBe(1);
  expect(countLines("")).toBe(1);
  for (const [n, expected] of [[1, "const a = 1; // x"], [2, "const a = 1; // x\n/* b"], [3, "const a = 1; // x\n/* b\nc */"], [5, code], [9, code]] as const) {
    expect(text(takeLines(runs, n))).toBe(expected);
  }
  // The cut keeps each run's colour: the comment that spans lines 2 and 3 is still a comment when cut at line 2.
  expect(kindAt(takeLines(runs, 2), "/* b")).toBe("comment");
  expect(takeLines([], 3)).toEqual([]);
});

test("CRLF text counts and cuts by lines too, without the cut line's carriage return", () => {
  const code = "const a = 1;\r\nconst b = 2;\r\nconst c = 3;";
  expect(countLines(code)).toBe(3);
  expect(countLines("one\r\ntwo\r\n")).toBe(3);
  const runs = highlightCode(code, "ts");
  expect(text(runs)).toBe(code);
  expect(text(takeLines(runs, 1))).toBe("const a = 1;");
  expect(text(takeLines(runs, 2))).toBe("const a = 1;\r\nconst b = 2;");
  expect(text(takeLines(runs, 3))).toBe(code);
  // The `\r` alone in a run of its own (a comment ended by it) is cut too.
  const alone = takeLines([{ text: "x" }, { text: "\r\ny", kind: "comment" }], 1);
  expect(text(alone)).toBe("x");
});
