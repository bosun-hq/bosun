// The approval card's one dropdown (Desktop-Interactions · 审批, `本会话都允许 ⌄`): its items are exactly the scopes the signed
// request offers and the card can state, each labelled as what it grants, and the trigger never claims a scope that is not
// among them. The modules have no UI imports; apps/client is ignored by `bun test`, so this file lives here.
import { expect, test } from "bun:test";
import type { ApprovalItem } from "../../apps/client/src/data/types";
import { confirmText } from "../../apps/client/src/data/approval-confirm";
import { allowMenu } from "../../apps/client/src/ui/cards/approvalChoices";
import { allowItemText, allowKeyHint, allowTriggerLabel } from "../../apps/client/src/ui/cards/approvalView";

const command = (scopes: string[], patch: Partial<ApprovalItem> = {}): ApprovalItem => ({
  kind: "approval", id: "a1", request: "apr_1", approvalBind: "bind_1", type: "command", who: "Claude Code · Mac mini", cwd: ".",
  command: "bun test src/a.test.ts", state: "pending", offeredScopes: ["once", ...scopes] as never, ...patch,
});
const tool = (scopes: string[], writes: boolean): ApprovalItem => ({
  kind: "approval", id: "a2", request: "apr_2", approvalBind: "bind_2", type: "tool", who: "Claude Code · Mac mini", cwd: ".",
  command: "berth · list_logs", state: "pending", offeredScopes: ["once", ...scopes] as never,
  tool: { server: "berth", name: "list_logs", writes, args: [] }, toolInput: { service: "relay" },
});

test("the items are exactly the offered scopes, narrower first, each an exact-action grant", () => {
  expect(allowMenu(command(["session", "project", "machine"]))).toEqual(["session", "project", "machine"]);
  expect(allowMenu(command(["session"]))).toEqual(["session"]);
  expect(allowMenu(command(["machine"]))).toEqual(["machine"]);
  expect(allowMenu(command(["project"]))).toEqual(["project"]);
  expect(allowMenu(command([]))).toEqual([]);
});

test("nothing is offered without the request id and bind to pin it to, or without an exact action to show", () => {
  expect(allowMenu(command(["session", "project"], { approvalBind: "" }))).toEqual([]);
  expect(allowMenu(command(["session", "project"], { request: "" }))).toEqual([]);
  // A network grant is never remembered, whatever the record lists.
  expect(allowMenu({ ...command(["session"]), type: "network", command: "访问网络", hosts: ["api.github.com"] })).toEqual([]);
});

test("a server's read-only trust is an item only for a read-only tool", () => {
  expect(allowMenu(tool(["session", "machine", "server_readonly"], false))).toEqual(["session", "machine", "server_readonly"]);
  expect(allowMenu(tool(["session", "machine", "server_readonly"], true))).toEqual(["session", "machine"]);
});

test("the trigger always reads 允许更多 next to 批准一次", () => {
  expect(allowTriggerLabel(["session"])).toBe("允许更多");
  expect(allowTriggerLabel(["session", "project", "machine"])).toBe("允许更多");
  expect(allowTriggerLabel(["project"])).toBe("允许更多");
  expect(allowTriggerLabel(["machine", "server_readonly"])).toBe("允许更多");
  expect(allowTriggerLabel([])).toBe("允许更多");
});

test("no single-key shortcut hint is shown for always-allow", () => {
  expect(allowKeyHint(["session"])).toBe("");
  expect(allowKeyHint(["session", "project", "machine"])).toBe("");
  expect(allowKeyHint(["machine"])).toBe("");
  expect(allowKeyHint(["server_readonly"])).toBe("");
});

test("item labels name the scope and the one exact action, and never a class of actions", () => {
  const item = command(["session", "project", "machine"]);
  expect(allowItemText.session.title(item)).toBe("本次会话总是允许");
  expect(allowItemText.session.note(item)).toBe("仅记住本会话内的这一个精确操作");
  expect(allowItemText.project.title(item)).toBe("本项目总是允许");
  expect(allowItemText.machine.title(item)).toBe("本机总是允许");
  for (const scope of ["session", "project", "machine"] as const) expect(allowItemText[scope].title(item)).not.toContain("此类");
  expect(allowItemText.server_readonly.title(tool(["server_readonly"], false))).toBe("信任 berth 的所有只读工具");
});

test("a native patch describes repeat edits or a requested write root in both the menu and confirmation", () => {
  const patch = command(["session"], { type: "file_change", command: "修改 2 个文件", codexSessionFiles: ["src/a.ts", "src/b.ts"] });
  expect(allowItemText.session.title(patch)).toBe("会话内允许多次修改这些文件");
  expect(allowItemText.session.note(patch)).toBe("恢复会话后可能再次询问");
  expect(confirmText(patch, "session")).toContain("Codex 可多次对 src/a.ts、src/b.ts 应用不同的补丁");
  const directory = { ...patch, codexSessionRoot: "/work/src" };
  expect(allowItemText.session.title(directory)).toBe("会话内允许写入此目录");
  expect(allowItemText.session.note(directory)).toContain("其他文件");
  expect(confirmText(directory, "session")).toContain("写入目录 /work/src");
});
