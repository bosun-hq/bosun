// Dedicated P1 real-scenario E2E verification suite:
// 1. rc6 7-long-command subagent scenario: verified expansion via 审阅全部（7）, individual pinned approve_once signatures,
//    excluded permissions/dispatch, newly arrived 8th request NOT silently approved + explicit banner, auto-close.
// 2. Unchecking a row excludes it cleanly, expand-all verifies the full commands, and 关闭 is never blocked.
// 3. Collapsed consecutive subagent approvals (还有 N 条) + in-place swap rapid-click protection.
// 4. 允许更多 menu ALWAYS next to 批准一次 + 本线程不再询问 confirmation (machine/dir/home/dirty),
//    failing changeMode aborts approval (0 signatures!), permission cap disables item with reason.
// 5. Mode menu 1-sentence descriptions + Codex end-of-turn waiting notice with pending count.
// 6. NewThread dirty repo defaults to 新工作树 with inline reason and manual switch back.
//
// Run headless: `CARGO_TARGET_DIR=/tmp/bosun-rc7-cargo-p1 nsh test src/ui/ApprovalWorkflow.test.tsx`
import { expect, open, test } from "nsh/test";
import type { App } from "nsh/test";

const start = async (params: Record<string, string>, opts: { width?: number; height?: number } = {}): Promise<App> => {
  const app = await open("../../testing/ApprovalWorkflowApp.tsx", {
    platform: "macos",
    width: opts.width ?? 1440,
    height: opts.height ?? 1000,
    host: { params },
  });
  return app;
};

const eventLog = (app: App): string[] => {
  const raw = app.texts().find((t) => /^(mode:|approve:)/.test(t)) ?? "";
  return raw ? raw.split(" | ").filter(Boolean) : [];
};

test("rc6 real scenario: 1 subagent with 7 different long commands approved after verified expansion with pinned approve_once, new-arrival protection, and auto-close", async () => {
  const app = await start({ scene: "rc6-subagent7" });
  await app.waitFor("id:approval-review-open");

  // Subagent collapses 7 consecutive pending approvals into 1 card + "还有 6 条" badge.
  expect(app.shows("id:subagent-approve:sa-ap-1")).toBe(true);
  expect(app.count("id:subagent-approve:sa-ap-2")).toBe(0);
  expect(app.shows("id:subagent-approval-more:sa-ap-1 >> text:还有 6 条")).toBe(true);

  // Bar excludes `permissions` and cross-machine `bosun` dispatch (shows 7, NOT 9).
  expect(app.shows("id:approval-review-open >> text:审阅全部（7）")).toBe(true);

  // CLICK 1: Open 审阅全部（7）.
  let clicks = 0;
  await app.press("id:approval-review-open");
  clicks++;
  await app.waitFor("id:approval-review-modal");

  // Folded long commands cannot be selected or signed.
  await app.wait(500);
  expect(app.enabled("id:approval-review-check:sa-ap-1")).toBe(false);
  expect(app.enabled("id:approval-review-approve")).toBe(false);
  await expect(app.press("id:approval-review-approve")).rejects.toMatchObject({ code: "ERR_NSH_TEST_DISABLED" });
  expect(eventLog(app)).toEqual([]);
  expect(app.enabled("id:approval-review-close")).toBe(true);
  expect(app.shows("id:approval-review-source:sa-ap-1 >> text:子任务：Code review checks (berth)")).toBe(true);
  expect(app.shows("id:approval-review-cwd:sa-ap-1")).toBe(true);

  // Inject an 8th approval request while review modal is open: MUST NOT enter active batch, MUST show explicit notice.
  await app.keyboard.press("f9");
  await app.waitFor("id:approval-review-new-arrivals");
  expect(app.shows("id:approval-review-new-arrivals >> text:有 1 条新请求到达，未纳入本次批准")).toBe(true);
  await app.press("id:approval-review-expand-all");
  clicks++;
  await app.waitFor("id:approval-review-approve >> text:批准选中的 7 条");

  // CLICK 3: Approve selected 7 items (signs each individually with approve_once & scope once, NEVER remembers!).
  await app.wait(50);
  expect(app.enabled("id:approval-review-approve")).toBe(true);
  await app.press("id:approval-review-approve");
  clicks++;
  await app.waitFor("id:approval-review-modal", { state: "gone" });

  expect(clicks).toBe(3);
  const log = eventLog(app);
  expect(log).toHaveLength(7);
  for (let i = 1; i <= 7; i++) {
    expect(log).toContain(`approve:sa-ap-${i}:approve_once:once:bind_sa_${i}`);
  }
  // 8th newly arrived request and excluded permissions/dispatch were NEVER approved!
  expect(log.some((entry) => entry.includes("sa-ap-8") || entry.includes("excl-"))).toBe(false);
});

test("unchecking a row in 审阅全部 excludes it from approval after expand-all and 关闭 stay available", async () => {
  const app = await start({ scene: "rc6-subagent7" });
  await app.waitFor("id:approval-review-open");
  await app.press("id:approval-review-open");
  await app.waitFor("id:approval-review-modal");

  // Expand the folded commands. Closing stays available throughout.
  await app.press("id:approval-review-expand-all");
  expect(app.enabled("id:approval-review-close")).toBe(true);

  // Unchecking row 3 lowers selection to 6 and never signs row 3.
  await app.waitUntil(() => app.enabled("id:approval-review-check:sa-ap-3"));
  await app.press("id:approval-review-check:sa-ap-3");
  await app.waitFor("id:approval-review-approve >> text:批准选中的 6 条");
  await app.wait(50);
  await app.press("id:approval-review-approve");
  await app.waitFor("id:approval-review-modal", { state: "gone" });

  const log = eventLog(app);
  expect(log).toHaveLength(6);
  expect(log.some((entry) => entry.includes("sa-ap-3"))).toBe(false);
});

test("审阅全部 close button always dismisses the modal immediately", async () => {
  const app = await start({ scene: "rc6-subagent7" });
  await app.waitFor("id:approval-review-open");
  await app.press("id:approval-review-open");
  await app.waitFor("id:approval-review-modal");
  expect(app.enabled("id:approval-review-close")).toBe(true);
  await app.press("id:approval-review-close");
  await app.waitFor("id:approval-review-modal", { state: "gone" });
  expect(eventLog(app)).toEqual([]);
});

test("允许更多 -> 本线程不再询问 shows machine, dir, home (~), dirty state; failing changeMode aborts approval with 0 signatures", async () => {
  const app = await start({ scene: "full-access-flow", failMode: "1" });
  await app.waitFor("id:allow-menu:fa-ap-1");
  expect(app.shows("id:allow-menu:fa-ap-1 >> text:允许更多")).toBe(true);

  await app.press("id:allow-menu:fa-ap-1");
  await app.waitFor("id:allow-full-access:fa-ap-1");
  // Daemon-offered scopes are ALSO present alongside 本线程不再询问.
  expect(app.count("id:scope:fa-ap-1:session")).toBe(1);
  expect(app.count("id:scope:fa-ap-1:project")).toBe(1);
  expect(app.count("id:scope:fa-ap-1:machine")).toBe(1);

  await app.press("id:allow-full-access:fa-ap-1");
  await app.waitFor("id:full-access-confirm-dialog");
  const dialogTexts = app.texts();
  expect(dialogTexts.some((t) => t.includes("机器：Mac mini"))).toBe(true);
  expect(dialogTexts.some((t) => t.includes("工作目录：/Users/tester"))).toBe(true);
  expect(dialogTexts.some((t) => t.includes("主目录"))).toBe(true);
  expect(dialogTexts.some((t) => t.includes("有未提交改动"))).toBe(true);

  // Confirm -> changeMode fails -> error shown AND 0 approval signatures sent!
  await app.wait(50);
  await app.press("id:full-access-confirm-submit");
  await app.waitFor("id:full-access-confirm-error");
  expect(app.texts().some((t) => t.includes("未批准当前请求"))).toBe(true);
  const log = eventLog(app);
  expect(log).toEqual(["mode:full_access"]);
});

test("允许更多 -> 本线程不再询问 switches mode FIRST then approves current request; cap disables option with explanation", async () => {
  const app = await start({ scene: "full-access-flow", failMode: "0" });
  await app.waitFor("id:allow-menu:fa-ap-1");
  await app.press("id:allow-menu:fa-ap-1");
  await app.waitFor("id:allow-full-access:fa-ap-1");
  await app.press("id:allow-full-access:fa-ap-1");
  await app.waitFor("id:full-access-confirm-dialog");
  await app.wait(50);
  await app.press("id:full-access-confirm-submit");
  await app.waitFor("id:full-access-confirm-dialog", { state: "gone" });
  await app.waitFor("id:approval:fa-ap-1 >> text:你批准了");
  expect(eventLog(app)).toEqual([
    "mode:full_access",
    "approve:fa-ap-1:approve_once:once:bind_fa_1",
  ]);

  // Capped machine disables 本线程不再询问 with explicit reason.
  const capped = await start({ scene: "full-access-flow", cap: "auto_edit" });
  await capped.waitFor("id:allow-menu:fa-ap-1");
  await capped.press("id:allow-menu:fa-ap-1");
  await capped.waitFor("id:allow-full-access:fa-ap-1");
  expect(capped.enabled("id:allow-full-access:fa-ap-1")).toBe(false);
  expect(capped.shows("id:allow-full-access:fa-ap-1 >> text:受本机权限上限限制，无法开启")).toBe(true);
});

test("pending Codex approvals can switch immediately through the approve-and-widen shortcut while non-mid-turn runtimes block it", async () => {
  const app = await start({ scene: "mode-codex-pending", withCard: "true" });
  await app.waitFor("id:allow-menu:mx-ap-1");
  await app.press("id:allow-menu:mx-ap-1");
  await app.waitFor("id:allow-full-access:mx-ap-1");
  expect(app.enabled("id:allow-full-access:mx-ap-1")).toBe(true);
  await app.press("id:allow-full-access:mx-ap-1");
  await app.waitFor("id:full-access-confirm-dialog");
  await app.wait(50);
  await app.press("id:full-access-confirm-submit");
  await app.waitFor("id:full-access-confirm-dialog", { state: "gone" });
  await app.waitFor("id:approval:mx-ap-1 >> text:你批准了");
  expect(eventLog(app)).toEqual([
    "mode:full_access",
    "approve:mx-ap-1:approve_once:once:bind_mx_1",
  ]);

  const deferred = await start({ scene: "mode-codex-pending", withCard: "true", deferred: "1" });
  await deferred.waitFor("id:allow-menu:mx-ap-1");
  await deferred.press("id:allow-menu:mx-ap-1");
  await deferred.waitFor("id:allow-full-access:mx-ap-1");
  expect(deferred.enabled("id:allow-full-access:mx-ap-1")).toBe(false);
  expect(deferred.shows("id:allow-full-access:mx-ap-1 >> text:/请先处理当前审批/")).toBe(true);
});

test("mode selector shows 1-sentence descriptions, immediate Codex mid-turn switch notice, and deferred waiting notice for non-mid-turn runtimes", async () => {
  const app = await start({ scene: "mode-codex-pending" });
  await app.waitFor("id:mode");
  await app.press("id:mode");
  await app.waitFor("id:mode-desc:approval_required");
  expect(app.shows("id:mode-option:read_only >> text:/本线程.*立即对后续操作生效/")).toBe(true);
  expect(app.shows("id:mode-option:auto_edit >> text:/本线程.*立即对后续操作生效/")).toBe(true);
  await app.press("id:mode-option:auto_edit");
  await app.waitFor("id:mode >> text:自动编辑");
  expect(eventLog(app)).toEqual(["mode:auto_edit"]);
  await app.press("id:mode");
  await app.waitFor("id:mode-midturn-pending");
  expect(app.texts()).toContain("后续操作已生效，已在等待的 1 条仍需处理");

  const deferred = await start({ scene: "mode-codex-pending", deferred: "1" });
  await deferred.waitFor("id:mode");
  await deferred.press("id:mode");
  await deferred.waitFor("id:mode-desc:approval_required");
  expect(deferred.shows("id:mode-option:read_only >> text:/本线程.*本轮结束后生效/")).toBe(true);
  expect(deferred.shows("id:mode-option:auto_edit >> text:/本线程.*本轮结束后生效/")).toBe(true);
  await deferred.press("id:mode-option:auto_edit");
  await deferred.press("id:mode");
  await deferred.waitFor("id:mode-waiting");
  expect(deferred.texts()).toContain("这一轮结束后生效，已在等待的 1 条仍需处理");
});

test("NewThread defaults dirty git project to 新工作树 with inline reason and allows manual switch to 主目录", async () => {
  const app = await start({ scene: "dirty-worktree" });
  await app.waitFor("id:new-thread-workspace");
  expect(app.shows("id:new-thread-workspace:worktree")).toBe(true);
  expect(app.shows("id:new-thread-workspace:shared >> text:主目录")).toBe(true);
  // The machine does not advertise scratch threads: no 临时对话 segment.
  expect(app.count("id:new-thread-workspace:scratch")).toBe(0);
  expect(app.texts()).toContain("当前目录有未提交改动，已默认使用新工作树以避免冲突");

  await app.type("id:new-thread-input", "fix auth");
  await app.press("id:start-project-thread");
  await app.waitFor('text:/"workspace":"worktree"/');

  // Switch to 主目录 and submit again: the creation carries no workspace field.
  await app.press("id:new-thread-workspace:shared");
  expect(app.count("id:new-thread-worktree-reason")).toBe(0);
  await app.type("id:new-thread-input", "run local");
  await app.press("id:start-project-thread");
  await app.waitFor('text:/"workspace":"shared"/');

  // Clean project defaults to 主目录 (not worktree).
  await app.press("id:pick-clean");
  expect(app.count("id:new-thread-worktree-reason")).toBe(0);
});

test("R2-H10: dirty project on a machine without worktreeWorkspace disables 新工作树 and submits shared workspace", async () => {
  const app = await start({ scene: "dirty-worktree", worktree: "0" });
  await app.waitFor("id:new-thread-workspace");
  expect(app.enabled("id:new-thread-workspace:worktree")).toBe(false);
  expect(app.shows("label:工作区：新工作树")).toBe(true);
  expect(app.count("id:new-thread-worktree-reason")).toBe(0);

  await app.type("id:new-thread-input", "run without worktree");
  await app.press("id:start-project-thread");
  await app.waitFor('text:/"workspace":"shared"/');
});

test("R2-H3: ApprovalReviewModal renders all multi-file diffs on demand, allows immediate approval of complete diffs, and keeps missing-diff rows uncheckable", async () => {
  const app = await start({ scene: "multifile-review" });
  await app.waitFor("id:approval-review-open");
  await app.press("id:approval-review-open");
  await app.waitFor("id:approval-review-modal");

  // All 3 modified file paths are visible immediately (files 2..N never hidden!).
  expect(app.shows("id:approval-review-files:fc-multi >> text:/src\\/a\\.ts/")).toBe(true);
  expect(app.shows("id:approval-review-files:fc-multi >> text:/src\\/b\\.ts/")).toBe(true);
  expect(app.shows("id:approval-review-files:fc-multi >> text:/src\\/c\\.ts/")).toBe(true);

  // Complete-diff row fc-multi is immediately checkable; partial and no-diff rows stay uncheckable.
  await app.waitFor("id:approval-review-approve >> text:批准选中的 1 条");
  expect(app.enabled("id:approval-review-check:fc-multi")).toBe(true);
  expect(app.enabled("id:approval-review-check:fc-partial")).toBe(false);
  expect(app.enabled("id:approval-review-check:fc-nodiff")).toBe(false);
  expect(app.texts()).toContain("没有可显示的文件改动，请在原审批卡片中单独确认");

  // Expanding fc-multi renders ALL 3 diffs on demand.
  await app.press("id:approval-review-diff-toggle:fc-multi");
  await app.waitFor("id:approval-review-diff:fc-multi:0");
  await app.waitFor("id:approval-review-diff:fc-multi:1");
  await app.waitFor("id:approval-review-diff:fc-multi:2");

  await app.wait(50);
  await app.press("id:approval-review-approve");
  await app.waitFor("id:approval-review-modal", { state: "gone" });
  const log = eventLog(app);
  expect(log).toEqual(["approve:fc-multi:approve_once:once:bind_fc_multi"]);
});

test("R2-H7: FullAccessConfirmDialog aborts Step 2 on cap-clamp or request mutation and stays open on Step-2 send failure", async () => {
  // 1. Daemon clamps setMode("full_access") to "auto_edit" -> abort Step 2 with clear Chinese error, 0 signatures!
  const clamped = await start({ scene: "full-access-flow", clampMode: "auto_edit" });
  await clamped.waitFor("id:allow-menu:fa-ap-1");
  await clamped.press("id:allow-menu:fa-ap-1");
  await clamped.waitFor("id:allow-full-access:fa-ap-1");
  await clamped.press("id:allow-full-access:fa-ap-1");
  await clamped.waitFor("id:full-access-confirm-dialog");
  await clamped.wait(50);
  await clamped.press("id:full-access-confirm-submit");
  await clamped.waitFor("id:full-access-confirm-error");
  expect(clamped.texts().some((t) => t.includes("受本机权限上限限制"))).toBe(true);
  expect(eventLog(clamped)).toEqual(["mode:full_access"]);

  // 2. Step-2 approve rejects -> dialog stays OPEN and shows Step-2 failure error instead of silently closing!
  const step2Fail = await start({ scene: "full-access-flow", failApprove: "1" });
  await step2Fail.waitFor("id:allow-menu:fa-ap-1");
  await step2Fail.press("id:allow-menu:fa-ap-1");
  await step2Fail.waitFor("id:allow-full-access:fa-ap-1");
  await step2Fail.press("id:allow-full-access:fa-ap-1");
  await step2Fail.waitFor("id:full-access-confirm-dialog");
  await step2Fail.wait(50);
  await step2Fail.press("id:full-access-confirm-submit");
  await step2Fail.waitFor("id:full-access-confirm-error");
  expect(step2Fail.shows("id:full-access-confirm-dialog")).toBe(true);
  expect(step2Fail.texts().some((t) => t.includes("权限已切换，但当前审批发送失败"))).toBe(true);

  // 3. Request mutates during await changeMode -> post-await re-verification aborts Step 2 (0 approve signatures)!
  const mutated = await start({ scene: "full-access-flow", mutateOnMode: "1" });
  await mutated.waitFor("id:allow-menu:fa-ap-1");
  await mutated.press("id:allow-menu:fa-ap-1");
  await mutated.waitFor("id:allow-full-access:fa-ap-1");
  await mutated.press("id:allow-full-access:fa-ap-1");
  await mutated.waitFor("id:full-access-confirm-dialog");
  await mutated.wait(50);
  await mutated.press("id:full-access-confirm-submit");
  await mutated.waitFor("id:full-access-confirm-error");
  expect(mutated.texts().some((t) => t.includes("当前审批请求已变化"))).toBe(true);
  expect(eventLog(mutated)).toEqual(["mode:full_access"]);
});

test("R2-M2: subagent with ineligible pending approvals never shows 审阅全部（0）", async () => {
  const app = await start({ scene: "ineligible-subagent2" });
  await app.waitFor("id:subagent-approval:sa-perm-1");
  expect(app.shows("id:subagent-approval-more:sa-perm-1 >> text:还有 1 条")).toBe(true);
  expect(app.count("id:subagent-review-all:sa-perm-1")).toBe(0);
  expect(app.count("id:approval-review-open")).toBe(0);
});
