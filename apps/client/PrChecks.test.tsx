// The 检查 view of the PR panel (Desktop-PR-Issue figure 5, #302) over the scripted `githubPreviews` source
// (testing/PrPanelApp.tsx, scenes `board-checks` and `board-checks-truncated`). The rules are in tests/client-pr-panel/pr-checks.test.ts;
// these steps prove the view draws them: the summary line, the failed rows first, the time beside a row, the GitHub link and
// the way in and out. Scenes `board-checks-v2`, `:one` and `:bad` carry version 2 rows (§5.6.2, #749): the duration, the provider
// label, the run link and the ranking of durations (the rules are in tests/client-pr-panel/pr-check-runs.test.ts); the version 1
// scenes above must draw none of them.
import { expect, open, test } from "nsh/test";
import type { App } from "nsh/test";

// The split pane open on its launcher: the PR tab opens from it (the details popover is closed by default, #690).
const layouts = JSON.stringify({ "t-pay": { tabs: [], active: null, open: true, width: 640, detailsOpen: true, splitDetailsOpen: false } });
const launch = (scene: string) =>
  open("./testing/PrPanelApp.tsx", { platform: "macos", width: 1440, height: 900, clock: {}, storage: { scene, "bosun.split.layouts": layouts } });

const start = async (scene: string): Promise<App> => {
  const app = await launch(scene);
  await app.waitFor("id:timeline");
  await app.waitFor("text:端到端加密");
  await app.press("id:launcher:pr");
  await app.waitFor("id:split-pane >> id:pr-tab");
  await app.waitFor("id:pr-view-checks");
  await app.press("id:pr-view-checks");
  await app.waitFor("id:pr-checks-summary");
  return app;
};

test("the summary line counts the rows by what they are, and the rows list failed first", async () => {
  const app = await start("board-checks");
  expect(app.shows("text:11 项中 3 项通过，3 项失败，3 项进行中，2 项跳过")).toBe(true);
  const names = ["test-macos", "approve-deploy", "e2e-ios", "package-macos", "package-linux", "ci/legacy-deploy", "lint", "test-linux", "relay-image", "docs-links", "release-notes"];
  const drawn = app.texts().filter((text) => names.includes(text));
  expect(drawn).toEqual(names);
  expect(app.count("id:pr-slot:checks >> id:pr-check:run:3")).toBe(1);
  // The older update of a commit status context is not a row of its own.
  expect(app.count("id:pr-check:status:2")).toBe(0);
  expect(app.count("id:pr-check:status:1")).toBe(1);
});

test("a running check run says how long, a queued one that it waits, a commit status only that it is running", async () => {
  const app = await start("board-checks");
  expect(app.shows("id:pr-check:run:5 >> text:/已运行 1 分 \\d\\d 秒/")).toBe(true);
  expect(app.shows("id:pr-check:run:9 >> text:排队中")).toBe(true);
  expect(app.shows("id:pr-check:status:1 >> text:进行中")).toBe(true);
});

test("a finished check says when it finished and invents no duration", async () => {
  const app = await start("board-checks");
  expect(app.shows("id:pr-check:run:3 >> text:/\\d+ 分钟前/")).toBe(true);
  expect(app.shows("id:pr-check:run:1 >> text:/\\d+ 分钟前/")).toBe(true);
  const text = app.texts().join("\n");
  expect(text).not.toContain("最近 12 次运行");
  expect(app.shows("id:pr-slot:checks >> text:日志")).toBe(false);
});

test("在 GitHub 查看 is the one link, and 摘要 leads back", async () => {
  const app = await start("board-checks");
  expect(app.count("id:pr-checks-github")).toBe(1);
  expect(app.count("id:pr-tab:checks")).toBe(1);
  // The view says its summary once: the tab row's copy is hidden while 检查 is the view, and back on 摘要.
  expect(app.count("id:pr-checks-status")).toBe(0);
  await app.press("id:pr-tab:summary");
  await app.waitFor("id:pr-checks-status");
  await app.waitFor("id:pr-summary");
  expect(app.count("id:pr-slot:checks")).toBe(0);
  await app.press("id:pr-checks-row");
  await app.waitFor("id:pr-checks-summary");
});

test("a capture that omitted rows says the list is a prefix", async () => {
  const app = await start("board-checks-truncated");
  expect(app.shows("text:检查太多，只显示前面的部分")).toBe(true);
});

test("a capture that is whole says nothing about omitted rows", async () => {
  const app = await start("board-checks");
  expect(app.count("id:pr-checks-truncated")).toBe(0);
});

const RUN = (id: number) => `https://github.com/bosun-hq/bosun/runs/${9000 + id}`;

test("version 1 rows draw no provider label, no run link and no ranking, and no empty column", async () => {
  const app = await start("board-checks");
  expect(app.count("id:pr-slot:checks >> text:日志")).toBe(0);
  expect(app.texts().filter((text) => ["ci", "release", "GitHub Actions"].includes(text))).toEqual([]);
  expect(app.count("id:pr-checks-chart")).toBe(0);
  expect(app.shows("id:pr-slot:checks >> text:日志")).toBe(false);
  expect(app.shows("id:pr-slot:checks >> text:检查用时")).toBe(false);
  // Every finished row still says when it finished, the running one how long it has run.
  expect(app.shows("id:pr-check:run:2 >> text:/\\d+ 分钟前/")).toBe(true);
  expect(app.shows("id:pr-check:run:5 >> text:/已运行 1 分 \\d\\d 秒/")).toBe(true);
});

test("a version 2 run says how long it took, its provider and has a link to its page", async () => {
  const app = await start("board-checks-v2");
  expect(app.shows("id:pr-check:run:1 >> text:38 秒")).toBe(true);
  expect(app.shows("id:pr-check:run:2 >> text:4 分 12 秒")).toBe(true);
  expect(app.shows("id:pr-check:run:3 >> text:6 分 03 秒")).toBe(true);
  expect(app.shows("id:pr-check:run:4 >> text:1 分 55 秒")).toBe(true);
  expect(app.shows("id:pr-check:run:8 >> text:1 分 35 秒")).toBe(true);
  expect(app.shows("id:pr-check:run:1 >> text:ci")).toBe(true);
  expect(app.shows("id:pr-check:run:4 >> text:release")).toBe(true);
  expect(app.count("id:pr-check-link:run:3")).toBe(1);
  expect(app.count("id:pr-check-workflow:run:1")).toBe(1);
  expect(app.shows("id:pr-check-link:run:3 >> text:日志")).toBe(true);
  // The finished run's age is replaced by its duration, not shown next to it.
  expect(app.shows("id:pr-check:run:3 >> text:/\\d+ 分钟前/")).toBe(false);
  // The summary and the order are those of the rows' kinds, as for version 1.
  expect(app.shows("text:11 项中 3 项通过，3 项失败，3 项进行中，2 项跳过")).toBe(true);
});

test("a running version 2 run says how long it has run, and a queued one that it waits", async () => {
  const app = await start("board-checks-v2");
  expect(app.shows("id:pr-check:run:5 >> text:/已运行 1 分 \\d\\d 秒/")).toBe(true);
  expect(app.count("id:pr-check-link:run:5")).toBe(1);
  expect(app.shows("id:pr-check:run:9 >> text:排队中")).toBe(true);
  expect(app.shows("id:pr-check:status:1 >> text:进行中")).toBe(true);
});

test("rows with fields missing draw only what they have: no empty column, no invented value", async () => {
  const app = await start("board-checks-v2");
  // A run with none of the new fields reads as a version 1 row.
  expect(app.shows("id:pr-check:run:7 >> text:/\\d+ 分钟前/")).toBe(true);
  expect(app.count("id:pr-check-link:run:7")).toBe(0);
  expect(app.count("id:pr-check-workflow:run:7")).toBe(0);
  // A skipped run has no duration (it never ran), a waiting run no start, a cancelled one no link, a commit status none of it.
  expect(app.shows("id:pr-check:run:6 >> text:/\\d+ 分钟前/")).toBe(true);
  expect(app.shows("id:pr-check:run:10 >> text:/\\d+ 分钟前/")).toBe(true);
  expect(app.count("id:pr-check-workflow:run:10")).toBe(0);
  expect(app.count("id:pr-check-link:run:8")).toBe(0);
  expect(app.shows("id:pr-check:run:8 >> text:GitHub Actions")).toBe(true);
  expect(app.count("id:pr-check-link:status:1")).toBe(0);
  expect(app.count("id:pr-check-workflow:status:1")).toBe(0);
});

test("pressing the run link hands the verified address to the system and nothing else", async () => {
  const app = await start("board-checks-v2");
  await app.press("id:pr-check-link:run:3");
  expect(app.openedUrls()).toEqual([RUN(3)]);
  await app.press("id:pr-check-link:run:1");
  expect(app.openedUrls()).toEqual([RUN(3), RUN(1)]);
});

test("a row whose link or times the contract refuses is drawn as a version 1 row, and only a valid one links", async () => {
  const app = await start("board-checks-v2:bad");
  for (const id of [1, 2, 3, 4, 5, 6]) {
    expect(app.count(`id:pr-check-link:run:${id}`)).toBe(0);
    expect(app.count(`id:pr-check-workflow:run:${id}`)).toBe(0);
    expect(app.shows(`id:pr-check:run:${id} >> text:/\\d+ 分钟前/`)).toBe(true);
  }
  expect(app.count("id:pr-slot:checks >> text:日志")).toBe(1);
  expect(app.count("id:pr-check-link:run:7")).toBe(1);
  expect(app.shows("id:pr-check:run:7 >> text:20 秒")).toBe(true);
  await app.press("id:pr-check-link:run:7");
  expect(app.openedUrls()).toEqual([RUN(7)]);
});

test("the ranking of this commit's durations is a Fish horizontal bar chart of the finished runs, the longest first", async () => {
  const app = await start("board-checks-v2");
  expect(app.count("id:pr-checks-chart")).toBe(1);
  expect(app.count("id:pr-checks-ranking")).toBe(1);
  expect(app.shows("id:pr-checks-chart >> text:检查用时")).toBe(true);
  const labels = ["test-macos", "test-linux", "relay-image", "e2e-ios", "lint"];
  for (const [i, label] of labels.entries()) expect(app.shows(`id:pr-checks-ranking:row:${i} >> text:${label}`)).toBe(true);
  // Rows that are running, queued, skipped, waiting for an action, version 1 or a commit status are not bars.
  expect(app.count("id:pr-checks-ranking:row:5")).toBe(0);
});

test("a capture that omitted rows ranks nothing, but each row keeps its duration and link", async () => {
  const app = await start("board-checks-v2:truncated");
  await app.waitFor("id:pr-checks-truncated");
  expect(app.count("id:pr-checks-chart")).toBe(0);
  expect(app.shows("id:pr-check:run:3 >> text:6 分 03 秒")).toBe(true);
  expect(app.count("id:pr-check-link:run:3")).toBe(1);
});

test("a provider label every row shares is not repeated on each row", async () => {
  const app = await start("board-checks-v2:same");
  expect(app.count("id:pr-check-workflow:run:1")).toBe(0);
  expect(app.texts().filter((text) => ["ci", "release", "GitHub Actions"].includes(text))).toEqual([]);
  // Everything else of a version 2 row is still there.
  expect(app.shows("id:pr-check:run:3 >> text:6 分 03 秒")).toBe(true);
  expect(app.count("id:pr-check-link:run:3")).toBe(1);
  expect(app.count("id:pr-checks-chart")).toBe(1);
});

test("fewer than two durations draw no chart, and the one duration still shows on its row", async () => {
  const app = await start("board-checks-v2:one");
  expect(app.count("id:pr-checks-chart")).toBe(0);
  expect(app.shows("id:pr-check:run:1 >> text:38 秒")).toBe(true);
});

test("a PR whose checks all passed reads so, reached through the 摘要's 检查 row", async () => {
  const app = await launch("demo");
  await app.waitFor("id:timeline");
  await app.press("id:launcher:pr");
  await app.waitFor("id:pr-summary");
  await app.waitFor("id:pr-checks-row");
  await app.press("id:pr-checks-row");
  await app.waitFor("id:pr-checks-summary");
  expect(app.shows("text:3 项中 3 项通过")).toBe(true);
});
