// The batch bar's rules, without a window: which requests share a group (the exact same scope), what is excluded,
// that a confirmation is a snapshot, and when a decision counts as done.
import { expect, test } from "bun:test";
import { parseRecordBody, type RecordBody } from "@bosun/protocol";
import {
  batchGroups, batchKey, batchOutcome, batchSnapshot, digestText, failureReason, foldCommand, samePin, shortId,
} from "../../apps/client/src/data/approval-batch.ts";
import { networkApprovalLines } from "../../apps/client/src/data/network-approval.ts";
import { timelineItem } from "../../apps/client/src/data/record-view.ts";
import type { ApprovalItem } from "../../apps/client/src/data/types.ts";

const ONCE = { scope: ["once"], choices: ["approve_once", "decline"] };
const diff = (file: string, after = "b") => `--- a/${file}\n+++ b/${file}\n@@ -1 +1 @@\n-a\n+${after}\n`;

function approval(item: string, status: RecordBody["status"], data: RecordBody["data"]): ApprovalItem {
  const body = parseRecordBody({ item, kind: "approval_request", status, ts: 1, run: "run_1",
    data: { request: `apr_${item}`, bind: `bind_${item}`, reason: null, ...data } });
  const shown = timelineItem(body);
  if (shown?.kind !== "approval") throw new Error("expected an approval");
  return shown;
}
const command = (item: string, shell: string, extra: Record<string, unknown> = {}) =>
  approval(item, "waiting", { type: "command", tool: "Bash", cwd: ".", command: { shell }, action: {}, ...ONCE, ...extra });
const edit = (item: string, ...files: string[]) =>
  approval(item, "waiting", { type: "file_change", tool: "Edit", cwd: ".", ...ONCE,
    changes: files.map((path) => ({ path, kind: "update", additions: 1, deletions: 1, diff: diff(path) })) });
const editWith = (item: string, file: string, extra: { after?: string; cwd?: string; tool?: string; kind?: string }) =>
  approval(item, "waiting", { type: "file_change", tool: extra.tool ?? "Edit", cwd: extra.cwd ?? ".", ...ONCE,
    changes: [{ path: file, kind: extra.kind ?? "update", additions: 1, deletions: 1, diff: diff(file, extra.after) }] });
const network = (item: string, host?: string, port?: number, protocol?: string, extra = {}) =>
  approval(item, "waiting", { type: "network", tool: "WebFetch", cwd: ".", action: {
    hosts: host ? [host] : [], ports: port === undefined ? [] : [port],
    ...(protocol && { network: { host, protocol } }), ...extra,
  }, ...ONCE });
const read = (item: string, file: string) =>
  approval(item, "waiting", { type: "tool", tool: "Read", action: { server: "claude", name: "Read", input: { file_path: file } }, ...ONCE });
const mcp = (item: string, args: Record<string, unknown>) =>
  approval(item, "waiting", { type: "tool", tool: "deploy", action: { server: "berth", name: "deploy", input: args }, ...ONCE });
const without = (item: ApprovalItem, key: "request" | "approvalBind"): ApprovalItem => {
  const { [key]: _removed, ...rest } = item;
  return rest as ApprovalItem;
};
const entries = (...items: ApprovalItem[]) => items.map((item) => ({ item, owner: "thread" }));
const ids = (...items: ApprovalItem[]) => batchGroups(entries(...items)).map((g) => g.entries.map((e) => e.item.id));

test("requests share a group only with the exact same scope", () => {
  // Commands: the same line only, and in the same directory.
  expect(ids(command("a", "git status"), command("b", "git status"), command("c", "git log"))).toEqual([["a", "b"]]);
  expect(ids(command("a", "git status"), command("b", "git status --short"))).toEqual([]);
  expect(ids(command("a", "git status"), command("b", "git status", { cwd: "scripts" }))).toEqual([]);
  expect(ids(command("a", "git status"), command("b", "git status", { tool: "Other" }))).toEqual([]);
  // Network: the same bound action with an explicit endpoint.
  expect(ids(network("a", "x.dev", 443, "https"), network("b", "x.dev", 443, "https"),
    network("c", "x.dev", 443, "socks5Udp"), network("d", "x.dev", 9443, "https"))).toEqual([["a", "b"]]);
  const portless = network("a", "x.dev", undefined, "https");
  expect(ids(portless, network("b", "x.dev", undefined, "https"))).toEqual([]);
  expect(networkApprovalLines(portless)).toEqual(["主机：x.dev", "协议：https", "网络端点信息不完整，需逐项审批"]);
  expect(networkApprovalLines(network("a", "x.dev", 443, "socks5Udp"))).toEqual(["socks5Udp x.dev:443"]);
  // One file: the same file and the same change.
  expect(ids(edit("a", "math.ts"), edit("b", "math.ts"), edit("c", "other.ts"))).toEqual([["a", "b"]]);
  // Tools: the same tool with the same arguments.
  expect(ids(read("a", "/w/README.md"), read("b", "/w/README.md"), read("c", "/w/math.ts"))).toEqual([["a", "b"]]);
  expect(ids(mcp("a", { env: "staging" }), mcp("b", { env: "staging" }), mcp("c", { env: "production" }))).toEqual([["a", "b"]]);
  // Different kinds never mix.
  expect(ids(command("a", "git status"), read("b", "git status"))).toEqual([]);
});

test("distinct network actions with the same displayed endpoint stay individual", () => {
  const staged = (item: string) => network(item, "x.dev", 443, "https", { environmentId: "staging" });
  const deployed = (item: string) => network(item, "x.dev", 443, "https", { environmentId: "production" });
  expect(batchKey(staged("a"))?.key).not.toBe(batchKey(deployed("c"))?.key);
  expect(ids(staged("a"), staged("b"), deployed("c"))).toEqual([]);
  expect(ids(staged("a"), staged("b"), deployed("c"), deployed("d"))).toEqual([]);
  const declineOnly = approval("e", "waiting", { type: "network", tool: "WebFetch", cwd: ".", action: {
    hosts: ["x.dev"], ports: [443], network: { host: "x.dev", protocol: "https" }, environmentId: "production",
  }, ...ONCE, choices: ["decline"] });
  expect(batchKey(declineOnly)).toBeNull();
  expect(ids(staged("a"), staged("b"), declineOnly)).toEqual([]);
  expect(batchGroups(entries(staged("a"), staged("b"), deployed("c")), new Set(["c"]))).toEqual([]);
});

test("browser consent shows the complete bound URL and excludes each call from batch approval", () => {
  const common = `https://example.com/${"folder/".repeat(50)}`;
  const browser = (item: string, url: string) => approval(item, "waiting", {
    type: "tool", tool: "mcp:chrome-devtools.new_page", actionKind: "mcp",
    action: {
      server: "chrome-devtools", name: "new_page",
      inputDigest: "a".repeat(43), input: { url, isolatedContext: "qa-preview" },
    },
    ...ONCE,
  });
  const first = browser("a", common + "a");
  const second = browser("b", common + "b");
  expect(first.onceOnly).toBe(true);
  expect(first.tool?.args).toContainEqual(["url", JSON.stringify(common + "a")]);
  expect(first.tool?.args).toContainEqual(["isolatedContext", JSON.stringify("qa-preview")]);
  expect(second.tool?.args).toContainEqual(["url", JSON.stringify(common + "b")]);
  expect(first.exact?.note).toBe("仅此一次");
  expect(first.offeredScopes).toEqual(["once"]);
  expect(ids(first, second)).toEqual([]);
  expect(batchKey(first)).toBeNull();
});

test("a group's label states the exact scope it shares", () => {
  const [command_, read_, edit_, network_] = [
    batchGroups(entries(command("a", "git status"), command("b", "git status"))),
    batchGroups(entries(read("a", "/w/README.md"), read("b", "/w/README.md"))),
    batchGroups(entries(edit("a", "math.ts"), edit("b", "math.ts"))),
    batchGroups(entries(network("a", "x.dev", 443, "https"), network("b", "x.dev", 443, "https"),
      network("c", "x.dev", 443, "https"))),
  ].map((groups) => groups[0]!.label);
  expect(command_).toBe("2 个相同命令「git status」等你批准");
  expect(read_).toBe("2 次相同调用「读取 README.md」等你批准");
  expect(edit_).toBe("2 次相同改动「编辑 math.ts」等你批准");
  expect(network_).toBe("3 个相同网络访问「https x.dev:443」等你批准");
});

test("requests that carry risk the person has not seen are never offered", () => {
  const ok = command("ok", "git status");
  expect(batchKey(ok)).not.toBeNull();
  // A request that changes several files has a card of its own, even when two of them are alike.
  expect(ids(edit("a", "a.ts", "b.ts"), edit("b", "a.ts", "b.ts"))).toEqual([]);
  expect(batchKey(edit("c", "a.ts", "b.ts"))).toBeNull();
  expect(batchKey(edit("d", "a.ts"))).not.toBeNull();
  // Not offered once, not pending, no request or bind to pin, permissions, details that did not load.
  expect(batchKey(command("a", "git status", { choices: ["decline"] }))).toBeNull();
  expect(batchKey(command("a", "git status", { scope: ["session"] }))).toBeNull();
  expect(batchKey({ ...ok, state: "approved" })).toBeNull();
  expect(batchKey(without(ok, "request"))).toBeNull();
  expect(batchKey(without(ok, "approvalBind"))).toBeNull();
  expect(batchKey(command("a", "git status", { type: "permissions" }))).toBeNull();
  expect(batchKey(command("a", ""))).toBeNull();
  expect(batchKey(network("a"))).toBeNull();
  expect(batchKey({ ...ok, subagent: "itm_agent" } as ApprovalItem)).toBeNull();
  expect(batchKey(approval("a", "waiting", { type: "tool", tool: "x", action: { server: "bosun", name: "dispatch", input: {} }, ...ONCE }))).toBeNull();
});

test("a confirmation is a snapshot: later arrivals and changes are not in it", () => {
  const one = command("a", "git status");
  const two = command("b", "git status");
  const [group] = batchGroups(entries(one, two));
  const snapshot = batchSnapshot(group!);
  expect(snapshot.entries.map(({ item }) => [item.id, item.request, item.approvalBind])).toEqual([
    ["a", "apr_a", "bind_a"], ["b", "apr_b", "bind_b"],
  ]);
  // A request that arrives later groups on its own; the snapshot keeps what the person saw.
  const later = batchGroups(entries(one, two, command("c", "git status"), command("d", "git status")), new Set(snapshot.entries.map(({ item }) => item.id)));
  expect(later.map((g) => g.entries.map((e) => e.item.id))).toEqual([["c", "d"]]);
  expect(snapshot.entries).toHaveLength(2);
  // Changing a request afterwards does not change the snapshot, and the pin no longer matches it.
  const changed = { ...two, approvalBind: "bind_other" };
  expect(snapshot.entries[1]!.item.approvalBind).toBe("bind_b");
  expect(samePin(snapshot.entries[1]!.item, changed)).toBe(false);
  expect(samePin(snapshot.entries[1]!.item, { ...two, request: "apr_other" })).toBe(false);
  expect(samePin(snapshot.entries[1]!.item, two)).toBe(true);
  expect(samePin(snapshot.entries[1]!.item, undefined)).toBe(false);
});

test("only approve_once recorded for that request counts as done", () => {
  const pinned = command("a", "git status");
  const decided = (state: "approved" | "declined", decision: string): ApprovalItem =>
    ({ ...pinned, state, decision: { by: "dev_1", decision } });
  expect(batchOutcome(pinned, pinned)).toEqual({ status: "pending" });
  expect(batchOutcome(pinned, decided("approved", "approve_once"))).toEqual({ status: "done" });
  // Declined, cancelled, approved some other way, changed and gone are all not done, and say why.
  expect(batchOutcome(pinned, decided("declined", "decline"))).toEqual({ status: "failed", why: "已被拒绝" });
  expect(batchOutcome(pinned, decided("declined", "cancel"))).toEqual({ status: "failed", why: "已取消" });
  expect(batchOutcome(pinned, decided("approved", "approve_session"))).toEqual({ status: "failed", why: "不是仅此一次的批准" });
  expect(batchOutcome(pinned, { ...decided("approved", "approve_once"), request: "apr_other" })).toEqual({ status: "failed", why: "请求已变化" });
  expect(batchOutcome(pinned, { ...decided("approved", "approve_once"), approvalBind: "bind_other" })).toEqual({ status: "failed", why: "请求已变化" });
  expect(batchOutcome(pinned, { ...pinned, state: "approved" })).toEqual({ status: "failed", why: "不是仅此一次的批准" });
  expect(batchOutcome(pinned, undefined)).toEqual({ status: "failed", why: "已不在时间线上" });
});

test("a writer's rejection code is named, and an unknown one is not made up", () => {
  expect(failureReason({ code: "bind_mismatch" })).toBe("请求已变化");
  expect(failureReason({ code: "unknown_request" })).toBe("已不在等待");
  expect(failureReason({ code: "busy" })).toBe("机器正忙");
  expect(failureReason({ code: "something_new" })).toBe("");
  expect(failureReason(new Error("x"))).toBe("");
  expect(shortId("apr_short")).toBe("apr_short");
  expect(shortId("apr_0123456789abcdef0123")).toBe("apr_01…ef0123");
});

test("file changes group only with the same patch, directory and tool", () => {
  // Same path, identical patch, same directory and tool: one group.
  expect(ids(editWith("a", "math.ts", {}), editWith("b", "math.ts", {}))).toEqual([["a", "b"]]);
  // Same path, different patches: two requests that must not share a label or a confirmation.
  expect(ids(editWith("a", "math.ts", {}), editWith("b", "math.ts", { after: "c" }))).toEqual([]);
  expect(ids(editWith("a", "math.ts", {}), editWith("b", "math.ts", { after: "c" }), editWith("c", "math.ts", { after: "c" }))).toEqual([["b", "c"]]);
  // Same path and patch, but another directory, another tool or another kind of change.
  expect(ids(editWith("a", "math.ts", {}), editWith("b", "math.ts", { cwd: "scripts" }))).toEqual([]);
  expect(ids(editWith("a", "math.ts", {}), editWith("b", "math.ts", { tool: "Write" }))).toEqual([]);
  expect(ids(editWith("a", "math.ts", {}), editWith("b", "math.ts", { kind: "add" }))).toEqual([]);
  // The digest follows the canonical changes: path, kind, counts and patch.
  expect(editWith("a", "math.ts", {}).changeHash).toBe(editWith("b", "math.ts", {}).changeHash);
  expect(editWith("a", "math.ts", {}).changeHash).not.toBe(editWith("b", "math.ts", { after: "c" }).changeHash);
  expect(digestText("a")).not.toBe(digestText("b"));
  expect(digestText("a")).toBe(digestText("a"));
  // A change without its digest is not offered.
  const { changeHash: _hash, ...bare } = editWith("a", "math.ts", {});
  expect(batchKey(bare as ApprovalItem)).toBeNull();
});

test("commands group by the exact line, directory and tool", () => {
  expect(ids(command("a", "git status"), command("b", "git status"))).toEqual([["a", "b"]]);
  expect(ids(command("a", "git status"), command("b", "git status", { cwd: "scripts" }))).toEqual([]);
  expect(ids(command("a", "git status"), command("b", "git status", { tool: "Other" }))).toEqual([]);
});

test("a long command is cut only with a way to read the rest", () => {
  const short = "git status";
  const hundred = `bun test ${"x".repeat(95)}`;
  const long = `echo ${"segment ".repeat(40)}TAILMARK`;
  const lines = ["one", "two", "three", "four"].join("\n");
  // Up to three lines and 240 characters are shown whole, however long the label in the bar is.
  expect(foldCommand(short)).toEqual({ text: short, folded: false });
  expect(foldCommand(hundred)).toEqual({ text: hundred, folded: false });
  // More than that is cut with an ellipsis and marked folded, so the confirmation offers 展开.
  expect(foldCommand(long).folded).toBe(true);
  expect(foldCommand(long).text.length).toBeLessThanOrEqual(240);
  expect(foldCommand(long).text.endsWith("…")).toBe(true);
  expect(foldCommand(lines)).toEqual({ text: "one\ntwo\nthree…", folded: true });
});
