// Screenshots of the iPhone screens (390x844) into screenshots/mobile/. Real window: `nsh test MobileScreenshots.test.tsx --target macos`;
// headless runs are a smoke test. Each screen's task adds its states to this file.
import { open, test } from "nsh/test";
import type { App } from "nsh/test";
import { shot } from "./testing/mobileShot";

const start = async (params: Record<string, string> = {}): Promise<App> => {
  const app = await open("./testing/MobileApp.tsx", { width: 390, height: 844, host: { params } });
  await app.waitFor("id:thread-search");
  return app;
};

test("Mobile-Home: the thread list", async () => {
  const app = await start();
  await shot(app, "home");
  await app.press("id:filter-machine");
  await app.waitFor("id:choice:dev-vm");
  await shot(app, "home-machine-filter");
});

test("Mobile-Usage: 限制, 费用, token", async () => {
  const app = await open("./testing/MobileUsageApp.tsx", { width: 390, height: 844 });
  await app.waitFor("id:tab:usage");
  await app.press("id:tab:usage");
  await app.waitFor("id:usage-limits");
  await shot(app, "usage-limits");
  await app.press("id:usage-tab:0");
  await app.waitFor("id:usage-cost");
  await shot(app, "usage-cost");
  await app.press("id:usage-tab:1");
  await app.waitFor("id:usage-tokens");
  await shot(app, "usage-tokens");
  await app.press("id:usage-tab:2");
  await app.waitFor("id:usage-limits");
  await app.setColorScheme("dark");
  await shot(app, "usage-limits-dark");
});

// Mobile-NewThread and Mobile-Picker: the board states, the offline machine and the model sheet.
test("Mobile-NewThread: the page, the picker sheet and the model sheet", async () => {
  const app = await open("./testing/MobileNewThreadApp.tsx", { width: 390, height: 844 });
  await app.waitFor("id:new-thread");
  await app.press("id:new-thread");
  await app.waitFor("id:new-thread-project");
  await shot(app, "new-thread");
  await app.press("id:new-thread-project");
  await app.waitFor("id:project-sheet");
  await app.press("id:project:remote:github.com/acme/app");
  await shot(app, "picker");
  await app.press("id:machine-chip:mbp");
  await shot(app, "picker-offline");
  await app.press("id:project:mbp/prj_platform-web");
  await app.type("id:new-thread-input", "升级依赖");
  await shot(app, "new-thread-offline");
  await app.press("id:runtime-chip");
  await app.waitFor("id:model-sheet");
  await shot(app, "model-sheet");
});

const thread = async (params: Record<string, string> = {}, id = "t-pay"): Promise<App> => {
  const app = await open("./testing/MobileThreadApp.tsx", { width: 390, height: 844, host: { params } });
  await app.waitFor("id:thread-search");
  await app.press(`id:thread:${id}`);
  await app.waitFor("id:thread-title");
  return app;
};

test("Mobile-Thread: the conversation, a reply streaming, the mode sheet", async () => {
  const app = await thread({ tokens: "8" });
  await app.wait(400);
  await shot(app, "thread");
  await app.type("id:composer", "再确认一下签名");
  await app.press("id:send");
  await app.waitFor("id:interrupt");
  await app.wait(2000);
  await shot(app, "thread-streaming");
  await app.press("id:thread-title");
  await app.waitFor("id:mode-sheet");
  await shot(app, "thread-mode-sheet");
});

// Mobile-Account-Flow: 登录, the code step, 恢复码 and 批准新设备 on the fake enrollment adapters (the events line is hidden).
const account = (mode: string, params: Record<string, string> = {}) =>
  open("./testing/MobileAccountApp.tsx", { width: 390, height: 844, storage: { "bosun.mobile.onboarding.v1": "done" },
    host: { params: { mode, events: "0", ...params } } });

for (const colorScheme of ["light", "dark"] as const) {
  test(`Mobile first run: all scenes and sign-in in ${colorScheme}`, async () => {
    const app = await open("./testing/MobileAccountApp.tsx", {
      width: 390, height: 844, safeArea: { top: 47, right: 0, bottom: 34, left: 0 }, colorScheme, reducedMotion: colorScheme === "dark",
      host: { params: { mode: "first", methods: "1", events: "0", notice: "0" } },
    });
    for (const step of [0, 1, 2, 3]) {
      await app.waitFor(`id:intro-step:${step}`);
      await shot(app, `onboarding-${step + 1}-${colorScheme}`);
      await app.press("id:intro-next");
    }
    await app.waitFor("id:account-signin");
    await shot(app, `onboarding-signin-${colorScheme}`);
  }, 60_000);
}

test("Mobile-Account-Flow 1: 登录 and the code step", async () => {
  const app = await account("first", { methods: "1" });
  await app.waitFor("id:enrollment-email");
  await app.type("id:enrollment-email", "user@example.test");
  await shot(app, "account-signin");
  await app.press("id:enrollment-submit-sign-in");
  await app.waitFor("id:enrollment-otp");
  await app.type("id:enrollment-otp", "482");
  await shot(app, "account-code");
});

test("Mobile-Account-Flow 2: 恢复码", async () => {
  const app = await account("first-replace");
  await app.waitFor("id:enrollment-email");
  await app.type("id:enrollment-email", "user@example.test");
  await app.press("id:enrollment-submit-sign-in");
  await app.waitFor("id:enrollment-otp");
  await app.type("id:enrollment-otp", "123456");
  await app.waitFor("id:recovery-code");
  await shot(app, "account-recovery");
});

test("Mobile-Account-Flow 3: 批准新设备", async () => {
  const app = await account("verified");
  await app.waitFor("id:mobile-shell");
  await app.press("id:tab:settings");
  await app.waitFor("id:settings-screen");
  await app.press("id:fixture-notice");
  await app.waitFor("id:approve-sas");
  await shot(app, "account-approve");
});

// The conversation cards (src/ui/mobile/cards) on the fake source, in the column the thread page draws them in.
const cards = async (params: Record<string, string>): Promise<App> => {
  const app = await open("./testing/MobileCardsApp.tsx", { width: 390, height: 844, host: { params } });
  await app.waitFor("text:/子任务|需要|提问|计划/");
  return app;
};
const stateIds = (ids: string[]) => ids.map((id) => `s_${id}`).join(",");

test("Mobile-Thread: the subtask card waiting for approval, and the approval card", async () => {
  await shot(await cards({ only: "pay-st1,pay-ap1" }), "card-approval");
});

test("Mobile-Secret-Request: the secret card", async () => {
  await shot(await cards({ thread: "t-dsh", only: "dsh-s1" }), "card-secret");
});

test("Desktop-Interactions on the phone: the question card", async () => {
  await shot(await cards({ thread: "t-sign", only: "sign-q1,sign-q2" }), "card-question");
});

test("Desktop-Interactions on the phone: the plan review card", async () => {
  await shot(await cards({ thread: "t-release", only: "rel-pr1" }), "card-plan");
});

test("Desktop-Subtask-States on the phone: every state", async () => {
  await shot(await cards({ states: "1", only: stateIds(["sending", "not_delivered", "not_started", "running"]) }), "card-subtask-states");
  await shot(await cards({ states: "1", only: stateIds(["waiting_input", "stalled", "cancelling", "done"]) }), "card-subtask-states-2");
  await shot(await cards({ states: "1", only: stateIds(["failed", "declined", "cancelled"]) }), "card-subtask-states-3");
});

const startSettings = async (params: Record<string, string> = {}): Promise<App> => {
  const app = await open("./testing/MobileSettingsApp.tsx", { width: 390, height: 844, host: { params } });
  await app.press("id:tab:settings");
  await app.waitFor("id:settings-screen");
  return app;
};

test("Mobile-Settings and Mobile-Machine: the list, the account, a machine and its picker sheet", async () => {
  const app = await startSettings();
  await shot(app, "settings");
  await app.press("id:account-row");
  await app.waitFor("id:device:mini");
  await shot(app, "settings-account");
  await app.press("id:device:demo-linux");
  await app.waitFor("id:device-action:remove");
  await shot(app, "settings-account-device-menu");
  await app.press("id:device-action:remove");
  await app.waitFor("id:remove-sheet:confirm");
  await shot(app, "settings-account-remove");
  await app.press("id:remove-sheet:cancel");
  await app.press("id:mobile-back");
  await app.waitFor("id:settings-screen");
  await app.press("id:machine-row:mac-mini");
  await app.waitFor("id:workspace-cleanup");
  await shot(app, "machine-detail");
  await app.press("id:workspace-cleanup");
  await app.waitFor("id:choice:6h");
  await shot(app, "machine-permissions-sheet");
  await app.press("id:choice-close");
  await app.press("id:mobile-back");
  await app.press("id:row:chat");
  await app.waitFor("id:chat-setting:duringRun");
  await shot(app, "settings-chat");
});

// Desktop-PR-Issue in one column: the PR's summary, activity, code, a file's diff, the offline snapshot, reading, an unsigned gh, and an issue.
test("PR and issue page: the thread's PR list, summary, checks, activity, code, diff", async () => {
  const prPage = async (params: Record<string, string> = {}): Promise<App> => {
    const app = await open("./testing/MobileGitHubApp.tsx", { width: 390, height: 844, host: { params } });
    await app.waitFor("id:thread-search");
    await app.press("id:thread:t-pay");
    await app.waitFor("id:thread-title");
    await app.press("id:thread-prs");
    await app.waitFor("id:thread-pr:88");
    await shot(app, "thread-prs");
    await app.press("id:thread-pr:88");
    await app.waitFor("id:github-screen");
    return app;
  };
  const app = await prPage({ checks: "failing" });
  await app.waitFor("id:github-comment:c2");
  await shot(app, "pr-summary");
  await app.press("id:github-view-checks");
  await app.waitFor("id:github-check:run3");
  await shot(app, "pr-checks");
  await app.press("id:github-tab:timeline");
  await app.waitFor("id:github-event:e1");
  await shot(app, "pr-timeline");
  await app.press("id:github-tab:code");
  await app.waitFor("id:github-file:src/callback.ts");
  await shot(app, "pr-code");
  await app.press("id:github-file:src/callback.ts");
  await app.waitFor("id:github-diff-rows");
  await shot(app, "pr-diff");
  await app.setColorScheme("dark");
  await shot(app, "pr-diff-dark");
});

test("PR and issue page: offline, reading, error, issue", async () => {
  const prPage = async (params: Record<string, string> = {}): Promise<App> => {
    const app = await open("./testing/MobileGitHubApp.tsx", { width: 390, height: 844, host: { params } });
    await app.waitFor("id:thread-search");
    await app.press("id:thread:t-pay");
    await app.waitFor("id:thread-title");
    await app.press("id:thread-prs");
    await app.waitFor("id:thread-pr:88");
    await app.press("id:thread-pr:88");
    await app.waitFor("id:github-screen");
    return app;
  };
  const offline = await prPage({ mode: "offline" });
  await offline.waitFor("id:github-note");
  await shot(offline, "pr-offline");
  const reading = await prPage({ mode: "loading" });
  await reading.waitFor("id:github-skeleton");
  await shot(reading, "pr-loading");
  const failed = await prPage({ mode: "error", code: "gh_not_logged_in" });
  await failed.waitFor("id:github-error");
  await shot(failed, "pr-error");
  const issue = await open("./testing/MobileGitHubApp.tsx", { width: 390, height: 844 });
  await issue.waitFor("id:thread-search");
  await issue.press("id:thread:t-pay");
  await issue.waitFor("id:thread-title");
  await issue.press("id:probe-link-issue");
  await issue.waitFor("id:github-comment:c1");
  await issue.waitFor("id:github-event:e1");
  await shot(issue, "issue-page");
});
