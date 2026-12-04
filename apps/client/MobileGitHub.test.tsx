// The iPhone's PR and issue page (Desktop-PR-Issue in one column) on the fake GitHub preview source, at 390x844. Headless:
// `nsh test MobileGitHub.test.tsx`. The states are the board's: reading, the summary, activity and code, an offline snapshot, a machine
// that cannot read GitHub, sections that page and fail; and the ways a thread reaches it.
import { expect, open, test } from "nsh/test";
import type { App } from "nsh/test";
import { touchTargets, undersized } from "./testing/touch";

const phone = { platform: "ios", width: 390, height: 844, safeArea: { top: 47, right: 0, bottom: 34, left: 0 } } as const;
const text = (app: App) => app.texts().join("\n");
/** Whether the page has asked the fake source for `entry` (open, refresh, page:<section>:<cursor>, close): its readout is a label. */
const asked = (app: App, entry: string) => app.shows(`label:/^asked:(.*\\|)?${entry.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(\\|.*)?$/`);

/** The thread page of 支付回调 (it tracks two PRs), with the fake source set by `params`. */
const thread = async (params: Record<string, string> = {}): Promise<App> => {
  const app = await open("./testing/MobileGitHubApp.tsx", { ...phone, host: { params } });
  await app.waitFor("id:thread-search");
  await app.press("id:thread:t-pay");
  await app.waitFor("id:thread-title");
  return app;
};
/** The page of PR #88, through the thread's PR button and its list. */
const page = async (params: Record<string, string> = {}): Promise<App> => {
  const app = await thread(params);
  await app.press("id:thread-prs");
  await app.waitFor("id:pull-requests-sheet");
  await app.press("id:thread-pr:88");
  await app.waitFor("id:github-screen");
  return app;
};
const ready = async (params: Record<string, string> = {}) => {
  const app = await page(params);
  await app.waitFor("id:github-checks-summary");
  return app;
};

test("the thread's PR button lists its pull requests, and a row opens that PR's page", async () => {
  const app = await thread();
  expect(app.shows("id:thread-prs")).toBe(true);
  await app.press("id:thread-prs");
  await app.waitFor("id:pull-requests-sheet");
  expect(app.shows("id:thread-pr:88 >> text:Fix callback signature on raw body")).toBe(true);
  expect(app.shows("id:thread-pr:85")).toBe(true);
  await app.press("id:thread-pr:88");
  await app.waitFor("id:github-screen");
  expect(app.shows("id:pull-requests-sheet")).toBe(false);
  expect(app.shows("id:mobile-tabbar")).toBe(false);
  expect(asked(app, "open:pr:example/pay-gateway#88")).toBe(true);
  // Back returns to the thread, and the page lets go of the machine's panel.
  await app.press("id:mobile-back");
  await app.waitFor("id:thread-title");
  expect(asked(app, "close")).toBe(true);
});

test("a thread that tracks one PR opens it straight from the button", async () => {
  const app = await open("./testing/MobileGitHubApp.tsx", { ...phone });
  await app.waitFor("id:thread-search");
  await app.press("id:thread:t-sync");
  await app.waitFor("id:thread-prs");
  await app.press("id:thread-prs");
  await app.waitFor("id:github-screen");
  expect(app.shows("id:pull-requests-sheet")).toBe(false);
  expect(asked(app, "open:pr:example/pay-gateway#88")).toBe(true);
});

test("the PR card in the conversation opens the page", async () => {
  const app = await thread();
  await app.waitFor("id:pr-open:timeline:88");
  await app.press("id:pr-open:timeline:88");
  await app.waitFor("id:github-screen");
  expect(asked(app, "open:pr:example/pay-gateway#88")).toBe(true);
  expect(app.shows("id:pr-tab")).toBe(false);
});

test("a github.com issue or PR link of a message opens its page, and back returns to the thread", async () => {
  const app = await thread();
  await app.press("id:probe-link-issue");
  await app.waitFor("id:github-screen");
  expect(app.shows("id:mobile-back")).toBe(true);
  await app.waitFor("text:Native diff viewer: parity with the desktop client");
  expect(asked(app, "open:issue:example/pay-gateway#296")).toBe(true);
  await app.press("id:mobile-back");
  await app.waitFor("id:thread-title");
  await app.press("id:probe-link-pr");
  await app.waitFor("id:github-screen");
  expect(asked(app, "open:pr:example/pay-gateway#88")).toBe(true);
});

test("without a source that reads GitHub there is no PR button and a link does not open a page", async () => {
  const app = await thread({ previews: "0" });
  expect(app.shows("id:thread-prs")).toBe(false);
  await app.press("id:probe-link-issue");
  expect(app.shows("id:github-screen")).toBe(false);
});

test("the summary: state, title, author, branches and the change's size, then description, reviewers, checks and comments", async () => {
  const app = await ready();
  expect(app.shows("text:打开")).toBe(true);
  expect(app.shows("id:github-title") && app.shows("text:Fix callback signature on raw body")).toBe(true);
  expect(app.shows("text:demo-agent")).toBe(true);
  expect(text(app)).toMatch(/更新于 12 分钟前/);
  expect(app.shows("text:fix/callback-signature → main")).toBe(true);
  expect(app.shows("text:4 个文件")).toBe(true);
  expect(app.shows("text:+38")).toBe(true);
  expect(app.shows("text:−6")).toBe(true);
  // The header names the repository and number; the machine's page is one press away.
  expect(app.shows("text:PR #88") && app.shows("id:github-repo")).toBe(true);
  expect(app.shows("id:github-open")).toBe(true);
  // The description is the PR's own text, as Markdown.
  expect(text(app)).toContain("The callback verified a re-serialised body");
  expect(text(app)).toContain("Read the raw body with request.text()");
  // Reviewers, once each, with their last review.
  await app.waitFor("id:github-review:claude-bosun");
  expect(app.shows("id:github-review:claude-bosun >> text:已批准")).toBe(true);
  expect(app.shows("id:github-review:claude-bosun >> text:已评论")).toBe(false);
  // Checks: the count line, the rows only when opened.
  expect(app.shows("text:3 项中 3 项通过")).toBe(true);
  expect(app.shows("id:github-check-list")).toBe(false);
  await app.press("id:github-checks-toggle");
  await app.waitFor("id:github-check:run3");
  expect(app.shows("text:lint")).toBe(true);
  expect(app.shows("id:github-check:run1 >> text:通过")).toBe(true);
  await app.press("id:github-checks-toggle");
  expect(app.shows("id:github-check-list")).toBe(false);
  // Comments, with their count, their authors and the file of a review comment.
  await app.waitFor("id:github-comment:c1");
  expect(text(app)).toContain("评论 (2)");
  expect(app.shows("text:Opening for review. Fixes #649.")).toBe(true);
  expect(app.shows("text:src/callback.ts:14")).toBe(true);
  // What the preview does not carry is not drawn.
  for (const absent of ["标签", "负责人", "复制 gh pr checkout", "检出"]) expect(text(app)).not.toContain(absent);
  // The footer says where the data is from and how old.
  expect(app.shows("text:数据来自 Mac mini 的 gh · 刚刚更新")).toBe(true);
  expect(app.shows("id:github-refresh")).toBe(true);
});

test("a failing check is named over the summary, blocks 合并, and 查看检查 opens the checks", async () => {
  const app = await ready({ checks: "failing" });
  await app.waitFor("id:github-failed-note");
  expect(app.shows("text:有 1 项检查失败（test-macos），修复后才能合并。")).toBe(true);
  expect(app.shows("text:4 项中 2 项通过，1 项失败，1 项进行中")).toBe(true);
  expect(app.shows("id:github-merge")).toBe(true);
  expect(app.enabled("id:github-merge")).toBe(false);
  await app.press("id:github-view-checks");
  await app.waitFor("id:github-check:run3");
  expect(app.shows("id:github-check:run3 >> text:失败")).toBe(true);
  expect(app.shows("id:github-check:run4 >> text:进行中")).toBe(true);
});

test("合并 asks for the squash confirmation of the desktop, and a decline sends nothing", async () => {
  const app = await ready();
  expect(app.enabled("id:github-merge")).toBe(true);
  let dialog: { title?: string | null; message?: string | null } = {};
  app.onDialog((shown) => { dialog = shown; return "取消"; });
  await app.press("id:github-merge");
  expect(dialog.title).toBe("确认 Squash 合并");
  expect(dialog.message).toMatch(/^example\/pay-gateway #88 · [a-f0-9]{40}$/);
  expect(asked(app, "refresh")).toBe(false);
  // Confirming merges through the store's signed command, then reads the PR again.
  app.onDialog(() => "Squash 合并");
  await app.press("id:github-merge");
  await app.waitUntil(() => asked(app, "refresh"), { timeout: 5000 });
});

test("a PR the thread does not track has no 合并, and a merged one has none either", async () => {
  const app = await thread();
  await app.press("id:probe-link-pr");
  await app.waitFor("id:github-merge");
  await app.press("id:mobile-back");
  const merged = await ready({ state: "merged" });
  expect(merged.shows("text:已合并")).toBe(true);
  expect(merged.shows("id:github-merge")).toBe(false);
});

test("动态 lists the events with who did them and when; an event the table does not know shows as written", async () => {
  const app = await ready();
  await app.press("id:github-tab:timeline");
  await app.waitFor("id:github-event:e1");
  expect(app.shows("text:demo-agent 提交了代码 · 1 小时前")).toBe(true);
  expect(app.shows("text:demo-agent 添加了标签 · 55 分钟前")).toBe(true);
  expect(app.shows("text:claude-bosun 审阅了 · 20 分钟前")).toBe(true);
  expect(app.shows("text:移除了里程碑 · 10 分钟前")).toBe(true);
  expect(app.shows("id:github-checks")).toBe(false);
});

test("代码 lists the changed files and a file opens its diff, with a word for what has none", async () => {
  const app = await ready();
  await app.press("id:github-tab:code");
  await app.waitFor("id:github-file:src/callback.ts");
  expect(app.shows("text:+9")).toBe(true);
  expect(app.shows("text:−2")).toBe(true);
  await app.press("id:github-file:src/callback.ts");
  await app.waitFor("id:github-diff-rows");
  expect(app.shows("id:github-diff-path") && app.shows("text:src/callback.ts")).toBe(true);
  expect(text(app)).toContain("@@ -13,4 +13,5 @@ export async function callback(request: Request) {");
  expect(text(app)).toContain("const body = await request.text();");
  expect(app.shows("label:新增")).toBe(true);
  await app.press("id:github-diff-back");
  await app.waitFor("id:github-file:src/callback.ts");
  await app.press("id:github-file:assets/logo.png");
  await app.waitFor("id:github-diff-state");
  expect(app.shows("text:二进制文件，不显示差异")).toBe(true);
  await app.press("id:github-diff-back");
  await app.press("id:github-file:test/callback.test.ts");
  await app.waitFor("id:github-diff-state");
  expect(app.shows("text:差异过大，不在这里显示")).toBe(true);
});

test("a section pages: 加载更多 reads the next page and ends when there is none", async () => {
  const app = await ready({ pageSize: "2", comments: "5" });
  await app.waitFor("id:github-comment:c2");
  expect(app.shows("id:github-comment:c3")).toBe(false);
  expect(text(app)).toContain("评论 (2+)");
  await app.press("id:github-more:comments");
  await app.waitFor("id:github-comment:c4");
  await app.press("id:github-more:comments");
  await app.waitFor("id:github-comment:c5");
  expect(text(app)).toContain("评论 (5)");
  expect(app.shows("id:github-more:comments")).toBe(false);
  expect(asked(app, "page:comments:2")).toBe(true);
  expect(asked(app, "page:comments:4")).toBe(true);
});

test("a section that cannot be read says so and its retry reads it again", async () => {
  const app = await ready({ failOnce: "comments" });
  await app.waitFor("id:github-failed:comments");
  expect(app.shows("text:未能读取")).toBe(true);
  expect(app.shows("id:github-comment:c1")).toBe(false);
  // The rest of the page is there.
  expect(app.shows("id:github-checks-summary")).toBe(true);
  await app.press("id:github-retry:comments");
  await app.waitFor("id:github-comment:c1");
  expect(app.shows("id:github-failed:comments")).toBe(false);
});

test("an empty section says it is empty", async () => {
  const app = await ready({ comments: "0" });
  await app.waitFor("id:github-empty:comments");
  expect(app.shows("text:暂无评论")).toBe(true);
});

test("the first read shows the page's skeleton and a reading line, and no content", async () => {
  const app = await page({ mode: "loading" });
  expect(app.shows("id:github-skeleton")).toBe(true);
  expect(app.shows("text:正在读取")).toBe(true);
  expect(app.shows("id:github-title")).toBe(false);
  expect(app.shows("id:github-refresh")).toBe(false);
  expect(app.shows("id:github-error")).toBe(false);
});

test("a machine whose gh is not signed in says so, with the command to run and a retry", async () => {
  const app = await page({ mode: "error", code: "gh_not_logged_in" });
  await app.waitFor("id:github-error");
  expect(app.shows("text:Mac mini 上的 gh 还没有登录")).toBe(true);
  expect(app.shows("text:PR 和 issue 通过这台机器的 gh 读取。在该机器上登录后重试即可。")).toBe(true);
  expect(app.shows("text:在该机器上运行 gh auth login")).toBe(true);
  expect(app.shows("text:Mac mini · gh 未登录")).toBe(true);
  expect(app.shows("id:github-skeleton")).toBe(false);
  await app.press("id:github-copy");
  await app.waitFor("text:/已复制|无法复制/");
  await app.press("id:github-retry");
  await app.waitUntil(() => asked(app, "refresh"), { timeout: 3000 });
});

test("other failures have their own words; one GitHub may still show offers the browser", async () => {
  const noAccess = await page({ mode: "error", code: "github_no_access" });
  await noAccess.waitFor("id:github-error");
  expect(noAccess.shows("text:这台机器的 gh 账号不能读取 example/pay-gateway")).toBe(true);
  expect(noAccess.shows("id:github-browser")).toBe(true);
  expect(noAccess.shows("id:github-copy")).toBe(false);
  const cold = await page({ mode: "offline-cold" });
  await cold.waitFor("id:github-error");
  expect(cold.shows("text:Mac mini 离线")).toBe(true);
  const limited = await page({ mode: "error", code: "rate_limited", retryAt: "300000" });
  await limited.waitFor("id:github-error");
  expect(limited.shows("text:/分钟后重试/")).toBe(true);
});

test("offline, the last snapshot shows with its age, 合并 is off and the note's retry asks again", async () => {
  const app = await page({ mode: "offline" });
  await app.waitFor("id:github-note");
  expect(app.shows("text:/^Mac mini 离线。显示 \\d\\d-\\d\\d \\d\\d:\\d\\d 的快照（18 分钟前）。$/")).toBe(true);
  expect(app.shows("id:github-title") && app.shows("text:Fix callback signature on raw body")).toBe(true);
  expect(app.shows("text:/^快照 \\d\\d-\\d\\d \\d\\d:\\d\\d · 合并需要机器在线$/")).toBe(true);
  expect(app.shows("id:github-refresh")).toBe(false);
  expect(app.enabled("id:github-merge")).toBe(false);
  // A section the snapshot never held is not invented.
  expect(app.shows("id:github-comment:c1")).toBe(false);
  await app.press("id:github-note-retry");
  await app.waitUntil(() => asked(app, "refresh"), { timeout: 3000 });
});

test("刷新 reads the PR again", async () => {
  const app = await ready();
  await app.press("id:github-refresh");
  await app.waitUntil(() => asked(app, "refresh"), { timeout: 3000 });
  await app.waitFor("id:github-checks-summary");
});

test("an issue: state, title, description, activity and comments on one page, and no tabs or 合并", async () => {
  const app = await thread();
  await app.press("id:probe-link-issue");
  await app.waitFor("id:github-comment:c1");
  expect(app.shows("text:打开")).toBe(true);
  expect(app.shows("text:Native diff viewer: parity with the desktop client")).toBe(true);
  expect(app.shows("text:Issue #296")).toBe(true);
  expect(text(app)).toContain("Track what is left before the native diff view matches the desktop client.");
  expect(text(app)).toMatch(/更新于 16 小时前/);
  expect(app.shows("id:github-tabs")).toBe(false);
  expect(app.shows("id:github-merge")).toBe(false);
  expect(app.shows("id:github-branches")).toBe(false);
  await app.waitFor("id:github-event:e1");
  expect(text(app)).toContain("活动 (4)");
  expect(text(app)).toContain("评论 (2)");
  // An issue has no review comments with a file.
  expect(app.shows("text:src/callback.ts:14")).toBe(false);
});

test("every control of the summary is at least 44pt", async () => {
  const app = await ready({ checks: "failing" });
  await app.waitFor("id:github-view-checks");
  const targets = await touchTargets(app);
  for (const id of ["github-checks-toggle", "github-tab:summary", "github-tab:timeline", "github-tab:code", "github-refresh", "github-view-checks", "mobile-back", "github-open"]) {
    expect(targets[id]).toBeDefined();
  }
  expect(undersized(targets)).toEqual([]);
});

test("the code view's controls are at least 44pt, and the page renders in the dark", async () => {
  const app = await ready();
  await app.setColorScheme("dark");
  await app.press("id:github-tab:code");
  await app.waitFor("id:github-file:src/callback.ts");
  await app.press("id:github-file:src/callback.ts");
  await app.waitFor("id:github-diff-rows");
  const targets = await touchTargets(app);
  expect(targets["github-diff-back"]).toBeDefined();
  expect(undersized(targets)).toEqual([]);
  await app.press("id:github-diff-back");
  await app.waitFor("id:github-file:src/callback.ts");
});

// Opening the browser is not asserted: the app's nsh.json grants no `openUrl` capability, so the headless host denies it (the address
// is tested in MobileGitHubModel.test.ts). A press must still leave the page as it was.
test("the header opens the PR on the web, and an error page offers it where the web may still show the PR", async () => {
  const app = await ready();
  expect(app.shows("id:github-open")).toBe(true);
  await app.press("id:github-open");
  expect(app.shows("id:github-screen")).toBe(true);
  const failed = await page({ mode: "error", code: "not_found" });
  await failed.waitFor("id:github-browser");
  expect(failed.shows("id:github-retry")).toBe(true);
});

test("复制 puts the command on the clipboard", async () => {
  const app = await page({ mode: "error", code: "gh_not_logged_in" });
  await app.waitFor("id:github-copy");
  await app.press("id:github-copy");
  await app.waitFor("text:已复制");
  expect(app.clipboard()).toBe("gh auth login");
});
