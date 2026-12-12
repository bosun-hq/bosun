// The safety of the approval card's remembered scopes (#450): a remembered approval is an EXACT grant, so the card
// shows exactly the bound action and nothing broader; a durable grant is confirmed, pinned to the request, its bind
// and the scopes offered; a confirmation that no longer matches the current record sends nothing.
import { expect, test } from "bun:test";
import { parseRecordBody, type RecordBody } from "@bosun/protocol";
import {
  argvText, canonicalJson, CHANGED_NOTICE, checkPin, confirmText, durableChoices, exactAction, offeredList, pinOf,
} from "../../apps/client/src/data/approval-confirm.ts";
import { timelineItem } from "../../apps/client/src/data/record-view.ts";
import type { ApprovalItem } from "../../apps/client/src/data/types.ts";

const FULL = { choices: ["approve_once", "approve_session", "decline"], scope: ["once", "session", "project", "machine"] };

function approval(item: string, data: RecordBody["data"], status: RecordBody["status"] = "waiting", native?: RecordBody["native"]): ApprovalItem {
  const parsed = timelineItem(parseRecordBody({ item, kind: "approval_request", data: { bind: `bind_${item}`, request: `apr_${item}`, ...data }, status, ts: 1, run: "run_1", native }));
  if (parsed?.kind !== "approval") throw new Error("not an approval");
  return parsed;
}

const command = (argv: string[], extra: Record<string, unknown> = {}) =>
  approval("c1", { type: "command", tool: "Bash", reason: null, cwd: ".", command: argv, action: { command: argv }, ...FULL, ...extra });

// (1) The preview is the bound action, never a prefix or a directory.
test("a command is previewed exactly as bound, never as a prefix", () => {
  expect(exactAction(command(["bun", "test", "src/math.test.ts"]))).toBe("运行 bun test src/math.test.ts");
  expect(exactAction(command(["git", "log", "--oneline"]))).toBe("运行 git log --oneline");
  expect(exactAction(command(["ls", "-la"]))).toBe("运行 ls -la");
  expect(exactAction(command(["rm", "-rf", "build"]))).toBe("运行 rm -rf build");
  for (const item of [command(["bun", "test", "x"]), command(["ls"])]) {
    expect(exactAction(item)).not.toMatch(/:\*|\*\*|Bash\(/);
  }
});

test("argument boundaries and the working directory are kept", () => {
  expect(argvText(["echo", "a b", "it's", ""])).toBe(`echo 'a b' 'it'\\''s' ''`);
  expect(exactAction(command(["rm", "-rf", "build dir"]))).toBe("运行 rm -rf 'build dir'");
  expect(exactAction(command(["make"], { cwd: "scripts" }))).toBe("运行 make（目录：scripts）");
});

test("a file edit names its path, a read its whole path, an MCP tool its arguments", () => {
  const edit = approval("e1", { type: "file_change", tool: "Edit", reason: null, cwd: ".", ...FULL,
    changes: [{ path: "src/ui/panel.ts", kind: "update", additions: 1, deletions: 1, diff: "--- a/src/ui/panel.ts\n+++ b/src/ui/panel.ts\n@@ -1 +1 @@\n-a\n+b\n" }] });
  expect(exactAction(edit)).toBe("编辑 src/ui/panel.ts");
  const several = approval("e2", { type: "file_change", tool: "Edit", reason: null, cwd: ".", ...FULL,
    changes: [{ path: "src/a.ts", kind: "update", diff: "x" }, { path: "docs/b.md", kind: "update", diff: "y" }] });
  expect(exactAction(several)).toBe("修改 src/a.ts、docs/b.md");
  const created = approval("e3", { type: "file_change", tool: "Write", reason: null, cwd: ".", actionKind: "create", ...FULL,
    changes: [{ path: "src/new.ts", kind: "add", diff: "x" }] });
  expect(exactAction(created)).toBe("新建 src/new.ts");
  const read = approval("r1", { type: "tool", tool: "Read", reason: null, ...FULL,
    action: { server: "claude", name: "Read", input: { file_path: "/work/demo/src/math.ts" } } });
  expect(exactAction(read)).toBe("读取 /work/demo/src/math.ts");
  const mcp = approval("m1", { type: "tool", tool: "mcp__berth__deploy", reason: null, ...FULL,
    action: { server: "berth", name: "deploy", registration: "mcp_berth", risk: "write", input: { service: "relay" } } });
  expect(exactAction(mcp)).toBe("调用 berth.deploy {\"service\":\"relay\"}");
});

test("what the card says it remembers is the exact action with its scope", () => {
  const item = command(["bun", "test", "src/math.test.ts"]);
  expect(confirmText(item, "project")).toBe("将记住这一个精确操作：运行 bun test src/math.test.ts · 范围：此项目");
  expect(confirmText(item, "session")).toBe("将记住这一个精确操作：运行 bun test src/math.test.ts · 范围：本会话");
  expect(confirmText(item, "machine")).toBe("将记住这一个精确操作：运行 bun test src/math.test.ts · 范围：这台机器");
  const mcp = approval("m2", { type: "tool", tool: "mcp__berth__list", reason: null, choices: ["approve_once", "decline"], scope: ["once", "server_readonly"],
    action: { server: "berth", name: "list", registration: "mcp_berth", risk: "read", input: {} } });
  expect(confirmText(mcp, "server_readonly")).toBe("将记住：信任 berth 的所有只读工具 · 范围：这台机器");
});

test("the native Codex session confirmation names every path covered by the patch grant", () => {
  const edit = approval("native_patch", {
    type: "file_change", choices: ["approve_once", "approve_session", "decline"], scope: ["once", "session"],
    action: { grantRoot: null },
    changes: [
      { path: "src/old.ts", movePath: "src/new.ts", kind: "update", diff: "patch" },
      { path: "src/other.ts", kind: "update", diff: "patch" },
    ],
  }, "waiting", { provider: "codex", thread: "thread-fixture", item: "patch-fixture" });
  expect(durableChoices(edit)).toEqual({ session: true, remember: [], serverReadonly: false });
  expect(confirmText(edit, "session")).toBe("本会话内，Codex 可多次对 src/old.ts、src/new.ts、src/other.ts 应用不同的补丁。恢复会话后可能再次询问。");
});

test("a native patch root is visible in full, while the writer's exact workspace rule stays exact", () => {
  const patch = (grantRoot: string, scope: string[]) => approval("root_patch", {
    type: "file_change", ...FULL, scope, action: { grantRoot },
    changes: [{ path: "src/page.ts", kind: "update", diff: "patch" }],
  }, "waiting", { provider: "codex", thread: "thread-fixture", item: "patch-fixture" });
  const native = patch("/work/src", ["once", "session"]);
  expect(durableChoices(native)).toEqual({ session: true, remember: [], serverReadonly: false });
  expect(confirmText(native, "session")).toBe("Codex 请求在本会话内写入目录 /work/src。除本次修改的 src/page.ts 外，还可能写入该目录中的其他文件。恢复会话后可能再次询问。");
  expect(confirmText(patch("/work/\u202esrc", ["once", "session"]), "session")).toContain("/work/\\u{202e}src");
  const exact = patch("/work", FULL.scope);
  expect(confirmText(exact, "session")).toBe("将记住这一个精确操作：编辑 src/page.ts · 范围：本会话");
  expect(confirmText(exact, "project")).toBe("将记住这一个精确操作：编辑 src/page.ts · 范围：此项目");
  expect(durableChoices(patch("/work", ["once"]))).toEqual({ session: false, remember: [], serverReadonly: false });
});

test("shell text, a Bash tool call, network grants and permission requests have no exact action to remember", () => {
  expect(offeredList(command(["ls"]))).toContain("machine");
  const shell = approval("s1", { type: "command", tool: "Bash", reason: null, cwd: ".", command: { shell: "git log && rm -rf build" }, action: {}, ...FULL });
  expect(offeredList(shell)).toEqual(["once"]);
  const network = approval("n1", { type: "network", reason: null, action: { hosts: ["api.github.com"] }, ...FULL });
  expect(offeredList(network)).toEqual(["once"]);
  expect(exactAction(network)).toBeUndefined();
  const permissions = approval("p1", { type: "permissions", reason: null, action: {}, ...FULL });
  expect(offeredList(permissions)).toEqual(["once"]);
});

// (3) A confirmation is pinned; the current record decides whether it still holds.
test("a pinned confirmation holds only for the same pending request, bind and offered scopes", () => {
  const item = command(["bun", "test", "x"]);
  const pin = pinOf(item, "project");
  expect(pin).toMatchObject({ item: "c1", request: "apr_c1", bind: "bind_c1", scope: "project" });
  expect(checkPin(pin, item)).toEqual({ ok: true });
  expect(checkPin(pin, undefined)).toEqual({ ok: false, reason: "gone" });
  expect(checkPin(pin, { ...item, state: "approved" })).toEqual({ ok: false, reason: "resolved" });
  expect(checkPin(pin, { ...item, state: "declined" })).toEqual({ ok: false, reason: "resolved" });
  expect(checkPin(pin, { ...item, request: "apr_other" })).toEqual({ ok: false, reason: "changed" });
  expect(checkPin(pin, { ...item, approvalBind: "bind_new" })).toEqual({ ok: false, reason: "changed" });
});

test("when the project offer is withdrawn, machine scope is never substituted for it", () => {
  const item = command(["bun", "test", "x"]);
  const pin = pinOf(item, "project");
  // The writer re-writes the request: no project scope any more, machine still offered, new bind.
  const rewritten = command(["bun", "test", "x"], { bind: "bind_c1_new", scope: ["once", "session", "machine"] });
  expect(offeredList(rewritten)).toContain("machine");
  expect(offeredList(rewritten)).not.toContain("project");
  expect(checkPin(pin, rewritten).ok).toBe(false);
  // Even with the same bind, a withdrawn scope cancels it.
  expect(checkPin(pin, { ...item, offeredScopes: ["once", "session", "machine"] })).toEqual({ ok: false, reason: "scope" });
  // And a changed offer under the same bind cancels it too.
  expect(checkPin(pin, { ...item, offeredScopes: ["once", "session", "project"] })).toEqual({ ok: false, reason: "changed" });
  expect(CHANGED_NOTICE).toBe("选项已变化，请重新选择");
});

// The MCP arguments in the confirmation are the complete bound input, not a readable excerpt.
test("an MCP tool's arguments are shown whole: long values, nesting, empty values and key order", () => {
  const long = "x".repeat(600);
  const input = { zeta: 1, alpha: { nested: [1, 2, { deep: long }] }, empty: "", flag: false, nothing: null, text: long };
  const mcp = approval("m3", { type: "tool", tool: "mcp__berth__deploy", reason: null, ...FULL,
    action: { server: "berth", name: "deploy", registration: "mcp_berth", risk: "write", input } });
  const shown = exactAction(mcp)!;
  expect(shown.startsWith("调用 berth.deploy {")).toBe(true);
  expect(shown).toBe(`调用 berth.deploy ${canonicalJson(input)}`);
  expect(shown).toContain(long);
  expect(shown).not.toContain("…");
  expect(shown).toContain(`"empty":""`);
  expect(shown).toContain(`"flag":false`);
  expect(shown).toContain(`"nothing":null`);
  // Keys are sorted, so the same input always reads the same.
  expect(shown.indexOf(`"alpha"`)).toBeLessThan(shown.indexOf(`"zeta"`));
  expect(JSON.parse(shown.slice("调用 berth.deploy ".length))).toEqual(input);
  expect(confirmText(mcp, "machine")).toContain(long);
});

// A durable grant is pinned to the request and bind: a record without them offers none.
test("nothing durable is offered for a request without a request id or bind", () => {
  const bound = command(["bun", "test", "x"]);
  expect(durableChoices(bound)).toMatchObject({ session: true, remember: ["project", "machine"] });
  const { request: _request, ...noRequest } = bound;
  const { approvalBind: _bind, ...noBind } = bound;
  for (const missing of [noRequest, noBind, { ...bound, request: "" }, { ...bound, approvalBind: "" }]) {
    expect(durableChoices(missing)).toEqual({ session: false, remember: [], serverReadonly: false });
  }
});
