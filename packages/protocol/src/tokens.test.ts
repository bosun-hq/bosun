import { expect, test } from "bun:test";
import { ed25519PublicKey } from "@bosun/crypto";
import { buildRecord, genesisHash, openRecord } from "./record.ts";
import {
  codeTokensMatch, diffTokensMatch, fencedCodeBlocks, parseCodeTokens, TOKENS_BODY_BUDGET, parseDiffTokens, readCodeTokens, readDiffTokens, sourceHash,
} from "./tokens.ts";
import type { RecordBody } from "./types.ts";
import { ProtocolError } from "./validate.ts";

const header = {
  v: 0,
  engine: "highlights@0.2.0+diffs@1.6.1",
  theme: "berth@1",
  hash: sourceHash("const a\n\n// c"),
  base: { light: { fg: "#161616", bg: "#ffffff" }, dark: { fg: "#e5dcd9", bg: "#242321" } },
  styles: [["#161616", "#e5dcd9", 0], ["#9a3b8f", "#d48ccc", 0], ["#9f928e", "#877a76", 1]],
};

const code = () => ({ ...header, t: "code", lang: "typescript", lines: [["const a", [6, 1, 1, 0]], ["", []], ["// c", [4, 2]]] });

const patch = "--- a.ts\n+++ a.ts\n@@ -1,2 +1,2 @@ fn\n const a\n-x = 1\n+x = 2\n\\ No newline at end of file\n";
const diff = () => ({
  ...header, hash: sourceHash(patch),
  t: "diff",
  files: [
    {
      name: "a.ts",
      type: "change",
      lang: "typescript",
      hunks: [
        {
          old: [1, 2],
          new: [1, 2],
          before: 0,
          context: "fn",
          rows: [
            ["c", "const a", [6, 1, 1, 0]],
            ["-", "x = 1", [5, 0], [4, 1]],
            ["+", "x = 2", [5, 0], [4, 1]],
          ],
          noEol: { new: true },
        },
      ],
    },
  ],
});

function code_(fn: () => unknown): string {
  try {
    fn();
  } catch (e) {
    if (e instanceof ProtocolError) return e.code;
    throw e;
  }
  return "ok";
}

test("valid code and diff tokens round-trip", () => {
  expect(parseCodeTokens(code())).toEqual(code() as never);
  expect(parseDiffTokens(diff())).toEqual(diff() as never);
});

test("rejects code tokens that would mis-draw", () => {
  const spanSum = code();
  spanSum.lines[0] = ["const a", [6, 1]];
  expect(code_(() => parseCodeTokens(spanSum))).toBe("invalid_tokens");
  const badStyle = code();
  badStyle.lines[0] = ["const a", [6, 9, 1, 0]];
  expect(code_(() => parseCodeTokens(badStyle))).toBe("invalid_tokens");
  const zero = code();
  zero.lines[0] = ["const a", [0, 0, 7, 0]];
  expect(code_(() => parseCodeTokens(zero))).toBe("invalid_tokens");
  expect(code_(() => parseCodeTokens({ ...code(), styles: [["red", "#000000", 0]] }))).toBe("invalid_tokens");
  expect(code_(() => parseCodeTokens({ ...code(), styles: [] }))).toBe("invalid_tokens");
  expect(code_(() => parseCodeTokens({ ...code(), v: 1 }))).toBe("unsupported_version");
  expect(code_(() => parseCodeTokens({ ...code(), t: "diff" }))).toBe("invalid_tokens");
});

test("rejects diff tokens with inconsistent hunks or marks", () => {
  const counts = diff();
  counts.files[0]!.hunks[0]!.old = [1, 3];
  expect(code_(() => parseDiffTokens(counts))).toBe("invalid_tokens");
  const markOut = diff();
  markOut.files[0]!.hunks[0]!.rows[1] = ["-", "x = 1", [5, 0], [4, 2]];
  expect(code_(() => parseDiffTokens(markOut))).toBe("invalid_tokens");
  const markOrder = diff();
  markOrder.files[0]!.hunks[0]!.rows[1] = ["-", "x = 1", [5, 0], [2, 1, 0, 1]];
  expect(code_(() => parseDiffTokens(markOrder))).toBe("invalid_tokens");
  const rowType = diff();
  rowType.files[0]!.hunks[0]!.rows[0] = ["x", "const a", [6, 1, 1, 0]];
  expect(code_(() => parseDiffTokens(rowType))).toBe("invalid_tokens");
  const fileType = diff();
  fileType.files[0]!.type = "copied";
  expect(code_(() => parseDiffTokens(fileType))).toBe("invalid_tokens");
});

// --- entry points: decrypted records and fs.readFile responses ---------------------------------

const seed = new Uint8Array(32).fill(7);
const threadKey = { id: "k1", key: new Uint8Array(32).fill(9) };
const ctx = {
  thread: "thr_1",
  writer: { deviceId: "dev_writer", publicKey: ed25519PublicKey(seed) },
  threadKeys: (id: string) => (id === "k1" ? threadKey.key : undefined),
};

/** Seal, sign and open one record, as a client would receive it. */
function roundTrip(body: unknown) {
  const { envelope } = buildRecord({
    thread: "thr_1", epoch: 0, seq: 1, prev: genesisHash(), body: body as RecordBody, threadKey,
    writer: { deviceId: "dev_writer", signingSeed: seed },
  });
  const opened = openRecord(JSON.parse(JSON.stringify(envelope)), ctx);
  if (!opened.supported) throw new Error("unsupported");
  return opened.body;
}

test("opening a signed assistant_message drops invalid code tokens and keeps valid ones", () => {
  const badStyle = code();
  badStyle.lines[0] = ["const a", [6, 9, 1, 0]]; // style 9 does not exist
  const body = {
    item: "itm_a", kind: "assistant_message", ts: 1, status: "completed",
    data: { text: "```typescript\nconst a\n\n// c\n```\n```ts\nx\n```", code: [{ block: 0, tokens: code() }, { block: 1, tokens: badStyle }, { block: -1, tokens: code() }] },
  };
  const opened = roundTrip(body);
  expect(opened.data.text).toBe(body.data.text);
  expect(opened.data.code).toEqual([{ block: 0, tokens: code() }]);

  const allBad = roundTrip({ ...body, data: { ...body.data, code: [{ block: 1, tokens: { ...code(), v: 7 } }] } });
  expect("code" in allBad.data).toBe(false);
  expect(roundTrip({ ...body, data: { ...body.data, code: "nope" } }).data).toEqual({ text: body.data.text });
});

test("opening a signed file_change drops tokens with impossible hunks, keeps the change", () => {
  const impossible = diff();
  impossible.files[0]!.hunks[0]!.new = [1, 9];
  const body = {
    item: "itm_f", kind: "file_change", ts: 1, status: "completed",
    data: { changes: [{ path: "a.ts", kind: "update", diff: "@@", tokens: impossible }, { path: "a.ts", kind: "update", diff: patch, tokens: diff() }] },
  };
  const opened = roundTrip(body);
  expect(opened.data.changes).toEqual([
    { path: "a.ts", kind: "update", diff: "@@" },
    { path: "a.ts", kind: "update", diff: patch, tokens: diff() },
  ]);
});

test("records without tokens open unchanged", () => {
  const fc = { item: "itm_f", kind: "file_change", ts: 1, status: "completed", data: { changes: [{ path: "a.ts", kind: "update", diff: "@@" }] } };
  const am = { item: "itm_a", kind: "assistant_message", ts: 1, status: "completed", data: { text: "hi", phase: "final" } };
  expect(roundTrip(fc)).toEqual(fc as never);
  expect(roundTrip(am)).toEqual(am as never);
});

test("readCodeTokens / readDiffTokens for standalone payloads: absent or invalid -> undefined", () => {
  expect(readCodeTokens(undefined)).toBeUndefined();
  expect(readCodeTokens({ ...code(), lines: [["abc", [2, 0]]] })).toBeUndefined();
  expect(readCodeTokens(code())).toEqual(code() as never);
  expect(readDiffTokens({ ...diff(), v: 1 })).toBeUndefined();
  expect(readDiffTokens(diff())).toEqual(diff() as never);
});

// --- Unicode boundaries and the hash field -----------------------------------------------------

test("spans and marks may not split a surrogate pair; hash must be a SHA-256", () => {
  const emoji = code();
  emoji.lines[0] = ["a😀", [2, 0, 1, 1]]; // boundary at 2 falls inside the emoji (code units 1-2)
  expect(code_(() => parseCodeTokens(emoji))).toBe("invalid_tokens");
  const whole = code();
  whole.lines[0] = ["a😀", [1, 0, 2, 1]];
  expect(code_(() => parseCodeTokens(whole))).toBe("ok");

  const mark = diff();
  mark.files[0]!.hunks[0]!.rows[1] = ["-", "x 😀", [4, 0], [3, 1]];
  expect(code_(() => parseDiffTokens(mark))).toBe("invalid_tokens");
  mark.files[0]!.hunks[0]!.rows[1] = ["-", "x 😀", [4, 0], [2, 2]];
  expect(code_(() => parseDiffTokens(mark))).toBe("ok");

  expect(code_(() => parseCodeTokens({ ...code(), hash: "not-sha256" }))).toBe("invalid_tokens");
  expect(code_(() => parseCodeTokens({ ...code(), hash: "AAAA" }))).toBe("invalid_tokens"); // 3 bytes
  expect(code_(() => parseCodeTokens({ ...code(), hash: `${sourceHash("x")}=` }))).toBe("invalid_tokens");
});

// --- binding to the source --------------------------------------------------------------------

test("codeTokensMatch / diffTokensMatch accept only the exact source", () => {
  const t = { ...code(), hash: sourceHash("const a\n\n// c") } as never;
  expect(codeTokensMatch(t, "const a\n\n// c")).toBe(true);
  expect(codeTokensMatch(t, "const b\n\n// c")).toBe(false);
  // Same hash input but token text that does not match the source: rejected.
  const lying = { ...code(), hash: sourceHash("const b\n\n// c") } as never;
  expect(codeTokensMatch(lying, "const b\n\n// c")).toBe(false);

  const d = parseDiffTokens(diff());
  expect(diffTokensMatch(d, patch)).toBe(true);
  expect(diffTokensMatch(d, patch.replace("x = 2", "x = 3"))).toBe(false);
  expect(diffTokensMatch({ ...d, files: [] }, patch)).toBe(false);
  expect(diffTokensMatch({ ...d, files: d.files.map(file => ({ ...file, name: "wrong.ts" })) }, patch)).toBe(false);
  const shifted = parseDiffTokens(diff());
  shifted.files[0]!.hunks[0]!.old = [7, 2];
  shifted.files[0]!.hunks[0]!.new = [7, 2];
  shifted.files[0]!.hunks[0]!.before = 6;
  expect(diffTokensMatch(shifted, patch)).toBe(false);
  const missingRows = parseDiffTokens(diff());
  missingRows.files[0]!.hunks[0]!.rows.shift();
  missingRows.files[0]!.hunks[0]!.old[1]--;
  missingRows.files[0]!.hunks[0]!.new[1]--;
  expect(diffTokensMatch(missingRows, patch)).toBe(false);
  const crlf = patch.replaceAll("\n", "\r\n");
  expect(diffTokensMatch({ ...d, hash: sourceHash(crlf) }, crlf)).toBe(true);
});

// --- fenced block enumeration, checked against Bun's CommonMark renderer -----------------------

const unescape = (s: string) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&amp;/g, "&");
function rendered(md: string): [string, string][] {
  const html = Bun.markdown.html(md) as string;
  return [...html.matchAll(/<pre><code(?: class="language-([^"]*)")?>([\s\S]*?)<\/code><\/pre>/g)].map(
    (m) => [m[1] ?? "", unescape(m[2] ?? "").replace(/\n$/, "")],
  );
}

test("fencedCodeBlocks numbers blocks like a CommonMark renderer (quotes, lists, unlabelled, unclosed)", () => {
  const samples = [
    "> ```js\n> a\n> ```\n\n```ts\nb\n```\n",
    "1. item\n\n   ```py\n   x = 1\n     y\n   ```\n2. next\n",
    "- a\n  ```go\n  package x\n  ```\n",
    "> ```\n> open\nnot quoted\n```ts\nz\n```",
    "```\nno label\n```\n~~~~rust\nfn x\n~~~\n~~~~",
    "> > ```sh\n> > deep\n> > ```\n",
    "text\n```js\nunclosed",
    "``` ts extra words\nq\n```\n````md\n```\ninner\n```\n````",
    "```ts\r\nwindows\r\n```\r\n",
  ];
  for (const md of samples) {
    expect(fencedCodeBlocks(md).map((b) => [b.label, b.text])).toEqual(rendered(md));
  }
  const quoted = fencedCodeBlocks("> ```js\n> a\n> ```\n\n```ts\nb\n```\n");
  expect(quoted.map((b) => [b.index, b.label, b.closed])).toEqual([[0, "js", true], [1, "ts", true]]);
  expect(fencedCodeBlocks("> ```\n> open\nnot quoted").map((b) => b.closed)).toEqual([false]);
  // Indented code blocks are not fenced blocks and do not take an index.
  expect(fencedCodeBlocks("    ```ts\n    indented\n    ```\n```ts\nreal\n```").map((b) => [b.index, b.text])).toEqual([[0, "real"]]);
});

test("rejects §3.5 token metadata that could misdraw a diff", () => {
  expect(readCodeTokens({ ...code(), styles: [...header.styles, header.styles[0]] })).toBeUndefined();
  expect(readCodeTokens({ ...code(), styles: header.styles.slice(1) })).toBeUndefined();
  expect(readCodeTokens({ ...code(), lines: [["two\nlines", [9, 0]]] })).toBeUndefined();
  expect(readCodeTokens({ ...code(), lines: [["\ud800", [1, 0]]] })).toBeUndefined();
  const badFlags = diff();
  const file = badFlags.files[0]!;
  expect(readDiffTokens({ ...badFlags, files: [{ ...file, plain: true }] })).toBeUndefined();
  expect(readDiffTokens({ ...badFlags, files: [{ ...file, type: "rename-changed" }] })).toBeUndefined();
  expect(readDiffTokens({ ...badFlags, files: [] })).toBeUndefined();
  const hunk = file.hunks[0]!;
  expect(readDiffTokens({ ...badFlags, files: [{ ...file, hunks: [{ ...hunk, before: 9 }] }] })).toBeUndefined();
  expect(readDiffTokens({ ...badFlags, files: [{ ...file, hunks: [{ ...hunk, noEol: { new: false } }] }] })).toBeUndefined();
});

test("openRecord strips stale, misindexed, duplicate and streaming code tokens", () => {
  const text = "```typescript\nconst a\n\n// c\n```\n```text\nx\n```\n```typescript\nconst a\n\n// c";
  const body = {
    item: "itm_a", kind: "assistant_message", ts: 1, status: "completed",
    data: { text, code: [
      { block: 0, tokens: { ...code(), hash: sourceHash("different") } },
      { block: 0, tokens: code() }, { block: 0, tokens: code() },
      { block: 1, tokens: code() }, { block: 2, tokens: code() }, { block: 9, tokens: code() },
    ] },
  };
  expect(roundTrip(body).data.code).toEqual([{ block: 0, tokens: code() }]);
  expect(roundTrip({ ...body, status: "running" }).data).toEqual({ text });
  expect(roundTrip({ ...body, data: { ...body.data, extra: "x".repeat(TOKENS_BODY_BUDGET) } }).data.code).toBeUndefined();
});

test("openRecord strips a diff with the right hash and wrong hunk locations", () => {
  const tokens = parseDiffTokens(diff());
  tokens.files[0]!.hunks[0]!.old = [2, 2];
  tokens.files[0]!.hunks[0]!.new = [2, 2];
  tokens.files[0]!.hunks[0]!.before = 1;
  const changes = [{ path: "a.ts", kind: "update", diff: patch, tokens }];
  const opened = roundTrip({ item: "itm_f", kind: "file_change", ts: 1, status: "completed", data: { changes } });
  expect(opened.data.changes).toEqual([{ path: "a.ts", kind: "update", diff: patch }]);
});

test("CommonMark counts fenced code inside nested lists and quotes, excluding HTML and indented code", () => {
  const text = [
    "<pre>", "```ts", "not a fence", "```", "</pre>", "",
    "    ```", "    indented code", "",
    "- parent", "  - > ```ts", "    > nested", "    > ```", "",
    "```", "", "", "```", "",
    "```js", "unclosed",
  ].join("\n");
  expect(fencedCodeBlocks(text)).toEqual([
    { index: 0, label: "ts", text: "nested", closed: true },
    { index: 1, label: "", text: "\n", closed: true },
    { index: 2, label: "js", text: "unclosed", closed: false },
  ]);
});
