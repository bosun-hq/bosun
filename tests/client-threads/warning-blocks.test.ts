// How one runtime warning reads in the opened 配置警告 group (data/warning-blocks.ts): title, description, backtick spans, keys per
// file, the writer's home as ~, and a copy that gives the original text. Texts are test fixtures, not real warnings.
import { expect, test } from "bun:test";
import { blockLines, foldHeight, parseWarning, pieces, rawFor, reading, selectionAfter, tildeHome, type Span } from "../../apps/client/src/data/warning-blocks";

const text = (spans: readonly Span[]) => spans.map(span => span.text).join("");
const mono = (spans: readonly Span[]) => spans.filter(span => span.mono).map(span => span.text);

test("the first sentence is the title and the rest is the description; the count is a chip", () => {
  const block = parseWarning("Codex is ignoring 2 unrecognized configuration settings. Check for typos or deprecated settings.", 2);
  expect(text(block.title)).toBe("Codex is ignoring 2 unrecognized configuration settings.");
  expect(text(block.description)).toBe("Check for typos or deprecated settings.");
  expect(block.chip).toBe("2 次");
  expect(block.files).toEqual([]);
  expect(parseWarning("One sentence only", 1).chip).toBeNull();
  expect(parseWarning("One sentence only", 1).description).toEqual([]);
});

test("a path or a version number is not the end of a sentence; a line break and 。 are", () => {
  expect(text(parseWarning("Cannot read /Users/a/.codex/config.toml. Falling back.").title)).toBe("Cannot read /Users/a/.codex/config.toml.");
  expect(text(parseWarning("Needs v1.2.3 or newer. Update it.").title)).toBe("Needs v1.2.3 or newer.");
  expect(text(parseWarning("first line\nsecond line").title)).toBe("first line");
  expect(text(parseWarning("第一句。第二句。").description)).toBe("第二句。");
  // A dot inside parentheses or a code span does not end it.
  expect(text(parseWarning("Bad value (see docs. Section 2) here. Next.").title)).toBe("Bad value (see docs. Section 2) here.");
  expect(text(parseWarning("Set `a. b` first. Next.").title)).toBe("Set a. b first.");
});

test("backtick spans are inline code without their backticks; nothing else is parsed", () => {
  const block = parseWarning("Set `suppress_unstable_features_warning = true` in config. See [docs](https://example.com) and **bold**.");
  expect(mono(block.title)).toEqual(["suppress_unstable_features_warning = true"]);
  expect(text(block.title)).toBe("Set suppress_unstable_features_warning = true in config.");
  // Links, emphasis and the like stay the characters they are.
  expect(text(block.description)).toBe("See [docs](https://example.com) and **bold**.");
  expect(mono(block.description)).toEqual([]);
});

test("backtick edge cases: unbalanced, empty, nested and double", () => {
  // Unbalanced: the backtick is a character.
  expect(text(parseWarning("Key `broken is ignored.").title)).toBe("Key `broken is ignored.");
  expect(mono(parseWarning("Key `broken is ignored.").title)).toEqual([]);
  // Empty or blank: the characters.
  expect(text(parseWarning("Empty `` span and `  ` blank.").title)).toBe("Empty `` span and `  ` blank.");
  // A double-backtick span holds a single backtick.
  const double = parseWarning("Value ``a`b`` is bad.");
  expect(mono(double.title)).toEqual(["a`b"]);
  expect(text(double.title)).toBe("Value a`b is bad.");
  // Pairs close left to right; a run of another length does not close one.
  expect(mono(parseWarning("`one` and `two` and `three`").title)).toEqual(["one", "two", "three"]);
  expect(mono(parseWarning("`a ``b`` c`").title)).toEqual(["a ``b`` c"]);
  expect(mono(parseWarning("`a `b` c`").title)).toEqual(["a ", " c"]);
  // Odd count: the last one is unpaired.
  expect(mono(parseWarning("`a` and `b` and `c").title)).toEqual(["a", "b"]);
});

test("keys per file: the file once, each key once, the first line as the title", () => {
  const block = parseWarning("Codex is ignoring 2 unrecognized settings. Check for typos. " +
    "user (/Users/someone/.codex/config.toml): `features.a` is ignored. " +
    "user (/Users/someone/.codex/config.toml): `features.b` is ignored. " +
    "user (/Users/someone/.codex/config.toml): `features.a` is ignored.", 1);
  expect(text(block.title)).toBe("Codex is ignoring 2 unrecognized settings.");
  expect(text(block.description)).toBe("Check for typos.");
  expect(block.files).toHaveLength(1);
  expect(block.files[0]!.scope.text).toBe("user");
  expect(block.files[0]!.file.text).toBe("/Users/someone/.codex/config.toml");
  // Each key once, in mono, with what the runtime wrote after it ("is ignored.").
  expect(block.files[0]!.keys.map(text)).toEqual(["features.a is ignored.", "features.b is ignored."]);
  expect(block.files[0]!.keys.map(mono)).toEqual([["features.a"], ["features.b"]]);
  expect(block.filesFirst).toBe(false);
  expect(blockLines(block).map(line => line.kind)).toEqual(["title", "text", "key", "key", "file"]);
  expect(text(blockLines(block).at(-1)!.spans)).toBe("user · /Users/someone/.codex/config.toml");
});

test("keys of two files: a group each, in the order they came", () => {
  const block = parseWarning("Ignoring settings. user (/a/one.toml): `x` is ignored. project (/b/two.toml): `y`, `z` is ignored.");
  expect(block.files.map(f => [f.scope.text, f.file.text, f.keys.map(mono).flat()])).toEqual([["user", "/a/one.toml", ["x"]], ["project", "/b/two.toml", ["y", "z"]]]);
});

test("a warning that is only such a line: the key and its tail are the title, scope and file the line under it, nothing shown twice", () => {
  const block = parseWarning("user (/Users/someone/.codex/config.toml): `key` is ignored.", 2);
  expect(text(block.title)).toBe("key is ignored.");
  expect(mono(block.title)).toEqual(["key"]);
  expect(block.description).toEqual([]);
  expect(block.files).toHaveLength(1);
  expect(block.files[0]!.keys).toEqual([]);
  expect(block.filesFirst).toBe(true);
  expect(block.chip).toBe("2 次");
  expect(blockLines(block).map(line => text(line.spans))).toEqual(["key is ignored.", "user · /Users/someone/.codex/config.toml"]);
});

test("a file under two scopes is two groups; the scope stays on the file line", () => {
  const block = parseWarning("Ignoring. user (/a.toml): `x` is ignored. project (/a.toml): `x` is ignored. user (/a.toml): `y` is ignored.");
  expect(block.files.map(f => [f.scope.text, f.file.text, f.keys.map(text)])).toEqual([
    ["user", "/a.toml", ["x is ignored.", "y is ignored."]],
    ["project", "/a.toml", ["x is ignored."]],
  ]);
  expect(blockLines(block).filter(line => line.kind === "file").map(line => text(line.spans))).toEqual(["user · /a.toml", "project · /a.toml"]);
});

test("the tail the runtime wrote after the keys is kept, on each key; two tails are not folded", () => {
  const block = parseWarning("Ignoring. user (/a.toml): `x` is ignored.");
  expect(text(block.title)).toBe("Ignoring.");
  expect(block.files[0]!.keys.map(text)).toEqual(["x is ignored."]);
  expect(reading(block)).toContain("x is ignored.");
});

test("a text that begins with such a line: the file under the title, the sentences that follow after it", () => {
  const block = parseWarning("user (/a.toml): `x` is ignored. Remove it or rename it.");
  expect(text(block.title)).toBe("x is ignored.");
  expect(text(block.description)).toBe("Remove it or rename it.");
  expect(block.filesFirst).toBe(true);
  expect(blockLines(block).map(line => line.kind)).toEqual(["title", "file", "text"]);
});

test("lines that close differently are not folded into keys (nothing would be lost silently)", () => {
  const block = parseWarning("Settings. user (/a.toml): `x` is ignored. user (/a.toml): `y` is deprecated.");
  expect(block.files).toEqual([]);
  expect(text(block.description)).toBe("user (/a.toml): x is ignored. user (/a.toml): y is deprecated.");
});

test("text that does not match the shape is a title and a description, whole", () => {
  for (const raw of [
    "scope (not a path): `k` is ignored.",
    "Something (/a/b.toml): no keys here.",
    "user (/a.toml): `k` is ignored because of a very long reason that goes on and on and on past the usual tail length.",
    "plain words without any structure at all",
  ]) {
    const block = parseWarning(raw);
    expect(block.files).toEqual([]);
    expect(`${text(block.title)} ${text(block.description)}`.trim().replace(/\s+/g, " ")).toBe(raw.replace(/`/g, ""));
  }
});

test("empty and huge text", () => {
  const empty = parseWarning("");
  expect(empty).toMatchObject({ raw: "", title: [], description: [], files: [], chip: null });
  expect(reading(empty)).toBe("");
  expect(parseWarning("   \n  ").title).toEqual([]);
  // Linear in the text: a long run of unmatched and mismatched backticks, sentences and parentheses.
  const started = performance.now();
  const huge = [`${"`a``".repeat(40_000)}`, "x. ".repeat(60_000), "(".repeat(50_000), "`".repeat(100_000)].join(" ");
  const block = parseWarning(huge, 3, "/Users/someone");
  expect(block.raw).toBe(huge);
  expect(text(block.title).length).toBeGreaterThan(0);
  expect(performance.now() - started).toBeLessThan(2_000);
});

test("the home directory shows as ~ only when the writer reported it, only at the start of a path token", () => {
  const home = "/Users/someone";
  expect(tildeHome("/Users/someone/.codex/config.toml", home)).toBe("~/.codex/config.toml");
  expect(tildeHome("read /Users/someone/.codex and (/Users/someone) and '/Users/someone/x'", home)).toBe("read ~/.codex and (~) and '~/x'");
  expect(tildeHome("in /Users/someone.", home)).toBe("in ~.");
  expect(tildeHome("/Users/someone", `${home}/`)).toBe("~");
  // No reported home: as written. Never a guess from a path's shape.
  expect(tildeHome("/Users/someone/.codex/config.toml", undefined)).toBe("/Users/someone/.codex/config.toml");
  expect(tildeHome("/Users/someone/.codex/config.toml", "")).toBe("/Users/someone/.codex/config.toml");
  expect(tildeHome("/Users/someone/.codex/config.toml", "/")).toBe("/Users/someone/.codex/config.toml");
  expect(tildeHome("/Users/someone/.codex/config.toml", "relative/home")).toBe("/Users/someone/.codex/config.toml");
  // Not at the start of a token, or not the whole directory name.
  expect(tildeHome("/data/Users/someone/x", home)).toBe("/data/Users/someone/x");
  expect(tildeHome("/Users/someone2/x and /Users/someone.bak/y", home)).toBe("/Users/someone2/x and /Users/someone.bak/y");
  expect(tildeHome("path=/Users/someone/x", home)).toBe("path=/Users/someone/x");
  expect(tildeHome("https://host/Users/someone/x", home)).toBe("https://host/Users/someone/x");
  // Another machine's home is left alone.
  expect(tildeHome("/home/other/.codex/config.toml", home)).toBe("/home/other/.codex/config.toml");
});

test("the home is applied to every shown path, titles, code spans and the file line", () => {
  const home = "/Users/someone";
  const block = parseWarning("Cannot read `/Users/someone/a.toml` or /Users/someone/b.toml. user (/Users/someone/.codex/config.toml): `k` is ignored. user (/Users/other/c.toml): `j` is ignored.", 1, home);
  expect(text(block.title)).toBe("Cannot read ~/a.toml or ~/b.toml.");
  expect(block.files.map(f => f.file.text)).toEqual(["~/.codex/config.toml", "/Users/other/c.toml"]);
  expect(block.files.map(f => f.keys.length)).toEqual([1, 1]);
  // Without the writer's home, nothing changes.
  expect(parseWarning("user (/Users/someone/.codex/config.toml): `k` is ignored.").files[0]!.file.text).toBe("/Users/someone/.codex/config.toml");
});

test("a reading says the title, the count and the text", () => {
  const block = parseWarning("Under-development features enabled: chronicle. Set `x = true` in /Users/someone/c.toml.", 2, "/Users/someone");
  expect(reading(block)).toBe("Under-development features enabled: chronicle.，2 次，Set x = true in ~/c.toml.");
});

test("a copy gives the original text: backticks and the writer's own path", () => {
  const raw = "Set `suppress_unstable_features_warning = true` in /Users/someone/.codex/config.toml. Second sentence.";
  const block = parseWarning(raw, 2, "/Users/someone");
  expect(text(block.title)).toBe("Set suppress_unstable_features_warning = true in ~/.codex/config.toml.");
  // The whole title, or a stretch across lines, gives the warning as written.
  expect(rawFor(block, text(block.title))).toBe("Set `suppress_unstable_features_warning = true` in /Users/someone/.codex/config.toml.");
  expect(rawFor(block, `${text(block.title)}\nSecond sentence.`)).toBe(raw);
  // A whole code span carries its backticks; a part of one does not.
  expect(rawFor(block, "suppress_unstable_features_warning = true")).toBe("`suppress_unstable_features_warning = true`");
  expect(rawFor(block, "unstable_features")).toBe("unstable_features");
  expect(rawFor(block, "Set suppress_unstable_features_warning = true in")).toBe("Set `suppress_unstable_features_warning = true` in");
  // A stretch that starts at the shortened ~ takes the home directory the writer wrote.
  expect(rawFor(block, "~/.codex")).toBe("/Users/someone/.codex");
  expect(rawFor(block, "Second sentence.")).toBe("Second sentence.");
  expect(rawFor(block, "")).toBe("");
  expect(rawFor(block, "not in the text")).toBe(raw);
});

test("a copy of the keys-per-file lines gives each key and the file as the runtime wrote them", () => {
  const raw = "Ignoring. user (/Users/someone/c.toml): `a.b` is ignored. user (/Users/someone/c.toml): `c.d` is ignored.";
  const block = parseWarning(raw, 1, "/Users/someone");
  expect(rawFor(block, "a.b")).toBe("`a.b`");
  // The whole file line is the stretch of the original from the scope to the end of the path.
  expect(rawFor(block, "user · ~/c.toml")).toBe("user (/Users/someone/c.toml");
  expect(rawFor(block, "~/c.toml")).toBe("/Users/someone/c.toml");
});

test("pieces: plain runs and code spans cover the text exactly, in order", () => {
  const raw = "a `b` c ``d`e`` f `g";
  const out = pieces(raw);
  expect(out.map(piece => raw.slice(piece.from, piece.to)).join("")).toBe(raw);
  expect(out.filter(piece => piece.code).map(piece => raw.slice(piece.cFrom, piece.cTo))).toEqual(["b", "d`e"]);
});

test("a block is cut at its eighth line, line heights and gaps included", () => {
  // A part is its lines, its measured height and the gap above it: a line is the height over the lines.
  const part = (lines: number, height: number, gap = 4) => ({ lines, height, gap });
  // Title of 2 lines (44), text of 8 (152): the first eight lines are the title and 6 of the text, one gap between.
  expect(foldHeight([part(2, 44, 0), part(8, 152)], 8)).toBe(44 + 4 + 6 * 19);
  // Nothing laid out yet, or a part with no lines.
  expect(foldHeight([], 8)).toBe(0);
  expect(foldHeight([part(0, 0, 0), part(3, 60)], 8)).toBe(60);
  // A first part that fills the eight: nothing after it. Larger text (Dynamic Type) is only larger lines.
  expect(foldHeight([part(9, 180, 0), part(2, 38)], 8)).toBe(160);
  expect(foldHeight([part(9, 270, 0)], 8)).toBe(240);
});

test("invisible and control characters are not drawn; the original is still what a copy gives", () => {
  const raw = "Set\u202E `a\u200Bb` now.\u0007 \u{E0041}Next\uE000 line.";
  const block = parseWarning(raw);
  expect(text(block.title)).toBe("Set  a b now.");
  expect(block.raw).toBe(raw);
  // The placeholder character cannot make a code span or a line of keys out of plain text.
  expect(parseWarning("user (/a.toml): \uE000 is ignored.").files).toEqual([]);
  expect(rawFor(parseWarning(raw), text(block.title))).toBe(raw.slice(0, raw.indexOf("now.") + 4));
});

test("a long list of keys is deduplicated in linear time", () => {
  const line = (i: number) => `user (/a.toml): \`key${i % 20_000}\` is ignored.`;
  const raw = `Ignoring. ${Array.from({ length: 40_000 }, (_, i) => line(i)).join(" ")}`;
  const started = performance.now();
  const block = parseWarning(raw);
  expect(block.files).toHaveLength(1);
  expect(block.files[0]!.keys).toHaveLength(20_000);
  expect(performance.now() - started).toBeLessThan(3_000);
});

test("the selection belongs to the block that wrote it last; a block lets go only of its own", () => {
  const a = selectionAfter(null, "a", "some text");
  expect(a).toEqual({ id: "a", text: "some text" });
  // Another block selects: it owns it now, and the first one's later "nothing selected" does not take it away.
  const b = selectionAfter(a, "b", "other");
  expect(b).toEqual({ id: "b", text: "other" });
  expect(selectionAfter(b, "a", "")).toEqual(b);
  expect(selectionAfter(b, "b", "")).toBeNull();
  expect(selectionAfter(null, "a", "")).toBeNull();
});

test("a key repeated on a later line is not printed again, in the title or in the lists", () => {
  // The first line's keys are its title: `b` on the next line is not listed again.
  const first = parseWarning("user (/a.toml): `a`, `b` is ignored. user (/a.toml): `b` is ignored. user (/a.toml): `c` is ignored.");
  expect(mono(first.title)).toEqual(["a", "b"]);
  expect(first.files).toHaveLength(1);
  expect(first.files[0]!.keys.map(mono).flat()).toEqual(["c"]);
  // Not the first line: `a, b` then `b, c` lists b once.
  const later = parseWarning("Ignoring. user (/a.toml): `a`, `b` is ignored. user (/a.toml): `b`, `c` is ignored.");
  expect(later.files[0]!.keys.map(mono).flat()).toEqual(["a", "b", "c"]);
});

test("zero-width joiners and non-joiners are kept: they join emoji and Persian or Indic letters", () => {
  const raw = "Family 👨‍👩‍👧 and می‌خواهم are kept; ​ zero-width space and ‮ override are not.";
  const title = text(parseWarning(raw).title);
  expect(title).toContain("👨‍👩‍👧");
  expect(title).toContain("می‌خواهم");
  expect(title).not.toContain("​");
  expect(title).not.toContain("‮");
});
