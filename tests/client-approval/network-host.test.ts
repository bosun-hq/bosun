// Claude's network permission (`SandboxNetworkAccess`) as a card says it, and the rules for the agent's text on any card.
// The record is the shape bosund writes (apps/client/testing/networkApprovals.ts documents where it comes from).
import { expect, test } from "bun:test";
import { batchGroups, batchKey } from "../../apps/client/src/data/approval-batch";
import { cutNote, HOST_LIMIT, NETWORK_TITLE, plainValue, sandboxNetworkTarget, stripUntrusted } from "../../apps/client/src/data/network-host";
import { toolSearchTerms, TOOL_SEARCH_NOTE, TOOL_SEARCH_TITLE } from "../../apps/client/src/data/tool-search";
import { builtinTool, toolArgs } from "../../apps/client/src/data/tool-labels";
import { machineName } from "../../apps/client/src/data/machine-name";
import { targetPlace } from "../../apps/client/src/data/subtask-target";
import { compose } from "../../apps/client/src/notify/policy";
import { SignalTracker } from "../../apps/client/src/notify/signals";
import { approvalReceipt, approvalSubject, askedSummary, approvalDecidedLine, receiptSentence, summaryOf } from "../../apps/client/src/ui/cards/approvalView";
import type { ApprovalItem } from "../../apps/client/src/data/types";
import { BIDI, IDN, IDN_ASCII, KEYWORDS, PLAIN, SELECT, sandboxRecord, toolSearchRecord } from "../../apps/client/testing/networkApprovals";

const approval = (item: string, input: Record<string, unknown>, status: "waiting" | "completed" | "declined" = "waiting", extra = {}) =>
  sandboxRecord(item, input, status, extra) as ApprovalItem;
// The store a receipt asks about devices; none of these records names one.
const store = { terminalClientId: "dev_me", source: {}, approvalNotes: () => ({}) } as never;

test("a plain host is the main line, with a port when the input has one", () => {
  expect(sandboxNetworkTarget({ host: PLAIN })).toEqual({ text: PLAIN });
  expect(sandboxNetworkTarget({ host: PLAIN, port: 8443 })).toEqual({ text: `${PLAIN}:8443` });
  expect(sandboxNetworkTarget({ host: `${PLAIN}:8443` })).toEqual({ text: `${PLAIN}:8443` });
  expect(sandboxNetworkTarget({ host: "Example.COM:443" })).toEqual({ text: "example.com:443" });
  expect(sandboxNetworkTarget({ host: "[::1]:8080" })).toEqual({ text: "[::1]:8080" });
  expect(sandboxNetworkTarget({ host: "::1" })).toEqual({ text: "[::1]" });
  expect(sandboxNetworkTarget({ host: "*.example.test" })).toEqual({ text: "*.example.test" });
});

test("direction marks and invisible characters are removed, and it says so", () => {
  const shown = sandboxNetworkTarget({ host: BIDI });
  expect(shown.text).toBe("pay.example.testgpj.evil.test");
  expect(shown.note).toBe("已移除不可见字符");
  for (const bad of ["\u202a", "\u202e", "\u2066", "\u2069", "\u200b", "\u200f", "\ufeff", "\u0000", "\u001b", "\u0085", "\u009f", "\u2028"]) {
    expect(sandboxNetworkTarget({ host: `a${bad}b.test` }).text).toBe("ab.test");
    expect(stripUntrusted(`a${bad}b`)).toEqual({ text: "ab", removed: true });
  }
  expect(plainValue("a\nb\t c\u202e")).toBe("a b c");
});

test("an internationalised host is shown in its ASCII form, so a look-alike letter cannot pass for a Latin one", () => {
  expect(sandboxNetworkTarget({ host: IDN })).toEqual({ text: IDN_ASCII, note: "已转为 ASCII（punycode）形式" });
  expect(IDN_ASCII).not.toBe(PLAIN);
});

test("a host that does not parse is shown as sent, cleaned, and marked; a missing host says so", () => {
  expect(sandboxNetworkTarget({ host: "a b/c?x" })).toEqual({ text: "a b/c?x", note: "无法解析为主机名，按原样显示" });
  expect(sandboxNetworkTarget({ host: "x.test:99999" }).note).toBe("无法解析为主机名，按原样显示");
  expect(sandboxNetworkTarget({ host: "x.test", port: "abc" }).note).toBe("无法解析为主机名，按原样显示");
  expect(sandboxNetworkTarget({ host: "user@evil.test" }).note).toBe("无法解析为主机名，按原样显示");
  expect(sandboxNetworkTarget({ host: "https://evil.test/x" }).note).toBe("无法解析为主机名，按原样显示");
  expect(sandboxNetworkTarget({})).toEqual({ text: "没有给出主机名" });
  expect(sandboxNetworkTarget(null)).toEqual({ text: "没有给出主机名" });
  // Never shortened: a long host is shown whole, and wraps.
  const long = `${"a".repeat(60)}.${"b".repeat(60)}.example.test`;
  expect(sandboxNetworkTarget({ host: long }).text).toBe(long);
});

test("the card of the recorded request: title, host as the main line, the host in what is read aloud, no English reason", () => {
  const item = approval("itm_net", { host: PLAIN });
  expect(item.networkHost).toEqual({ text: PLAIN });
  expect(item.tool?.label).toBe(PLAIN);
  expect(item.tool?.args).toEqual([]);
  expect(item.reason).toBe("");
  expect(item.command).toBe(`${NETWORK_TITLE} ${PLAIN}`);
  expect(approvalSubject(item)).toBe(PLAIN);
  expect(askedSummary(item)).toBe(`${NETWORK_TITLE} ${PLAIN}`);
  expect(item.rejectDecision).toBe("decline");
  // The whole input stays behind 查看原始参数.
  expect(item.raw).toBe(JSON.stringify({ host: PLAIN }, null, 2));
  const spoof = approval("itm_bidi", { host: BIDI });
  expect(spoof.command).toBe(`${NETWORK_TITLE} pay.example.testgpj.evil.test`);
  expect(spoof.tool?.scopeNote).toBe("已移除不可见字符");
  const idn = approval("itm_idn", { host: IDN });
  expect(idn.tool?.label).toBe(IDN_ASCII);
  expect(approval("itm_port", { host: PLAIN, port: 8443 }).tool?.label).toBe(`${PLAIN}:8443`);
});

test("another field of the input still reads as its own row", () => {
  expect(approval("itm_x", { host: PLAIN, protocol: "https" }).tool?.args).toEqual([["protocol", "https"]]);
});

test("the decided receipt names the host", () => {
  const done = approval("itm_done", { host: PLAIN }, "completed", { resolution: { decision: "approve_once", by: "dev_me", at: 1700000000000 } });
  expect(receiptSentence(approvalReceipt(store, done))).toBe(`你批准了 ${NETWORK_TITLE} ${PLAIN}`);
  expect(approvalDecidedLine(store, done)).toContain(`${NETWORK_TITLE} ${PLAIN}`);
  const declined = approval("itm_no", { host: BIDI }, "declined", { resolution: { decision: "decline", by: "policy", at: 1 } });
  expect(summaryOf(declined)).toBe(`${NETWORK_TITLE} pay.example.testgpj.evil.test`);
});

/** The names a notification takes, from the same label functions the app uses. */
const names = (title: string) => ({
  titleOf: () => title,
  machine: (id: string) => machineName(null, id),
  place: (item: { target: string; machineId?: string }) => targetPlace(item, [], () => undefined),
});

test("a notification never carries the host, whether or not content is shown", () => {
  const tracker = new SignalTracker(names("支付回调偶发 500"));
  const item = approval("itm_notify", { host: PLAIN });
  const signals = tracker.take({ type: "item", threadId: "t-pay", item } as never);
  expect(signals).toHaveLength(1);
  for (const showContent of [true, false]) {
    const text = JSON.stringify(compose("approval:t-pay", signals, showContent));
    expect(text).not.toContain(PLAIN);
    expect(text).not.toContain("example");
    expect(text).toContain("等你批准");
  }
});

test("tool names with their own copy, and the ones that fall through to the generic rows", () => {
  const bespoke = ["Read", "Edit", "MultiEdit", "Write", "NotebookEdit", "Bash", "Grep", "Glob", "LS", "WebFetch", "WebSearch", "Task", "Agent"];
  for (const name of bespoke) expect(builtinTool("claude", name, {})).toBeDefined();
  for (const name of ["SandboxNetworkAccess", "BashOutput", "KillShell", "Skill", "TodoWrite", "SlashCommand"]) expect(builtinTool("claude", name, {})).toBeUndefined();
});

test("the generic rows show every field the agent sent, readably and safely", () => {
  const rows = toolArgs({
    query: "weather\u202e in", limit: 5, dry: false, nested: { a: [1, 2], b: "x" }, empty: "  ", nothing: null,
    long: "x".repeat(300), "na\u200bme": "v\nw",
  });
  expect(rows.map(([key]) => key)).toEqual(["关键词", "limit", "dry", "nested", "long", "name"]);
  expect(rows[0]![1]).toBe("weather in");
  expect(rows[3]![1]).toBe('{"a":[1,2],"b":"x"}');
  expect(rows[4]![1]).toBe(`${"x".repeat(199)}…`);
  expect(rows[5]![1]).toBe("v w");
});

test("a name that normalises says what it was written as; ports that disagree are both shown; non-ASCII always says so", () => {
  expect(sandboxNetworkTarget({ host: "0x7f.1" })).toEqual({ text: "127.0.0.1", note: "已规范化，原写法 0x7f.1" });
  expect(sandboxNetworkTarget({ host: "2130706433" })).toEqual({ text: "127.0.0.1", note: "已规范化，原写法 2130706433" });
  expect(sandboxNetworkTarget({ host: "127.1" })).toEqual({ text: "127.0.0.1", note: "已规范化，原写法 127.1" });
  expect(sandboxNetworkTarget({ host: "1.2.3" })).toEqual({ text: "1.2.0.3", note: "已规范化，原写法 1.2.3" });
  expect(sandboxNetworkTarget({ host: "[0:0:0:0:0:0:0:1]" }).note).toBe("已规范化，原写法 [0:0:0:0:0:0:0:1]");
  // Letter case alone is not a rewrite worth a note.
  expect(sandboxNetworkTarget({ host: "API.Example.TEST" })).toEqual({ text: PLAIN });
  expect(sandboxNetworkTarget({ host: `${PLAIN}:8443`, port: 443 })).toEqual({ text: `${PLAIN}:443`, note: "主机名里写的端口是 8443，参数里的端口是 443，两者不一致" });
  expect(sandboxNetworkTarget({ host: `${PLAIN}:443`, port: 443 })).toEqual({ text: `${PLAIN}:443` });
  // Not a hostname, but its name part is still shown in ASCII, and any other non-ASCII is said.
  expect(sandboxNetworkTarget({ host: "b\u00fccher.test/p\u00e4th" })).toEqual({
    text: "xn--bcher-kva.test/p\u00e4th", note: "无法解析为主机名，按原样显示；已转为 ASCII（punycode）形式；含非 ASCII 字符" });
  expect(sandboxNetworkTarget({ host: "a b\u00fc" }).note).toBe("无法解析为主机名，按原样显示；含非 ASCII 字符");
});

test("two network permissions are never a batch: not two hosts, and not the same host twice", () => {
  const items = [PLAIN, "registry.npmjs.org", PLAIN].map((host, i) => approval(`itm_b${i}`, { host }));
  for (const item of items) expect(batchKey(item)).toBeNull();
  expect(batchGroups(items.map((item) => ({ owner: "t", item })))).toEqual([]);
});

test("ToolSearch: the terms in full, a select list one name a line, max_results, the note and the receipt name", () => {
  const select = toolSearchTerms({ query: SELECT, max_results: 5 });
  expect(select.select).toBe(true);
  expect(select.names).toEqual(SELECT.slice("select:".length).split(","));
  expect(select.names.at(-1)).toBe("mcp__github__create_pull_request_review_comment");
  expect(select.maxResults).toBe(5);
  expect(toolSearchTerms({ query: KEYWORDS })).toEqual({ names: [KEYWORDS], select: false });
  expect(toolSearchTerms({ query: "a\u202eb,c" })).toEqual({ names: ["ab,c"], select: false, note: "已移除不可见字符" });
  expect(toolSearchTerms({ query: "select:a,\u200bb\n,c" }).names).toEqual(["a", "b", "c"]);
  expect(toolSearchTerms({})).toEqual({ names: ["（没有给出）"], select: false });
  const item = toolSearchRecord("itm_ts", { query: SELECT, max_results: 5 });
  expect(item.toolSearch).toEqual(select);
  expect(item.command).toBe(`${TOOL_SEARCH_TITLE} ${select.names.join("、")}`);
  expect(item.reason).toBe("");
  expect(item.tool?.args).toEqual([]);
  expect(item.raw).toBe(JSON.stringify({ query: SELECT, max_results: 5 }, null, 2));
  expect(askedSummary(item as ApprovalItem)).toBe(item.command);
  expect(approvalSubject(item as ApprovalItem)).toBe(select.names.join("\n"));
  expect(TOOL_SEARCH_NOTE).toBe("只是查找工具，不会运行它们。");
  const done = toolSearchRecord("itm_ts_done", { query: KEYWORDS }, "completed", { resolution: { decision: "approve_once", by: "policy", at: 1 } });
  expect(receiptSentence(approvalReceipt(store, done as ApprovalItem))).toBe(`策略批准了 ${TOOL_SEARCH_TITLE} ${KEYWORDS}`);
});

test("two tool lookups are never a batch: different queries, and the same query twice", () => {
  const items = [SELECT, KEYWORDS, KEYWORDS].map((query, i) => toolSearchRecord(`itm_q${i}`, { query }));
  for (const item of items) expect(batchKey(item as ApprovalItem)).toBeNull();
  expect(batchGroups(items.map((item) => ({ owner: "t", item: item as ApprovalItem })))).toEqual([]);
});

test("a notification names no tool and no term, for a network permission or a lookup", () => {
  const tracker = new SignalTracker(names("t"));
  for (const item of [toolSearchRecord("itm_n1", { query: SELECT }), approval("itm_n2", { host: PLAIN })]) {
    const signals = tracker.take({ type: "item", threadId: "t-pay", item } as never);
    const text = JSON.stringify(compose("approval:t-pay", signals, true));
    for (const leak of ["mcp__", "select", "ToolSearch", "查找", PLAIN, "SandboxNetworkAccess"]) expect(text).not.toContain(leak);
  }
});

test("a trailing dot is a real name and is kept; full-width input is half-width, not punycode; a port with leading zeros says so", () => {
  expect(sandboxNetworkTarget({ host: "api.example.test." })).toEqual({ text: "api.example.test.", note: "末尾的点已保留" });
  expect(sandboxNetworkTarget({ host: "api.example.test.:443" })).toEqual({ text: "api.example.test.:443", note: "末尾的点已保留" });
  // Full-width letters and an ideographic full stop fold to ASCII: no xn-- appears, so it does not say punycode.
  expect(sandboxNetworkTarget({ host: "ａｐｉ。example.test" })).toEqual({ text: "api.example.test", note: "已转为半角" });
  expect(sandboxNetworkTarget({ host: IDN }).note).toBe("已转为 ASCII（punycode）形式");
  expect(sandboxNetworkTarget({ host: `${PLAIN}:0443` })).toEqual({ text: `${PLAIN}:443`, note: "已规范化，原写法 端口 0443" });
  expect(sandboxNetworkTarget({ host: PLAIN, port: "0443" })).toEqual({ text: `${PLAIN}:443`, note: "已规范化，原写法 端口 0443" });
});

test("an over-long host or query is cut with a visible note, never silently", () => {
  const long = `${"a".repeat(HOST_LIMIT)}.example.test`;
  const host = sandboxNetworkTarget({ host: long });
  expect(host.note).toContain(cutNote(long.length));
  expect(host.text.length).toBeLessThanOrEqual(HOST_LIMIT + 8);
  const query = `select:${"mcp__a__b,".repeat(5000)}`;
  const terms = toolSearchTerms({ query });
  expect(terms.note).toBe(cutNote(query.length));
  expect(terms.names.length).toBeLessThan(5001);
  expect(toolSearchTerms({ query: "select:a" }).note).toBeUndefined();
  // The cut is never between the halves of a surrogate pair.
  const pair = sandboxNetworkTarget({ host: `${"a".repeat(HOST_LIMIT - 1)}\u{1f600}` }).text;
  expect(/[\ud800-\udbff]$/.test(pair)).toBe(false);
});
