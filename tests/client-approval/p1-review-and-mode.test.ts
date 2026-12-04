import { expect, test } from "bun:test";
import { parseRecordBody } from "@bosun/protocol";
import {
  countNewReviewArrivals, reviewEligible, reviewFileDiffs, reviewFilePaths, reviewHasMissingFileDiffs,
  reviewNeedsDiffVerify, reviewSnapshot, reviewSourceLabel, type ReviewEntry,
} from "../../apps/client/src/data/approval-review";
import { confirmText, exactAction } from "../../apps/client/src/data/approval-confirm";
import { detectHomeDir } from "../../apps/client/src/data/approval-full-access";
import { modeMenuDescription, modeMidTurnNotice, modeWaitingNotice } from "../../apps/client/src/data/modePicker";
import { defaultWorkspaceForProject, DIRTY_WORKTREE_REASON, projectHasUncommittedChanges } from "../../apps/client/src/data/new-thread-workspace";
import { timelineItem } from "../../apps/client/src/data/record-view";
import type { ApprovalItem } from "../../apps/client/src/data/types";
import { allowMenu } from "../../apps/client/src/ui/cards/approvalChoices";

const makeApproval = (id: string, patch: Partial<ApprovalItem> = {}): ApprovalItem => ({
  kind: "approval",
  id,
  state: "pending",
  type: "command",
  command: `git diff file-${id}.ts`,
  cwd: "/Users/tester/workspace/bosun",
  reason: "",
  who: "Claude Code · Mac mini",
  request: `req_${id}`,
  approvalBind: `bind_${id}`,
  scopes: [],
  offeredScopes: ["once"],
  rejectDecision: "decline",
  ...patch,
});

test("reviewEligible includes main and subagent commands/edits/tools and excludes permissions/plan/secret/dispatch", () => {
  expect(reviewEligible(makeApproval("a1"))).toBe(true);
  expect(reviewEligible(makeApproval("a2", { subagent: "sa-1" }))).toBe(true);
  expect(reviewEligible(makeApproval("a3", { type: "file_change", recordType: "file_change", command: "编辑 a.ts" }))).toBe(true);
  expect(reviewEligible(makeApproval("a4", { type: "permissions", recordType: "permissions" }))).toBe(false);
  expect(reviewEligible(makeApproval("a5", { recordType: "plan_review" }))).toBe(false);
  expect(reviewEligible(makeApproval("a6", { recordType: "secret" }))).toBe(false);
  expect(reviewEligible(makeApproval("a7", { recordType: "dispatch" }))).toBe(false);
  expect(reviewEligible(makeApproval("a8", {
    type: "tool", recordType: "tool", command: "spawn_task",
    tool: { server: "bosun", name: "spawn_task", writes: true, scopeNote: "仅此一次", args: [] },
  }))).toBe(false);
  expect(reviewEligible(makeApproval("a9", { approvalBind: "" }))).toBe(false);
  expect(reviewEligible(makeApproval("a10", { state: "approved" }))).toBe(false);
});

test("reviewSnapshot pins items and countNewReviewArrivals detects both new and mutated requests", () => {
  const wrap = (item: ApprovalItem): ReviewEntry<string> => ({
    owner: "main", threadId: "t1", item, sourceLabel: "主线程", cwdLabel: ".",
  });
  const e1 = wrap(makeApproval("a1"));
  const e2 = wrap(makeApproval("a2"));
  const snap = reviewSnapshot([e1, e2]);
  expect(snap).toHaveLength(2);
  expect(countNewReviewArrivals(snap, [e1, e2])).toBe(0);
  // New 3rd approval arrives:
  const e3 = wrap(makeApproval("a3"));
  expect(countNewReviewArrivals(snap, [e1, e2, e3])).toBe(1);
  // Existing 2nd approval mutates bind:
  const e2Mutated = wrap(makeApproval("a2", { approvalBind: "bind_a2_mutated" }));
  expect(countNewReviewArrivals(snap, [e1, e2Mutated, e3])).toBe(2);
});

test("reviewSourceLabel names subagent, split subtask, or main thread clearly", () => {
  const lookup = { subagentTitle: (id: string) => (id === "sa-1" ? "Code review" : undefined), threadTitle: "Deploy check" };
  expect(reviewSourceLabel(lookup, makeApproval("a1"), false)).toBe("主线程");
  expect(reviewSourceLabel(lookup, makeApproval("a2", { subagent: "sa-1" }), false)).toBe("子任务：Code review");
  expect(reviewSourceLabel(lookup, makeApproval("a3"), true)).toBe("分屏子任务：Deploy check");
});

test("detectHomeDir accurately detects home directory vs subdirectory vs unknown", () => {
  expect(detectHomeDir("~", "/Users/tester")).toBe("yes");
  expect(detectHomeDir("/Users/tester", "/Users/tester")).toBe("yes");
  expect(detectHomeDir("/Users/tester/", "/Users/tester")).toBe("yes");
  expect(detectHomeDir("/Users/tester/Desktop/project/bosun", "/Users/tester")).toBe("no");
  expect(detectHomeDir("/Users/tester")).toBe("yes");
  expect(detectHomeDir("")).toBe("unknown");
});

test("modeMenuDescription covers ask behavior, scope, and timing for every mode", () => {
  for (const mode of ["read_only", "approval_required", "auto_edit", "full_access"] as const) {
    const immediate = modeMenuDescription(mode, true);
    const deferred = modeMenuDescription(mode, false);
    expect(immediate).toContain("本线程");
    expect(immediate).toContain("立即对后续操作生效");
    expect(deferred).toContain("本线程");
    expect(deferred).toContain("本轮结束后生效");
  }
  expect(modeWaitingNotice(0)).toBe("将在本轮结束后切换");
  expect(modeWaitingNotice(3)).toBe("这一轮结束后生效，已在等待的 3 条仍需处理");
  expect(modeMidTurnNotice(2)).toBe("后续操作已生效，已在等待的 2 条仍需处理");
});

test("dirty projects default to worktree with inline reason while clean projects stay shared", () => {
  expect(projectHasUncommittedChanges({ dirty: true })).toBe(true);
  expect(projectHasUncommittedChanges({ uncommittedChanges: true })).toBe(true);
  expect(projectHasUncommittedChanges({ dirty: false })).toBe(false);
  expect(defaultWorkspaceForProject({ dirty: true })).toBe("worktree");
  expect(defaultWorkspaceForProject({ dirty: false })).toBe("shared");
  expect(defaultWorkspaceForProject({ dirty: true }, false)).toBe("shared");
  expect(DIRTY_WORKTREE_REASON).toBe("当前目录有未提交改动，已默认使用新工作树以避免冲突");
});

test("R2-H3: multi-file file_change review helpers expose every file path/diff and flag missing diffs", () => {
  const diffOf = (file: string, index: number) => ({
    index,
    hash: `h_${index}`,
    timestamp: 1,
    run: "r1",
    snippet: false,
    patch: `@@ -1 +1 @@\n-old\n+new-${file}\n`,
    diff: { file, lines: [{ type: "add" as const, text: `new-${file}`, newLine: 1 }] },
  });
  const multi = makeApproval("fc1", {
    type: "file_change",
    recordType: "file_change",
    command: "修改 3 个文件",
    changeCount: 3,
    fileChanges: [
      { path: "src/a.ts", additions: 1, deletions: 0 },
      { path: "src/b.ts", additions: 2, deletions: 1 },
      { path: "src/c.ts", additions: 3, deletions: 0 },
    ],
    diffs: [diffOf("src/a.ts", 0), diffOf("src/b.ts", 1), diffOf("src/c.ts", 2)],
    diff: diffOf("src/a.ts", 0).diff,
  });
  expect(reviewFilePaths(multi)).toEqual(["src/a.ts", "src/b.ts", "src/c.ts"]);
  expect(reviewFileDiffs(multi).map((d) => d.path)).toEqual(["src/a.ts", "src/b.ts", "src/c.ts"]);
  expect(reviewHasMissingFileDiffs(multi)).toBe(false);
  expect(reviewNeedsDiffVerify(multi)).toBe(true);

  const partial = makeApproval("fc2", {
    type: "file_change",
    recordType: "file_change",
    command: "修改 3 个文件",
    changeCount: 3,
    fileChanges: [{ path: "src/a.ts" }, { path: "src/b.ts" }, { path: "src/c.ts" }],
    diffs: [diffOf("src/a.ts", 0)],
    diff: diffOf("src/a.ts", 0).diff,
  });
  expect(reviewFilePaths(partial)).toEqual(["src/a.ts", "src/b.ts", "src/c.ts"]);
  expect(reviewHasMissingFileDiffs(partial)).toBe(true);
  expect(reviewNeedsDiffVerify(partial)).toBe(true);
});

test("R2-H4: Codex verified-argv approval records keep session/project/machine scopes and exact argv target", () => {
  const codexRecord = parseRecordBody({
    item: "itm_codex_argv",
    ts: 1,
    run: "run_1",
    kind: "approval_request",
    status: "waiting",
    data: {
      request: "apr_codex_1",
      bind: "bind_codex_1",
      type: "command",
      actionKind: "command",
      // Matches apps/bosund/src/adapters/codex/index.ts `approvalCommand(command)` display shape.
      command: { shell: '"/usr/bin/git" "status"' },
      cwd: ".",
      action: { command: ["/usr/bin/git", "status"], cwd: "/repo" },
      choices: ["approve_once", "approve_session", "decline", "cancel"],
      scope: ["once", "session", "project", "machine"],
    },
  });
  const projected = timelineItem(codexRecord);
  expect(projected?.kind).toBe("approval");
  if (projected?.kind !== "approval") throw new Error("expected approval");
  expect(projected.offeredScopes).toEqual(["once", "session", "project", "machine"]);
  expect(allowMenu(projected)).toEqual(["session", "project", "machine"]);
  expect(exactAction(projected)).toBe("运行 /usr/bin/git status");
  expect(confirmText(projected, "project")).toBe("将记住这一个精确操作：运行 /usr/bin/git status · 范围：此项目");

  // Shell-bound action must NEVER become rememberable even if display command were an array.
  const spoofedShell = parseRecordBody({
    item: "itm_shell_spoof",
    ts: 1,
    run: "run_1",
    kind: "approval_request",
    status: "waiting",
    data: {
      request: "apr_shell_1",
      bind: "bind_shell_1",
      type: "command",
      command: ["/usr/bin/git", "status"],
      cwd: ".",
      action: { command: { shell: "git status && rm -rf /" }, cwd: "/repo" },
      choices: ["approve_once", "approve_session", "decline"],
      scope: ["once", "session", "project", "machine"],
    },
  });
  const shellProjected = timelineItem(spoofedShell);
  if (shellProjected?.kind !== "approval") throw new Error("expected approval");
  expect(shellProjected.offeredScopes).toEqual(["once"]);
  expect(allowMenu(shellProjected)).toEqual([]);
});
