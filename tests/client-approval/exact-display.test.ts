// A mediated runtime's approval card (Antigravity, DSH) shows exactly the action its signature is bound to
// (apps/client/src/data/exact-display.ts): every scalar as a literal that maps back to exactly one value (a quoted string with
// JSON escapes, a bare number, true, false, null), every field under its full path, the card's own rows expanded like any field;
// two different bound actions never show, or read aloud, the same. Such a card is never approved in a batch or in 审阅全部.
// All data is synthetic.
import { describe, expect, test } from "bun:test";
import type { RecordBody } from "@bosun/protocol";
import { timelineItem } from "../../apps/client/src/data/record-view";
import {
  exactCallSections, exactFields, exactPlainText, exactText, spansText, type ExactRow, type ExactSection,
} from "../../apps/client/src/data/exact-display";
import { batchGroups, batchKey } from "../../apps/client/src/data/approval-batch";
import { reviewEligible } from "../../apps/client/src/data/approval-review";
import type { ApprovalItem } from "../../apps/client/src/data/types";

const approval = (provider: string, data: Record<string, unknown>, item = "itm_a") => timelineItem({
  item, kind: "approval_request", status: "waiting", ts: 1, native: { provider, thread: "s1", item: "call_1" },
  data: { request: `apr_${item}`, bind: `b_${item}`, choices: ["approve_once", "decline", "cancel"], scope: ["once"], ...data },
} as unknown as RecordBody) as ApprovalItem;
const card = (provider: string, input: unknown, extra: Record<string, unknown> = {}, item = "itm_a") =>
  approval(provider, { type: "tool", action: { server: provider, name: "Run", input }, ...extra }, item);
const call = (rawInput: unknown, extra: Record<string, unknown> = {}) =>
  ({ toolCallId: "call_1", name: "run_command", kind: "execute", title: "Run", rawInput, ...extra });

/** Every row as [label, value] text. */
const rowsOf = (sections: ExactSection[]) => sections.flatMap(section => section.rows.map(row => [spansText(row.label), spansText(row.value)]));
const row = (sections: ExactSection[], label: string): ExactRow | undefined =>
  sections.flatMap(section => section.rows).find(entry => spansText(entry.label) === label);
const valueOf = (sections: ExactSection[], label: string) => spansText(row(sections, label)!.value);
/** A single value's printed literal. */
const literal = (value: unknown) => spansText(exactFields("v", value)[0]!.value);
/** Everything an Antigravity card shows, as plain text. */
const plain = (item: ApprovalItem) => exactPlainText(item.exact!);

describe("strings", () => {
  test("a string is a quoted literal: quotes and backslashes escaped, hidden characters as JSON escapes", () => {
    expect(exactText("a\u202eb\u200bc\u0007d\u2066e\u00a0f\u{e0041}g\ufeffh")).toEqual([
      { text: "\"", mark: "value" }, { text: "a" }, { text: "\\u202e", mark: "escape" }, { text: "b" }, { text: "\\u200b", mark: "escape" },
      { text: "c" }, { text: "\\u0007", mark: "escape" }, { text: "d" }, { text: "\\u2066", mark: "escape" }, { text: "e" },
      { text: "\\u00a0", mark: "escape" }, { text: "f" }, { text: "\\udb40\\udc41", mark: "escape" }, { text: "g" },
      { text: "\\ufeff", mark: "escape" }, { text: "h" }, { text: "\"", mark: "value" },
    ]);
    expect(spansText(exactText("a\"b\\c"))).toBe("\"a\\\"b\\\\c\"");
    // Characters that draw nothing although they are letters or marks.
    expect(exactText("x\u3164y\ufe0fz").filter(span => span.mark === "escape").map(span => span.text)).toEqual(["\\u3164", "\\ufe0f"]);
    // Ordinary text, including other scripts and inner spaces, is literal.
    expect(exactText("café 类型 ls  -a")).toEqual([{ text: "\"", mark: "value" }, { text: "café 类型 ls  -a" }, { text: "\"", mark: "value" }]);
  });

  test("the text \\u202e typed into an input and the character U+202E print differently, without relying on colour", () => {
    expect(spansText(exactText("\\u202e"))).toBe("\"\\\\u202e\"");
    expect(spansText(exactText("\u202e"))).toBe("\"\\u202e\"");
  });

  test("a line break is `\\n` in the text, followed by a visual break that is not part of the text", () => {
    expect(exactText("a\r\nb")).toEqual([
      { text: "\"", mark: "value" }, { text: "a" }, { text: "\\r", mark: "escape" }, { text: "\\n", mark: "escape" },
      { text: "\n", mark: "break" }, { text: "b" }, { text: "\"", mark: "value" },
    ]);
    expect(spansText(exactText("a\tb \n"))).toBe("\"a\\tb \\n\"");
    for (const [a, b] of [["a", "a\n"], ["a\n", "a\n\n"], ["a\\nb", "a\nb"], ["ls", " ls"], ["ls", "ls "]]) {
      expect(spansText(exactText(a!))).not.toBe(spansText(exactText(b!)));
    }
  });

  test("a string not in NFC shows its combining marks as escapes; one in NFC is shown as is", () => {
    expect(spansText(exactText("caf\u00e9"))).toBe("\"café\"");
    expect(spansText(exactText("cafe\u0301"))).toBe("\"cafe\\u0301\"");
    // A character NFC replaces on its own, and decomposed Hangul, are escaped in a non-NFC string too.
    expect(spansText(exactText("\u212b"))).toBe("\"\\u212b\"");
    expect(spansText(exactText("\u1100\u1161"))).toBe("\"\\u1100\\u1161\"");
    // Marks in NFC text stay readable.
    expect(spansText(exactText("नमस्ते"))).toBe("\"नमस्ते\"");
  });
});

describe("values", () => {
  test("numbers, booleans and null are bare; empty values are [] and {}; \"\" is an empty literal", () => {
    const sections = exactCallSections(call({ a: null, b: "", c: [], d: {}, e: 0, f: false, g: "null", h: "1", i: 1, j: -1.5e-7 }));
    expect(rowsOf(sections).filter(([label]) => label!.startsWith("rawInput"))).toEqual([
      ["rawInput.a", "null"], ["rawInput.b", "\"\""], ["rawInput.c", "[]"], ["rawInput.d", "{}"], ["rawInput.e", "0"],
      ["rawInput.f", "false"], ["rawInput.g", "\"null\""], ["rawInput.h", "\"1\""], ["rawInput.i", "1"], ["rawInput.j", "-1.5e-7"],
    ]);
    expect(row(sections, "rawInput.a")!.value).toEqual([{ text: "null", mark: "value" }]);
    expect(rowsOf(exactCallSections(call(null)))).toContainEqual(["rawInput", "null"]);
    expect(valueOf(exactCallSections(call({})), "rawInput")).toBe("{}");
    expect(valueOf(exactCallSections(call("")), "rawInput")).toBe("\"\"");
  });

  test("every printed literal parses back to the value it shows", () => {
    const values: unknown[] = [
      "", " ", "a\"b\\c", "a\tb \n", "\r\n", "\u202e", "\\u202e", "cafe\u0301", "caf\u00e9", "\u{1f600}", "\u{e0041}", "\ud800",
      "\udc00x", "\u2028\u2029", "\u0000\u000b\u001f\u007f", "␠↵〔〕", "\u212b", "\u1100\u1161", 0, -0, 1, -1.5e-7, 1e21, true, false,
      null, [], {},
    ];
    for (const value of values) expect(Object.is(JSON.parse(literal(value)), value) || JSON.stringify(JSON.parse(literal(value))) === JSON.stringify(value)).toBe(true);
    // Random strings over the characters that need care: each literal parses back, and different strings never print the same.
    const pool = ["a", "é", "e", "\u0301", "\u0300", "\\", "\"", "\n", "\r", "\t", " ", "\u00a0", "\u202e", "\u200b", "\u{e0041}",
      "\ud800", "\udc00", "\u1100", "\u1161", "\u212b", "u", "2", "0", "e", "{", "}", "␠", "↵", "\u2028", "\u3164", "\ufe0f"];
    let seed = 7;
    const next = () => (seed = (seed * 1103515245 + 12345) % 2147483648) % pool.length;
    const printed = new Map<string, string>();
    for (let n = 0; n < 4000; n++) {
      const value = Array.from({ length: 1 + (n % 6) }, () => pool[next()]).join("");
      const text = literal(value);
      expect(JSON.parse(text)).toBe(value);
      const seen = printed.get(text);
      if (seen !== undefined) expect(seen).toBe(value);
      printed.set(text, value);
    }
  });

  test("a very long value is shown whole", () => {
    const long = `${"x".repeat(20_000)}END`;
    expect(valueOf(exactCallSections(call({ query: long })), "rawInput.query")).toBe(JSON.stringify(long));
    const key = "k".repeat(1_000);
    expect(row(exactCallSections(call({ [key]: 1 })), `rawInput.${key}`)).toBeDefined();
  });

  test("nested input is shown field by field under its full path, in the order given", () => {
    const sections = exactCallSections(call({ options: { region: "synthetic", lines: ["a", ["b", {}]], deep: { x: { y: null } } } },
      { args: ["--flag", { n: 1 }] }));
    expect(rowsOf([sections.find(section => section.title === "调用输入")!])).toEqual([
      ["rawInput.options.region", "\"synthetic\""],
      ["rawInput.options.lines[0]", "\"a\""],
      ["rawInput.options.lines[1][0]", "\"b\""],
      ["rawInput.options.lines[1][1]", "{}"],
      ["rawInput.options.deep.x.y", "null"],
      ["args[0]", "\"--flag\""],
      ["args[1].n", "1"],
    ]);
    let deep: unknown = "leaf";
    for (let i = 0; i < 50_000; i++) deep = [deep];
    const rows = exactCallSections(call(deep)).find(section => section.title === "调用输入")!.rows;
    expect(rows).toHaveLength(1);
    expect(spansText(rows[0]!.label)).toBe(`rawInput${"[0]".repeat(50_000)}`);
  });

  test("a key that is not a plain name is quoted as a string literal", () => {
    const sections = exactCallSections(call({ "a.b": 1, "": 2, "x\u202e": 3, "x\"]": 4, "0": 5, "cafe\u0301": 6, "a b": 7 }));
    expect(rowsOf([sections.find(section => section.title === "调用输入")!]).map(([label]) => label)).toEqual([
      "rawInput[\"0\"]", "rawInput[\"a.b\"]", "rawInput[\"\"]", "rawInput[\"x\\u202e\"]", "rawInput[\"x\\\"]\"]",
      "rawInput[\"cafe\\u0301\"]", "rawInput[\"a b\"]",
    ]);
    expect(row(sections, "rawInput[\"a.b\"]")!.label).toEqual([
      { text: "rawInput" }, { text: "[", mark: "value" }, { text: "\"", mark: "value" }, { text: "a.b" }, { text: "\"", mark: "value" },
      { text: "]", mark: "value" },
    ]);
  });
});

describe("the card's own rows and the bound action", () => {
  test("an input key named like a card label is shown under 调用输入 with its full path, never as the card's row", () => {
    const sections = exactCallSections(call({ 类型: "read", 工具: "x" }));
    expect(sections.map(section => section.title)).toEqual(["", "调用输入"]);
    expect(rowsOf([sections[0]!])).toEqual([["工具", "\"run_command\""], ["类型", "\"execute\""], ["标题", "\"Run\""], ["调用 ID", "\"call_1\""]]);
    expect(rowsOf([sections[1]!])).toEqual([["rawInput.类型", "\"read\""], ["rawInput.工具", "\"x\""]]);
  });

  test("a structured value in the card's own rows is expanded, never summarised", () => {
    const a = exactCallSections({ ...call({}), name: { a: 1 }, kind: [], title: ["x", { y: null }] });
    expect(rowsOf([a[0]!])).toEqual([["工具.a", "1"], ["类型", "[]"], ["标题[0]", "\"x\""], ["标题[1].y", "null"], ["调用 ID", "\"call_1\""]]);
  });

  test("every field of the bound action is shown: its name, its directory and any other field", () => {
    const item = card("agy", call({ CommandLine: "make test" }), {
      actionKind: "command", cwd: "/display/only",
      action: { server: "agy", name: "Run", cwd: "/work/pay-core", input: call({ CommandLine: "make test" }), extra: { n: 1 } },
    });
    expect(rowsOf([item.exact!.sections[0]!])).toEqual([
      ["工具", "\"run_command\""], ["类型", "\"execute\""], ["标题", "\"Run\""], ["调用 ID", "\"call_1\""],
      ["请求名称", "\"Run\""], ["目录", "\"/work/pay-core\""], ["action.extra.n", "1"],
    ]);
    // The record's display copy of the directory is not what the card shows.
    expect(plain(item)).not.toContain("/display/only");
    expect(item.cwd).toBe("/work/pay-core");
    // Without a bound directory the card still renders, with no directory row.
    const bare = card("agy", call({ CommandLine: "make test" }), { cwd: "/display/only" });
    expect(row(bare.exact!.sections, "目录")).toBeUndefined();
    expect(bare.cwd).toBe("");
  });

  test("a call that is not an object, or a name that is not a string, still gets an exact card", () => {
    const item = card("agy", "raw text");
    expect(item.exact).toBeDefined();
    expect(rowsOf(item.exact!.sections)).toContainEqual(["action.input", "\"raw text\""]);
    const named = approval("agy", { type: "tool", action: { server: "agy", name: { a: 1 }, input: call({}) } });
    expect(rowsOf(named.exact!.sections)).toContainEqual(["请求名称.a", "1"]);
  });

  test("every field of every location is shown, in order", () => {
    const at = (line: number) => exactCallSections(call({ path: "a.ts" }, { locations: [{ path: "/work/a.ts", line }, { path: "/work/b.ts" }] }));
    expect(rowsOf([at(10).find(section => section.title === "位置")!])).toEqual([
      ["locations[0].path", "\"/work/a.ts\""], ["locations[0].line", "10"], ["locations[1].path", "\"/work/b.ts\""],
    ]);
    expect(rowsOf(at(10))).not.toEqual(rowsOf(at(11)));
    expect(rowsOf(exactCallSections(call({}, { locations: [] })))).toContainEqual(["locations", "[]"]);
  });

  test("unknown fields of the bound call are shown in full under 其他字段", () => {
    const sections = exactCallSections(call({}, { content: [{ type: "diff", oldText: "a\n", newText: "a\n\tb" }], status: null, "x y": 1 }));
    expect(rowsOf([sections.find(section => section.title === "其他字段")!])).toEqual([
      ["call.content[0].type", "\"diff\""], ["call.content[0].oldText", "\"a\\n\""], ["call.content[0].newText", "\"a\\n\\tb\""],
      ["call.status", "null"], ["call[\"x y\"]", "1"],
    ]);
  });

  test("an Antigravity and a DSH card both carry the exact view; their whole rows are also the text rows", () => {
    const input = call({ CommandLine: "make\u200b test" }, { locations: [{ path: "/w", line: 3 }] });
    for (const item of [card("agy", input), card("dsh", input)]) {
      expect(item.mediated).toBe(true);
      expect(item.tool!.args).toContainEqual(["rawInput.CommandLine", "\"make\\u200b test\""]);
      expect(item.tool!.args).toContainEqual(["locations[0].line", "3"]);
      expect(item.tool!.args).toContainEqual(["请求名称", "\"Run\""]);
    }
    const dsh = card("dsh", input);
    expect(dsh.exact).toMatchObject({ title: dsh.command, note: dsh.tool!.scopeNote });
  });
});

describe("two different bound actions never show the same", () => {
  const pairs: [string, unknown, unknown][] = [
    ["a literal \\n and a line break", "a\\nb", "a\nb"],
    ["the string \"1\" and the number 1", "1", 1],
    ["the string \"null\" and null", "null", null],
    ["the string \"true\" and true", "true", true],
    ["the string \"\" and the text \\\"\\\"", "", "\"\""],
    ["composed and decomposed é", "caf\u00e9", "cafe\u0301"],
    ["the text \\u202e and U+202E", "\\u202e", "\u202e"],
    ["the text 〔\\u202e〕 and U+202E", "〔\\u202e〕", "\u202e"],
    ["a literal ␠ and a trailing space", "ls␠", "ls "],
    ["a literal ↵ and a newline", "ls↵\n", "ls\n"],
    ["a tab and its escape text", "a\tb", "a\\tb"],
    ["a backslash before a quote", "a\\\"", "a\""],
  ];
  for (const [name, a, b] of pairs) {
    test(name, () => {
      expect(plain(card("agy", call({ q: a })))).not.toBe(plain(card("agy", call({ q: b }))));
      expect(plain(card("dsh", call({ q: a })))).not.toBe(plain(card("dsh", call({ q: b }))));
    });
  }

  test("a key a.b and a key a holding b; keys that imitate a closing quote", () => {
    expect(plain(card("agy", call({ "a.b": 1 })))).not.toBe(plain(card("agy", call({ a: { b: 1 } }))));
    expect(plain(card("agy", call({ "x\"]": { y: 1 } })))).not.toBe(plain(card("agy", call({ x: { "]": { y: 1 } } }))));
    expect(plain(card("agy", call({ "x\"][\"y": 1 })))).not.toBe(plain(card("agy", call({ x: { y: 1 } }))));
  });

  test("two different objects as the call's name, or as the action's name", () => {
    expect(plain(card("agy", { ...call({}), name: { a: 1 } }))).not.toBe(plain(card("agy", { ...call({}), name: { b: 2 } })));
    const named = (name: unknown) => approval("agy", { type: "tool", action: { server: "agy", name, input: call({}) } });
    expect(plain(named({ a: 1 }))).not.toBe(plain(named({ b: 2 })));
    expect(plain(named("A"))).not.toBe(plain(named("B")));
  });

  test("two different working directories, or one present and one absent", () => {
    const at = (cwd?: string) => approval("agy", { type: "tool", action: { server: "agy", name: "Run", input: call({}), ...(cwd !== undefined && { cwd }) } });
    expect(plain(at("/work/a"))).not.toBe(plain(at("/work/b")));
    expect(plain(at("/work/a"))).not.toBe(plain(at()));
    expect(plain(at(""))).not.toBe(plain(at()));
  });

  test("a call that is an object and one that is its JSON text", () => {
    expect(plain(card("agy", {}))).not.toBe(plain(card("agy", "{}")));
  });

  test("an explicit empty call and an omitted one", () => {
    const at = (input?: unknown) => approval("agy", { type: "tool", action: { server: "agy", name: "Run", ...(input !== undefined && { input }) } });
    expect(rowsOf(at({}).exact!.sections)).toContainEqual(["action.input", "{}"]);
    expect(rowsOf(at().exact!.sections).some(([label]) => label.startsWith("action.input"))).toBe(false);
    expect(plain(at({}))).not.toBe(plain(at()));
    expect(plain(at([]))).not.toBe(plain(at({})));
  });
});

describe("what an edit approval covers", () => {
  const edit = (kind: string) => card("agy", call({ path: "/work/a.txt" }, { kind: "edit" }), { actionKind: "edit", changes: [{ path: "/work/a.txt", kind }] });
  test("a target/replacement edit and a whole-file write each say what the approval leaves out", () => {
    expect(edit("update").exact!.notes).toEqual(["批准后会把文件里的一处旧文本换成新文本；换的是哪一处、文件其余内容是什么，不在这次批准之内。"]);
    expect(edit("edit").exact!.notes).toEqual(["批准后会写入整个文件；文件原来的内容不在这次批准之内。"]);
    expect(card("agy", call({}), { actionKind: "command" }).exact!.notes).toBeUndefined();
  });
});

describe("other runtimes' cards are as they were", () => {
  test("an ordinary tool, command and file-change card has no exact view and its usual rows", () => {
    const tool = approval("claude", { type: "tool", action: { server: "files", name: "search", input: { q: "a\u202eb", n: 1, o: { x: null } } } });
    expect(tool.exact).toBeUndefined();
    expect(tool.mediated).toBeUndefined();
    expect(tool.command).toBe("调用 MCP 工具 files.search");
    expect(tool.tool!.args).toEqual([["q", "ab"], ["n", "1"], ["o", "{\"x\":null}"]]);
    const command = approval("codex", { type: "command", command: "make test", cwd: "/work", action: { command: ["make", "test"] } });
    expect(command.exact).toBeUndefined();
    expect(command).toMatchObject({ cwd: "/work", target: { kind: "command", command: "make test" } });
    const change = approval("codex", { type: "file_change", cwd: "/work", action: {},
      changes: [{ path: "/work/a.txt", kind: "update", diff: "@@ -1 +1 @@\n-old\n+new\n" }] });
    expect(change.exact).toBeUndefined();
    expect(change).toMatchObject({ command: "编辑 /work/a.txt", counts: { added: 1, removed: 1 },
      diff: { file: "/work/a.txt", lines: [{ type: "del", oldLine: 1, text: "old" }, { type: "add", newLine: 1, text: "new" }] } });
  });
});

describe("no batch", () => {
  test("Antigravity and DSH cards are never grouped or reviewed together, even when identical", () => {
    for (const provider of ["agy", "dsh"]) {
      const entries = ["itm_1", "itm_2", "itm_3"].map(id => ({ owner: "thr_1", item: card(provider, call({ CommandLine: "make test" }), {}, id) }));
      for (const { item } of entries) {
        expect(item.offeredScopes).toContain("once");
        expect(batchKey(item)).toBeNull();
        expect(reviewEligible(item)).toBe(false);
      }
      expect(batchGroups(entries)).toEqual([]);
    }
    const plainEntries = ["itm_1", "itm_2"].map(id => ({ owner: "thr_1", item: card("claude", {}, { action: { server: "files", name: "search", input: { q: "x" } } }, id) }));
    expect(batchGroups(plainEntries)).toHaveLength(1);
  });

  test("a typed Antigravity command is never batched either", () => {
    const typed = ["itm_1", "itm_2"].map(id => ({ owner: "thr_1", item: approval("agy", {
      type: "command", command: "make test", cwd: ".", action: { command: ["make", "test"] } }, id) }));
    expect(typed.map(entry => batchKey(entry.item))).toEqual([null, null]);
    expect(batchGroups(typed)).toEqual([]);
  });
});
