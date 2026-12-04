// The PR and issue panel (Desktop-PR-Issue, #302) over a scripted `githubPreviews` source (testing/PrPanelApp.tsx):
// the four states of the board, the cached snapshot, the retry, what the 摘要 draws and why 合并 is off. The pure rules
// are in tests/client-pr-panel (root bun test); these steps prove the panel draws them and drives the port.
import { expect, open, test } from "nsh/test";
import type { App } from "nsh/test";

const start = async (scene: string, options: { colorScheme?: "light" | "dark"; width?: number; height?: number } = {}): Promise<App> => {
  const app = await open("./testing/PrPanelApp.tsx", {
    platform: "macos", width: options.width ?? 1440, height: options.height ?? 900, clock: {}, storage: { scene },
    ...(options.colorScheme && { colorScheme: options.colorScheme }),
  });
  await app.waitFor("id:timeline");
  await app.waitFor("text:端到端加密");
  return app;
};

// The details card is closed until the toggle opens it (#603, #690): open it before pressing a row in it.
const showDetails = async (app: App) => {
  if (!app.shows("id:details-column")) await app.press("id:toggle-details");
  await app.waitFor("id:details-column");
};

const openPr = async (app: App, number = 88) => {
  await showDetails(app);
  await app.press(`id:pr-open:details:${number}`);
  await app.waitFor("id:split-pane >> id:pr-tab");
};

test("a loaded PR shows what GitHub gave: title, author, branches, diffstat and the checkout command", async () => {
  const app = await start("demo");
  await openPr(app);
  await app.waitFor("id:pr-title");
  expect(app.shows("id:pr-header >> text:Fix callback signature on raw body")).toBe(true);
  expect(app.shows("id:pr-header >> text:example/pay-gateway")).toBe(true);
  expect(app.shows("id:pr-header >> text:#88")).toBe(true);
  expect(app.shows("id:pr-state >> text:打开")).toBe(true);
  expect(app.shows("id:pr-header >> text:callback-author")).toBe(true);
  expect(app.shows("id:pr-header >> text:main")).toBe(true);
  expect(app.shows("id:pr-header >> text:fix/callback-signature")).toBe(true);
  expect(app.shows("id:pr-header >> text:1 个文件")).toBe(true);
  expect(app.shows("id:pr-header >> text:gh pr checkout 88")).toBe(true);
  expect(app.shows("id:pr-footer >> text:/数据来自 .+ 的 gh/")).toBe(true);
  // There is no button that asks the machine to read: the panel reads when it is shown.
  expect(app.texts().join("\n")).not.toContain("从线程机器读取");
  expect(app.texts().join("\n")).not.toContain("读取代码差异");
});

test("摘要 loads checks, reviews and comments by itself and reads them: reviewers, the checks row and the status", async () => {
  const app = await start("board");
  await openPr(app, 650);
  await app.waitFor("id:pr-reviewer:claude-bosun");
  expect(app.shows("id:pr-reviewer:claude-bosun >> text:已批准")).toBe(true);
  await app.waitFor("id:pr-checks-row");
  expect(app.shows("id:pr-checks-row >> text:1 失败 · 1 进行中")).toBe(true);
  expect(app.shows("id:pr-checks-status >> text:5 项中 3 项通过，1 项失败，1 项进行中")).toBe(true);
  await app.waitFor("id:pr-comment:conversation:2");
  expect(app.shows("id:pr-summary >> text:评论 (2)")).toBe(true);
  expect(app.shows("id:pr-comment-count >> text:2")).toBe(true);
  expect(app.shows("id:pr-description")).toBe(true);
  // Newest first, as the board draws it; the order button flips it.
  const order = app.texts().filter((text) => text === "claude-bosun" || text === "demo-agent");
  expect(order.indexOf("claude-bosun")).toBeLessThan(order.lastIndexOf("demo-agent"));
  expect(app.shows("id:pr-comments-order >> text:最新在前")).toBe(true);
  await app.press("id:pr-comments-order");
  expect(app.shows("id:pr-comments-order >> text:最早在前")).toBe(true);
});

test("a failing check is the reason 合并 is off, and 查看检查 goes to the checks", async () => {
  const app = await start("board");
  await openPr(app, 650);
  await app.waitFor("id:pr-merge-note");
  expect(app.shows("id:pr-merge-note >> text:有 1 项检查失败（test-macos），修复后才能合并。")).toBe(true);
  expect(app.enabled("id:pr-merge:tab")).toBe(false);
  await app.press("id:pr-view-checks");
  await app.waitFor("id:pr-slot:checks");
  expect(app.shows("id:pr-slot:checks >> text:test-macos")).toBe(true);
  expect(app.shows("id:pr-slot:checks >> text:5 项中 3 项通过，1 项失败，1 项进行中")).toBe(true);
});

test("pending checks disable 合并 with their own reason, and no dialog opens", async () => {
  const app = await start("demo");
  await showDetails(app);
  await app.press("text:⌄ 再显示 1 个");
  await openPr(app, 85);
  await app.waitFor("id:pr-merge-note");
  expect(app.shows("id:pr-merge-note >> text:有 1 项检查进行中，完成后才能合并。")).toBe(true);
  expect(app.enabled("id:pr-merge:tab")).toBe(false);
  expect(app.dialogs()).toHaveLength(0);
});

test("动态, 代码 and 检查 each load their own section through the panel and render their rows", async () => {
  const app = await start("board");
  await openPr(app, 650);
  await app.waitFor("id:pr-checks-row");
  await app.press("id:pr-tab:timeline");
  await app.waitFor("id:pr-slot:timeline >> text:批准了此 PR");
  expect(app.shows("id:pr-slot:timeline >> text:打开了此 PR")).toBe(true);
  await app.press("id:pr-tab:code");
  await app.waitFor("id:pr-code:file:daemon/src/network_grant.rs");
  expect(app.shows("id:pr-code:file:docs/staging.md")).toBe(true);
  await app.press("id:pr-checks-status");
  await app.waitFor("id:pr-slot:checks >> text:package-macos");
  await app.press("id:pr-tab:summary");
  await app.waitFor("id:pr-summary");
});

test("a source that cannot sign a checkout offers the command to copy and the GitHub page, and no checkout on the machine", async () => {
  const app = await start("demo");
  await openPr(app);
  await app.waitFor("id:pr-checkout");
  await app.press("id:pr-checkout");
  await app.waitFor("id:pr-checkout:copy");
  expect(app.shows("id:pr-checkout:github")).toBe(true);
  expect(app.count("id:pr-checkout:machine")).toBe(0);
  await app.press("id:pr-checkout:copy");
  expect(app.clipboard()).toBe("gh pr checkout 88");
});

// The signed 检出 (#688, §5.6.3): the rules are in tests/client-checkout; these steps prove the panel asks, signs what was confirmed
// and says what happened. The scripted source (testing/fixtures/prCheckout.ts) records what it would have signed.
type Shown = { title: string; message: string };
const answer = (app: App, confirm: string, close = "关闭"): Shown[] => {
  const shown: Shown[] = [];
  app.onDialog((dialog) => {
    shown.push({ title: dialog.title ?? "", message: dialog.message ?? "" });
    return shown.length === 1 ? confirm : close;
  });
  return shown;
};
// The flow after a press (dialogs, the signed call, the result dialog) is asynchronous: wait for the dialogs it should show.
const settle = async (app: App, shown: Shown[], count: number) => {
  for (let tries = 0; tries < 40 && shown.length < count; tries++) await app.wait(100);
  await app.wait(100);
};
const checkoutStats = async (app: App) => {
  await app.keyboard.press("mod+alt+9");
  return JSON.parse(app.storage().stats ?? "{}") as { asked: number; signed: { thread: string; repo: string; number: number; expectedHeadSha: string }[]; refreshed: number };
};
const startCheckout = async (outcome: string) => {
  const app = await start(`checkout:${outcome}`);
  await openPr(app);
  await app.waitFor("id:pr-reviewer:callback-reviewer");
  await app.press("id:pr-checkout");
  await app.waitFor("id:pr-checkout:machine");
  return app;
};

test("with a signed source the 检出 menu starts with the checkout on the machine, then the command and GitHub", async () => {
  const app = await startCheckout("applied");
  expect(app.shows("id:pr-checkout:machine >> text:/^在 .+ 检出$/")).toBe(true);
  expect(app.shows("id:pr-checkout:copy")).toBe(true);
  expect(app.shows("id:pr-checkout:github")).toBe(true);
});

test("the checkout asks first: naming machine, repository, number and the displayed commit, and cancelling signs nothing", async () => {
  const app = await startCheckout("applied");
  const shown = answer(app, "取消");
  await app.press("id:pr-checkout:machine");
  await settle(app, shown, 1);
  expect(shown).toHaveLength(1);
  expect(shown[0]!.title).toBe("检出 PR #88？");
  expect(shown[0]!.message).toContain("仓库：example/pay-gateway");
  expect(shown[0]!.message).toContain("PR：#88");
  expect(shown[0]!.message).toMatch(/机器：.+/);
  expect(shown[0]!.message).toMatch(/提交：[a-f0-9]{7}(\n|$)/);
  const stats = await checkoutStats(app);
  expect(stats.asked).toBe(1);
  expect(stats.signed).toEqual([]);
});

test("a confirmed checkout signs the exact displayed commit and reports the branch and the machine", async () => {
  const app = await startCheckout("applied");
  const shown = answer(app, "检出");
  await app.press("id:pr-checkout:machine");
  await settle(app, shown, 2);
  expect(shown).toHaveLength(2);
  const stats = await checkoutStats(app);
  expect(stats.signed).toHaveLength(1);
  const { thread, repo, number, expectedHeadSha } = stats.signed[0]!;
  expect([repo, number]).toEqual(["example/pay-gateway", 88]);
  expect(expectedHeadSha).toMatch(/^[a-f0-9]{40}$/);
  expect(shown[0]!.message).toContain(`提交：${expectedHeadSha.slice(0, 7)}`);
  expect(shown[1]!.title).toBe("已检出");
  expect(shown[1]!.message).toContain(`分支：bosun/pr-checkout/${thread}/88/${expectedHeadSha}`);
  expect(shown[1]!.message).toMatch(/^已在 .+ 检出 example\/pay-gateway #88（[a-f0-9]{7}）。\n线程：.+\n分支：/);
});

for (const [outcome, title, text] of [
  ["busy", "没有检出", "正在运行或被占用"],
  ["conflict", "没有检出", "提交或暂存改动"],
  ["gh_not_logged_in", "没有检出", "gh auth login"],
  ["gh_missing", "没有检出", "没有安装 gh"],
  ["github_no_access", "没有检出", "读不了 example/pay-gateway"],
  ["unsupported_op", "没有检出", "还不支持检出"],
  ["unavailable", "没有检出", "Git 暂时不可用"],
  ["unavailable.partial_clone", "没有检出", "部分克隆的仓库无法检出"],
  ["unavailable.something_new", "没有检出", "Git 暂时不可用"],
  ["delivery_unknown", "无法确认检出结果", "可能已经切换了工作区，也可能没有"],
] as const) {
  test(`${outcome} reads as ${title === "没有检出" ? "a refusal" : "an uncertain result"} and never as a success`, async () => {
    const app = await startCheckout(outcome);
    const shown = answer(app, "检出");
    await app.press("id:pr-checkout:machine");
    await settle(app, shown, 2);
    expect(shown).toHaveLength(2);
    expect(shown[1]!.title).toBe(title);
    expect(shown[1]!.message).toContain(text);
    expect(shown[1]!.message).toMatch(/\n线程：.+$/);
    expect(shown.map((entry) => entry.title)).not.toContain("已检出");
  });
}

test("a head that moved offers 刷新 PR, which reads the PR again", async () => {
  const app = await startCheckout("stale");
  const shown: Shown[] = [];
  app.onDialog((dialog) => {
    shown.push({ title: dialog.title ?? "", message: dialog.message ?? "" });
    return shown.length === 1 ? "检出" : "刷新 PR";
  });
  await app.press("id:pr-checkout:machine");
  await settle(app, shown, 2);
  expect(shown[1]!.title).toBe("没有检出");
  expect(shown[1]!.message).toContain("刷新后确认新的提交再检出");
  const stats = await checkoutStats(app);
  expect(stats.refreshed).toBeGreaterThanOrEqual(1);
});

test("without a checkout source, on an offline snapshot or for an issue the menu has no checkout on the machine", async () => {
  const none = await start("checkout:none");
  await openPr(none);
  await none.waitFor("id:pr-checkout");
  await none.press("id:pr-checkout");
  await none.waitFor("id:pr-checkout:copy");
  expect(none.count("id:pr-checkout:machine")).toBe(0);
  const offline = await start("offline_cached");
  await openPr(offline);
  await offline.waitFor("id:pr-notice");
  await offline.press("id:pr-checkout");
  await offline.waitFor("id:pr-checkout:copy");
  expect(offline.count("id:pr-checkout:machine")).toBe(0);
});

test("a head that moves while the confirmation is open signs nothing and offers 刷新 PR", async () => {
  const app = await startCheckout("applied:moves");
  const shown: Shown[] = [];
  app.onDialog((dialog) => {
    shown.push({ title: dialog.title ?? "", message: dialog.message ?? "" });
    return shown.length === 1 ? "检出" : "刷新 PR";
  });
  await app.press("id:pr-checkout:machine");
  await settle(app, shown, 2);
  expect(shown.map((entry) => entry.title)).toEqual(["检出 PR #88？", "PR 已更新，没有检出"]);
  expect(shown[1]!.message).toContain("现在是 fffffff");
  const stats = await checkoutStats(app);
  expect(stats.asked).toBe(1);
  expect(stats.signed).toEqual([]);
  expect(stats.refreshed).toBe(1);
});

test("pressing the checkout again while one is under way sends exactly one command", async () => {
  const app = await startCheckout("applied:slow");
  const shown = answer(app, "检出");
  await app.press("id:pr-checkout:machine");
  await app.wait(300);
  // The command is on its way: the item says so, and it cannot be pressed.
  await app.press("id:pr-checkout");
  await app.waitFor("id:pr-checkout:machine");
  expect(app.shows("id:pr-checkout:machine >> text:正在检出…")).toBe(true);
  expect(app.enabled("id:pr-checkout:machine")).toBe(false);
  await settle(app, shown, 2);
  const stats = await checkoutStats(app);
  expect(stats.asked).toBe(1);
  expect(stats.signed).toHaveLength(1);
  expect(shown[1]!.title).toBe("已检出");
});

// An imported thread has no details card to open its PR from; the read-only rule it shares is in tests/client-checkout.
for (const variant of ["scratch", "revoked"]) {
  test(`a ${variant} thread has no checkout on the machine`, async () => {
    const app = await start(`checkout:applied:${variant}`);
    await openPr(app);
    await app.waitFor("id:pr-checkout");
    await app.press("id:pr-checkout");
    await app.waitFor("id:pr-checkout:copy");
    expect(app.shows("id:pr-checkout:github")).toBe(true);
    expect(app.count("id:pr-checkout:machine")).toBe(0);
    expect((await checkoutStats(app)).asked).toBe(0);
  });
}

test("the copy icon beside the command puts it on the clipboard", async () => {
  const app = await start("demo");
  await openPr(app);
  await app.waitFor("id:pr-copy-checkout");
  await app.press("id:pr-copy-checkout");
  expect(app.clipboard()).toBe("gh pr checkout 88");
});

test("an open, green PR can be merged only by the explicit squash confirmation, then reads as merged", async () => {
  const app = await start("demo");
  await openPr(app);
  await app.waitFor("id:pr-reviewer:callback-reviewer");
  expect(app.enabled("id:pr-merge:tab")).toBe(true);
  app.onDialog(() => "取消");
  await app.press("id:pr-merge:tab");
  expect(app.shows("id:pr-state >> text:已合并")).toBe(false);
  let confirmation = "";
  app.onDialog((dialog) => {
    confirmation = dialog.title ?? "";
    return "Squash 合并";
  });
  await app.press("id:pr-merge:tab");
  await app.waitFor("id:pr-state >> text:已合并");
  expect(confirmation).toBe("确认 Squash 合并");
  expect(app.count("id:pr-merge:tab")).toBe(0);
});

test("the loading skeleton shows while the machine has not answered, with its status line", async () => {
  const app = await start("loading");
  await openPr(app);
  await app.waitFor("id:pr-skeleton");
  expect(app.shows("id:pr-footer >> text:正在读取")).toBe(true);
  expect(app.count("id:pr-title")).toBe(0);
});

test("gh not logged in: the board's state, a copyable command and 重试 that reads again", async () => {
  const app = await start("gh_not_logged_in");
  await openPr(app);
  await app.waitFor("id:pr-state:gh_not_logged_in");
  expect(app.shows("id:pr-state:gh_not_logged_in >> text:/上的 gh 还没有登录/")).toBe(true);
  expect(app.shows("id:pr-state:gh_not_logged_in >> text:PR 和 issue 通过这台机器的 gh 读取。在该机器上登录后重试即可。")).toBe(true);
  expect(app.shows("id:pr-state:gh_not_logged_in:command >> text:在该机器上运行 gh auth login")).toBe(true);
  expect(app.shows("id:pr-footer >> text:/gh 未登录/")).toBe(true);
  await app.press("id:pr-copy-command");
  expect(app.clipboard()).toBe("gh auth login");
  // The person logs in on the machine, then retries.
  await app.keyboard.press("mod+alt+1");
  await app.press("id:pr-retry");
  await app.waitFor("id:pr-title");
  expect(app.count("id:pr-state:gh_not_logged_in")).toBe(0);
});

test("a copy the clipboard refuses is said on the button", async () => {
  const app = await open("./testing/PrPanelApp.tsx", {
    platform: "macos", width: 1440, height: 900, clock: {}, storage: { scene: "gh_not_logged_in" },
    modules: { nsh: { "Clipboard.writeText": () => { throw new Error("denied"); } } },
  });
  await app.waitFor("text:端到端加密");
  await openPr(app);
  await app.waitFor("id:pr-copy-command");
  await app.press("id:pr-copy-command");
  await app.waitFor("text:复制失败");
});

test("the other refusals use the same layout: no gh, no access, not found, a failure", async () => {
  for (const [scene, title] of [
    ["gh_missing", "上没有找到 gh"], ["github_no_access", "上的 gh 无权访问这个仓库"],
    ["not_found", "找不到这个 PR"], ["unavailable", "无法读取这个 PR"],
  ] as const) {
    const app = await start(scene);
    await openPr(app);
    await app.waitFor("id:pr-panel >> text:/" + title + "/");
  }
});

test("a rate limit says when the writer will let it read again, and reads then", async () => {
  const app = await start("rate_limited");
  await openPr(app);
  await app.waitFor("id:pr-state:rate_limited");
  expect(app.shows("id:pr-state:rate_limited >> text:GitHub 请求过于频繁")).toBe(true);
  expect(app.shows("id:pr-state:rate_limited:description >> text:/将在 \\d+ 秒 后自动重试。/")).toBe(true);
  await app.keyboard.press("mod+alt+1");
  await app.wait(31_000);
  await app.waitFor("id:pr-title");
});

test("an offline machine with a cached snapshot shows it with its own time, dimmed, and merge is off", async () => {
  const app = await start("offline_cached");
  await openPr(app);
  await app.waitFor("id:pr-notice");
  expect(app.shows("id:pr-notice >> text:/离线。显示 \\d\\d-\\d\\d \\d\\d:\\d\\d 的快照（18 分钟前）。/")).toBe(true);
  expect(app.shows("id:pr-header >> text:Fix callback signature on raw body")).toBe(true);
  expect(app.shows("id:pr-footer >> text:/快照 \\d\\d:\\d\\d · 合并需要机器在线/")).toBe(true);
  expect(app.enabled("id:pr-merge:tab")).toBe(false);
  // What was cached is shown; the checkout command and GitHub need no machine.
  expect(app.shows("id:pr-checkout")).toBe(true);
  expect(app.shows("id:pr-reviewer:callback-reviewer")).toBe(true);
});

test("an offline machine with nothing cached has no snapshot to show", async () => {
  const app = await start("offline_empty");
  await openPr(app);
  await app.waitFor("id:pr-state:offline");
  expect(app.shows("id:pr-state:offline >> text:没有缓存的快照，机器上线后会自动读取。")).toBe(true);
  expect(app.count("id:pr-title")).toBe(0);
});

test("an expired signed request is read again without the person doing anything", async () => {
  const app = await start("expired_once");
  await openPr(app);
  await app.waitFor("id:pr-title");
  expect(app.count("id:pr-state:failed")).toBe(0);
});

test("a section that cannot be read says so on its own, with a retry, and does not stop the rest", async () => {
  const app = await start("section_error");
  await openPr(app);
  await app.waitFor("id:pr-comments-error");
  expect(app.shows("id:pr-title")).toBe(true);
  expect(app.shows("id:pr-reviewer:callback-reviewer")).toBe(true);
});

test("the footer 刷新 asks for a fresh overview", async () => {
  const app = await start("demo");
  await openPr(app);
  await app.waitFor("id:pr-refresh");
  await app.press("id:pr-refresh");
  await app.waitFor("id:pr-title");
  await app.keyboard.press("mod+alt+9");
  expect(JSON.parse(app.storage().stats ?? "{}").refreshed).toBe(1);
});

test("the panel opens one read per shown PR, and closes it when the tab or the thread goes", async () => {
  const app = await start("demo");
  await openPr(app);
  await app.waitFor("id:pr-title");
  await app.keyboard.press("mod+alt+9");
  const first = JSON.parse(app.storage().stats ?? "{}");
  expect(first.opened).toBe(1);
  expect(first.closed).toBe(0);
  expect(first.threads).toEqual(["t-pay"]);
  await app.press("id:split-close:pr:example/pay-gateway#88");
  await app.keyboard.press("mod+alt+9");
  expect(JSON.parse(app.storage().stats ?? "{}").closed).toBe(1);
  await openPr(app);
  await app.waitFor("id:pr-title");
  await app.press("id:thread:t-berth");
  await app.waitFor("text:跑 worker 集成测试");
  await app.keyboard.press("mod+alt+9");
  const after = JSON.parse(app.storage().stats ?? "{}");
  expect(after.opened).toBe(2);
  // The first read ended with its tab; the second ends with the thread switch.
  expect(after.closed).toBe(2);
  expect(app.count("id:pr-tab")).toBe(0);
});

test("a busy writer is asked again after a short backoff, and the panel reads without the person doing anything", async () => {
  const app = await start("busy_once");
  await openPr(app);
  await app.waitFor("id:pr-header >> text:Fix callback signature on raw body");
  expect(app.count("id:pr-state:failed")).toBe(0);
});

test("a client with no preview source shows the thread's own record of the PR, read-only, and never the old-writer message", async () => {
  const app = await start("no_source");
  await openPr(app);
  await app.waitFor("id:pr-record");
  expect(app.shows("id:pr-record >> text:Fix callback signature on raw body")).toBe(true);
  expect(app.shows("id:pr-record >> text:3 项中 3 项通过")).toBe(true);
  expect(app.shows("id:pr-record-footer >> text:已存快照 · 现在读不了最新")).toBe(true);
  expect(app.texts().join("\n")).not.toContain("升级该机器上的 bosund");
  expect(app.count("id:pr-merge:tab")).toBe(0);
});

test("a description is inert: a remote image is a chip, HTML stays text, nothing is opened", async () => {
  const app = await start("hostile");
  await openPr(app);
  await app.waitFor("id:pr-description");
  expect(app.count("id:pr-description >> id:inert-image")).toBeGreaterThan(0);
  expect(app.texts()).toContain('<img src="https://evil.example/html.png">');
  expect(app.shows("id:pr-description >> text:/此主机未获准访问/")).toBe(true);
});

test("when the thread's own record is at another commit, 合并 says that and not something else", async () => {
  const app = await start("head-changed");
  await openPr(app);
  await app.waitFor("id:pr-merge-note");
  expect(app.shows("id:pr-merge-note >> text:线程记录的是这个 PR 的另一个提交，同步后才能合并。")).toBe(true);
  expect(app.enabled("id:pr-merge:tab")).toBe(false);
});

test("the header's checks and merge survive a refresh on a tab that does not list them, with no flicker of the rows", async () => {
  const app = await start("demo");
  await openPr(app);
  await app.waitFor("id:pr-reviewer:callback-reviewer");
  await app.press("id:pr-tab:code");
  await app.waitFor("id:pr-code:file:src/callback.ts");
  await app.waitFor("id:pr-checks-status");
  await app.press("id:pr-refresh");
  await app.waitFor("id:pr-code:file:src/callback.ts");
  await app.waitFor("id:pr-checks-status");
  expect(app.enabled("id:pr-merge:tab")).toBe(true);
  expect(app.count("id:pr-merge-note")).toBe(0);
  await app.press("id:pr-tab:summary");
  expect(app.shows("id:pr-reviewer:callback-reviewer")).toBe(true);
});

test("what a view keeps survives a tab switch: the description stays closed", async () => {
  const app = await start("board");
  await openPr(app, 650);
  await app.waitFor("id:pr-description");
  await app.press("id:pr-description-toggle");
  expect(app.count("id:pr-description")).toBe(0);
  await app.press("id:pr-tab:timeline");
  await app.waitFor("id:pr-slot:timeline");
  await app.press("id:pr-tab:summary");
  await app.waitFor("id:pr-summary");
  expect(app.count("id:pr-description")).toBe(0);
});

test("检查 shows as the selected segment while it is the view, and 摘要 leads back", async () => {
  const app = await start("board");
  await openPr(app, 650);
  await app.waitFor("id:pr-view-checks");
  expect(app.count("id:pr-tab:checks")).toBe(0);
  await app.press("id:pr-view-checks");
  await app.waitFor("id:pr-slot:checks");
  expect(app.count("id:pr-tab:checks")).toBe(1);
  await app.press("id:pr-tab:summary");
  await app.waitFor("id:pr-summary");
  expect(app.count("id:pr-tab:checks")).toBe(0);
});

test("a panel moved to another PR starts on 摘要 with that PR's data, never the old tab under the new target", async () => {
  const app = await start("demo");
  await showDetails(app);
  await app.press("text:⌄ 再显示 1 个");
  await app.press("id:pr-open:details:85");
  await app.waitFor("id:pr-header >> text:Log callback payload size");
  await app.press("id:pr-tab:code");
  await app.waitFor("id:pr-code");
  await app.press("id:split-hide");
  await showDetails(app);
  await app.press("id:pr-open:details:88");
  await app.waitFor("id:pr-header >> text:Fix callback signature on raw body");
  await app.press("id:split-tab:pr:example/pay-gateway#85");
  await app.waitFor("id:pr-header >> text:Log callback payload size");
  await app.press("id:split-tab:pr:example/pay-gateway#88");
  await app.waitFor("id:pr-header >> text:Fix callback signature on raw body");
  await app.waitFor("id:pr-summary");
  expect(app.count("id:pr-code")).toBe(0);
});

test("an issue link of the project's repository opens an issue tab through the same panel, with no checkout or merge", async () => {
  const app = await start("issue-link");
  await app.press("text:issue 40");
  await app.waitFor("id:split-tab:issue:example/pay-gateway#40");
  await app.waitFor("id:pr-slot:issue");
  expect(app.shows("id:pr-header >> text:Callback retries double-charge on timeout")).toBe(true);
  expect(app.count("id:pr-checkout")).toBe(0);
  expect(app.count("id:pr-merge:tab")).toBe(0);
  expect(app.count("id:pr-tabs")).toBe(0);
});

// 动态 (Desktop-PR-Issue figure 2): the rules are in tests/client-pr-panel/pr-timeline.test.ts; these steps prove the tab draws them.
const openTimeline = async (scene: string, number = 650) => {
  const app = await start(scene);
  await openPr(app, number);
  await app.waitFor("id:pr-tab:timeline");
  await app.press("id:pr-tab:timeline");
  await app.waitFor("id:pr-slot:timeline");
  return app;
};

test("动态 draws the events oldest first, with the comment and the review bodies joined from their sections", async () => {
  const app = await openTimeline("board");
  await app.waitFor("id:pr-event-body:event:2");
  expect(app.shows("id:pr-event:opened >> text:demo-agent")).toBe(true);
  expect(app.shows("id:pr-event:opened >> text:打开了此 PR")).toBe(true);
  // A commit has no actor of its own; the row says what happened.
  expect(app.shows("id:pr-event:event:c1 >> text:有新的提交")).toBe(true);
  expect(app.count("text:有新的提交")).toBe(3);
  expect(app.shows("id:pr-event:event:1 >> text:demo-agent")).toBe(true);
  expect(app.shows("id:pr-event:event:1 >> text:评论")).toBe(true);
  expect(app.shows("id:pr-event-body:event:1 >> text:Opening for review. Fixes #649.")).toBe(true);
  expect(app.shows("id:pr-event:event:r1 >> text:claude-bosun")).toBe(true);
  expect(app.shows("id:pr-event:event:r1 >> text:批准了此 PR")).toBe(true);
  expect(app.shows("id:pr-event-body:event:r1 >> text:Looks right. Production still denies everything.")).toBe(true);
  expect(app.shows("id:pr-event-body:event:2 >> text:/Verified on the MacBook Pro/")).toBe(true);
  // Oldest first: the opening, then the first commit, then the first comment, and the last comment at the end.
  const ids = ["opened", "event:c1", "event:1", "event:c2", "event:c3", "event:r1", "event:2"];
  const order = app.texts().filter((text) => text === "打开了此 PR" || text === "批准了此 PR" || text === "评论");
  expect(order[0]).toBe("打开了此 PR");
  expect(order.at(-1)).toBe("评论");
  expect(ids.every((id) => app.count(`id:pr-event:${id}`) === 1)).toBe(true);
  // Short bodies are not folded, and the page has nothing more to ask.
  expect(app.count("id:pr-event-fold:event:1")).toBe(0);
  expect(app.count("id:pr-slot:timeline:more")).toBe(0);
  expect(app.count("id:pr-slot:timeline:error")).toBe(0);
});

test("a long comment folds until it is opened, and stays open across a tab switch", async () => {
  const app = await openTimeline("timeline");
  await app.waitFor("id:pr-slot:timeline:more");
  await app.press("id:pr-slot:timeline:more");
  await app.waitFor("id:pr-event:event:long");
  expect(app.shows("id:pr-event-fold:event:long >> text:展开")).toBe(true);
  await app.press("id:pr-event-fold:event:long");
  expect(app.shows("id:pr-event-fold:event:long >> text:收起")).toBe(true);
  await app.press("id:pr-tab:summary");
  await app.waitFor("id:pr-summary");
  await app.press("id:pr-tab:timeline");
  await app.waitFor("id:pr-event:event:long");
  expect(app.shows("id:pr-event-fold:event:long >> text:收起")).toBe(true);
  await app.press("id:pr-event-fold:event:long");
  expect(app.shows("id:pr-event-fold:event:long >> text:展开")).toBe(true);
});

test("动态 pages with 显示更多, reads kinds in the board's words and hides what GitHub's page hides", async () => {
  const app = await openTimeline("timeline");
  await app.waitFor("id:pr-slot:timeline:more");
  // The first page is the 25 oldest rows; the force push, the rename and the rest are on the next.
  expect(app.count("id:pr-event:event:fp")).toBe(0);
  await app.press("id:pr-slot:timeline:more");
  await app.waitFor("id:pr-event:event:fp");
  expect(app.count("id:pr-slot:timeline:more")).toBe(0);
  expect(app.shows("id:pr-event:event:fp >> text:强制推送了分支")).toBe(true);
  expect(app.shows("id:pr-event:event:rn >> text:修改了标题")).toBe(true);
  expect(app.shows("id:pr-event:event:bulk0 >> text:添加了标签")).toBe(true);
  // An event the table does not know is its own name; a subscription is not drawn.
  expect(app.shows("id:pr-event:event:odd >> text:head ref flipped")).toBe(true);
  expect(app.count("id:pr-event:event:sub")).toBe(0);
});

test("a timeline that cannot be read says so in place with a retry, under the opening row", async () => {
  const app = await openTimeline("timeline-error");
  await app.waitFor("id:pr-slot:timeline:error");
  expect(app.shows("id:pr-slot:timeline:error >> text:无法读取动态")).toBe(true);
  expect(app.shows("id:pr-slot:timeline:retry")).toBe(true);
  expect(app.shows("id:pr-event:opened")).toBe(true);
  expect(app.count("id:pr-slot:timeline:loading")).toBe(0);
});

test("a timeline that is still being read shows the skeleton, not an empty list", async () => {
  const app = await openTimeline("timeline-loading");
  await app.waitFor("id:pr-slot:timeline:loading");
  expect(app.count("id:pr-slot:timeline:empty")).toBe(0);
  expect(app.shows("id:pr-event:opened")).toBe(true);
});

test("a PR with no events yet says so under the opening row", async () => {
  const app = await openTimeline("demo", 88);
  await app.waitFor("id:pr-slot:timeline:empty");
  expect(app.shows("text:还没有其他动态")).toBe(true);
  expect(app.shows("id:pr-event:opened >> text:callback-author")).toBe(true);
});
