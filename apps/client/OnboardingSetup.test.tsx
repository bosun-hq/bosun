import { expect, open, test, type App } from "nsh/test";

const key = "bosun.desktop.onboarding.v1";
const start = (mode = "ready", width = 1120, storage: Record<string, string> = {}, colorScheme: "dark" | "light" = "light") =>
  open("./testing/OnboardingApp.tsx", { platform: "macos", width, height: 720, colorScheme, clock: {}, storage, host: { params: { mode } } });
const actions = (app: App) => app.storage()["fixture-actions"];
const sync = async (app: App) => {
  await app.waitFor("id:onboarding-ready");
  await app.press("id:onboarding-continue");
  await app.waitFor("id:enrollment-github");
};

test("onboarding uses only the local installed inventory, previews enabled and permitted profiles, and rechecks after inline CLI login", async () => {
  const app = await start("login");
  await app.waitFor("id:onboarding-ready");
  expect(app.shows("id:onboarding-runtime:kiro")).toBe(false);
  expect(app.shows("id:onboarding-runtime:opencode")).toBe(true);
  expect(app.shows("id:onboarding-runtime:dsh >> text:实验性")).toBe(true);
  expect(app.shows("text:状态待确认")).toBe(true);
  expect(app.shows("text:已就绪 1 个运行时")).toBe(true);
  expect(app.shows("id:enrollment-email")).toBe(false);
  expect(actions(app)).toBeUndefined();
  await app.press("id:onboarding-toggle:grok");
  await app.waitFor("id:onboarding-profile:grok");
  expect(app.shows("text:已就绪 1 个运行时")).toBe(true);
  await app.press("id:onboarding-toggle:opencode");
  await app.waitFor("text:已就绪 2 个运行时");
  await app.press("id:onboarding-toggle:codex");
  expect(app.shows("text:已就绪 2 个运行时")).toBe(true);
  await app.press("id:onboarding-login:codex");
  await app.press("id:sign-in-copy:codex login");
  expect(app.clipboard()).toBe("codex login");
  await app.press("id:onboarding-recheck:codex");
  await app.waitFor("text:已就绪 3 个运行时");
  expect(actions(app)).toBe("refresh");
  expect(app.shows("id:onboarding-login:codex")).toBe(false);
  await app.press("id:onboarding-login:agy");
  await app.waitFor("id:onboarding-recheck:agy");
  expect(app.shows("id:sign-in-dialog")).toBe(false);
  await sync(app);
  expect(actions(app)).toContain("codex:true:4,opencode:true:5");
});

test("onboarding saves defaults and edits in revision order, retries after partial success, preserves choices going back, then skips", async () => {
  const app = await start("retry");
  await app.waitFor("id:onboarding-ready");
  await app.press("id:onboarding-toggle:claude");
  await app.press("id:onboarding-toggle:opencode");
  await app.press("id:onboarding-continue");
  await app.waitFor("id:onboarding-runtime:opencode >> id:onboarding-save-retry");
  expect(app.storage()[key]).toBe("pending");
  expect(actions(app)).toBe("claude:false:4,opencode:true:5");
  await app.press("id:onboarding-save-retry");
  await app.waitFor("id:enrollment-github");
  expect(actions(app)).toBe("claude:false:4,opencode:true:5,opencode:true:6,agy:false:7,providers");
  expect(app.storage()[key]).toBe("done");
  await app.press("id:onboarding-back");
  await app.waitFor("id:onboarding-profile:opencode");
  expect(app.shows("text:已就绪 2 个运行时")).toBe(true);
  await sync(app);
  expect(actions(app)).toBe("claude:false:4,opencode:true:5,opencode:true:6,agy:false:7,providers");
  await app.press("id:onboarding-skip");
  await app.waitFor("id:new-thread-view");
  expect(app.shows("id:sidebar-sign-in")).toBe(true);
  expect(app.shows("id:sign-in-dialog")).toBe(false);
  await app.press("id:sidebar-sign-in");
  await app.waitFor("id:sign-in-dialog");
  await app.waitFor("id:enrollment-github");
});

test("onboarding can be interrupted before Continue, and returning, upgraded or signed-in users skip completed setup", async () => {
  const interrupted = await start("upgrade", 1120, { [key]: "pending" });
  await interrupted.waitFor("id:onboarding-ready");
  for (const mode of ["ready", "upgrade", "signed-in"]) {
    const app = await start(mode, 1120, mode === "ready" ? { [key]: "done" } : {});
    await app.waitFor("id:new-thread-view");
    expect(app.shows("id:onboarding-setup")).toBe(false);
    expect(app.shows("id:sign-in-dialog")).toBe(false);
    expect(actions(app)).toBeUndefined();
  }
});

test("neither Continue nor step 2 can complete onboarding while the local inventory is scanning", async () => {
  const app = await start("scanning");
  await app.waitFor("id:onboarding-scanning");
  for (const id of ["onboarding-continue", "onboarding-step:2"]) {
    await expect(app.press(`id:${id}`)).rejects.toThrow(/disabled/);
    await app.wait(100);
    expect(app.shows("id:onboarding-scanning")).toBe(true);
    expect(app.shows("id:enrollment-github")).toBe(false);
    expect(app.storage()[key]).toBe("pending");
    expect(actions(app)).toBeUndefined();
  }
  await app.press("id:onboarding-refresh");
  await sync(app);
  expect(app.storage()[key]).toBe("done");
});

test("onboarding shows a delayed scan hint without blocking the local workspace", async () => {
  const app = await start("scanning");
  await app.waitFor("id:onboarding-scanning");
  expect(app.shows("id:onboarding-empty")).toBe(false);
  expect(app.shows("text:正在检测本机已安装的 CLI…")).toBe(false);
  expect(app.shows("id:onboarding-skip-local")).toBe(false);
  await app.wait(2050);
  await app.waitFor("text:正在检测本机已安装的 CLI…");
  await app.press("id:onboarding-skip-local");
  await app.waitFor("id:new-thread-view");
  expect(app.storage()[key]).toBe("pending");
  expect(actions(app)).toBeUndefined();
});

test("a usable partial CLI list cannot finish setup until the completed inventory and its late toggles are saved", async () => {
  const app = await start("partial");
  await app.waitFor("text:开发机 MacBook Pro");
  await app.waitFor("id:onboarding-scanning");
  await app.waitFor("id:onboarding-runtime:claude");
  expect(app.shows("text:已检测到 1 个运行时，正在检查其他 CLI…")).toBe(true);
  expect(app.shows("id:onboarding-empty")).toBe(false);
  for (const id of ["onboarding-continue", "onboarding-step:2"]) {
    await expect(app.press("id:" + id)).rejects.toThrow(/disabled/);
    expect(app.storage()[key]).toBe("pending");
    expect(actions(app)).toBeUndefined();
  }
  await app.keyboard.press("alt+f");
  await app.waitFor("id:onboarding-ready");
  expect(app.shows("id:onboarding-scanning")).toBe(false);
  expect(app.shows("id:onboarding-runtime:agy")).toBe(true);
  expect(app.storage()[key]).toBe("pending");
  expect(actions(app)).toBeUndefined();
  await app.press("id:onboarding-toggle:opencode");
  await sync(app);
  expect(actions(app)).toBe("opencode:true:4,agy:false:5,providers");
  expect(app.storage()[key]).toBe("done");
});

test("only a confirmed empty inventory can permanently skip setup without saving preferences", async () => {
  for (const mode of ["empty", "failed", "retry"]) {
    const app = await start(mode);
    if (mode === "failed") {
      await app.waitFor("text:本机服务未就绪");
      for (const id of ["onboarding-continue", "onboarding-step:2"]) {
        await expect(app.press("id:" + id)).rejects.toThrow(/disabled/);
        expect(app.storage()[key]).toBe("pending");
      }
    } else if (mode === "retry") {
      await app.waitFor("id:onboarding-ready");
      await app.press("id:onboarding-toggle:opencode");
      await app.press("id:onboarding-continue");
      await app.waitFor("id:onboarding-save-retry");
    } else await app.waitFor("id:onboarding-empty");
    await app.press("id:onboarding-skip-local");
    await app.waitFor("id:new-thread-view");
    expect(app.storage()[key]).toBe(mode === "empty" ? "done" : "pending");
    app.dispose();
  }
});

test("a first launch without a running helper can enter the workspace and sign in from the sidebar", async () => {
  const app = await start("failed", 1200);
  await app.waitFor("id:onboarding-skip-local");
  expect(app.shows("id:onboarding-setup")).toBe(true);
  await app.press("id:onboarding-skip-local");
  await app.waitFor("id:sidebar-sign-in");
  await app.press("id:sidebar-sign-in");
  await app.waitFor("id:enrollment-email");
  expect(app.shows("id:sign-in-dialog")).toBe(true);
  expect(app.shows("id:enrollment-gate")).toBe(true);
  expect(app.shows("id:onboarding-setup")).toBe(false);
  expect(app.storage()[key]).toBe("pending");
});

test("a failed rescan of an empty inventory cannot permanently finish setup", async () => {
  const app = await start("empty-rescan-failed");
  await app.waitFor("id:onboarding-empty");
  await app.press("id:onboarding-rescan");
  await app.waitFor("text:重新检测失败，请稍后重试。");
  for (const id of ["onboarding-continue", "onboarding-step:2"]) {
    expect(app.enabled("id:" + id)).toBe(false);
  }
  await app.press("id:onboarding-skip-local");
  await app.waitFor("id:new-thread-view");
  expect(app.storage()[key]).toBe("pending");
  app.dispose();
});

test("empty inventory offers real install commands, a rescan and a separate list of supported runtimes", async () => {
  const app = await start("empty");
  await app.waitFor("id:onboarding-empty");
  expect(app.shows("id:onboarding-skip-local")).toBe(true);
  await app.press("id:onboarding-copy:npm install -g @openai/codex");
  expect(app.clipboard()).toBe("npm install -g @openai/codex");
  await app.press("id:onboarding-rescan");
  await app.waitFor("id:onboarding-ready");
  expect(app.shows("text:Kiro")).toBe(false);
  await app.press("id:onboarding-supported");
  await app.waitFor("text:Kiro");
  expect(app.shows("id:onboarding-toggle:kiro")).toBe(false);
});

test("onboarding offers retry after local session, local service or refresh failures", async () => {
  const unopened = await start("open-failed");
  await unopened.waitFor("id:retry-local-session");
  await unopened.press("id:retry-local-session");
  await unopened.waitFor("id:onboarding-ready");
  const failed = await start("failed");
  await failed.waitFor("text:本机服务未就绪");
  await failed.press("id:onboarding-refresh");
  await failed.waitFor("id:onboarding-ready");
  const refresh = await start("refresh-failed");
  await refresh.waitFor("id:onboarding-ready");
  await refresh.press("id:onboarding-refresh");
  await refresh.waitFor("text:重新检测失败，请稍后重试。");
  await refresh.press("id:onboarding-refresh");
  await refresh.waitFor("text:重新检测失败，请稍后重试。", { state: "gone" });
});

test("optional account step shares OAuth cancellation, passkey and the email verification flow", async () => {
  const app = await start("stable");
  await sync(app);
  for (const provider of ["github", "google"]) {
    await app.press(`id:enrollment-${provider}`);
    await app.waitFor("id:enrollment-oauth-cancel");
    await app.press("id:enrollment-oauth-reopen");
    await app.press("id:enrollment-oauth-cancel");
    await app.waitFor("id:enrollment-email");
  }
  await app.press("id:enrollment-passkey");
  await app.waitFor("id:new-thread-view");
  expect(actions(app)).toBe("providers,github,reopen,google,reopen,passkey");
  const email = await start("stable");
  await sync(email);
  await email.type("id:enrollment-email", "user@example.test");
  await email.press("id:onboarding-skip");
  await email.waitFor("id:discard-confirm");
  await email.press("id:discard-keep");
  await email.press("id:enrollment-submit-sign-in");
  await email.waitFor("id:enrollment-otp");
  await email.type("id:enrollment-otp", "123456");
  await email.waitFor("id:new-thread-view");
  expect(actions(email)).toBe("providers,code:user@example.test,verified,auto");
  expect(email.shows("id:recovery-code")).toBe(false);
  expect(email.shows("id:enrollment-confirm-secret")).toBe(false);
});

test("onboarding keeps a centered 560pt stage and collapses below 860pt in both themes", async () => {
  for (const width of [360, 390, 768, 859, 860, 1120, 1440]) {
    const app = await start("ready", width, {}, width === 390 || width === 860 ? "dark" : "light");
    await app.waitFor("id:onboarding-ready");
    expect(app.shows("id:onboarding-rail")).toBe(width >= 860);
    expect(app.shows("id:onboarding-compact")).toBe(width < 860);
    await app.keyboard.press("alt+m");
    await app.waitUntil(() => !!app.storage()["fixture-stage"]);
    const frames = JSON.parse(app.storage()["fixture-stage"]!);
    const { x, width: stage } = frames.stage;
    expect(stage).toBe(Math.min(560, width < 860 ? width - 40 : width - Math.min(340, Math.round(width * .38)) - 96));
    expect(x + stage <= width).toBe(true);
    expect(frames.continue.height).toBe(38);
    expect(frames.continue.x + frames.continue.width <= width).toBe(true);
    if (width >= 1120) expect(frames.continue.y + frames.continue.height <= 720).toBe(true);
    await sync(app);
    await app.keyboard.press("alt+m");
    await app.waitUntil(() => !!JSON.parse(app.storage()["fixture-stage"]!).skip);
    const skip = JSON.parse(app.storage()["fixture-stage"]!).skip;
    expect(skip.x + skip.width <= width).toBe(true);
    if (width >= 1120) expect(skip.y + skip.height <= 720).toBe(true);
  }
});

test("keyboard focus reaches the local toggle and Escape dismisses an untouched optional sign-in", async () => {
  const app = await start("stable", 760);
  await app.waitFor("id:onboarding-ready");
  expect(app.shows("text:已检测的实验性运行时")).toBe(false);
  await app.keyboard.press("tab");
  await app.keyboard.press("space");
  await app.waitFor("text:已就绪 1 个运行时");
  await sync(app);
  await app.keyboard.press("escape");
  await app.waitFor("id:new-thread-view");
});
