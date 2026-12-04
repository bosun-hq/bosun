import { expect, test } from "bun:test";
import { ed25519PublicKey } from "@bosun/crypto";
import {
  type CodeTokens,
  type DiffRow,
  type DiffTokens,
  type RecordBody,
  TOKENS_BODY_BUDGET,
  buildRecord,
  codeTokensMatch,
  diffTokensMatch,
  fencedCodeBlocks,
  fileDiffHash,
  fileDiffTokensMatch,
  genesisHash,
  openRecord,
  parseCodeTokens,
  parseDiffTokens,
} from "@bosun/protocol";
import { canonicalBytes } from "@bosun/crypto";
import { gzipSync } from "node:zlib";
import { DIFF_COLORS, PALETTE, berthTheme, paletteKeyOf } from "./theme.ts";
import {
  ENGINE,
  LIMITS,
  TokenCache,
  attachCodeTokens,
  attachDiffTokens,
  cacheStats,
  highlightCode,
  highlightCodeBlocks,
  highlightFileDiff,
  highlightPatch,
  resolveLang,
} from "./tokens.ts";

const fixture = (name: string) => Bun.file(`${import.meta.dir}/fixtures/${name}`).text();

/** Text of each span with its resolved [light, dark, flags] style. */
function styled(tokens: CodeTokens | DiffTokens, text: string, spans: number[]) {
  const out: { text: string; light: string; dark: string; flags: number }[] = [];
  let at = 0;
  for (let i = 0; i < spans.length; i += 2) {
    const len = spans[i] as number;
    const [light, dark, flags] = tokens.styles[spans[i + 1] as number] ?? ["", "", 0];
    out.push({ text: text.slice(at, at + len), light, dark, flags });
    at += len;
  }
  return out;
}
const styleOfWord = (tokens: CodeTokens | DiffTokens, text: string, spans: number[], word: string) =>
  styled(tokens, text, spans).find((s) => s.text.trim() === word || s.text.trimStart().startsWith(word));
const marked = (row: DiffRow) => {
  const m = row[3] ?? [];
  const out: string[] = [];
  for (let i = 0; i < m.length; i += 2) out.push(row[1].slice(m[i] as number, (m[i] as number) + (m[i + 1] as number)));
  return out;
};

// --- theme ----------------------------------------------------------------------------------

test("every palette key the Berth theme uses resolves in light and dark", () => {
  const keys = new Set<string>();
  for (const v of Object.values(berthTheme.style.syntax ?? {})) keys.add(typeof v === "string" ? v : (v.color ?? ""));
  for (const k of ["foreground", "background", "created", "deleted", "modified"]) keys.add(String(berthTheme.style[k]));
  for (const key of keys) {
    expect(PALETTE.light[key as keyof typeof PALETTE.light]).toMatch(/^#[0-9a-f]{6}$/);
    expect(PALETTE.dark[key as keyof typeof PALETTE.dark]).toMatch(/^#[0-9a-f]{6}$/);
  }
  expect(paletteKeyOf("var(--hl-keyword)")).toBe("keyword");
  expect(paletteKeyOf("var(--hl-nope)")).toBe("fg");
  expect(paletteKeyOf(undefined)).toBe("fg");
  expect(DIFF_COLORS.font).toEqual({ size: 13, lineHeight: 22, ligatures: false, tabSize: 2 });
});

// --- code -----------------------------------------------------------------------------------

test("TypeScript file: Berth colours for light and dark, italic comments, valid wire shape", () => {
  const text = 'import { a } from "./a.ts";\n// note\nexport const n = 42;\n';
  const t = highlightCode({ text, name: "src/x.ts" });
  expect(t).not.toBeNull();
  if (!t) return;
  expect(parseCodeTokens(JSON.parse(JSON.stringify(t)))).toEqual(t);
  expect(t.lang).toBe("typescript");
  expect(t.engine).toBe(ENGINE);
  expect(t.base).toEqual({ light: { fg: "#161616", bg: "#ffffff" }, dark: { fg: "#e5dcd9", bg: "#242321" } });
  expect(t.lines.map((l) => l[0])).toEqual(['import { a } from "./a.ts";', "// note", "export const n = 42;", ""]);
  const [l0, l1, l2] = t.lines;
  expect(styleOfWord(t, l0?.[0] ?? "", l0?.[1] ?? [], "import")).toMatchObject({ light: "#9a3b8f", dark: "#d48ccc", flags: 0 });
  expect(styleOfWord(t, l0?.[0] ?? "", l0?.[1] ?? [], '"./a.ts"')).toMatchObject({ light: "#1d6bc0", dark: "#6fb1ff" });
  expect(styled(t, l1?.[0] ?? "", l1?.[1] ?? [])).toEqual([{ text: "// note", light: "#9f928e", dark: "#877a76", flags: 1 }]);
  expect(styleOfWord(t, l2?.[0] ?? "", l2?.[1] ?? [], "42")).toMatchObject({ light: "#0f7480", dark: "#4cc3cf" });
  // Styles are deduplicated by resolved colour.
  expect(new Set(t.styles.map((s) => s.join())).size).toBe(t.styles.length);
});

test("language resolution, CRLF, plain text, binary and size limits", () => {
  expect(resolveLang({ lang: "PY" })).toBe("py");
  expect(resolveLang({ name: "main.go" })).toBe("go");
  expect(resolveLang({ lang: "no-such-lang", name: "a.json" })).toBe("json");
  expect(resolveLang({ name: "notes.unknownext" })).toBe("text");

  const crlf = highlightCode({ text: "a = 1\r\nb = 2", lang: "python" });
  expect(crlf?.lines.map((l) => l[0])).toEqual(["a = 1", "b = 2"]);

  const plain = highlightCode({ text: "just words\n", name: "README" });
  expect(plain?.lang).toBe("text");
  expect(plain?.lines).toEqual([["just words", [10, 0]], ["", []]]);

  expect(highlightCode({ text: "a\u0000b", lang: "c" })).toBeNull();
  expect(highlightCode({ text: "x".repeat(LIMITS.fileBytes + 1), lang: "ts" })).toBeNull();
  expect(highlightCode({ text: "\n".repeat(LIMITS.fileLines + 1), lang: "ts" })).toBeNull();

  const long = highlightCode({ text: `const s = "${"y".repeat(LIMITS.fileLineLength)}";`, lang: "ts" });
  expect(long?.lines[0]?.[1]).toEqual([LIMITS.fileLineLength + 13, 0]);
});

test("a 500-line file's token payload stays under 2x the raw text, compressed", async () => {
  const src = [await fixture("../tokens.ts"), await fixture("../theme.ts")].join("\n").split("\n");
  const lines: string[] = [];
  while (lines.length < 500) lines.push(...src);
  const text = lines.slice(0, 500).join("\n");
  const t = highlightCode({ text, name: "big.ts" });
  expect(t?.lines).toHaveLength(500);
  const gz = (s: string) => gzipSync(Buffer.from(s)).length;
  const ratio = gz(JSON.stringify(t)) / gz(text);
  expect(ratio).toBeLessThan(2);
});

test("content-hash cache returns the same tokens without recomputing", () => {
  const text = `const cached = ${Date.now()};`;
  const before = cacheStats().code;
  const a = highlightCode({ text, lang: "ts" });
  const b = highlightCode({ text, lang: "ts" });
  expect(b).toBe(a);
  const after = cacheStats().code;
  expect(after.misses - before.misses).toBe(1);
  expect(after.hits - before.hits).toBe(1);
  // Same text, different language: a different entry.
  expect(highlightCode({ text, lang: "text" })).not.toBe(a);
});

test("TokenCache evicts least recently used entries by count and by size", () => {
  const c = new TokenCache<string>(2, 100);
  c.set("a", "A", 10);
  c.set("b", "B", 10);
  expect(c.get("a")).toBe("A"); // a is now most recent
  c.set("c", "C", 10);
  expect(c.get("b")).toBeUndefined();
  expect(c.get("a")).toBe("A");
  c.set("big", "X", 95);
  expect(c.size).toBe(1);
  c.set("huge", "Y", 101);
  expect(c.get("huge")).toBeUndefined();
});

test("completed code blocks: only closed blocks with a known language", () => {
  const md = [
    "Here:",
    "```ts",
    "const a = 1;",
    "```",
    "",
    "```",
    "no label",
    "```",
    "~~~python",
    "x = 1",
    "~~~",
    "```go",
    "package main // never closed",
  ].join("\n");
  const blocks = highlightCodeBlocks(md);
  expect(blocks.map((b) => [b.block, b.tokens.lang, b.tokens.lines.map((l) => l[0])])).toEqual([
    [0, "ts", ["const a = 1;"]],
    [2, "python", ["x = 1"]],
  ]);
});

// --- diffs ----------------------------------------------------------------------------------

function rowsOf(t: DiffTokens, file = 0): DiffRow[] {
  return t.files[file]?.hunks.flatMap((h) => h.rows) ?? [];
}

test("TypeScript patch: hunk structure, syntax colours and word-level emphasis", async () => {
  const t = await highlightPatch(await fixture("ts.patch"));
  expect(t).not.toBeNull();
  if (!t) return;
  expect(parseDiffTokens(JSON.parse(JSON.stringify(t)))).toEqual(t);
  const [file] = t.files;
  expect(file).toMatchObject({ name: "src/sign.ts", type: "change", lang: "typescript" });
  expect(file?.hunks).toHaveLength(1);
  expect(file?.hunks[0]).toMatchObject({ old: [1, 8], new: [1, 9], before: 0, context: 'import { createHmac } from "node:crypto";' });
  const rows = rowsOf(t);
  expect(rows.map((r) => r[0]).join("")).toBe("cc---++++ccc");
  const sigOld = rows.find((r) => r[0] === "-" && r[1].startsWith("export function"));
  const sigNew = rows.find((r) => r[0] === "+" && r[1].startsWith("export function"));
  expect(sigOld && marked(sigOld)).toEqual(["string"]);
  expect(sigNew && marked(sigNew)).toEqual(["Uint8Array"]);
  expect(sigNew && styleOfWord(t, sigNew[1], sigNew[2], "export")).toMatchObject({ light: "#9a3b8f", dark: "#d48ccc" });
  const comment = rows.find((r) => r[0] === "+" && r[1].startsWith("/**"));
  expect(comment && styled(t, comment[1], comment[2])[0]).toMatchObject({ light: "#9f928e", dark: "#877a76", flags: 1 });
  // Context rows have no word marks.
  expect(rows.filter((r) => r[0] === "c").every((r) => r.length === 3)).toBe(true);
});

test("JSON patch: changed version is the emphasised word", async () => {
  const t = await highlightPatch(await fixture("json.patch"));
  if (!t) throw new Error("no tokens");
  expect(t.files[0]).toMatchObject({ name: "package.json", lang: "json" });
  const rows = rowsOf(t);
  expect(rows.map((r) => r[0]).join("")).toBe("c-+c+ccc");
  const [del, add] = rows.filter((r) => r[0] !== "c" && r[1].includes("version"));
  expect(del && marked(del)).toEqual(["4.2"]);
  expect(add && marked(add)).toEqual(["5.0"]);
  const added = rows.find((r) => r[1].includes('"type"'));
  expect(added?.length).toBe(3); // a pure addition has no word marks
});

test("Python patch: hunk offset, function context and comment colour", async () => {
  const t = await highlightPatch(await fixture("py.patch"));
  if (!t) throw new Error("no tokens");
  const [h] = t.files[0]?.hunks ?? [];
  expect(h).toMatchObject({ old: [86, 9], new: [86, 11], before: 85, context: "import hmac" });
  const comment = rowsOf(t).find((r) => r[1].trim().startsWith("#"));
  expect(comment && styleOfWord(t, comment[1], comment[2], "# Hash")).toMatchObject({ light: "#9f928e", flags: 1 });
  const def = rowsOf(t).find((r) => r[1].startsWith("def verify"));
  expect(def && styleOfWord(t, def[1], def[2], "def")).toMatchObject({ light: "#9a3b8f", dark: "#d48ccc" });
});

test("Go patch: new and deleted files in one patch", async () => {
  const t = await highlightPatch(await fixture("go.patch"));
  if (!t) throw new Error("no tokens");
  expect(t.files.map((f) => [f.name, f.type, f.lang])).toEqual([
    ["internal/relay/limit.go", "new", "go"],
    ["internal/relay/old.go", "deleted", "go"],
  ]);
  expect(rowsOf(t, 0).every((r) => r[0] === "+")).toBe(true);
  expect(rowsOf(t, 1).every((r) => r[0] === "-")).toBe(true);
  expect(t.files[0]?.hunks[0]).toMatchObject({ old: [0, 0], new: [1, 12] });
  const typeRow = rowsOf(t, 0).find((r) => r[1].startsWith("type Limit"));
  expect(typeRow && styleOfWord(t, typeRow[1], typeRow[2], "type")).toMatchObject({ light: "#9a3b8f" });
  expect(parseDiffTokens(JSON.parse(JSON.stringify(t)))).toEqual(t);
});

test("diff of two file versions (parseDiffFromFile) keeps full-file line numbers", async () => {
  const before = Array.from({ length: 30 }, (_, i) => `const v${i} = ${i};`).join("\n");
  const after = before.replace("const v20 = 20;", "const v20 = 2000;");
  const t = await highlightFileDiff({ name: "a.ts", text: before }, { name: "a.ts", text: after });
  if (!t) throw new Error("no tokens");
  expect(parseDiffTokens(JSON.parse(JSON.stringify(t)))).toEqual(t);
  const [h] = t.files[0]?.hunks ?? [];
  if (!h) throw new Error("no hunk");
  // Old line number of the deleted row, counted from the hunk start: line 21 of the file.
  const delIndex = h.rows.findIndex((r) => r[0] === "-");
  expect(h.old[0] + h.rows.slice(0, delIndex).filter((r) => r[0] !== "+").length).toBe(21);
  const del = h?.rows.find((r) => r[0] === "-");
  const add = h?.rows.find((r) => r[0] === "+");
  expect(del?.[1]).toBe("const v20 = 20;");
  expect(add && marked(add)).toEqual(["2000"]);
});

test("unknown file types and oversized diffs are sent plain, with word marks kept", async () => {
  const patch = "--- a/notes.xyz\n+++ b/notes.xyz\n@@ -1 +1 @@\n-hello old world\n+hello new world\n";
  const t = await highlightPatch(patch);
  if (!t) throw new Error("no tokens");
  expect(t.files[0]).toMatchObject({ lang: "text", plain: true });
  const rows = rowsOf(t);
  expect(rows.every((r) => r[2].every((v, i) => i % 2 === 0 || v === 0))).toBe(true);
  expect(rows.map(marked)).toEqual([["old"], ["new"]]);
});

test("empty, binary, malformed and oversized patches yield no tokens", async () => {
  expect(await highlightPatch("")).toBeNull();
  expect(await highlightPatch("--- a/x\n+++ b/x\n@@ -1 +1 @@\n-a\u0000\n+b\n")).toBeNull();
  expect(await highlightPatch("@@ -1,5 +1,5 @@\n-a\n+b\n")).toBeNull();
  const big = `--- a/x.ts\n+++ b/x.ts\n@@ -1 +1 @@\n-${"a".repeat(LIMITS.patchBytes)}\n+b\n`;
  expect(await highlightPatch(big)).toBeNull();
});

test("diff results are cached by content hash", async () => {
  const patch = await fixture("ts.patch");
  const a = await highlightPatch(patch);
  const hits = cacheStats().diff.hits;
  const b = await highlightPatch(patch);
  expect(b).toBe(a);
  expect(cacheStats().diff.hits).toBe(hits + 1);
});

// --- review fixes: budgets, block numbering, source binding, Unicode -------------------------

const seed = new Uint8Array(32).fill(7);
const threadKey = { id: "k1", key: new Uint8Array(32).fill(9) };
const RELAY_MESSAGE_CAP = 1024 * 1024; // apps/account/src/server.ts maxPayloadLength

/** Seal and sign like the writer does; returns the wire size and the body as a client opens it. */
function seal(body: RecordBody) {
  const { envelope } = buildRecord({
    thread: "thr_1", epoch: 0, seq: 1, prev: genesisHash(), body, threadKey,
    writer: { deviceId: "dev_writer", signingSeed: seed },
  });
  const wire = JSON.stringify(envelope);
  const opened = openRecord(JSON.parse(wire), {
    thread: "thr_1",
    writer: { deviceId: "dev_writer", publicKey: ed25519PublicKey(seed) },
    threadKeys: (id) => (id === "k1" ? threadKey.key : undefined),
  });
  if (!opened.supported) throw new Error("unsupported");
  return { wireBytes: Buffer.byteLength(wire), opened: opened.body };
}

const fileChange = (diff: string): RecordBody => ({
  item: "itm_f", kind: "file_change", ts: 1, status: "completed",
  data: { changes: [{ path: "src/big.ts", kind: "update", diff }] },
});

function bigPatch(lines: number, width = 40): string {
  const rows = Array.from({ length: lines }, (_, i) => `+export const value${i} = "${"x".repeat(width)}";`);
  return `--- a/src/big.ts\n+++ b/src/big.ts\n@@ -0,0 +1,${lines} @@\n${rows.join("\n")}\n`;
}

test("a near-cap file_change drops its tokens and stays deliverable; small ones keep them", async () => {
  // ~437 KB raw patch, as in the review: tokens alone would push the sealed record past 1 MiB.
  const big = bigPatch(6000, 50);
  expect(big.length).toBeGreaterThan(400_000);
  const bigBody = await attachDiffTokens(fileChange(big));
  expect((bigBody.data.changes as Record<string, unknown>[])[0]?.tokens).toBeUndefined();
  expect(seal(bigBody).wireBytes).toBeLessThan(RELAY_MESSAGE_CAP);

  // Raw diff fits, tokens would not fit next to it: omitted, body within the budget.
  const mid = bigPatch(1500, 40);
  const midBody = await attachDiffTokens(fileChange(mid), Infinity);
  expect(canonicalBytes(midBody).length).toBeLessThanOrEqual(TOKENS_BODY_BUDGET);
  expect((midBody.data.changes as Record<string, unknown>[])[0]?.tokens).toBeUndefined();

  const small = await fixture("ts.patch");
  const smallBody = await attachDiffTokens(fileChange(small));
  const { wireBytes, opened } = seal(smallBody);
  expect(wireBytes).toBeLessThan(RELAY_MESSAGE_CAP);
  const tokens = (opened.data.changes as { tokens?: DiffTokens }[])[0]?.tokens;
  expect(tokens).toBeDefined();
  expect(tokens && diffTokensMatch(tokens, small)).toBe(true);
  expect(tokens && diffTokensMatch(tokens, small.replace("base64url", "hex"))).toBe(false);
});

test("many code blocks in one message share one budget", () => {
  const block = Array.from({ length: 60 }, (_, i) => `export const n${i} = { a: ${i}, b: "${"y".repeat(20)}" };`).join("\n");
  const text = Array.from({ length: 20 }, (_, i) => `Part ${i}\n\n\`\`\`ts\n${block}\n// ${i}\n\`\`\``).join("\n\n");
  const body: RecordBody = { item: "itm_a", kind: "assistant_message", ts: 1, status: "completed", data: { text, phase: "final" } };
  const out = attachCodeTokens(body, Infinity);
  const code = out.data.code as { block: number; tokens: CodeTokens }[];
  expect(code.length).toBeGreaterThan(0);
  expect(code.length).toBeLessThan(20);
  expect(canonicalBytes(out).length).toBeLessThanOrEqual(TOKENS_BODY_BUDGET);
  const { wireBytes, opened } = seal(out);
  expect(wireBytes).toBeLessThan(RELAY_MESSAGE_CAP);
  const blocks = fencedCodeBlocks(text);
  for (const entry of opened.data.code as { block: number; tokens: CodeTokens }[]) {
    expect(codeTokensMatch(entry.tokens, blocks[entry.block]?.text ?? "")).toBe(true);
  }
  // Streaming / unfinished messages never get tokens.
  expect(attachCodeTokens({ ...body, status: "running" }).data.code).toBeUndefined();
});

test("producer caps rows and serialized size before the wire limits", async () => {
  // 25,000 one-character additions: well under 2 MiB, over the row cap.
  const rows = Array.from({ length: 25_000 }, () => "+a").join("\n");
  const patch = `--- a/a.txt\n+++ b/a.txt\n@@ -0,0 +1,25000 @@\n${rows}\n`;
  expect(patch.length).toBeLessThan(LIMITS.patchBytes);
  expect(await highlightPatch(patch)).toBeNull();

  const text = Array.from({ length: 400 }, (_, i) => `const v${i} = ${i};`).join("\n");
  expect(highlightCode({ text, lang: "ts" }, { maxBytes: 1024 })).toBeNull();
  expect(highlightCode({ text, lang: "ts" })).not.toBeNull(); // same cache entry, default budget
});

test("a blockquote fence counts as a block: a later top-level block keeps its index", () => {
  const md = "> ```js\n> const quoted = 1;\n> ```\n\n```ts\nconst top = 2;\n```\n";
  const blocks = highlightCodeBlocks(md);
  expect(blocks.map((b) => [b.block, b.tokens.lang])).toEqual([
    [0, "js"],
    [1, "ts"],
  ]);
  const enumerated = fencedCodeBlocks(md);
  expect(codeTokensMatch(blocks[1]!.tokens, enumerated[1]!.text)).toBe(true);
  // Applied to the wrong block, the check fails, so a client falls back to plain text.
  expect(codeTokensMatch(blocks[1]!.tokens, enumerated[0]!.text)).toBe(false);
});

test("tokens never split a Unicode scalar value", async () => {
  const text = 'const s = "😀a😀"; // 🎉 done\nlet 变量 = "𝒳";';
  const t = highlightCode({ text, lang: "ts" });
  expect(t && parseCodeTokens(JSON.parse(JSON.stringify(t)))).toEqual(t);
  const patch = '--- a/e.ts\n+++ b/e.ts\n@@ -1 +1 @@\n-const e = "😀😀";\n+const e = "😀🎉";\n';
  const d = await highlightPatch(patch);
  expect(d && parseDiffTokens(JSON.parse(JSON.stringify(d)))).toEqual(d);
});

test("a diff of two file versions hashes the documented input", async () => {
  const before = { name: "h.ts", text: "export const h = 1;\n" };
  const after = { name: "h.ts", text: "export const h = 2;\n" };
  const t = await highlightFileDiff(before, after);
  expect(t?.hash).toBe(fileDiffHash(before, after));
  expect(t && fileDiffTokensMatch(t, before, after)).toBe(true);
  if (!t) throw new Error("no tokens");
  expect(fileDiffTokensMatch(t, before, { ...after, text: "stale" })).toBe(false);
  const missing = structuredClone(t);
  missing.files[0]!.hunks = [];
  expect(fileDiffTokensMatch(missing, before, after)).toBe(false);
  const created = await highlightFileDiff(null, after);
  expect(created?.hash).toBe(fileDiffHash(null, after));
  expect(created && fileDiffTokensMatch(created, null, after)).toBe(true);
});

test("unified patches use /dev/null to identify a new or deleted file without Git metadata", async () => {
  const patches = [
    ["new", "--- /dev/null\n+++ notes.ts\n@@ -0,0 +1 @@\n+export const a = 1;\n"],
    ["deleted", "--- notes.ts\n+++ /dev/null\n@@ -1 +0,0 @@\n-export const a = 1;\n"],
  ] as const;
  for (const [type, patch] of patches) {
    const tokens = await highlightPatch(patch);
    expect(tokens?.files[0]).toMatchObject({ type, name: "notes.ts" });
    expect(tokens && diffTokensMatch(tokens, patch)).toBe(true);
  }
});

test("file diff hashing uses only the documented side fields", () => {
  const before = { name: "a.ts", text: "before" };
  const after = { name: "a.ts", text: "after", extraMetadata: "not part of the diff" };
  expect(fileDiffHash(before, after)).toBe(fileDiffHash(before, { name: after.name, text: after.text }));
});
