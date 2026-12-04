// The issue view of the PR and issue panel (Desktop-PR-Issue figure 6, #302) over the scripted source of testing/PrPanelApp.tsx
// (scene `issue-link:<variant>`): the description with its read-only checklist and progress, the activity (the `timeline` section),
// the comments and their paging, and the state of each part. The pure rules are in tests/client-pr-panel/issue-view.test.ts.
import { expect, open, test } from "nsh/test";
import type { App } from "nsh/test";
import theme from "./theme.json";

const ink = (scheme: "light" | "dark", name: string) => `${(theme.cssVars[scheme] as Record<string, string>)[name]}ff`;

const start = async (variant = "", options: { colorScheme?: "light" | "dark" } = {}): Promise<App> => {
  const app = await open("./testing/PrPanelApp.tsx", {
    platform: "macos", width: 1440, height: 900, clock: {}, storage: { scene: variant ? `issue-link:${variant}` : "issue-link" },
    ...(options.colorScheme && { colorScheme: options.colorScheme }),
  });
  await app.waitFor("id:timeline");
  await app.waitFor("text:端到端加密");
  return app;
};

const openIssue = async (app: App) => {
  await app.press("text:issue 40");
  await app.waitFor("id:split-tab:issue:example/pay-gateway#40");
  await app.waitFor("id:pr-slot:issue");
};

test("the header names the issue; the view has no PR controls and no way to write", async () => {
  const app = await start();
  await openIssue(app);
  expect(app.shows("id:pr-header >> text:Callback retries double-charge on timeout")).toBe(true);
  expect(app.shows("id:pr-header >> text:#40")).toBe(true);
  expect(app.shows("id:pr-state >> text:打开")).toBe(true);
  expect(app.shows("id:pr-header >> text:callback-author")).toBe(true);
  expect(app.count("id:pr-checkout")).toBe(0);
  expect(app.count("id:pr-merge:tab")).toBe(0);
  // Read-only: nothing in the panel takes text (there is no write API), and no comment can be composed or edited.
  expect(app.count("id:pr-panel >> role:textbox")).toBe(0);
  expect(app.texts().join("\n")).not.toMatch(/添加评论|发表评论|关闭 issue/);
});

test("the description is a checklist of read-only boxes: done items are not struck, and the progress is n/m", async () => {
  const app = await start();
  await openIssue(app);
  await app.waitFor("id:issue-description");
  expect(app.texts()).toContain("1/3 已完成");
  for (const scheme of ["light", "dark"] as const) {
    await app.setColorScheme(scheme);
    for (const item of ["Reproduce the double charge", "Idempotency key on retry", "Replay the failing callbacks on staging"]) {
      const style = app.spanStyle(`id:issue-description >> text:${item}`);
      expect(style.lineThrough).toBe(false);
      expect(style.color).toBe(ink(scheme, "body"));
    }
  }
  // A press on a box changes nothing.
  const boxes = app.count("id:issue-description >> role:checkbox");
  expect(boxes).toBe(3);
  await app.press("id:issue-description >> role:checkbox >> nth=1");
  await app.press("id:issue-description >> role:checkbox >> nth=0");
  expect(app.texts()).toContain("1/3 已完成");
  expect(app.spanStyle("id:issue-description >> text:Idempotency key on retry").lineThrough).toBe(false);
});

test("a checked item in a chat message is still struck (the issue's own typography is the only one that is not)", async () => {
  const app = await open("./testing/TaskListApp.tsx", { platform: "macos", width: 600, height: 300, clock: {} });
  expect(app.spanStyle("text:写迁移").lineThrough).toBe(true);
});

test("the description's links are inert and its markup stays text", async () => {
  const app = await start("hostile");
  await openIssue(app);
  await app.waitFor("id:issue-description");
  expect(app.count("id:issue-description >> id:inert-image")).toBeGreaterThan(0);
  expect(app.texts()).toContain('<img src="https://evil.example/html.png">');
  expect(app.shows("id:issue-description >> text:/此主机未获准访问/")).toBe(true);
});

test("the activity lists the timeline's events oldest first, without subscriptions, and can be closed", async () => {
  const app = await start();
  await openIssue(app);
  await app.waitFor("id:issue-activity:event:3");
  // Six events, one of them a subscription, which is not activity.
  expect(app.shows("id:issue-activity-toggle >> text:活动 (5)")).toBe(true);
  expect(app.count("id:issue-activity:event:4")).toBe(0);
  expect(app.shows("id:issue-activity:event:1 >> text:· 添加了标签")).toBe(true);
  expect(app.shows("id:issue-activity:event:3 >> text:callback-reviewer")).toBe(true);
  expect(app.shows("id:issue-activity:event:3 >> text:· 在其他 issue 或 PR 中引用了此 issue")).toBe(true);
  expect(app.shows("id:issue-activity:event:5 >> text:· 在提交中引用了此 issue")).toBe(true);
  expect(app.shows("id:issue-activity:event:6 >> text:· 修改了标题")).toBe(true);
  const order = app.texts().filter((text) => text.startsWith("· ") && /添加了标签|指派了负责人|引用了此 issue|修改了标题/.test(text));
  expect(order.map((text) => text.slice(2))).toEqual(["添加了标签", "指派了负责人", "在其他 issue 或 PR 中引用了此 issue", "在提交中引用了此 issue", "修改了标题"]);
  await app.press("id:issue-activity-toggle");
  expect(app.count("id:issue-activity:event:1")).toBe(0);
  await app.press("id:issue-activity-toggle");
  await app.waitFor("id:issue-activity:event:1");
});

test("the comments are Markdown with the author and a relative time, oldest first, and the issue offers no way to answer", async () => {
  const app = await start();
  await openIssue(app);
  await app.waitFor("id:issue-comment:conversation:3");
  expect(app.shows("id:issue-comments-title >> text:评论 (3)")).toBe(true);
  expect(app.shows("id:issue-comment:conversation:2 >> text:Overnight QA round 1")).toBe(true);
  expect(app.shows("id:issue-comment:conversation:1 >> text:callback-reviewer")).toBe(true);
  expect(app.shows("id:issue-comment:conversation:1 >> text:/· \\d+ 小时前/")).toBe(true);
  const authors = app.texts().filter((text) => text.startsWith("Seen on") || text.startsWith("Confirmed with"));
  expect(authors).toEqual(["Seen on the 3rd retry.", "Confirmed with the idempotency key in place."]);
  expect(app.count("id:issue-comments-more")).toBe(0);
  expect(app.count("id:issue-comments-empty")).toBe(0);
});

test("a second page of comments and of events comes with a button, and the count loses its plus when the last page is in", async () => {
  const app = await start("many");
  await openIssue(app);
  await app.waitFor("id:issue-comments-more");
  expect(app.shows("id:issue-comments-title >> text:评论 (25+)")).toBe(true);
  expect(app.count("id:issue-comment:conversation:26")).toBe(0);
  expect(app.shows("id:issue-activity-toggle >> text:/活动 \\(\\d+\\+\\)/")).toBe(true);
  await app.press("id:issue-comments-more");
  await app.waitFor("id:issue-comment:conversation:30");
  expect(app.shows("id:issue-comments-title >> text:评论 (30)")).toBe(true);
  expect(app.count("id:issue-comments-more")).toBe(0);
  await app.press("id:issue-activity-more");
  await app.waitFor("id:issue-activity:event:30");
  expect(app.count("id:issue-activity-more")).toBe(0);
});

test("a comments section that cannot be read says so, with its own retry, and the rest of the issue stays", async () => {
  const app = await start("comments-error");
  await openIssue(app);
  await app.waitFor("id:issue-comments:error");
  expect(app.shows("id:issue-comments:error >> text:无法读取这部分")).toBe(true);
  expect(app.shows("id:issue-comments:retry")).toBe(true);
  expect(app.shows("id:issue-description")).toBe(true);
  expect(app.shows("id:issue-activity:event:1")).toBe(true);
  expect(app.count("id:issue-comments-empty")).toBe(0);
  expect(app.count("id:issue-comment:conversation:1")).toBe(0);
});

test("a rate limit on a section says so and counts down", async () => {
  const app = await start("comments-rate");
  await openIssue(app);
  await app.waitFor("id:issue-comments:error");
  expect(app.shows("id:issue-comments:error >> text:/GitHub 请求过于频繁，\\d+ 秒后可重试/")).toBe(true);
});

test("offline, the cached snapshot is what is drawn: the banner, the checklist, the activity and the comments", async () => {
  const app = await start("offline");
  await openIssue(app);
  await app.waitFor("id:pr-notice");
  expect(app.shows("id:pr-notice >> text:/离线。显示 \\d\\d-\\d\\d \\d\\d:\\d\\d 的快照/")).toBe(true);
  expect(app.texts()).toContain("1/3 已完成");
  await app.waitFor("id:issue-activity:event:1");
  await app.waitFor("id:issue-comment:conversation:3");
});

test("while the machine has not answered, the shell's skeleton stands in for the issue", async () => {
  const app = await start("loading");
  await app.press("text:issue 40");
  await app.waitFor("id:pr-skeleton");
  expect(app.count("id:pr-slot:issue")).toBe(0);
});
