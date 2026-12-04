// The words of the iPhone's PR and issue page, as data: checks and reviews in the board's terms, the activity's events, a patch's rows,
// and why a read failed. Headless: `nsh test MobileGitHubModel.test.ts`.
import { expect, test } from "nsh/test";
import type { GitHubCheck, GitHubPage, GitHubReview } from "@bosun/protocol";
import { githubLink, githubUrl } from "./src/data/pull-requests";
import {
  agoLabel, checkFacts, checkSummary, clockLabel, failedNote, failureFacts, latestReviews, patchRows, sectionItems, sectionPaging,
  staleNote, stateFacts, timelineFacts, viewSections,
} from "./src/ui/mobile/githubModel";

const MIN = 60_000;
const run = (name: string, status: string, conclusion: string | null): GitHubCheck => ({ id: name, name, status, conclusion, at: null });
const target = { kind: "pr", repo: "bosun-hq/bosun", number: 650 } as const;

test("a link names its target: pull requests and issues of github.com, nothing else", () => {
  expect(githubLink("https://github.com/bosun-hq/bosun/pull/650")).toEqual(target);
  expect(githubLink("https://github.com/Bosun-HQ/Bosun/pull/650/files")).toEqual(target);
  expect(githubLink("https://github.com/bosun-hq/bosun/issues/296")).toEqual({ kind: "issue", repo: "bosun-hq/bosun", number: 296 });
  expect(githubLink("https://github.com/bosun-hq/bosun/issues/0")).toBeUndefined();
  expect(githubLink("https://github.com/bosun-hq/bosun/discussions/5")).toBeUndefined();
  expect(githubLink("http://github.com/bosun-hq/bosun/issues/5")).toBeUndefined();
  expect(githubLink("https://example.com/bosun-hq/bosun/issues/5")).toBeUndefined();
  expect(githubUrl(target)).toBe("https://github.com/bosun-hq/bosun/pull/650");
  expect(githubUrl({ kind: "issue", repo: "bosun-hq/bosun", number: 296 })).toBe("https://github.com/bosun-hq/bosun/issues/296");
});

test("a PR reads summary, activity and code; an issue reads activity and comments on one page", () => {
  expect(viewSections("pr", "summary")).toEqual(["checks", "reviews", "comments"]);
  expect(viewSections("pr", "timeline")).toEqual(["timeline"]);
  expect(viewSections("pr", "code")).toEqual(["files"]);
  expect(viewSections("issue", "summary")).toEqual(["timeline", "comments"]);
});

test("a check run's status and conclusion, and a commit status's state, become one word and tone", () => {
  expect(checkFacts(run("a", "completed", "success"))).toMatchObject({ label: "通过", state: "passed" });
  expect(checkFacts(run("a", "completed", "failure"))).toMatchObject({ label: "失败", tone: "danger", state: "failed" });
  expect(checkFacts(run("a", "completed", "timed_out"))).toMatchObject({ label: "超时", state: "failed" });
  expect(checkFacts(run("a", "completed", "cancelled"))).toMatchObject({ label: "已取消", state: "failed" });
  expect(checkFacts(run("a", "completed", "skipped"))).toMatchObject({ label: "已跳过", state: "skipped" });
  expect(checkFacts(run("a", "in_progress", null))).toMatchObject({ label: "进行中", tone: "warning", state: "pending" });
  expect(checkFacts(run("a", "queued", null))).toMatchObject({ state: "pending" });
  // A commit status carries its state as both.
  expect(checkFacts(run("ci", "success", "success"))).toMatchObject({ state: "passed" });
  expect(checkFacts(run("ci", "pending", "pending"))).toMatchObject({ state: "pending" });
  expect(checkFacts(run("ci", "failure", "failure"))).toMatchObject({ state: "failed" });
  // A conclusion this table does not know shows as written.
  expect(checkFacts(run("a", "completed", "surprising"))).toMatchObject({ label: "surprising", state: "skipped" });
});

test("the check summary counts what was read and says so while more is unread", () => {
  const checks = [run("lint", "completed", "success"), run("test-linux", "completed", "success"), run("test-macos", "completed", "failure"),
    run("package-macos", "in_progress", null), run("relay-image", "completed", "success")];
  const all = checkSummary(checks, false);
  expect(all.text).toBe("5 项中 3 项通过，1 项失败，1 项进行中");
  expect(all.tone).toBe("danger");
  expect(failedNote(all)).toBe("有 1 项检查失败（test-macos），修复后才能合并。");
  expect(checkSummary(checks, true).text).toBe("已读取 5 项，3 项通过，1 项失败，1 项进行中");
  expect(checkSummary(checks.slice(0, 2), false)).toMatchObject({ text: "2 项中 2 项通过", tone: "success" });
  expect(checkSummary(checks.slice(0, 2), false, true)).toMatchObject({ text: "只显示 2 项，2 项通过", tone: "warning" });
  expect(checkSummary([run("a", "queued", null)], false).tone).toBe("warning");
  expect(checkSummary([], false).text).toBe("暂无检查");
  expect(checkSummary([], true).text).toBe("还有更多");
  expect(failedNote(checkSummary(checks.slice(0, 2), false))).toBeNull();
  const two = checkSummary([run("a", "completed", "failure"), run("b", "completed", "failure")], false);
  expect(failedNote(two)).toBe("有 2 项检查失败（a 等），修复后才能合并。");
});

test("each reviewer is listed once with their last submitted review", () => {
  const review = (author: string | null, state: string): GitHubReview => ({ id: `${author}${state}`, author: author ? { login: author } : null, state, body: "", bodyTruncated: false, at: 1 });
  const rows = latestReviews([review("claude-bosun", "COMMENTED"), review("mbp", "PENDING"), review("claude-bosun", "APPROVED"), review(null, "CHANGES_REQUESTED")]);
  expect(rows.map((row) => [row.author, row.facts.label, row.facts.tone])).toEqual([
    ["claude-bosun", "已批准", "success"], ["未知用户", "要求修改", "danger"],
  ]);
});

test("a timeline event is worded, and an event this table does not know shows as the machine wrote it", () => {
  expect(timelineFacts("committed").text).toBe("提交了代码");
  expect(timelineFacts("merged")).toMatchObject({ text: "合并了此 PR", look: { icon: "pullRequest", tone: "merged" } });
  expect(timelineFacts("closed").look).toEqual({ icon: "x", tone: "danger" });
  expect(timelineFacts("cross-referenced").look.icon).toBe("link");
  expect(timelineFacts("something_new")).toEqual({ text: "something_new", look: { icon: "details", tone: "default" } });
});

test("a patch becomes hunk rows and numbered lines", () => {
  const rows = patchRows(["diff --git a/x b/x", "index 1..2", "--- a/x", "+++ b/x", "@@ -13,3 +13,4 @@ fn", " keep", "-old", "+new", "+more", " end", "\\ No newline at end of file", ""].join("\n"));
  expect(rows.map((row) => row.kind === "hunk" ? row.text : `${row.line.type}:${row.line.oldLine ?? "-"}:${row.line.newLine ?? "-"}:${row.line.text}`)).toEqual([
    "@@ -13,3 +13,4 @@ fn", "context:13:13:keep", "del:14:-:old", "add:-:14:new", "add:-:15:more", "context:15:16:end", "\\ No newline at end of file",
  ]);
  expect(patchRows("not a patch\nat all")).toEqual([]);
});

test("a section's items and paging come from its pages only", () => {
  const page = (section: "files" | "comments", items: unknown[], next: string | null, truncated = false) =>
    ({ kind: "pr", repo: "a/b", number: 1, snapshot: "s", fetchedAt: 1, section, cursor: null, next, truncated, items }) as unknown as GitHubPage;
  const pages = [page("files", [{ path: "a" }, { path: "b" }], "2"), page("comments", [{ id: "c" }], null), page("files", [{ path: "c" }], null)];
  expect(sectionItems(pages, "files").map((file) => file.path)).toEqual(["a", "b", "c"]);
  expect(sectionPaging(pages, "files")).toEqual({ loaded: true, more: false, truncated: false });
  expect(sectionPaging(pages.slice(0, 1), "files")).toEqual({ loaded: true, more: true, truncated: false });
  expect(sectionPaging(pages, "checks")).toEqual({ loaded: false, more: false, truncated: false });
});

test("the age and clock words of a snapshot", () => {
  const now = new Date(2026, 10, 27, 14, 26).getTime();
  expect(agoLabel(now - 20_000, now)).toBe("刚刚");
  expect(agoLabel(now - 18 * MIN, now)).toBe("18 分钟前");
  expect(agoLabel(now - 3 * 60 * MIN, now)).toBe("3 小时前");
  expect(agoLabel(now - 6 * 24 * 60 * MIN, now)).toBe("6 天前");
  expect(clockLabel(new Date(2026, 10, 27, 14, 8).getTime())).toBe("11-27 14:08");
  expect(stateFacts({ state: "open" }, "pr")).toMatchObject({ label: "打开", tone: "success" });
  expect(stateFacts({ state: "merged" }, "pr")).toMatchObject({ label: "已合并", merged: true });
  expect(stateFacts({ state: "closed" }, "issue")).toMatchObject({ label: "已关闭", tone: "neutral" });
});

test("a failed read names its cause and next step in the board's words", () => {
  const now = 1_000_000;
  const facts = (code: string, retryAt?: number) => failureFacts({ code, ...(retryAt !== undefined && { retryAt }) }, "Mac mini", target, now);
  expect(facts("gh_not_logged_in")).toMatchObject({
    title: "Mac mini 上的 gh 还没有登录", command: "gh auth login", foot: "Mac mini · gh 未登录", browser: false,
  });
  expect(facts("gh_missing").title).toBe("Mac mini 上没有安装 gh");
  expect(facts("github_no_access").title).toBe("这台机器的 gh 账号不能读取 bosun-hq/bosun");
  expect(facts("not_found").title).toBe("找不到这个 PR");
  expect(failureFacts({ code: "not_found" }, "Mac mini", { ...target, kind: "issue" }, now).title).toBe("找不到这个 issue");
  expect(facts("machine_offline")).toMatchObject({ title: "Mac mini 离线", foot: "Mac mini · 离线" });
  expect(facts("rate_limited", now + 5 * MIN).detail).toBe("约 5 分钟后重试。");
  expect(facts("rate_limited").detail).toBe("稍后重试。");
  expect(facts("unavailable")).toMatchObject({ title: "读取失败", detail: "请重试。" });
  expect(facts("unavailable").command).toBeUndefined();
});

test("a stale snapshot says which one it is and why it is not newer", () => {
  const at = new Date(2026, 10, 27, 14, 8).getTime();
  const now = at + 18 * MIN;
  expect(staleNote({ code: "machine_offline" }, "Mac mini", at, now)).toBe("Mac mini 离线。显示 11-27 14:08 的快照（18 分钟前）。");
  expect(staleNote({ code: "rate_limited" }, "Mac mini", at, now)).toBe("GitHub 请求过于频繁。显示 11-27 14:08 的快照（18 分钟前）。");
  expect(staleNote({ code: "unavailable" }, "Mac mini", at, now)).toBe("无法更新。显示 11-27 14:08 的快照（18 分钟前）。");
});
