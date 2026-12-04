// The PR panel's 代码 view (Desktop-PR-Issue figures 3 and 4) over the scripted `githubPreviews` source (testing/PrPanelApp.tsx, scenes
// `code*`): the file list and its filter, the unified and the side-by-side diff, the states a diff row can be in, the paging, and the
// view's memory. The pure rules are tests/client-pr-panel/pr-code.test.ts; the panel's shell is PrPanel.test.tsx.
import { expect, open, test } from "nsh/test";
import type { App } from "nsh/test";

const layouts = JSON.stringify({ "t-pay": { tabs: [], active: null, open: true, width: 640, detailsOpen: true, splitDetailsOpen: false } });

const start = async (scene: string): Promise<App> => {
  const app = await open("./testing/PrPanelApp.tsx", {
    platform: "macos", width: 1440, height: 900, clock: {}, storage: { scene, "bosun.split.layouts": layouts },
  });
  await app.waitFor("text:端到端加密");
  await app.press("id:launcher:pr");
  await app.waitFor("id:pr-tab:code");
  await app.press("id:pr-tab:code");
  return app;
};

const file = (path: string) => `id:pr-code:file:${path}`;
const GRANT = "daemon/src/network_grant.rs";

test("the first file is selected and its patch is drawn as the board's figure 3: header, hunk, numbers, signs", async () => {
  const app = await start("code");
  await app.waitFor("id:pr-code:lines");
  expect(app.shows(file(GRANT))).toBe(true);
  expect(app.shows("id:pr-code:path >> text:daemon/src/network_grant.rs")).toBe(true);
  expect(app.shows("id:pr-code:diff >> text:+18")).toBe(true);
  expect(app.shows("id:pr-code:diff >> text:−4")).toBe(true);
  expect(app.shows("id:pr-code:lines >> text:/@@ -41,10 \\+41,13 @@/")).toBe(true);
  expect(app.shows("id:pr-code:lines >> text:/impl Grant/")).toBe(true);
  // A line's two numbers and its sign.
  expect(app.shows("id:pr-code:lines >> text:41")).toBe(true);
  expect(app.shows("id:pr-code:lines >> text:+")).toBe(true);
  expect(app.shows("id:pr-code:lines >> text:−")).toBe(true);
  // The source's own text, with the syntax split into spans.
  expect(app.shows("id:pr-code:lines >> text:/network_rules/")).toBe(true);
  // Every file of the PR is listed with its counts, and only what the machine returned.
  expect(app.shows(file("docs/staging.md"))).toBe(true);
  expect(app.shows("id:pr-code:files >> text:/\\+11/")).toBe(true);
});

test("picking a file shows its patch, and the choice survives a tab switch", async () => {
  const app = await start("code");
  await app.waitFor("id:pr-code:lines");
  await app.press(file("docs/staging.md"));
  await app.waitFor("id:pr-code:path >> text:docs/staging.md");
  expect(app.shows("id:pr-code:lines >> text:/Packaged staging builds reach/")).toBe(true);
  expect(app.shows("id:pr-code:lines >> text:/@@ -41,10/")).toBe(false);
  await app.press("id:pr-tab:summary");
  await app.waitFor("id:pr-summary");
  await app.press("id:pr-tab:code");
  await app.waitFor("id:pr-code:path >> text:docs/staging.md");
});

test("the filter narrows the list by path and says when nothing matches", async () => {
  const app = await start("code");
  await app.waitFor("id:pr-code:lines");
  await app.type("id:pr-code:filter", "network_grant");
  expect(app.shows(file(GRANT))).toBe(true);
  expect(app.shows(file("daemon/tests/network_grant.rs"))).toBe(true);
  expect(app.shows(file("docs/staging.md"))).toBe(false);
  await app.clear("id:pr-code:filter");
  await app.type("id:pr-code:filter", "zzz");
  await app.waitFor("id:pr-code:no-match");
  await app.clear("id:pr-code:filter");
  await app.waitFor(file("docs/staging.md"));
});

test("the arrow keys (and j and k) move between the files", async () => {
  const app = await start("code");
  await app.waitFor("id:pr-code:lines");
  await app.keyboard.press("down");
  await app.waitFor("id:pr-code:path >> text:daemon/src/nsh.rs");
  await app.keyboard.press("j");
  await app.waitFor("id:pr-code:path >> text:daemon/tests/network_grant.rs");
  await app.keyboard.press("up");
  await app.waitFor("id:pr-code:path >> text:daemon/src/nsh.rs");
  await app.keyboard.press("k");
  await app.waitFor("id:pr-code:path >> text:daemon/src/network_grant.rs");
  // At the first file, up stays.
  await app.keyboard.press("up");
  expect(app.shows("id:pr-code:path >> text:daemon/src/network_grant.rs")).toBe(true);
});

test("分栏 puts the old and the new side by side and steps the file list aside; 统一 brings it back", async () => {
  const app = await start("code");
  await app.waitFor("id:pr-code:lines");
  await app.press("id:pr-code:mode:split");
  await app.waitFor("id:pr-code:split-lines");
  expect(app.count("id:pr-code:files")).toBe(0);
  expect(app.shows("id:pr-code:path >> text:network_grant.rs")).toBe(true);
  expect(app.shows("id:pr-code:split-lines >> text:/@@ -41,10 \\+41,13 @@/")).toBe(true);
  expect(app.shows("id:pr-code:split-lines >> text:/rules/")).toBe(true);
  // The header's button brings the list back without leaving the side-by-side view.
  await app.press("id:pr-code:list-toggle");
  await app.waitFor("id:pr-code:files");
  expect(app.shows("id:pr-code:split-lines")).toBe(true);
  await app.press("id:pr-code:mode:unified");
  await app.waitFor("id:pr-code:lines");
  expect(app.count("id:pr-code:split-lines")).toBe(0);
  expect(app.shows("id:pr-code:files")).toBe(true);
});

test("the mode is remembered across a tab switch", async () => {
  const app = await start("code");
  await app.waitFor("id:pr-code:lines");
  await app.press("id:pr-code:mode:split");
  await app.waitFor("id:pr-code:split-lines");
  await app.press("id:pr-tab:summary");
  await app.press("id:pr-tab:code");
  await app.waitFor("id:pr-code:split-lines");
});

test("binary, too large, unavailable and rename-only files each say so, with the GitHub link where there is one", async () => {
  const app = await start("code");
  await app.waitFor("id:pr-code:lines");
  await app.press(file("app/assets/logo.png"));
  await app.waitFor("id:pr-code:binary >> text:二进制文件，不显示差异");
  expect(app.count("id:pr-code:lines")).toBe(0);
  await app.press(file("daemon/src/generated.rs"));
  await app.waitFor("id:pr-code:too-large >> text:补丁过大，在 GitHub 查看");
  expect(app.shows("id:pr-code:github")).toBe(true);
  await app.press(file("scripts/release.sh"));
  await app.waitFor("id:pr-code:unavailable >> text:这个文件没有可显示的差异");
  await app.press(file("docs/new-name.md"));
  await app.waitFor("id:pr-code:no-changes >> text:仅重命名，内容没有变化");
  // A rename shows where the file came from.
  expect(app.shows("id:pr-code:path >> text:docs/old-name.md → docs/new-name.md")).toBe(true);
});

test("the GitHub link opens the PR's files page outside the app", async () => {
  const app = await start("code");
  await app.waitFor("id:pr-code:lines");
  await app.press(file("daemon/src/generated.rs"));
  await app.waitFor("id:pr-code:github");
  await app.press("id:pr-code:github");
  expect(app.openedUrls()).toEqual(["https://github.com/bosun-hq/bosun/pull/650/files"]);
});

test("a patch is drawn as text: Markdown, HTML and script links stay inert", async () => {
  const app = await start("code");
  await app.waitFor("id:pr-code:lines");
  await app.press(file("docs/hostile.md"));
  await app.waitFor("id:pr-code:lines >> text:/fixture/");
  const text = app.texts().join("\n");
  expect(text).toContain("[fixture](https://example.test/patch)");
  expect(text).toContain("<script>alert(1)</script>");
  expect(text).toContain("[click](javascript:alert(1))");
  expect(app.count("id:pr-link:https://example.test/patch")).toBe(0);
  expect(app.count("role:link >> text:fixture")).toBe(0);
  expect(app.dialogs()).toHaveLength(0);
});

test("the filter reads the rest of the files, and a file on the second page is read through the diff pages until its row turns up", async () => {
  const app = await start("code-many");
  await app.waitFor("id:pr-code:lines");
  // 25 files a page: the filter asks for the pages that are left, so it finds a file that is on the second one.
  expect(app.count(file("src/generated/part-29.ts"))).toBe(0);
  await app.type("id:pr-code:filter", "part-29");
  await app.waitFor(file("src/generated/part-29.ts"));
  await app.press(file("src/generated/part-29.ts"));
  // The row is on the diff's second page: the view asks for it by itself.
  await app.waitFor("id:pr-code:path >> text:src/generated/part-29.ts");
  await app.waitFor("id:pr-code:lines >> text:/part29/");
  expect(app.count("id:pr-code:error")).toBe(0);
});

test("a diff read that fails says so, with 重试, and the files stay listed", async () => {
  const app = await start("code-error");
  await app.waitFor("id:pr-code:error >> text:无法读取这个文件的差异");
  expect(app.shows(file(GRANT))).toBe(true);
  expect(app.count("id:pr-code:lines")).toBe(0);
  expect(app.shows("id:pr-code:retry")).toBe(true);
});

test("a diff that is still being read shows a skeleton in the pane, with the files listed", async () => {
  const app = await start("code-loading");
  await app.waitFor("id:pr-code:diff-loading");
  expect(app.shows(file(GRANT))).toBe(true);
  expect(app.count("id:pr-code:lines")).toBe(0);
});

test("a file whose row the bounded capture left out is too large to show, with the link", async () => {
  const app = await start("code-truncated");
  await app.waitFor("id:pr-code:lines");
  await app.press(file("scripts/release.sh"));
  await app.waitFor("id:pr-code:too-large >> text:补丁过大，在 GitHub 查看");
});

test("no changed files is said in the middle of the view", async () => {
  const app = await start("code-empty");
  await app.waitFor("id:pr-code:empty >> text:没有文件变更");
  expect(app.count("id:pr-code:files")).toBe(0);
});

test("a big patch is virtualized: only the rows in view are drawn, and it scrolls to its end", async () => {
  const app = await start("code-big");
  await app.waitFor("id:pr-code:lines");
  expect(app.shows("id:pr-code:lines >> text:/row0\\b/")).toBe(true);
  expect(app.shows("id:pr-code:lines >> text:/row1699\\b/")).toBe(false);
  for (let step = 0; step < 40 && !app.shows("id:pr-code:lines >> text:/row1699\\b/"); step++) {
    await app.scroll("id:pr-code:lines", 5_000);
  }
  await app.waitFor("id:pr-code:lines >> text:/row1699\\b/");
}, 120_000);

test("offline with a cached snapshot still draws the diffs that were cached", async () => {
  const app = await start("board-offline");
  await app.waitFor("id:pr-code:lines");
  expect(app.shows("id:pr-notice")).toBe(true);
  expect(app.shows(file(GRANT))).toBe(true);
});
